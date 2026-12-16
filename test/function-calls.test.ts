import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { grantKey, readGrant } from "../src/functions/grant.ts";
import { SIGNATURE_HEADER, verifySignature } from "../src/functions/signing.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import { createMemoryUsageMeter } from "../src/local/usage.ts";
import { OutboundError, type OutboundRequest, type OutboundResponse } from "../src/outbound/http.ts";
import type { FunctionAllowanceVerdict, FunctionMonth, ObjectStorage } from "../src/ports.ts";

const MONTH: FunctionMonth = {
  month: "2026-12",
  resetsAt: "2027-01-01T00:00:00.000Z",
  plan: "house-cat",
  project: { used: 1_200_000, allowed: 18_333_000, included: 5_000_000, extra: 13_333_000 },
  account: null,
  allowed: true,
  refusedBy: null,
};

// A game calling a studio's function (`POST /api/functions/<name>`):
// the backend signs a request to the studio's endpoint with the player's id from sign-in and a call grant, and passes
// back the result, the studio's own error code, or a failure that says nothing of what the endpoint answered.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 11);
const WEBSITE = "w".repeat(48);
const URL_OK = "https://functions.example.test/purr";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

type Endpoint = (request: OutboundRequest) => Promise<OutboundResponse> | OutboundResponse;

function answer(status: number, body: unknown): OutboundResponse {
  return { status, headers: { "content-type": "application/json" }, body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) };
}

async function setup(options: { limits?: Partial<Limits>; functions?: unknown[]; sealing?: Buffer | null } = {}) {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-01T12:00:00.000Z") };
  const sent: OutboundRequest[] = [];
  const keys: Record<string, string> = {};
  let app: App;
  const usage = createMemoryUsageMeter();
  const asked: string[] = [];
  const state = {
    endpoint: ((request) => {
      const body = JSON.parse(String(request.body));
      if (body.function === "_ping") return answer(200, { pong: body.callId });
      return answer(200, { result: { echo: body.args } });
    }) as Endpoint,
    /** What the month allows: the website's answer in a deployment. */
    allowance: { allowed: true } as FunctionAllowanceVerdict,
    /** The month in full (the Admin API's usage read); null = the website cannot answer. */
    month: MONTH as FunctionMonth | null,
  };
  app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => clock.now,
    usage,
    websiteSecret: WEBSITE,
    functionAllowance: {
      check: async (projectId) => {
        asked.push(projectId);
        return state.allowance;
      },
      month: async (projectId) => (projectId === "p1" ? state.month : null),
    },
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    functions: {
      key: options.sealing === undefined ? SEALING : options.sealing,
      http: async (request) => {
        const body = JSON.parse(String(request.body));
        if (body.function !== "_ping") sent.push(request);
        // Every request the endpoint gets is signed with the scope's key, as the C# package checks.
        assert.ok(verifySignature(request.headers?.[SIGNATURE_HEADER] ?? null, String(request.body), keys, Math.floor(clock.now.getTime() / 1000)), "signed");
        return state.endpoint(request);
      },
    },
  });
  if (options.sealing !== null) {
    const made = await call(app, "POST", "/api/admin/functions/signing-keys", { key: ADMIN });
    keys[made.body.id] = made.body.secret;
    const registry = {
      version: 1,
      endpoint: { url: URL_OK, signingKeyId: made.body.id },
      functions: options.functions ?? [{ name: "claimDailyReward", timeoutMs: 3000, argsMaxBytes: 64, resultMaxBytes: 128, callsPerPlayerPerMinute: 5 }, { name: "openChest" }],
    };
    const saved = await call(app, "PUT", "/api/admin/functions", { key: ADMIN, body: registry });
    assert.equal(saved.status, 200, saved.text);
  }
  const alice = await signIn(app, "alice");
  return { app, state, sent, clock, alice, usage, asked };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; body?: unknown; raw?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const fn = (app: App, session: string, name: string, body: unknown = { args: { day: 1 } }) =>
  call(app, "POST", `/api/functions/${name}`, { session, body });

test("a player's call reaches the endpoint signed, with their id from sign-in, and the result comes back", async () => {
  const { app, sent, alice, clock } = await setup();
  const res = await fn(app, alice.session, "claimDailyReward", { args: { day: 1 } });
  assert.deepEqual([res.status, res.body], [200, { result: { echo: { day: 1 } } }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_OK);
  const body = JSON.parse(String(sent[0].body));
  assert.deepEqual(Object.keys(body).sort(), ["args", "backendUrl", "callId", "caller", "function", "grant", "playerId", "projectId", "scope", "timeoutMs"]);
  assert.deepEqual([body.function, body.caller, body.playerId, body.projectId, body.scope, body.backendUrl], ["claimDailyReward", "player", alice.playerId, "p1", "production", "https://backend.example.test"]);
  assert.match(body.callId, /^call_[A-Za-z0-9_-]{22}$/);
  const grant = readGrant(grantKey(SEALING), body.grant, clock.now.getTime());
  assert.deepEqual(grant && [grant.playerId, grant.projectId, grant.scope, grant.callId], [alice.playerId, "p1", "production", body.callId]);
  assert.equal(grant?.expiresAt, clock.now.getTime() + 3000 + 5000, "the function's timeout and five seconds");
  assert.equal(sent[0].timeoutMs, 3000, "the function's own timeout");
});

test("a player id or anything else put in the body never replaces who signed in", async () => {
  const { app, alice } = await setup();
  for (const field of ["playerId", "grant", "projectId", "function"]) {
    const res = await fn(app, alice.session, "openChest", { args: null, [field]: "system-uuid:bob" });
    assert.deepEqual([res.status, res.body.code], [400, "unknown_field"], field);
  }
});

test("the grant a function gets acts for the caller: it writes the caller's data and nobody else's", async () => {
  const { app, state, alice } = await setup();
  const bob = await signIn(app, "bob");
  state.endpoint = async (request) => {
    const body = JSON.parse(String(request.body));
    const mine = await call(app, "PUT", `/api/server/players/${body.playerId}/data/private.reward`, { key: body.grant, body: { value: 50 } });
    const theirs = await call(app, "PUT", `/api/server/players/${bob.playerId}/data/private.reward`, { key: body.grant, body: { value: 50 } });
    return answer(200, { result: { mine: mine.status, theirs: theirs.body.code } });
  };
  const res = await fn(app, alice.session, "openChest");
  assert.deepEqual(res.body.result, { mine: 200, theirs: "function_grant_other_player" });
  assert.equal((await call(app, "GET", `/api/server/players/${alice.playerId}/data/private.reward`, { key: SECRET })).body.value, 50);
  assert.equal((await call(app, "GET", `/api/server/players/${bob.playerId}/data/private.reward`, { key: SECRET })).status, 404);
});

test("only a signed-in player calls: no session, a secret key, an admin key or a grant is refused before the endpoint", async () => {
  const { app, sent, alice } = await setup();
  assert.equal((await call(app, "POST", "/api/functions/openChest", { body: { args: null } })).body.code, "session_required");
  assert.equal((await call(app, "POST", "/api/functions/openChest", { key: SECRET, session: alice.session, body: { args: null } })).body.code, "public_key_required");
  assert.equal((await call(app, "POST", "/api/functions/openChest", { key: ADMIN, session: alice.session, body: { args: null } })).body.code, "public_key_required");
  assert.equal((await call(app, "POST", "/api/functions/openChest", { key: "fg_x.y", session: alice.session, body: { args: null } })).body.code, "function_grant_not_accepted");
  assert.equal((await call(app, "GET", "/api/functions/openChest", { session: alice.session })).status, 405);
  assert.equal(sent.length, 0);
});

test("a function that is not there is one answer, whatever the reason", async () => {
  const { app, sent, alice } = await setup();
  const { app: none, alice: other } = await setup({ sealing: null });
  for (const [where, session, name] of [
    [app, alice.session, "noSuchFunction"],
    [app, alice.session, "_ping"],
    [app, alice.session, "bad-name"],
    [app, alice.session, "a".repeat(80)],
  ] as const) {
    const res = await fn(where, session, name);
    assert.deepEqual([res.status, res.body.code], [404, "function_not_found"], name);
  }
  // No functions set in the scope at all: the same.
  const editor = await call(app, "POST", "/api/lobby/auth", { scope: "editor", body: { provider: "system-uuid", credentials: { deviceId: "carol", displayName: "carol" } } });
  const inEditor = await call(app, "POST", "/api/functions/openChest", { session: editor.body.sessionToken, scope: "editor", body: { args: null } });
  assert.deepEqual([inEditor.status, inEditor.body.code], [404, "function_not_found"]);
  assert.equal(sent.length, 0);
  // Without the sealing key, functions are off.
  assert.deepEqual((await fn(none, other.session, "openChest")).body.code, "functions_unavailable");
});

test("arguments over the function's bound are refused before the endpoint is called", async () => {
  const { app, sent, alice } = await setup();
  const res = await fn(app, alice.session, "claimDailyReward", { args: { pad: "x".repeat(100) } });
  assert.deepEqual([res.status, res.body.code, res.body.limit], [413, "function_args_too_large", 64]);
  assert.equal((await fn(app, alice.session, "claimDailyReward", {})).status, 200, "no args is null");
  assert.equal(JSON.parse(String(sent.at(-1)?.body)).args, null);
  assert.equal((await call(app, "POST", "/api/functions/openChest", { session: alice.session, raw: "not json" })).body.code, "invalid_json");
  assert.equal(sent.length, 1);
});

test("the studio's own error code reaches the game, and nothing else the endpoint said", async () => {
  const { app, state, alice } = await setup();
  state.endpoint = () => answer(200, { error: "already_claimed", message: "Secret.cs line 42", stack: "at Claim()" });
  const refused = await fn(app, alice.session, "openChest");
  assert.deepEqual([refused.status, refused.body.code, refused.body.functionError], [422, "function_error", "already_claimed"]);
  assert.equal(refused.body.error, "The function refused the call: already_claimed", "error stays a message, as on every other answer");
  assert.ok(!refused.text.includes("Secret.cs") && !refused.text.includes("Claim()"));
  for (const bad of [{ error: "Has Spaces" }, { error: "x".repeat(65) }, { error: 42 }, { error: "ok", result: 1 }]) {
    state.endpoint = () => answer(200, bad);
    assert.deepEqual((await fn(app, alice.session, "openChest")).body.code, "function_failed", JSON.stringify(bad));
  }
});

test("an endpoint that fails, answers nonsense, too much or too late is function_failed or function_timeout", async () => {
  const { app, state, alice } = await setup({ functions: [{ name: "claimDailyReward", resultMaxBytes: 128, callsPerPlayerPerMinute: 600 }] });
  const ok: Endpoint = () => answer(200, { result: "ok" });
  const cases: [string, Endpoint, number, string][] = [
    ["a 500", () => answer(500, { result: 1 }), 502, "function_failed"],
    ["a 401", () => answer(401, { error: "bad_signature" }), 502, "function_failed"],
    ["not JSON", () => answer(200, "<html>"), 502, "function_failed"],
    ["no result", () => answer(200, {}), 502, "function_failed"],
    ["a result over the bound", () => answer(200, { result: "x".repeat(200) }), 502, "function_failed"],
    ["unreachable", () => Promise.reject(new OutboundError("connect_failed")), 502, "function_failed"],
    ["a private address", () => Promise.reject(new OutboundError("blocked_address")), 502, "function_failed"],
    ["too much", () => Promise.reject(new OutboundError("too_large")), 502, "function_failed"],
    ["anything thrown", () => Promise.reject(new Error("internal detail")), 502, "function_failed"],
    ["too late", () => Promise.reject(new OutboundError("timeout")), 504, "function_timeout"],
  ];
  for (const [what, endpoint, status, code] of cases) {
    state.endpoint = endpoint;
    const res = await fn(app, alice.session, "claimDailyReward");
    assert.deepEqual([res.status, res.body.code], [status, code], what);
    assert.ok(!res.text.includes("internal detail") && !res.text.includes("bad_signature"), what);
    // A success between cases, so the endpoint is never left alone (that has its own test).
    state.endpoint = ok;
    assert.equal((await fn(app, alice.session, "claimDailyReward")).status, 200);
  }
});

test("only a call the endpoint answered is metered: a result is accepted, the studio's refusal rejected, with the arguments' bytes", async () => {
  const { app, state, alice, usage } = await setup({ limits: { playerPerMinute: 1000 }, functions: [{ name: "openChest", callsPerPlayerPerMinute: 600 }] });
  assert.equal((await fn(app, alice.session, "openChest", { args: { day: 1 } })).status, 200);
  state.endpoint = () => answer(200, { error: "already_claimed" });
  assert.equal((await fn(app, alice.session, "openChest", { args: "ab" })).status, 422);
  // Never metered as a call: refused by us before the endpoint, or the endpoint failed, timed out or answered nonsense.
  assert.equal((await fn(app, alice.session, "noSuchFunction")).status, 404);
  for (const endpoint of [
    () => answer(500, { result: 1 }),
    () => answer(200, "<html>"),
    () => Promise.reject(new OutboundError("timeout")),
    () => Promise.reject(new OutboundError("connect_failed")),
  ] as Endpoint[]) {
    state.endpoint = endpoint;
    assert.ok((await fn(app, alice.session, "openChest")).status >= 500);
  }
  const bytes = Buffer.byteLength(JSON.stringify({ day: 1 })) + Buffer.byteLength(JSON.stringify("ab"));
  assert.deepEqual(usage.functionTotals(), { p1: { requests: 2, accepted: 1, rejected: 1, bytes } });
});

test("a call is metered for the project the player signed in to, never one named in the request", async () => {
  const { app, alice, usage } = await setup();
  assert.equal((await fn(app, alice.session, "openChest", { args: { projectId: "p2" } })).status, 200);
  assert.deepEqual(Object.keys(usage.functionTotals()), ["p1"]);
});

// ---- A game server calling a function: POST /api/server/functions/<name> with the secret key ----

const serverFn = (app: App, name: string, body: unknown = { args: null }, key = SECRET) => call(app, "POST", `/api/server/functions/${name}`, { key, body });

const CALLERS = [
  { name: "forPlayers" },
  { name: "forServers", callers: "servers" },
  { name: "forAny", callers: "any" },
];

test("a server calls a function for a player it names: the endpoint gets caller server and a grant for that player", async () => {
  const { app, state, sent, alice, clock } = await setup({ functions: CALLERS });
  state.endpoint = async (request) => {
    const body = JSON.parse(String(request.body));
    const wrote = await call(app, "PUT", `/api/server/players/${body.playerId}/data/private.granted`, { key: body.grant, body: { value: true } });
    return answer(200, { result: { wrote: wrote.status } });
  };
  const res = await serverFn(app, "forServers", { args: { amount: 3 }, playerId: alice.playerId });
  assert.deepEqual([res.status, res.body], [200, { result: { wrote: 200 } }]);
  const body = JSON.parse(String(sent[0].body));
  assert.deepEqual([body.caller, body.playerId, body.args], ["server", alice.playerId, { amount: 3 }]);
  const grant = readGrant(grantKey(SEALING), body.grant, clock.now.getTime());
  assert.equal(grant?.playerId, alice.playerId);
  assert.equal((await call(app, "GET", `/api/server/players/${alice.playerId}/data/private.granted`, { key: SECRET })).body.value, true);
});

test("a server's calls that fill the project's places never leave their functions' callbacks refused: a waiting call holds none", async () => {
  // Each call used to hold a project place while it waited for its function, and the function's own requests
  // with its grant took places from the same pool, so at saturation they were 429 while their callers held the places.
  const most = 2;
  const { app, state } = await setup({ functions: CALLERS, limits: { concurrentRequestsPerProject: most, queuedRequestsPerProject: most } });
  const players = await Promise.all(Array.from({ length: most }, (_, i) => signIn(app, `player${i}`)));
  let arrived = 0;
  let allIn: () => void = () => {};
  const everyCallWaits = new Promise<void>((resolve) => (allIn = resolve));
  state.endpoint = async (request) => {
    const body = JSON.parse(String(request.body));
    // Every call is waiting for its function before any calls back: the places are as full as they get.
    if (++arrived === most) allIn();
    await everyCallWaits;
    const wrote = await call(app, "PUT", `/api/server/players/${body.playerId}/data/private.granted`, { key: body.grant, body: { value: true } });
    return answer(200, { result: { wrote: wrote.status, code: wrote.body?.code ?? null } });
  };
  const results = await Promise.all(players.map((p) => serverFn(app, "forServers", { args: null, playerId: p.playerId })));
  assert.deepEqual(
    results.map((r) => [r.status, r.body]),
    Array(most).fill([200, { result: { wrote: 200, code: null } }]),
    "a function's callback was refused while its own call held the project's place"
  );
  // The places all came back: the project runs `most` requests at once again, and its calls wait again.
  arrived = 0;
  const again = await Promise.all(players.map((p) => serverFn(app, "forServers", { args: null, playerId: p.playerId })));
  assert.deepEqual(again.map((r) => r.status), Array(most).fill(200));
});

test("a server's calls waiting for their functions are held to the project's waiting places: past them, refused before the endpoint", async () => {
  // Giving the place back while it waits must not unbound a project's calls on a machine.
  const { app, state, sent } = await setup({ functions: CALLERS, limits: { concurrentRequestsPerProject: 4, queuedRequestsPerProject: 1 } });
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  state.endpoint = async () => {
    await held;
    return answer(200, { result: 1 });
  };
  const first = serverFn(app, "forServers");
  for (let i = 0; sent.length < 1; i++) {
    assert.ok(i < 200, "the first call never reached its endpoint");
    await new Promise((r) => setTimeout(r, 5));
  }
  const pending = serverFn(app, "forServers");
  const second = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 2_000))]);
  release();
  await pending;
  assert.ok(second, "the call past the project's waiting places reached its endpoint and waited");
  assert.deepEqual([second.status, second.body.code, sent.length], [429, "project_requests_busy", 1]);
  assert.equal((await first).status, 200);
  assert.equal((await serverFn(app, "forServers")).status, 200, "the waiting place came back");
});

test("a server calls a function for no player: playerId and grant are null", async () => {
  const { app, sent } = await setup({ functions: CALLERS });
  assert.equal((await serverFn(app, "forServers", { args: 1 })).status, 200);
  const body = JSON.parse(String(sent[0].body));
  assert.deepEqual([body.caller, body.playerId, body.grant], ["server", null, null]);
});

test("a servers-only function is not there for players: the same answer as no function, and the endpoint is never called", async () => {
  const { app, sent, alice } = await setup({ functions: CALLERS });
  const res = await fn(app, alice.session, "forServers");
  assert.deepEqual([res.status, res.body.code, res.body.error], [404, "function_not_found", "No such function in this project and scope"]);
  const absent = await fn(app, alice.session, "noSuchFunction");
  assert.deepEqual(res.body, absent.body, "word for word");
  assert.equal(sent.length, 0);
  assert.equal((await fn(app, alice.session, "forAny")).status, 200);
  assert.equal((await fn(app, alice.session, "forPlayers")).status, 200);
});

test("a players-only function (the default) is not there for servers; any is there for both", async () => {
  const { app, sent } = await setup({ functions: CALLERS });
  assert.deepEqual((await serverFn(app, "forPlayers")).body.code, "function_not_found");
  assert.deepEqual((await serverFn(app, "noSuchFunction")).body.code, "function_not_found");
  assert.equal(sent.length, 0);
  assert.equal((await serverFn(app, "forAny")).status, 200);
});

test("only the project's secret key calls the server route: no public key, admin key, session or call grant", async () => {
  const { app, sent, alice } = await setup({ functions: CALLERS });
  assert.equal((await serverFn(app, "forServers", { args: null }, PUBLIC)).body.code, "secret_key_required");
  assert.equal((await serverFn(app, "forServers", { args: null }, ADMIN)).body.code, "secret_key_required");
  assert.equal((await call(app, "POST", "/api/server/functions/forServers", { key: PUBLIC, session: alice.session, body: { args: null } })).body.code, "secret_key_required");
  // A function's own grant never calls another function.
  assert.equal((await serverFn(app, "forServers", { args: null }, "fg_x.y")).body.code, "function_grant_not_accepted");
  assert.equal((await call(app, "GET", "/api/server/functions/forServers", { key: SECRET })).status, 405);
  assert.equal(sent.length, 0);
});

test("a server's call names a valid player or none, and takes only args and playerId", async () => {
  const { app, sent } = await setup({ functions: CALLERS });
  for (const playerId of ["", "nobody", 42, null, "a:b c"]) {
    assert.deepEqual((await serverFn(app, "forServers", { args: null, playerId })).body.code, "invalid_player_id", JSON.stringify(playerId));
  }
  assert.deepEqual((await serverFn(app, "forServers", { args: null, grant: "fg_x" })).body.code, "unknown_field");
  assert.equal(sent.length, 0);
});

test("a server's answered calls are metered like a player's, and its studio errors reach it the same way", async () => {
  const { app, state, usage } = await setup({ functions: CALLERS });
  assert.equal((await serverFn(app, "forAny")).status, 200);
  state.endpoint = () => answer(200, { error: "not_enough_gold" });
  const refused = await serverFn(app, "forAny");
  assert.deepEqual([refused.status, refused.body.code, refused.body.functionError], [422, "function_error", "not_enough_gold"]);
  assert.deepEqual(usage.functionTotals().p1, { requests: 2, accepted: 1, rejected: 1, bytes: 8 });
});

// ---- The month's allowance (the website's plans): past it, calls are refused until the month turns ----

const SPENT: FunctionAllowanceVerdict = { allowed: false, scope: "project", used: 1_000_000, limit: 1_000_000, resetsAt: "2026-12-31T00:00:00.000Z" };

test("a deleted project's calls never reach its endpoint: refused with project_deleted, nothing metered", async () => {
  const { app, state, sent, alice, usage } = await setup({ functions: CALLERS });
  state.allowance = { allowed: false, deleted: true };
  const refused = await fn(app, alice.session, "forPlayers");
  assert.deepEqual([refused.status, refused.body.code], [403, "project_deleted"], refused.text);
  assert.equal((await serverFn(app, "forServers")).body.code, "project_deleted");
  assert.equal(sent.length, 0);
  assert.deepEqual(usage.functionTotals(), {});
});

test("a lapsed backend service's calls never reach its endpoint: refused with backend_service_lapsed, nothing metered", async () => {
  const { app, state, sent, usage } = await setup({ functions: CALLERS });
  state.allowance = { allowed: false, lapsed: true };
  // A server naming no player goes through the allowance alone (its key's resolve does not say lapsed here).
  const refused = await serverFn(app, "forServers");
  assert.deepEqual([refused.status, refused.body.code], [403, "backend_service_lapsed"], refused.text);
  assert.match(refused.body.error, /renew/);
  assert.equal(sent.length, 0);
  assert.deepEqual(usage.functionTotals(), {});
});

test("a project past its month's calls is refused before the endpoint, until the month turns, and nothing is metered", async () => {
  const { app, state, sent, alice, usage, asked } = await setup({ functions: CALLERS });
  state.allowance = SPENT;
  const refused = await fn(app, alice.session, "forPlayers");
  assert.equal(refused.status, 429);
  assert.deepEqual(
    [refused.body.code, refused.body.scope, refused.body.used, refused.body.limit, refused.body.resetsAt],
    ["function_quota_exceeded", "project", 1_000_000, 1_000_000, "2026-12-31T00:00:00.000Z"]
  );
  // Cloud code is free under fair use: the stop is a safety limit, and the developer is told whom to ask.
  assert.match(refused.body.error, /fair-use safety limit/);
  assert.match(refused.body.error, /hi@purrnet\.dev/);
  // The clock is 2026-12-01T12:00Z: thirty days and twelve hours to go.
  assert.equal(refused.body.retry_after_seconds, 30 * 86_400 - 12 * 3600);
  assert.equal((await serverFn(app, "forServers")).body.code, "function_quota_exceeded", "a server's calls count against the same month");
  assert.equal(sent.length, 0);
  assert.deepEqual(usage.functionTotals(), {});
  assert.deepEqual([...new Set(asked)], ["p1"], "asked for the project the caller resolved to, never one the request names");
  state.allowance = { ...SPENT, scope: "account" };
  assert.equal((await fn(app, alice.session, "forPlayers")).body.scope, "account");
  state.allowance = { allowed: true };
  assert.equal((await fn(app, alice.session, "forPlayers")).status, 200);
});

test("the hosted compute ceiling never stops a studio's own endpoint, nor does a compute the website did not say", async () => {
  const { app, state, sent, alice } = await setup({ functions: CALLERS });
  state.allowance = { allowed: true, compute: { used: 10, limit: 10, resetsAt: "2026-12-31T00:00:00.000Z" } };
  assert.equal((await fn(app, alice.session, "forPlayers")).status, 200, "past the ceiling: its endpoint costs us nothing");
  state.allowance = { allowed: true };
  assert.equal((await fn(app, alice.session, "forPlayers")).status, 200, "no compute known: no fallback for a studio's endpoint");
  assert.equal(sent.length, 2);
});

test("the Admin API reads the project's month of calls, with the admin key only, and says when it cannot", async () => {
  const { app, state } = await setup();
  const read = await call(app, "GET", "/api/admin/functions/usage", { key: ADMIN });
  assert.deepEqual([read.status, read.body], [200, { usage: MONTH }]);
  for (const key of [SECRET, PUBLIC]) assert.equal((await call(app, "GET", "/api/admin/functions/usage", { key })).body.code, "admin_key_required");
  assert.equal((await call(app, "PUT", "/api/admin/functions/usage", { key: ADMIN, body: {} })).status, 405);
  assert.equal((await call(app, "GET", "/api/admin/functions/usage?x=1", { key: ADMIN })).body.code, "unknown_parameter");
  state.month = null;
  const down = await call(app, "GET", "/api/admin/functions/usage", { key: ADMIN });
  assert.deepEqual([down.status, down.body.code], [503, "functions_usage_unavailable"]);
});

test("a backend without plans (local identity) says calls are not limited", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    functions: { key: SEALING, http: async () => answer(500, {}) },
  });
  assert.deepEqual((await call(app, "GET", "/api/admin/functions/usage", { key: ADMIN })).body, { usage: null });
});

test("the allowance is asked only for a call that would reach the endpoint: not for a missing function or bad arguments", async () => {
  const { app, alice, asked } = await setup();
  await fn(app, alice.session, "noSuchFunction");
  await fn(app, alice.session, "claimDailyReward", { args: { pad: "x".repeat(100) } });
  assert.deepEqual(asked, []);
});

test("a result is passed on as the endpoint gave it, null and falsy values included", async () => {
  const { app, state, alice } = await setup();
  for (const result of [null, 0, false, "", [], { deep: { list: [1, 2] } }]) {
    state.endpoint = () => answer(200, { result });
    assert.deepEqual((await fn(app, alice.session, "openChest")).body, { result }, JSON.stringify(result));
  }
});

test("each function has its own per-player rate, checked before the endpoint is called", async () => {
  const { app, sent, alice } = await setup();
  const bob = await signIn(app, "bob");
  for (let i = 0; i < 5; i++) assert.equal((await fn(app, alice.session, "claimDailyReward")).status, 200);
  assert.equal((await fn(app, alice.session, "claimDailyReward")).body.code, "rate_limited");
  assert.equal((await fn(app, alice.session, "openChest")).status, 200, "another function has its own");
  assert.equal((await fn(app, bob.session, "claimDailyReward")).status, 200, "another player has their own");
  assert.equal(sent.length, 7);
});

test("an endpoint failing every call is left alone for a while, then tried again", async () => {
  const { app, state, sent, alice, clock } = await setup({ limits: { playerPerMinute: 1000 } });
  // Failing for several players: one player's failures alone never leave it alone (the test below).
  const callers = [alice, await signIn(app, "bob"), await signIn(app, "carol")];
  state.endpoint = () => Promise.reject(new OutboundError("connect_failed"));
  for (let i = 0; i < 5; i++) assert.equal((await fn(app, callers[i % 3].session, "openChest")).body.code, "function_failed");
  assert.equal(sent.length, 5);
  assert.equal((await fn(app, alice.session, "openChest")).body.code, "function_backing_off");
  assert.equal(sent.length, 5, "not called while it is left alone");
  clock.now = new Date(clock.now.getTime() + 31_000);
  state.endpoint = () => answer(200, { result: "back" });
  assert.deepEqual((await fn(app, alice.session, "openChest")).body, { result: "back" });
  assert.equal(sent.length, 6);
});

test("a call refused while the endpoint is left alone is function_backing_off: the function, the failures and when calls resume", async () => {
  const { app, state, sent, clock } = await setup({ limits: { playerPerMinute: 1000 } });
  const callers = [await signIn(app, "dana"), await signIn(app, "erin"), await signIn(app, "finn")];
  state.endpoint = () => Promise.reject(new OutboundError("connect_failed"));
  for (let i = 0; i < 5; i++) assert.equal((await fn(app, callers[i % 3].session, "openChest")).body.code, "function_failed", "a real failure keeps its code");
  const resumesAt = new Date(clock.now.getTime() + 30_000).toISOString();
  clock.now = new Date(clock.now.getTime() + 11_000);
  const response = await app.fetch(
    new Request("http://backend.test/api/functions/openChest", {
      method: "POST",
      headers: { authorization: `Bearer ${PUBLIC}`, "x-player-session": callers[0].session },
      body: JSON.stringify({ args: { day: 1 } }),
    }),
    { address: "203.0.113.9" },
  );
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "19");
  assert.deepEqual(await response.json(), {
    error:
      `"openChest" was not called: this scope's function endpoint failed 5 calls in a row, so this server leaves it alone for 30 s. ` +
      `Calls resume in 19 s (at ${resumesAt}); nothing was called or changed. Check the function's logs for why it failed`,
    code: "function_backing_off",
    failures: 5,
    retry_after_seconds: 19,
  });
  assert.equal(sent.length, 5, "not called while it is left alone");
});

test("one player whose calls make the endpoint fail never leaves it alone for every other player", async () => {
  const { app, state, sent, alice } = await setup({ limits: { playerPerMinute: 1000 } });
  const bob = await signIn(app, "bob");
  // Alice's arguments make the endpoint fail; everyone else's work.
  state.endpoint = (request) => {
    const body = JSON.parse(String(request.body));
    return body.playerId === alice.playerId ? answer(500, "boom") : answer(200, { result: "ok" });
  };
  for (let i = 0; i < 20; i++) assert.equal((await fn(app, alice.session, "openChest")).body.code, "function_failed");
  const before = sent.length;
  assert.deepEqual((await fn(app, bob.session, "openChest")).body, { result: "ok" });
  assert.equal(sent.length, before + 1, "bob's call reached the endpoint");
});

test("an endpoint failing for several players is left alone, as before", async () => {
  const { app, state, sent } = await setup({ limits: { playerPerMinute: 1000 } });
  const players = [];
  for (const name of ["p1", "p2", "p3"]) players.push(await signIn(app, name));
  state.endpoint = () => Promise.reject(new OutboundError("connect_failed"));
  for (let i = 0; i < 5; i++) await fn(app, players[i % 3].session, "openChest");
  const before = sent.length;
  assert.equal((await fn(app, players[0].session, "openChest")).body.code, "function_backing_off");
  assert.equal(sent.length, before, "not called while it is left alone");
});

test("a player's arguments, the result and the grant never reach the logs", async () => {
  const lines: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn };
  console.log = console.error = console.warn = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    const { app, state, alice } = await setup();
    let grant = "";
    state.endpoint = (request) => {
      grant = JSON.parse(String(request.body)).grant;
      return answer(200, { result: "RESULT_MARK" });
    };
    await fn(app, alice.session, "openChest", { args: "ARGS_MARK" });
    state.endpoint = () => answer(500, "ENDPOINT_MARK");
    await fn(app, alice.session, "openChest", { args: "ARGS_MARK" });
    for (const line of lines) {
      for (const mark of ["ARGS_MARK", "RESULT_MARK", "ENDPOINT_MARK", grant]) assert.ok(!line.includes(mark), line);
    }
  } finally {
    Object.assign(console, original);
  }
});

// The website calling one of the studio's servers-only functions for something it decided itself (a lobby's game
// needs a server): `POST /api/internal/functions/call`, with the website's shared secret.

const HOST_FN = [{ name: "gameHost", callers: "servers", argsMaxBytes: 64 }, { name: "openChest" }];
const website = (app: App, body: unknown, key = WEBSITE) => call(app, "POST", "/api/internal/functions/call", { key, body });
const START = { projectId: "p1", scope: "production", function: "gameHost", args: { action: "start" } };

test("the website calls a servers-only function: caller server, no player, no grant, and the result comes back", async () => {
  const { app, sent } = await setup({ functions: HOST_FN });
  const res = await website(app, START);
  assert.deepEqual([res.status, res.body], [200, { result: { echo: { action: "start" } } }]);
  const body = JSON.parse(String(sent[0].body));
  assert.deepEqual([body.function, body.caller, body.playerId, body.grant, body.projectId, body.scope], ["gameHost", "server", null, null, "p1", "production"]);
});

test("only the website's secret makes that call: no key of the project does, and the endpoint is never reached", async () => {
  const { app, sent } = await setup({ functions: HOST_FN });
  for (const key of [PUBLIC, SECRET, ADMIN, "fg_x.y", "x".repeat(48)]) {
    const res = await website(app, START, key);
    assert.deepEqual([res.status, res.body.code], [401, "website_secret_invalid"], key);
  }
  assert.equal((await call(app, "GET", "/api/internal/functions/call", { key: WEBSITE })).status, 405);
  assert.equal(sent.length, 0);
});

test("the website reaches servers-only functions of the named project and scope, and nothing else", async () => {
  const { app, sent } = await setup({ functions: HOST_FN });
  for (const change of [{ function: "openChest" }, { function: "missing" }, { function: "_ping" }, { projectId: "p2" }, { scope: "staging" }]) {
    const res = await website(app, { ...START, ...change });
    assert.deepEqual([res.status, res.body.code], [404, "function_not_found"], JSON.stringify(change));
  }
  for (const [change, code] of [
    [{ projectId: "p1:scope:x" }, "invalid_project_id"],
    [{ scope: "a b" }, "invalid_scope"],
    [{ playerId: "system-uuid:alice" }, "unknown_field"],
    [{ args: "x".repeat(100) }, "function_args_too_large"],
  ] as const) {
    const res = await website(app, { ...START, ...change });
    assert.equal(res.body.code, code, JSON.stringify(change));
  }
  assert.equal(sent.length, 0);
});

test("a function players may call too is not one the website calls: they could skip the website's limits", async () => {
  const { app, sent } = await setup({ functions: [{ name: "gameHost", callers: "any" }] });
  const res = await website(app, START);
  assert.deepEqual([res.status, res.body.code], [404, "function_not_found"]);
  assert.match(res.body.error, /servers/);
  assert.equal(sent.length, 0);
});

test("a spent month still lets the website clean up, and nothing but clean up", async () => {
  const { app, state, sent } = await setup({ functions: HOST_FN });
  state.allowance = { allowed: false, scope: "project", used: 10, limit: 10, resetsAt: "2099-01-01T00:00:00.000Z" } as FunctionAllowanceVerdict;
  assert.equal((await website(app, START)).body.code, "function_quota_exceeded");
  assert.equal((await website(app, { ...START, cleanup: "yes" })).body.code, "invalid_cleanup");
  assert.equal(sent.length, 0);
  assert.equal((await website(app, { ...START, args: { action: "stop" }, cleanup: true })).status, 200);
  assert.equal(sent.length, 1);
  state.allowance = { allowed: false, deleted: true } as FunctionAllowanceVerdict;
  assert.equal((await website(app, { ...START, cleanup: true })).body.code, "project_deleted");
});

test("the website's call is held to the project's allowance, and without an answer about the project nothing runs", async () => {
  const { app, state, sent } = await setup({ functions: HOST_FN });
  state.allowance = { allowed: false, deleted: true } as FunctionAllowanceVerdict;
  assert.equal((await website(app, START)).body.code, "project_deleted");
  // No key was resolved for this call: the allowance answer is the only word on the project's standing.
  state.allowance = { allowed: true, unverified: true } as FunctionAllowanceVerdict;
  assert.equal((await website(app, START)).body.code, "function_allowance_unavailable");
  assert.equal(sent.length, 0);
});

test("the studio's refusal and a failed function reach the website as they reach a server", async () => {
  const { app, state } = await setup({ functions: HOST_FN });
  state.endpoint = () => answer(200, { error: "no_capacity" });
  const refused = await website(app, START);
  assert.deepEqual([refused.status, refused.body.code, refused.body.functionError], [422, "function_error", "no_capacity"]);
  state.endpoint = () => answer(500, "stack trace");
  assert.equal((await website(app, START)).body.code, "function_failed");
});
