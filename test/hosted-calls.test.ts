import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, DELETION_SPAN_MS, type App } from "../src/app.ts";
import { grantKey, readGrant } from "../src/functions/grant.ts";
import { verifySignature } from "../src/functions/signing.ts";
import { deployHosted, hostedFunctionName } from "../src/hosting/versions.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFunctionLogStore,
  createMemoryFunctionSettingsStore,
  createSqliteFunctionLogStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
} from "../src/local/stores.ts";
import { LOG_CUT_LINE } from "../src/functions/logs.ts";
import { PAUSE_RULE_AFTER_FAILURES } from "../src/events/rules.ts";
import { PAUSE_AFTER_FAILURES } from "../src/functions/schedules.ts";
import { egressKeysFromSeed, readEgressToken } from "../src/hosting/egress.ts";
import {
  HostedRuntimeError,
  SERVER_CALLS_SUBJECT,
  type FunctionLogStore,
  type HostedAnswer,
  type HostedInvocation,
  type HostedRuntime,
  type ObjectStorage,
  type FunctionAllowance,
  type FunctionAllowanceVerdict,
  type OpenCallStore,
  type PrivacyLog,
  type UsageMeter,
} from "../src/ports.ts";
import { createMemoryUsageMeter } from "../src/local/usage.ts";
import type { OutboundRequest, OutboundResponse } from "../src/outbound/http.ts";

// Calling a hosted function: the same call route and
// answers as a studio's endpoint, but the backend invokes the published version the registry names through the
// hosting runtime, still signed, sent once, behind the cap on calls in flight and the breakers.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OWNER = "project:p1:scope:production";
const SEALING = Buffer.alloc(32, 11);
const EGRESS = egressKeysFromSeed(Buffer.alloc(32, 12));
/** Where hosted functions reach the backend from: the egress proxy's address. */
const PROXY_ADDRESS = "198.51.100.20";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

type Runtime = (call: HostedInvocation) => Promise<HostedAnswer>;

/** What a hosted function answers: its envelope opened, the call read, `{"result": ...}` back. */
function answering(keys: Record<string, string>, nowSeconds: () => number, reply: (body: any) => unknown = (body) => ({ result: { echo: body.args } })): Runtime {
  return async (call) => {
    const envelope = JSON.parse(call.payload);
    assert.deepEqual(Object.keys(envelope).sort(), ["body", "purr", "signature"]);
    assert.equal(envelope.purr, 1);
    assert.ok(verifySignature(envelope.signature, envelope.body, keys, nowSeconds()), "signed with the scope's key");
    return { kind: "answer", body: Buffer.from(JSON.stringify(reply(JSON.parse(envelope.body)))) };
  };
}

/** The calls open now, as the shared store keeps them; `failing` makes every operation throw, as an unreachable store. */
function openCallStore() {
  const open = new Map<string, number>();
  /** Each scope's admitted calls with when each place ends, as every instance sees them; a closed call keeps its place. */
  const scopes = new Map<string, Map<string, number>>();
  const state = { failing: false, now: () => 0 };
  const check = () => {
    if (state.failing) throw new Error("the open calls cannot be reached");
  };
  const store: OpenCallStore = {
    async open(callId, ttlMs) {
      check();
      open.set(callId, state.now() + ttlMs);
    },
    async admit(ownerId, callId, ttlMs, limit) {
      check();
      const admitted = scopes.get(ownerId) ?? new Map<string, number>();
      for (const [id, endsAt] of admitted) if (endsAt <= state.now()) admitted.delete(id);
      if (admitted.size >= limit) return false;
      admitted.set(callId, state.now() + ttlMs);
      scopes.set(ownerId, admitted);
      open.set(callId, state.now() + ttlMs);
      return true;
    },
    async release(ownerId, callId) {
      check();
      scopes.get(ownerId)?.delete(callId);
      open.delete(callId);
    },
    async close(callId) {
      check();
      open.delete(callId);
    },
    async isOpen(callId) {
      check();
      return (open.get(callId) ?? 0) > state.now();
    },
  };
  return { store, open, scopes, state };
}

async function setup(
  options: {
    runtime?: boolean;
    guard?: { maxInFlight?: number };
    logs?: FunctionLogStore;
    egress?: boolean;
    limits?: Partial<typeof DEFAULT_LIMITS>;
    usage?: UsageMeter;
    perScope?: number;
    /** A standalone deployment's hosted compute per project and month (`PURR_BACKEND_STANDALONE_HOSTED_HOURS`), in ms. */
    standaloneMs?: number;
    allowance?: FunctionAllowance;
    websiteSecret?: string;
    unverifiedPerHour?: number;
    slotWaitMs?: number;
    /**
     * The function logs and the privacy log on the stores' database, as a deployment wires them (`AppDeps.privacy`);
     * the logs store as this returns it.
     */
    onDatabase?: (logs: FunctionLogStore) => FunctionLogStore;
    /** With `onDatabase`: the privacy log as this returns it. */
    privacy?: (log: PrivacyLog) => PrivacyLog;
  } = {}
) {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-03T12:00:00.000Z") };
  const settings = createMemoryFunctionSettingsStore();
  const privacy = options.onDatabase ? (options.privacy ?? ((log) => log))(createSqlitePrivacyLog(db)) : undefined;
  const logs = options.onDatabase ? options.onDatabase(createSqliteFunctionLogStore(db)) : (options.logs ?? createMemoryFunctionLogStore());
  const keys: Record<string, string> = {};
  const invoked: HostedInvocation[] = [];
  const state: { runtime: Runtime; http: (request: OutboundRequest) => Promise<OutboundResponse> } = {
    runtime: answering(keys, () => Math.floor(clock.now.getTime() / 1000)),
    http: async () => {
      throw new Error("a hosted scope never calls a URL");
    },
  };
  const calls = openCallStore();
  calls.state.now = () => clock.now.getTime();
  const hosted: HostedRuntime = {
    async invoke(call) {
      invoked.push(call);
      return state.runtime(call);
    },
  };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    ...(privacy ? { privacy } : {}),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => clock.now,
    hostingEgressAddresses: [PROXY_ADDRESS],
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.websiteSecret ? { websiteSecret: options.websiteSecret } : {}),
    ...(options.allowance ? { functionAllowance: options.allowance } : {}),
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    functions: {
      key: SEALING,
      settings,
      http: (request) => state.http(request),
      ...(options.runtime === false ? {} : { hosted }),
      ...(options.guard ? { hostedGuard: options.guard } : {}),
      openCalls: calls.store,
      ...(options.perScope ? { hostedCallsPerScope: options.perScope } : {}),
      ...(options.standaloneMs ? { standaloneComputeMsPerMonth: options.standaloneMs } : {}),
      ...(options.slotWaitMs ? { hostedSlotWaitMs: options.slotWaitMs } : {}),
      ...(options.unverifiedPerHour ? { hostedUnverifiedCallsPerHour: options.unverifiedPerHour } : {}),
      logs,
      ...(options.egress === false ? {} : { egressKey: EGRESS.privateKey }),
    },
  });
  const made = await call(app, "POST", "/api/admin/functions/signing-keys", { key: ADMIN });
  keys[made.body.id] = made.body.secret;
  const alice = await signIn(app, "alice");
  return { app, state, invoked, settings, clock, alice, calls, logs, keyId: made.body.id as string };
}

/** Saves a hosted deploy of `functions` as `version` in the settings row, as the deploy flow will. */
async function deploy(
  h: Awaited<ReturnType<typeof setup>>,
  version: string,
  functions: unknown[] = [{ name: "claim", timeoutMs: 1000, callers: "any" }],
  /** The version's platform timeout as the deployer said it; absent: one published before it said any. */
  timeoutSeconds?: number
) {
  const record = await h.settings.get(OWNER);
  assert.ok(record);
  const current = record.hostedVersions ? JSON.parse(record.hostedVersions) : null;
  const build = { version, functions, sourceSha256: "b".repeat(64), baseline: 1, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }) };
  const done = deployHosted(current, OWNER, build, h.clock.now.toISOString(), h.keyId);
  assert.ok(done.ok, JSON.stringify(done));
  const saved = await h.settings.put(
    OWNER,
    { ...record, registry: JSON.stringify(done.registry), hostedVersions: JSON.stringify(done.versions) },
    { at: h.clock.now.toISOString(), expected: record.revision }
  );
  assert.ok(saved);
}

async function call(
  app: App,
  method: string,
  path: string,
  options: { key?: string; session?: string; body?: unknown; headers?: Record<string, string>; address?: string } = {}
) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: options.address ?? "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, text, headers: response.headers, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const play = (h: Awaited<ReturnType<typeof setup>>, name = "claim", args: unknown = { day: 1 }) => call(h.app, "POST", `/api/functions/${name}`, { session: h.alice.session, body: { args } });
/** A call of another signed-in player. */
const playAs = (h: Awaited<ReturnType<typeof setup>>, player: { session: string }, name = "claim") =>
  call(h.app, "POST", `/api/functions/${name}`, { session: player.session, body: { args: { day: 1 } } });

test("a player's call runs the version the registry names, signed, with the player from sign-in and a grant for them", async () => {
  const h = await setup();
  await deploy(h, "1");
  await deploy(h, "2");
  const res = await play(h);
  assert.deepEqual([res.status, res.body], [200, { result: { echo: { day: 1 } } }], res.text);
  assert.equal(h.invoked.length, 1);
  const [sent] = h.invoked;
  assert.deepEqual([sent.functionName, sent.version, sent.timeoutMs], [hostedFunctionName(OWNER), "2", 1000]);
  const body = JSON.parse(JSON.parse(sent.payload).body);
  assert.deepEqual([body.function, body.caller, body.playerId, body.scope], ["claim", "player", h.alice.playerId, "production"]);
  const grant = readGrant(grantKey(SEALING), body.grant, h.clock.now.getTime());
  assert.equal(grant?.playerId, h.alice.playerId);
});

test("a hosted call carries an egress token for the backend alone, for its own call, living no longer than its grant", async () => {
  const h = await setup();
  await deploy(h, "1");
  assert.equal((await play(h)).status, 200);
  const body = JSON.parse(JSON.parse(h.invoked[0].payload).body);
  const token = readEgressToken(EGRESS.publicKey, body.egress, h.clock.now.getTime());
  const grant = readGrant(grantKey(SEALING), body.grant, h.clock.now.getTime());
  assert.deepEqual(token, { projectId: "p1", scope: "production", callId: body.callId, hosts: ["backend.example.test"], expiresAt: grant?.expiresAt });
  // A server's call for nobody has no grant, and still a token: it may reach the backend's public routes.
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1 } })).status, 200);
  const nobody = JSON.parse(JSON.parse(h.invoked[1].payload).body);
  assert.equal(readEgressToken(EGRESS.publicKey, nobody.egress, h.clock.now.getTime())?.callId, nobody.callId);
});

test("a deployment that cannot sign egress tokens makes no hosted call: hosting_unavailable", async () => {
  const h = await setup({ egress: false });
  await deploy(h, "1");
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_unavailable"]);
  assert.equal(h.invoked.length, 0);
});

test("a studio's own endpoint gets no egress token: its traffic is its own", async () => {
  const h = await setup();
  const record = (await h.settings.get(OWNER))!;
  const registry = { version: 1, endpoint: { url: "https://functions.example.test/purr", signingKeyId: h.keyId }, functions: [{ name: "claim", callers: "any" }] };
  await h.settings.put(OWNER, { ...record, registry: JSON.stringify(registry) }, { at: h.clock.now.toISOString(), expected: record.revision });
  let sent: any = null;
  h.state.http = async (request) => {
    sent = JSON.parse(String(request.body));
    return { status: 200, headers: {}, body: Buffer.from('{"result":1}') };
  };
  assert.equal((await play(h)).status, 200);
  assert.ok(sent && !("egress" in sent));
});

test("a server's call reaches a hosted function the same way", async () => {
  const h = await setup();
  await deploy(h, "1");
  const res = await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1 } });
  assert.deepEqual([res.status, res.body], [200, { result: { echo: 1 } }], res.text);
});

test("a function that is not for the caller, or not in the version called, is not there and nothing runs", async () => {
  const h = await setup();
  await deploy(h, "1", [{ name: "grant", callers: "servers" }]);
  for (const name of ["grant", "claim"]) {
    const res = await play(h, name);
    assert.deepEqual([res.status, res.body.code], [404, "function_not_found"], name);
  }
  assert.equal(h.invoked.length, 0);
});

test("a hosted function's own failure is function_failed and says nothing it said", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = async () => ({ kind: "function_error" });
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [502, "function_failed"]);
  // A studio's refusal is still its code, as from an endpoint.
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"error":"not_today"}') });
  const refused = await play(h);
  assert.deepEqual([refused.status, refused.body.code, refused.body.functionError], [422, "function_error", "not_today"]);
});

test("each reason a hosted call failed answers as the call route documents", async () => {
  const cases: [HostedRuntimeError, number, string][] = [
    [new HostedRuntimeError("timeout", "maybe"), 504, "function_timeout"],
    // Refused by the platform before the code ran (the kill switch, the account's concurrency, being woken): ours,
    // never blamed on the studio's code (live 2026-12-04: a stopped function answered 502 function_failed).
    [new HostedRuntimeError("stopped", "no"), 503, "functions_paused"],
    [new HostedRuntimeError("throttled", "no"), 503, "hosting_busy"],
    [new HostedRuntimeError("not_ready", "no"), 503, "function_waking"],
    [new HostedRuntimeError("not_found", "no"), 502, "function_failed"],
    [new HostedRuntimeError("too_large", "maybe"), 502, "function_failed"],
    [new HostedRuntimeError("unreachable", "maybe"), 502, "function_failed"],
    [new HostedRuntimeError("failed", "maybe"), 502, "function_failed"],
  ];
  for (const [err, status, code] of cases) {
    const h = await setup();
    await deploy(h, "1");
    h.state.runtime = async () => {
      throw err;
    };
    const res = await play(h);
    assert.deepEqual([res.status, res.body.code], [status, code], err.reason);
    if (status === 503) assert.ok(Number(res.headers.get("retry-after")) > 0, `${err.reason}: says when to try again`);
  }
});

test("throttles and a function being woken never leave the version alone; its own failures do", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = async () => {
    throw new HostedRuntimeError("throttled", "no");
  };
  for (let i = 0; i < 10; i++) await play(h);
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  assert.equal((await play(h)).status, 200, "still called");
  // Failures of the function, from servers (a player's count for two at most): the version is left alone a while.
  h.state.runtime = async () => ({ kind: "function_error" });
  for (let i = 0; i < 5; i++) await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  const before = h.invoked.length;
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [503, "function_backing_off"]);
  assert.match(res.body.error, /^"claim" was not called: version 1 of this scope's hosted functions failed 5 calls in a row/);
  assert.equal(h.invoked.length, before, "not called while it is left alone");
  // A new version is new code: it is called at once.
  await deploy(h, "2");
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":2}') });
  assert.deepEqual((await play(h)).body, { result: 2 });
});

test("past the hosted calls in flight, a call is refused at once and never queued", async () => {
  const h = await setup({ guard: { maxInFlight: 1 } });
  await deploy(h, "1");
  let release!: () => void;
  h.state.runtime = () => new Promise((resolve) => {
    release = () => resolve({ kind: "answer", body: Buffer.from('{"result":"slow"}') });
  });
  const first = play(h);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await play(h);
  assert.deepEqual([second.status, second.body.code], [502, "function_failed"]);
  assert.equal(h.invoked.length, 1);
  release();
  assert.equal((await first).status, 200);
});

test("past its project's share of this server's hosted calls in flight, a call is refused at once: 429 function_project_busy", async () => {
  const h = await setup({ guard: { maxPerProject: 1 } as { maxInFlight?: number } });
  await deploy(h, "1");
  let release!: () => void;
  h.state.runtime = () => new Promise((resolve) => {
    release = () => resolve({ kind: "answer", body: Buffer.from('{"result":"slow"}') });
  });
  const first = play(h);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await Promise.race([
    call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} }),
    new Promise<any>((resolve) => setTimeout(() => resolve({ status: 0, text: "let through", body: {}, headers: new Headers() }), 50)),
  ]);
  assert.deepEqual([second.status, second.body.code, second.body.limit], [429, "function_project_busy", 1], second.text);
  assert.ok(Number(second.headers.get("retry-after")) >= 1, "says when to try again");
  assert.match(second.body.error, /^"claim" was not called: this project already has 1 PurrNet-hosted calls running on this server/);
  assert.equal(h.invoked.length, 1);
  release();
  assert.equal((await first).status, 200);
});

/** A runtime whose calls wait until `releaseAll`, which also makes later calls answer at once. */
function held(h: Awaited<ReturnType<typeof setup>>) {
  const waiting: (() => void)[] = [];
  const answer: HostedAnswer = { kind: "answer", body: Buffer.from('{"result":"slow"}') };
  h.state.runtime = () => new Promise((resolve) => {
    waiting.push(() => resolve(answer));
  });
  return () => {
    h.state.runtime = async () => answer;
    waiting.splice(0).forEach((go) => go());
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("past five hosted calls at once in one scope, the next is refused before it runs: 429 function_busy", async () => {
  const h = await setup();
  await deploy(h, "1");
  // Three players (each runs two at most) and a server.
  const [bob, carol] = [await signIn(h.app, "bob"), await signIn(h.app, "carol")];
  const releaseAll = held(h);
  const running = [play(h), play(h), playAs(h, bob), call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} }), playAs(h, bob)];
  await settle();
  assert.equal(h.invoked.length, 5);
  for (const busy of [await playAs(h, carol), await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })]) {
    assert.deepEqual([busy.status, busy.body.code, busy.body.limit], [429, "function_busy", 5], busy.text);
    assert.ok(Number(busy.headers.get("retry-after")) >= 1, "says when to try again");
    assert.match(busy.body.error, /^"claim" was not called: this scope already has 5 hosted calls running/);
  }
  assert.equal(h.invoked.length, 5, "never run");
  releaseAll();
  for (const res of await Promise.all(running)) assert.equal(res.status, 200);
  assert.equal((await play(h)).status, 200, "room again once they answered");
});

// Without a share per player, one player (or anyone holding a leaked public key) would hold all 5 of a scope's places
// and leave every other player function_busy.
test("one player runs at most two hosted calls at once in a scope: the third is refused 429 function_player_busy, and others still run", async () => {
  const h = await setup();
  await deploy(h, "1");
  const bob = await signIn(h.app, "bob");
  const releaseAll = held(h);
  const running = [play(h), play(h)];
  await settle();
  assert.equal(h.invoked.length, 2);
  // Answered at once, or still running (it was let through) after a moment.
  const pending = play(h);
  const third = await Promise.race([pending, settle().then(() => ({ status: 0, text: "still running", body: {} as any, headers: new Headers() }))]);
  assert.deepEqual([third.status, third.body.code, third.body.limit], [429, "function_player_busy", 2], third.text);
  assert.ok(Number(third.headers.get("retry-after")) >= 1, "says when to try again");
  assert.match(third.body.error, /^"claim" was not called: you already have 2 PurrNet-hosted calls running in this scope/);
  assert.equal(h.invoked.length, 2, "never run");
  // Another player, and the game's servers, are not held to alice's share.
  const others = [
    call(h.app, "POST", "/api/functions/claim", { session: bob.session, body: { args: 1 } }),
    call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { playerId: h.alice.playerId } }),
  ];
  await settle();
  assert.equal(h.invoked.length, 4);
  releaseAll();
  for (const res of [...(await Promise.all(running)), ...(await Promise.all(others))]) assert.equal(res.status, 200, res.text);
  assert.equal((await play(h)).status, 200, "room again once hers answered");
});

test("a player's calls given up on count toward their share until the platform ends them", async () => {
  const h = await setup();
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any" }], 2);
  const startedAt = h.clock.now.getTime();
  h.state.runtime = async () => {
    throw new HostedRuntimeError("timeout", "maybe");
  };
  assert.equal((await play(h)).body.code, "function_timeout");
  assert.equal((await play(h)).body.code, "function_timeout");
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  assert.equal((await play(h)).body.code, "function_player_busy");
  h.clock.now = new Date(startedAt + 2000);
  assert.equal((await play(h)).status, 200);
});

test("the scope's calls at once are counted across instances: calls another instance holds open take its places", async () => {
  const h = await setup();
  await deploy(h, "1");
  for (let i = 0; i < 5; i++) assert.equal(await h.calls.store.admit(OWNER, `call_elsewhere${i}`, 30_000, 5), true);
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [429, "function_busy"]);
  assert.equal(h.invoked.length, 0);
  // Another scope of the project is not held to this one's.
  const other = await h.calls.store.admit("project:p1:scope:editor", "call_editor", 30_000, 5);
  assert.equal(other, true);
  // Once the other instance's calls end, calls run here again.
  for (let i = 0; i < 5; i++) await h.calls.store.release(OWNER, `call_elsewhere${i}`);
  assert.equal((await play(h)).status, 200);
  assert.equal(h.calls.scopes.get(OWNER)?.size ?? 0, 0, "the call gave its place back");
});

test("when the shared count cannot be read, a call with no grant is held to the scope's limit in this process, never to none", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.calls.state.failing = true;
  // A player's call has a grant, which works only with the shared store: refused as before, ours.
  assert.deepEqual((await play(h)).body.code, "hosting_unavailable");
  const releaseAll = held(h);
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  const running = [server(), server(), server(), server(), server()];
  await settle();
  assert.equal(h.invoked.length, 5);
  const sixth = await server();
  assert.deepEqual([sixth.status, sixth.body.code], [429, "function_busy"]);
  assert.equal(h.invoked.length, 5);
  releaseAll();
  for (const res of await Promise.all(running)) assert.equal(res.status, 200);
  assert.equal((await server()).status, 200, "room again in this process");
});

test("every hosted attempt that may have run is metered, with its duration: timeouts and unreadable answers too", async () => {
  const usage = createMemoryUsageMeter();
  const h = await setup({ usage });
  await deploy(h, "1");
  const taking = (ms: number, then: () => Promise<HostedAnswer>): Runtime => async () => {
    h.clock.now = new Date(h.clock.now.getTime() + ms);
    return then();
  };
  const cases: [Runtime, number][] = [
    [taking(100, async () => ({ kind: "answer", body: Buffer.from('{"result":1}') })), 200],
    [taking(200, async () => ({ kind: "answer", body: Buffer.from('{"error":"not_today"}') })), 422],
    [taking(1000, async () => { throw new HostedRuntimeError("timeout", "maybe"); }), 504],
    [taking(300, async () => ({ kind: "answer", body: Buffer.from("not json") })), 502],
    [taking(400, async () => ({ kind: "function_error" })), 502],
  ];
  for (const [runtime, status] of cases) {
    h.state.runtime = runtime;
    // From a server, so the function's failures are not one player's and the breaker is the only thing that stops them.
    assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })).status, status);
  }
  // Refused by the platform before the code ran: nothing ran, nothing billed, nothing counted.
  h.state.runtime = async () => {
    throw new HostedRuntimeError("throttled", "no");
  };
  assert.equal((await play(h)).status, 503);
  assert.deepEqual(usage.functionTotals().p1, { requests: 5, accepted: 1, rejected: 1, bytes: 20 }, "five attempts: one result, one refusal, three unanswered");
  // The timeout is metered for the version's platform timeout (16 s: published before it was said), which may all have
  // run; the rest for how long they took.
  assert.deepEqual(usage.hostedTotals().p1, { attempts: 5, durationMs: 100 + 200 + 16_000 + 300 + 400 });
});

// Code that spins past its timeoutMs runs on until its Lambda timeout. Giving up at timeoutMs, giving the places back and
// metering only what was waited would let one scope keep hundreds running.
test("a call given up on with no answer holds its scope's place until its version's platform timeout, and is metered for all of it", async () => {
  for (const reason of ["timeout", "unreachable"] as const) {
    const usage = createMemoryUsageMeter();
    const h = await setup({ usage, perScope: 1 });
    await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any" }], 2);
    const startedAt = h.clock.now.getTime();
    h.state.runtime = async () => {
      h.clock.now = new Date(h.clock.now.getTime() + 1000);
      throw new HostedRuntimeError(reason, "maybe");
    };
    const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
    assert.ok([502, 504].includes((await server()).status), reason);
    assert.deepEqual(usage.hostedTotals().p1, { attempts: 1, durationMs: 2000 }, `${reason}: metered for the platform's whole 2 s`);
    h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
    const busy = await server();
    assert.deepEqual([busy.status, busy.body.code], [429, "function_busy"], `${reason}: it may still run there, so its place is still taken`);
    assert.equal(h.invoked.length, 1, "nothing else ran");
    h.clock.now = new Date(startedAt + 1999);
    assert.equal((await server()).body.code, "function_busy", `${reason}: up to the platform's end`);
    h.clock.now = new Date(startedAt + 2000);
    assert.equal((await server()).status, 200, `${reason}: free once the platform has ended it`);
  }
});

test("a call given up on holds its places in this process too when the shared count cannot answer", async () => {
  const h = await setup({ perScope: 1 });
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any" }], 3);
  h.calls.state.failing = true;
  const startedAt = h.clock.now.getTime();
  h.state.runtime = async () => {
    throw new HostedRuntimeError("timeout", "maybe");
  };
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  assert.equal((await server()).body.code, "function_timeout");
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  assert.equal((await server()).body.code, "function_busy");
  h.clock.now = new Date(startedAt + 3000);
  assert.equal((await server()).status, 200);
});

test("a version published before its platform timeout was said is held for the longest, 16 s", async () => {
  const usage = createMemoryUsageMeter();
  const h = await setup({ usage, perScope: 1 });
  await deploy(h, "1");
  const startedAt = h.clock.now.getTime();
  h.state.runtime = async () => {
    throw new HostedRuntimeError("timeout", "maybe");
  };
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  assert.equal((await server()).body.code, "function_timeout");
  assert.deepEqual(usage.hostedTotals().p1, { attempts: 1, durationMs: 16_000 });
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  h.clock.now = new Date(startedAt + 15_999);
  assert.equal((await server()).body.code, "function_busy");
  h.clock.now = new Date(startedAt + 16_000);
  assert.equal((await server()).status, 200);
});

test("a call that answered, or was refused before it ran, gives its place back at once", async () => {
  const h = await setup({ perScope: 1 });
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any" }], 2);
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  const answers: Runtime[] = [
    async () => ({ kind: "function_error" }),
    async () => {
      throw new HostedRuntimeError("too_large", "maybe");
    },
    async () => {
      throw new HostedRuntimeError("throttled", "no");
    },
    async () => ({ kind: "answer", body: Buffer.from('{"result":1}') }),
  ];
  for (const runtime of answers) {
    h.state.runtime = runtime;
    assert.notEqual((await server()).body?.code, "function_busy");
  }
});

test("a hosted call tells the wrapper how long the backend waits for it, in its signed body", async () => {
  const h = await setup();
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1500, callers: "any" }], 3);
  assert.equal((await play(h)).status, 200);
  const body = JSON.parse(JSON.parse(h.invoked[0].payload).body);
  assert.equal(body.timeoutMs, 1500);
});

test("when the month's allowance cannot be checked, hosted calls are held to a bounded allowance per process, never allowed without limit", async () => {
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: true, unverified: true } };
  const allowance: FunctionAllowance = { check: async () => verdict.now, month: async () => null };
  const h = await setup({ allowance, unverifiedPerHour: 3 });
  await deploy(h, "1");
  for (let i = 0; i < 3; i++) assert.equal((await play(h)).status, 200, `call ${i}`);
  const held = await play(h);
  assert.deepEqual([held.status, held.body.code, held.body.limit], [503, "hosting_allowance_unavailable", 3], held.text);
  assert.ok(Number(held.headers.get("retry-after")) >= 1, "says when to try again");
  assert.match(held.body.error, /^"claim" was not called: this month's cloud code allowance cannot be checked right now/);
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })).body.code, "hosting_allowance_unavailable", "servers too");
  assert.equal(h.invoked.length, 3, "never run");
  // Checked again: the website's answer decides, and the fallback is not in the way.
  verdict.now = { allowed: true, compute: { used: 0, limit: 1_000_000, resetsAt: "2027-01-01T00:00:00.000Z" } };
  for (let i = 0; i < 4; i++) assert.equal((await play(h)).status, 200);
  // Unchecked again, a new hour: the fallback's count starts over.
  verdict.now = { allowed: true, unverified: true };
  h.clock.now = new Date(h.clock.now.getTime() + 3600_000);
  assert.equal((await play(h)).status, 200);
});

/** The month's hosted compute as the website answers it, in ms; the month turns at RESETS. */
const RESETS = "2027-01-01T00:00:00.000Z";
const computeVerdict = (used: number, limit: number, resetsAt = RESETS): FunctionAllowanceVerdict => ({ allowed: true, compute: { used, limit, resetsAt } });

test("past the month's hosted compute ceiling, PurrNet-hosted calls are refused before they run: 429 hosting_compute_exceeded", async () => {
  const verdict = { now: computeVerdict(720_000_000, 720_000_000) };
  const allowance: FunctionAllowance = { check: async () => verdict.now, month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const res = await play(h);
  assert.equal(res.status, 429, res.text);
  // 2026-12-03T12:00Z to the month's turn: 28.5 days.
  assert.deepEqual(
    [res.body.code, res.body.used, res.body.limit, res.body.resetsAt, res.body.retry_after_seconds],
    ["hosting_compute_exceeded", 720_000, 720_000, RESETS, 2_462_400]
  );
  assert.equal(res.headers.get("retry-after"), "2462400");
  assert.match(res.body.error, /^"claim" was not called: this project's PurrNet-hosted functions have used their 720000 compute seconds this month/);
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })).body.code, "hosting_compute_exceeded", "servers too");
  assert.equal(h.invoked.length, 0, "never run");
  // Under the ceiling, calls run.
  verdict.now = computeVerdict(719_999_999, 720_000_000);
  assert.equal((await play(h)).status, 200);
});

// The website may cap a project's compute by what its account has left across its projects (accountHostedCompute): the
// refusal then says it is the account's ceiling, so the studio does not look for its own project's usage.
test("past the account's hosted compute ceiling, the refusal says it is the account's, with its figures", async () => {
  const allowance: FunctionAllowance = {
    check: async () => ({ allowed: true, compute: { used: 1_000_000, limit: 1_000_000, resetsAt: RESETS, account: { used: 72_000_000, limit: 72_000_000 } } }),
    month: async () => null,
  };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code, res.body.accountUsed, res.body.accountLimit], [429, "hosting_compute_exceeded", 72_000, 72_000], res.text);
  assert.match(res.body.error, /the projects of this project's account have used the 72000 compute seconds they share this month/);
  assert.equal(h.invoked.length, 0);
});

// A site admin's suspension of hosting for the project or its account (the website's hostingSuspended): every hosted
// call is refused with its own code and what to do, never as a used-up month.
test("a suspended project's hosted calls are refused before they run: 403 hosting_suspended, and never a schedule's failure", async () => {
  const allowance: FunctionAllowance = {
    check: async () => ({ allowed: true, compute: { used: 5, limit: 0, resetsAt: RESETS, suspended: true } }),
    month: async () => null,
  };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [403, "hosting_suspended"], res.text);
  assert.match(res.body.error, /suspended/);
  assert.match(res.body.error, /Tell the operator of this backend to have it looked at and lifted/);
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })).body.code, "hosting_suspended", "servers too");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null]);
  assert.equal(h.invoked.length, 0, "never run");
});

// A standalone deployment (local identity) on AWS has no website allowance, so it has a compute ceiling of its own.
test("the website's clean up is no way past hosted code's limits: a spent month, the ceiling and a suspension still refuse it", async () => {
  const secret = "w".repeat(48);
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: false, scope: "project", used: 10, limit: 10, resetsAt: RESETS } };
  const h = await setup({ allowance: { check: async () => verdict.now, month: async () => null }, websiteSecret: secret });
  await deploy(h, "1", [{ name: "gameHost", callers: "servers" }]);
  const stop = () => call(h.app, "POST", "/api/internal/functions/call", {
    key: secret, body: { projectId: "p1", scope: "production", function: "gameHost", args: {}, cleanup: true },
  });
  assert.equal((await stop()).body.code, "function_quota_exceeded");
  verdict.now = computeVerdict(10, 10);
  assert.equal((await stop()).body.code, "hosting_compute_exceeded");
  verdict.now = { allowed: true, compute: { used: 0, limit: 10, resetsAt: RESETS, suspended: true } };
  assert.equal((await stop()).body.code, "hosting_suspended");
  assert.equal(h.invoked.length, 0);
  verdict.now = computeVerdict(0, 1_000_000);
  assert.equal((await stop()).status, 200);
});

test("a standalone deployment holds each project's hosted compute to its monthly ceiling: 429 hosting_compute_exceeded until the month turns", async () => {
  const h = await setup({ standaloneMs: 3000 });
  await deploy(h, "1");
  h.state.runtime = async () => {
    h.clock.now = new Date(h.clock.now.getTime() + 2000);
    return { kind: "answer", body: Buffer.from('{"result":1}') };
  };
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  assert.equal((await server()).status, 200);
  assert.equal((await server()).status, 200, "2 s of 3 used: still under");
  const over = await server();
  assert.deepEqual([over.status, over.body.code, over.body.limit, over.body.resetsAt], [429, "hosting_compute_exceeded", 3, "2027-01-01T00:00:00.000Z"], over.text);
  assert.ok(Number(over.headers.get("retry-after")) >= 1);
  assert.match(over.body.error, /PURR_BACKEND_STANDALONE_HOSTED_HOURS/);
  assert.equal(h.invoked.length, 2, "never ran");
  h.clock.now = new Date("2027-01-01T00:00:01.000Z");
  assert.equal((await server()).status, 200, "a new month");
});

test("a standalone deployment charges a call given up on for its version's whole platform timeout", async () => {
  const h = await setup({ standaloneMs: 3000 });
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any" }], 2);
  h.state.runtime = async () => {
    throw new HostedRuntimeError("timeout", "maybe");
  };
  const server = () => call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} });
  assert.equal((await server()).body.code, "function_timeout");
  h.clock.now = new Date(h.clock.now.getTime() + 2000);
  assert.equal((await server()).body.code, "function_timeout");
  h.clock.now = new Date(h.clock.now.getTime() + 2000);
  assert.equal((await server()).body.code, "hosting_compute_exceeded", "4 s charged of 3");
});

test("a website that does not say the month's hosted compute (an older one) holds hosted calls to the per-process fallback, never to no ceiling", async () => {
  const allowance: FunctionAllowance = { check: async () => ({ allowed: true }), month: async () => null };
  const h = await setup({ allowance, unverifiedPerHour: 2 });
  await deploy(h, "1");
  for (let i = 0; i < 2; i++) assert.equal((await play(h)).status, 200, `call ${i}`);
  const held = await play(h);
  assert.deepEqual([held.status, held.body.code, held.body.limit], [503, "hosting_allowance_unavailable", 2], held.text);
  assert.equal(h.invoked.length, 2);
});

test("a ceiling kept from a month that has turned no longer refuses; the fallback holds until the website answers", async () => {
  const allowance: FunctionAllowance = {
    check: async () => ({ allowed: true, unverified: true, compute: { used: 10, limit: 10, resetsAt: "2026-12-01T00:00:00.000Z" } }),
    month: async () => null,
  };
  const h = await setup({ allowance, unverifiedPerHour: 1 });
  await deploy(h, "1");
  assert.equal((await play(h)).status, 200);
  assert.equal((await play(h)).body.code, "hosting_allowance_unavailable");
});

test("a scheduled run or a rule's delivery refused for the compute ceiling never counts toward their pause", async () => {
  const allowance: FunctionAllowance = { check: async () => computeVerdict(10, 10), month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null]);
  const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "hosting_compute_exceeded");

  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    assert.equal((await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } })).status, 202);
  }
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0], "not the rule's failure");
  assert.equal(h.invoked.length, 0, "nothing ran");
});

// A soft-deleted project (the 30 days before its purge): the website's allowance says so, and none of its code runs.
const DELETED: FunctionAllowanceVerdict = { allowed: false, deleted: true };

test("a deleted project's hosted code never runs: players, servers, schedules and rules are refused before it, and nothing pauses", async () => {
  const allowance: FunctionAllowance = { check: async () => DELETED, month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [403, "project_deleted"], res.text);
  assert.match(res.body.error, /^"claim" was not called: this project was deleted/);
  assert.match(res.body.error, /30 days/);
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })).body.code, "project_deleted", "servers too");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null], "restored within the 30 days, its schedules go on as they were");
  const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "project_deleted");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    assert.equal((await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } })).status, 202);
  }
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0]);
  assert.equal(h.invoked.length, 0, "nothing ran");
});

// A project whose backend service lapsed on the website: read-only, and its code writes, so none of it runs.
const LAPSED: FunctionAllowanceVerdict = { allowed: false, lapsed: true };

test("a lapsed backend service's hosted code never runs: schedules and rules are refused before it, and nothing pauses", async () => {
  const allowance: FunctionAllowance = { check: async () => LAPSED, month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null], "renewed, its schedules go on as they were");
  const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "backend_service_lapsed");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    assert.equal((await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } })).status, 202);
  }
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0]);
  assert.equal(h.invoked.length, 0, "nothing ran");
});

test("a hosted scope on a deployment without hosting answers hosting_unavailable, and nothing is called", async () => {
  const h = await setup({ runtime: false });
  await deploy(h, "1");
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_unavailable"]);
});

test("a hosted endpoint is never accepted from the Admin API: only a hosted deploy sets one", async () => {
  const h = await setup();
  const res = await call(h.app, "PUT", "/api/admin/functions", {
    key: ADMIN,
    body: { version: 1, endpoint: { kind: "hosted", functionName: hostedFunctionName(OWNER), version: "1", signingKeyId: h.keyId }, functions: [{ name: "claim" }] },
  });
  assert.deepEqual([res.status, res.body.code], [400, "invalid_functions"]);
  assert.ok(res.body.problems.some((p: any) => p.path === "/endpoint/kind"));
});

test("a stored hosted registry naming another scope's function does not read: nothing is called", async () => {
  const h = await setup();
  await deploy(h, "1");
  const record = (await h.settings.get(OWNER))!;
  const registry = JSON.parse(record.registry!);
  registry.endpoint.functionName = hostedFunctionName("project:p2:scope:production");
  await h.settings.put(OWNER, { ...record, registry: JSON.stringify(registry) }, { at: h.clock.now.toISOString(), expected: record.revision });
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [503, "function_settings_unreadable"]);
  assert.equal(h.invoked.length, 0);
});

test("the Admin API shows a hosted registry and keeps its versions when the admin key moves the scope back to a URL", async () => {
  const h = await setup();
  await deploy(h, "1");
  const shown = await call(h.app, "GET", "/api/admin/functions", { key: ADMIN });
  assert.equal(shown.body.registry.endpoint.kind, "hosted");
  assert.equal(shown.body.signingKeys[0].inUse, true);
});

// --- The hosted grant -------------------------------------------------------

/** Runs `during` inside a hosted call, with the call's grant, then answers; resolves with the grant for later use. */
function usingGrant(h: Awaited<ReturnType<typeof setup>>, during: (grant: string) => Promise<void>, end: () => Promise<HostedAnswer> = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') })) {
  let grant = "";
  h.state.runtime = async (invocation) => {
    grant = JSON.parse(JSON.parse(invocation.payload).body).grant;
    await during(grant);
    return end();
  };
  return () => grant;
}

const asGrant = (h: Awaited<ReturnType<typeof setup>>, grant: string, method: string, rest: string, body?: unknown) =>
  call(h.app, method, `/api/server/players/${encodeURIComponent(h.alice.playerId)}${rest}`, { key: grant, body });

test("a hosted call's grant says it is hosted, signed with the rest", async () => {
  const h = await setup();
  await deploy(h, "1");
  const grant = usingGrant(h, async () => {});
  assert.equal((await play(h)).status, 200);
  assert.equal(readGrant(grantKey(SEALING), grant(), h.clock.now.getTime())?.hosted, true);
});

test("a hosted grant works while its call is open and not once the call has answered", async () => {
  const h = await setup();
  await deploy(h, "1");
  let during = 0;
  const grant = usingGrant(h, async (g) => {
    during = (await asGrant(h, g, "GET", "/data")).status;
  });
  assert.equal((await play(h)).status, 200);
  assert.equal(during, 200, "the player's own data, during the call");
  // Kept in a static field or a task that outlives the call: refused at once, not when the grant expires.
  const after = await asGrant(h, grant(), "GET", "/data");
  assert.deepEqual([after.status, after.body.code], [401, "function_grant_invalid"]);
  assert.equal(h.calls.open.size, 0, "nothing is left open");
});

test("a hosted grant stops working when its call timed out or failed, too", async () => {
  for (const end of [
    async (): Promise<HostedAnswer> => {
      throw new HostedRuntimeError("timeout", "maybe");
    },
    async (): Promise<HostedAnswer> => ({ kind: "function_error" }),
  ]) {
    const h = await setup();
    await deploy(h, "1");
    const grant = usingGrant(h, async () => {}, end);
    assert.notEqual((await play(h)).status, 200);
    const after = await asGrant(h, grant(), "GET", "/data");
    assert.deepEqual([after.status, after.body.code], [401, "function_grant_invalid"]);
  }
});

test("when the open calls cannot be recorded, a hosted call is not made: ours, a 503", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.calls.state.failing = true;
  const res = await play(h);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_unavailable"]);
  assert.equal(h.invoked.length, 0, "the code never ran");
  // A server's call for nobody has no grant: it needs no open call.
  const nobody = await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1 } });
  assert.equal(nobody.status, 200, nobody.text);
});

test("when the open calls cannot be read, a hosted grant is refused, never taken as open", async () => {
  const h = await setup();
  await deploy(h, "1");
  let during: { status: number; code: string } | null = null;
  usingGrant(h, async (g) => {
    h.calls.state.failing = true;
    const res = await asGrant(h, g, "GET", "/data");
    during = { status: res.status, code: res.body.code };
    h.calls.state.failing = false;
  });
  await play(h);
  assert.deepEqual(during, { status: 503, code: "hosting_unavailable" });
});

/**
 * Every route a grant reaches on the player's behalf, and whether a hosted grant may. The list starts with
 * the player's own data, files, stats and inventory; everything else is refused until it is decided.
 */
const HOSTED_ROUTES: [method: string, rest: string, allowed: boolean][] = [
  ["GET", "/data", true],
  ["GET", "/data/coins", true],
  ["PUT", "/data/coins", true],
  ["DELETE", "/data/coins", true],
  ["GET", "/files", true],
  ["GET", "/stats", true],
  ["GET", "/inventory", true],
  ["GET", "/inventory/history", true],
  ["GET", "/purchases", false],
  ["POST", "/purchases/redeem", false],
  ["GET", "/entities", false],
  ["GET", "/entities/pet", false],
  ["GET", "/passes", false],
  ["POST", "/imports/legacy/abc", false],
  ["GET", "/friend-code", false],
  ["GET", "/friends", false],
  ["POST", "/friends/steam:1", false],
  ["GET", "/following", false],
  ["GET", "/blocked", false],
  ["PUT", "/ban", false],
  ["GET", "/export", false],
  ["DELETE", "", false],
  // Renaming the player who called: with players.rename "server", the studio's function decides what a rename takes.
  ["PATCH", "", true],
];

test("a hosted grant reaches only the routes on its list; every other one refuses it before anything is done", async () => {
  const h = await setup();
  await deploy(h, "1");
  const seen: [string, number, string | undefined][] = [];
  usingGrant(h, async (g) => {
    for (const [method, rest] of HOSTED_ROUTES) {
      const res = await asGrant(h, g, method, rest, method === "PUT" || method === "POST" ? { value: 1 } : undefined);
      seen.push([`${method} ${rest}`, res.status, res.body?.code]);
    }
  });
  assert.equal((await play(h)).status, 200);
  for (const [i, [method, rest, allowed]] of HOSTED_ROUTES.entries()) {
    const [name, status, code] = seen[i];
    if (allowed) {
      assert.ok(status !== 401 && status !== 403 && status < 500, `${name}: ${status} ${code}`);
    } else {
      assert.deepEqual([status, code], [403, "hosted_grant_not_accepted"], `${method} ${rest}`);
    }
  }
});

// --- Studios' secrets -----------------------------------------------------------------

const SECRET_VALUE = "tok-3f9a1c77e2b04d18a6c5";
const setSecret = (h: Awaited<ReturnType<typeof setup>>, name: string, value: unknown, extra: Record<string, unknown> = {}) =>
  call(h.app, "PUT", `/api/admin/functions/secrets/${name}`, { key: ADMIN, body: { value, ...extra } });

test("the admin key sets a secret; it is listed by name and date, and its value is never answered", async () => {
  const h = await setup();
  const set = await setSecret(h, "API_TOKEN", SECRET_VALUE);
  assert.equal(set.status, 200, set.text);
  assert.deepEqual(set.body, { name: "API_TOKEN", updatedAt: h.clock.now.toISOString() });
  const list = await call(h.app, "GET", "/api/admin/functions/secrets", { key: ADMIN });
  assert.deepEqual(list.body, { secrets: [{ name: "API_TOKEN", updatedAt: h.clock.now.toISOString() }], limit: 20 });
  const history = await call(h.app, "GET", "/api/admin/config-log", { key: ADMIN });
  assert.ok(history.body.records.some((r: any) => r.area === "functions" && r.key === "secrets/API_TOKEN" && r.action === "created"), history.text);
  for (const text of [set.text, list.text, history.text, (await call(h.app, "GET", "/api/admin/functions", { key: ADMIN })).text]) {
    assert.ok(!text.includes(SECRET_VALUE), text);
  }
});

test("a hosted call carries the scope's secrets in its signed body; a change takes effect on the next call", async () => {
  const h = await setup();
  await deploy(h, "1");
  await setSecret(h, "API_TOKEN", SECRET_VALUE);
  await setSecret(h, "OTHER", "two");
  const sent = () => JSON.parse(JSON.parse(h.invoked.at(-1)!.payload).body).secrets;
  assert.equal((await play(h)).status, 200);
  assert.deepEqual(sent(), { API_TOKEN: SECRET_VALUE, OTHER: "two" });
  await setSecret(h, "OTHER", "three");
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/secrets/API_TOKEN", { key: ADMIN })).body.deleted, true);
  await play(h);
  assert.deepEqual(sent(), { OTHER: "three" });
  const again = await call(h.app, "DELETE", "/api/admin/functions/secrets/API_TOKEN", { key: ADMIN });
  assert.deepEqual([again.status, again.body.code], [404, "not_found"]);
});

test("a secret's name, value and count are bounded, and its value is never echoed in a refusal", async () => {
  const h = await setup();
  const refused = async (name: string, value: unknown, status: number, code: string, extra?: Record<string, unknown>) => {
    const res = await setSecret(h, name, value, extra);
    assert.deepEqual([res.status, res.body.code], [status, code], `${name} ${String(value).slice(0, 20)}`);
    if (typeof value === "string" && value.length > 6) assert.ok(!res.text.includes(value), res.text);
  };
  await refused("1abc", "v", 400, "invalid_secret");
  await refused("a-b", "v", 400, "invalid_secret");
  await refused("A".repeat(65), "v", 400, "invalid_secret");
  await refused("OK", "", 400, "invalid_secret");
  await refused("OK", 42, 400, "invalid_secret");
  await refused("OK", "é".repeat(2049), 400, "invalid_secret");
  await refused("OK", "v", 400, "unknown_field", { note: 1 });
  for (let i = 0; i < 20; i++) assert.equal((await setSecret(h, `S${i}`, "v")).status, 200);
  await refused("ONE_MORE", "v", 409, "too_many_secrets");
  assert.equal((await setSecret(h, "S3", "replaced")).status, 200, "replacing one is not one more");
});

test("no key of the backend is kept as a secret: hosted code gets none", async () => {
  const h = await setup();
  const signing = (await call(h.app, "POST", "/api/admin/functions/signing-keys", { key: ADMIN })).body.secret as string;
  for (const value of ["sk_live_0123456789abcdef", "Bearer ak_live_0123456789abcdef", signing, `prefix ${signing}`]) {
    const res = await setSecret(h, "KEY", value);
    assert.deepEqual([res.status, res.body.code], [400, "secret_is_a_key"], value.slice(0, 12));
    assert.ok(!res.text.includes(value), res.text);
  }
});

test("sealed secrets copied into another scope's row do not open there", async () => {
  const h = await setup();
  await setSecret(h, "API_TOKEN", SECRET_VALUE);
  const mine = (await h.settings.get(OWNER))!;
  const other = "project:p1:scope:editor";
  // The other scope's own signing keys open there: only the copied secrets do not.
  await call(h.app, "POST", "/api/admin/functions/signing-keys", { key: ADMIN, headers: { "x-purr-scope": "editor" } });
  const theirs = (await h.settings.get(other))!;
  assert.equal((await call(h.app, "GET", "/api/admin/functions/secrets", { key: ADMIN, headers: { "x-purr-scope": "editor" } })).status, 200);
  await h.settings.put(other, { ...theirs, secrets: mine.secrets }, { at: h.clock.now.toISOString(), expected: theirs.revision });
  const res = await call(h.app, "GET", "/api/admin/functions/secrets", { key: ADMIN, headers: { "x-purr-scope": "editor" } });
  assert.deepEqual([res.status, res.body.code], [503, "function_settings_unreadable"]);
  assert.ok(!res.text.includes(SECRET_VALUE));
});

test("secrets are the admin key's alone: a GitHub deploy may not touch them", async () => {
  const h = await setup();
  for (const [method, path] of [["GET", "/api/admin/functions/secrets"], ["PUT", "/api/admin/functions/secrets/API_TOKEN"]] as const) {
    const res = await call(h.app, method, path, { key: "token", headers: { "x-purr-deploy": "github", "x-purr-project": "p1" }, body: method === "PUT" ? { value: "v" } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_allowed"], `${method} ${path}`);
  }
});

test("a hosted grant never lifts the rules every grant has: another player is refused", async () => {
  const h = await setup();
  await deploy(h, "1");
  const bob = await signIn(h.app, "bob");
  let other: { status: number; code: string } | null = null;
  usingGrant(h, async (g) => {
    const res = await call(h.app, "GET", `/api/server/players/${encodeURIComponent(bob.playerId)}/data`, { key: g });
    other = { status: res.status, code: res.body.code };
  });
  await play(h);
  assert.deepEqual(other, { status: 403, code: "function_grant_other_player" });
});

// --- What hosted code logged ---------------------------------------------------------

const replying = (body: unknown): Runtime => async () => ({ kind: "answer", body: Buffer.from(JSON.stringify(body)) });
const callIdOf = (invocation: HostedInvocation) => JSON.parse(JSON.parse(invocation.payload).body).callId as string;

test("what a hosted call logged is kept for the player it was for, with how it ended, and never answered to the caller", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = replying({ result: 1, logs: ["claimed day 1", "streak 3"] });
  const first = h.clock.now.toISOString();
  const res = await play(h);
  assert.deepEqual([res.status, res.body], [200, { result: 1 }], res.text);
  h.clock.now = new Date(h.clock.now.getTime() + 1000);
  h.state.runtime = replying({ error: "not_today", logs: ["too early"] });
  assert.equal((await play(h)).status, 422);
  const kept = await h.logs.list(OWNER, h.alice.playerId, 10);
  assert.deepEqual(
    kept.map((e) => [e.callId, e.function, e.at, e.outcome, e.lines]),
    [
      [callIdOf(h.invoked[1]), "claim", h.clock.now.toISOString(), "error", ["too early"]],
      [callIdOf(h.invoked[0]), "claim", first, "ok", ["claimed day 1", "streak 3"]],
    ]
  );
});

test("a hosted call that failed, timed out or answered nothing readable is kept with no lines", async () => {
  const h = await setup();
  await deploy(h, "1");
  const runs: [Runtime, string][] = [
    [async () => ({ kind: "function_error" }), "failed"],
    [async () => { throw new HostedRuntimeError("timeout", "maybe"); }, "timeout"],
    [async () => { throw new HostedRuntimeError("throttled", "no"); }, "failed"],
    [replying({ logs: ["neither a result nor an error"] }), "failed"],
  ];
  for (const [runtime] of runs) {
    h.state.runtime = runtime;
    await play(h);
    h.clock.now = new Date(h.clock.now.getTime() + 1000);
  }
  const kept = (await h.logs.list(OWNER, h.alice.playerId, 10)).reverse();
  assert.deepEqual(kept.map((e) => [e.outcome, e.lines]), runs.map(([, outcome]) => [outcome, []]));
});

test("a call's log is cut at 16 KB and 200 lines, says so, and keeps only lines", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = replying({ result: 1, logs: Array.from({ length: 300 }, (_, i) => `line ${i}`) });
  assert.equal((await play(h)).status, 200);
  h.clock.now = new Date(h.clock.now.getTime() + 1000);
  h.state.runtime = replying({ result: 1, logs: ["a", 7, { b: 1 }, "x".repeat(10_000), "y".repeat(10_000), "z"] });
  assert.equal((await play(h)).status, 200);
  const [big, many] = await h.logs.list(OWNER, h.alice.playerId, 10);
  assert.equal(many.lines.length, 201);
  assert.deepEqual([many.lines[199], many.lines[200]], ["line 199", LOG_CUT_LINE]);
  assert.deepEqual(big.lines, ["a", "x".repeat(10_000), LOG_CUT_LINE]);
});

test("a log near its bound never makes the answer too large for the call", async () => {
  const h = await setup();
  await deploy(h, "1", [{ name: "claim", timeoutMs: 1000, callers: "any", resultMaxBytes: 16 }]);
  // 16 KB of quotes: twice that once written as JSON, and the function's results are small.
  const lines = Array.from({ length: 16 }, () => '"'.repeat(1000));
  h.state.runtime = replying({ result: 1, logs: lines });
  assert.equal((await play(h)).status, 200);
  const sent = h.invoked[0].maxBytes;
  assert.ok(Buffer.byteLength(JSON.stringify({ result: 1, logs: lines })) <= sent, `answers up to ${sent} bytes are read`);
  assert.deepEqual((await h.logs.list(OWNER, h.alice.playerId, 1))[0].lines, lines);
});

test("a server's call for nobody is kept under the scope's server calls; one for a player under that player", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = replying({ result: 1, logs: ["nightly"] });
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1 } })).status, 200);
  h.state.runtime = replying({ result: 1, logs: ["for alice"] });
  assert.equal((await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1, playerId: h.alice.playerId } })).status, 200);
  assert.deepEqual((await h.logs.list(OWNER, SERVER_CALLS_SUBJECT, 10)).map((e) => e.lines), [["nightly"]]);
  assert.deepEqual((await h.logs.list(OWNER, h.alice.playerId, 10)).map((e) => e.lines), [["for alice"]]);
});

test("a studio's own endpoint's logs are never kept: its logs are on its own host", async () => {
  const h = await setup();
  const record = (await h.settings.get(OWNER))!;
  const registry = { version: 1, endpoint: { url: "https://functions.example.test/purr", signingKeyId: h.keyId }, functions: [{ name: "claim", callers: "any" }] };
  await h.settings.put(OWNER, { ...record, registry: JSON.stringify(registry) }, { at: h.clock.now.toISOString(), expected: record.revision });
  h.state.http = async () => ({ status: 200, headers: {}, body: Buffer.from('{"result":1,"logs":["from the studio"]}') });
  const res = await play(h);
  assert.deepEqual([res.status, res.body], [200, { result: 1 }], res.text);
  assert.deepEqual(await h.logs.list(OWNER, h.alice.playerId, 10), []);
});

test("deleting the account deletes what its calls logged; the export shows it", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = replying({ result: 1, logs: ["claimed"] });
  await play(h);
  const exported = await call(h.app, "GET", "/api/player/export", { session: h.alice.session });
  assert.equal(exported.status, 200, exported.text);
  assert.deepEqual(exported.body.functionLogs.map((e: { function: string; outcome: string; lines: string[] }) => [e.function, e.outcome, e.lines]), [["claim", "ok", ["claimed"]]]);
  assert.equal((await call(h.app, "DELETE", "/api/player", { session: h.alice.session })).status, 200);
  assert.deepEqual(await h.logs.list(OWNER, h.alice.playerId, 10), []);
});

test("a call that answers after its player's account was deleted leaves no log behind", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = async () => {
    const deleted = await call(h.app, "DELETE", "/api/player", { session: h.alice.session });
    assert.equal(deleted.status, 200, deleted.text);
    return { kind: "answer", body: Buffer.from('{"result":1,"logs":["written late"]}') };
  };
  await play(h);
  assert.deepEqual(await h.logs.list(OWNER, h.alice.playerId, 10), []);
});

test("a call's log kept once its player's deletion lapsed is never erased by a stalled step of that deletion", async () => {
  // A call's log is not written through `noted`, so `keepCallLog` closes a lapsed deletion
  // itself before it writes, as `noted` does; the stalled step then finds its deletion finished and removes nothing.
  let target = "";
  let stall: (() => Promise<void>) | null = null;
  const h = await setup({
    onDatabase: (logs) => ({
      ...logs,
      async deleteAll(owner, player, deletion) {
        // After the step's own lease check, before the store's work: a step that stalls here.
        if (player === target && stall) {
          const run = stall;
          stall = null;
          await run();
        }
        return logs.deleteAll(owner, player, deletion);
      },
    }),
  });
  await deploy(h, "1");
  target = h.alice.playerId;
  let answered = 0;
  stall = async () => {
    // Past the span every instance takes the deletion for over, and a server's call for the player runs again.
    h.clock.now = new Date(h.clock.now.getTime() + DELETION_SPAN_MS + 1000);
    h.state.runtime = replying({ result: 1, logs: ["after the lapse"] });
    answered = (await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1, playerId: target } })).status;
  };
  const deleted = await call(h.app, "DELETE", `/api/server/players/${encodeURIComponent(target)}`, { key: SECRET });
  assert.equal(answered, 200, "the call after the lapse ran");
  assert.deepEqual([deleted.status, deleted.body?.code], [503, "deletion_interrupted"]);
  assert.deepEqual((await h.logs.list(OWNER, target, 10)).map((e) => e.lines), [["after the lapse"]], "the stalled step erased nothing");
});

test("a call's log is not kept when the lapsed deletion before it cannot be closed, and the call still answers", async () => {
  let target = "";
  let finishing = true;
  let stall: (() => Promise<void>) | null = null;
  const h = await setup({
    privacy: (log) => ({
      ...log,
      finish: (...args) => (finishing ? log.finish(...args) : Promise.reject(new Error("database is down"))),
      closeLapsed: (...args) => (finishing ? log.closeLapsed(...args) : Promise.reject(new Error("database is down"))),
    }),
    onDatabase: (logs) => ({
      ...logs,
      async deleteAll(owner, player, deletion) {
        if (player === target && stall) {
          const run = stall;
          stall = null;
          await run();
        }
        return logs.deleteAll(owner, player, deletion);
      },
    }),
  });
  await deploy(h, "1");
  target = h.alice.playerId;
  let answered = 0;
  let kept = -1;
  stall = async () => {
    h.clock.now = new Date(h.clock.now.getTime() + DELETION_SPAN_MS + 1000);
    finishing = false;
    h.state.runtime = replying({ result: 1, logs: ["after the lapse"] });
    answered = (await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: 1, playerId: target } })).status;
    kept = (await h.logs.list(OWNER, target, 10)).length;
    finishing = true;
  };
  await call(h.app, "DELETE", `/api/server/players/${encodeURIComponent(target)}`, { key: SECRET });
  assert.equal(answered, 200, "a log never fails its call");
  assert.equal(kept, 0, "nothing was written that the stalled step could erase");
});

// --- Requests from the hosting network ----------------------------------------------

const fromProxy = (h: Awaited<ReturnType<typeof setup>>, grant: string, rest: string) =>
  call(h.app, "GET", `/api/server/players/${encodeURIComponent(h.alice.playerId)}${rest}`, { key: grant, address: PROXY_ADDRESS });

test("from the hosting network a hosted call's grant reaches its player, outside the network's budget", async () => {
  // Every hosted function reaches the backend from the proxy's few addresses: a per-address budget would let one
  // studio's function use up everyone's.
  // Enough for this test's own setup (a signing key, a sign-in) and the call: three requests from the test's address.
  const h = await setup({ limits: { networkPerMinute: 3 } });
  await deploy(h, "1");
  const statuses: number[] = [];
  usingGrant(h, async (grant) => {
    for (let i = 0; i < 6; i++) statuses.push((await fromProxy(h, grant, "/data")).status);
  });
  assert.equal((await play(h)).status, 200);
  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200]);
});

test("from the hosting network only server routes, and only with a hosted call's grant: hosted code never configures", async () => {
  const h = await setup();
  await deploy(h, "1");
  const refused: [string, number, string][] = [];
  usingGrant(h, async (grant) => {
    const asked: [string, string, Record<string, unknown>][] = [
      ["admin key, admin route", "/api/admin/functions", { key: ADMIN }],
      ["grant, admin route", "/api/admin/functions", { key: grant }],
      ["player route", "/api/player/data", { session: h.alice.session }],
      ["secret key, server route", `/api/server/players/${encodeURIComponent(h.alice.playerId)}/data`, { key: SECRET }],
      ["forged grant", `/api/server/players/${encodeURIComponent(h.alice.playerId)}/data`, { key: `${grant.slice(0, -4)}AAAA` }],
      ["support route", `/api/support/players/${encodeURIComponent(h.alice.playerId)}/data`, { key: grant }],
    ];
    for (const [what, path, options] of asked) {
      const res = await call(h.app, "GET", path, { ...options, address: PROXY_ADDRESS });
      refused.push([what, res.status, res.body?.code]);
    }
  });
  await play(h);
  assert.deepEqual(refused, [
    ["admin key, admin route", 403, "hosting_egress_refused"],
    ["grant, admin route", 403, "hosting_egress_refused"],
    ["player route", 403, "hosting_egress_refused"],
    ["secret key, server route", 403, "hosting_egress_refused"],
    ["forged grant", 401, "function_grant_invalid"],
    ["support route", 403, "hosting_egress_refused"],
  ]);
  assert.equal((await call(h.app, "GET", "/health", { address: PROXY_ADDRESS })).status, 200, "health answers");
  // The same admin request from anywhere else is as it always was.
  assert.equal((await call(h.app, "GET", "/api/admin/functions", { key: ADMIN })).status, 200);
});

test("refusals from the hosting network have a budget of their own, and a hosted grant still works past it", async () => {
  const h = await setup({ limits: { hostingEgressRefusedPerMinute: 3 } });
  await deploy(h, "1");
  const statuses: number[] = [];
  let after = 0;
  usingGrant(h, async (grant) => {
    for (let i = 0; i < 4; i++) statuses.push((await call(h.app, "GET", "/api/admin/functions", { key: ADMIN, address: PROXY_ADDRESS })).status);
    after = (await fromProxy(h, grant, "/data")).status;
  });
  await play(h);
  assert.deepEqual(statuses, [403, 403, 403, 429]);
  assert.equal(after, 200, "a function's own requests are held by its grant's budget, not by others' refusals");
});

test("a rule's delivery refused before the code ran is tried again on the schedule, and never counts toward the rule's pause", async () => {
  for (const reason of ["throttled", "not_ready"] as const) {
    // Room for every delivery of a round at once, so each try reaches the platform (a busy scope is the next test's).
    const h = await setup({ perScope: 50 });
    await deploy(h, "1");
    const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
    assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
    const ping = () => call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } });
    h.state.runtime = async () => {
      throw new HostedRuntimeError(reason, "no");
    };
    // Every delivery refused each time, more of them than pause a rule whose deliveries fail.
    for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) assert.equal((await ping()).status, 202);
    let rounds = 0;
    while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
    assert.equal(h.invoked.length, PAUSE_RULE_AFTER_FAILURES * 5, `${reason}: each delivery tried on the first go and four retries`);
    const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
    assert.deepEqual([rule.pausedAt, rule.failures], [null, 0], `${reason}: not the rule's failure`);
    // The rule still delivers once the platform takes calls again.
    h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
    await ping();
    assert.equal(await h.app.runDueEvents(), 1);
    const runs = (await call(h.app, "GET", "/api/admin/events/rules/every/runs", { key: ADMIN })).body.runs;
    assert.equal(runs[0].outcome, "ok", reason);
  }
});

test("a rule's deliveries past the scope's calls at once held on other instances wait for a later try, and never pause the rule", async () => {
  const h = await setup();
  await deploy(h, "1");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < 12; i++) await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } });
  // Five calls held open elsewhere: every delivery of this round is refused before it runs.
  for (let i = 0; i < 5; i++) await h.calls.store.admit(OWNER, `call_elsewhere${i}`, 3_600_000, 5);
  assert.equal(await h.app.runDueEvents(), 12);
  assert.equal(h.invoked.length, 0);
  for (let i = 0; i < 5; i++) await h.calls.store.release(OWNER, `call_elsewhere${i}`);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0]);
  h.clock.now = new Date(h.clock.now.getTime() + 61_000);
  // Tried again a minute later, as many at once as the scope runs; the rest wait for the next try.
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  assert.equal(h.invoked.length, 12, "every delivery made in the end");
});

/** A runtime that answers after a moment and counts how many of its calls ran at once, at most. */
function counted(h: Awaited<ReturnType<typeof setup>>) {
  const seen = { now: 0, most: 0 };
  h.state.runtime = async () => {
    seen.now++;
    seen.most = Math.max(seen.most, seen.now);
    await new Promise((resolve) => setTimeout(resolve, 10));
    seen.now--;
    return { kind: "answer", body: Buffer.from('{"result":1}') };
  };
  return seen;
}

test("a burst of a rule's deliveries for one scope goes out five at a time in one round: none refused function_busy or left for a minute", async () => {
  const h = await setup();
  await deploy(h, "1");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < 12; i++) await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } });
  const seen = counted(h);
  assert.equal(await h.app.runDueEvents(), 12);
  const runs = (await call(h.app, "GET", "/api/admin/events/rules/every/runs", { key: ADMIN })).body.runs;
  assert.deepEqual(runs.map((r: any) => r.outcome).filter((o: string) => o !== "ok"), [], "every delivery answered on its first try");
  assert.equal(h.invoked.length, 12, "all twelve in the round, none waiting a minute");
  assert.ok(seen.most <= 5, `never more than the scope's five at once (saw ${seen.most})`);
  assert.equal(await h.app.runDueEvents(), 0, "nothing left to retry");
});

test("a burst of one scope's due schedules goes out five at a time: none refused function_busy, so none loses its run", async () => {
  const h = await setup();
  await deploy(h, "1");
  const names = Array.from({ length: 12 }, (_, i) => `tick${i}`);
  const schedules = { version: 1, schedules: names.map((name) => ({ name, function: "claim", everyMinutes: 30 })) };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  const seen = counted(h);
  h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
  assert.equal(await h.app.runDueSchedules(), 12);
  assert.equal(h.invoked.length, 12);
  assert.ok(seen.most <= 5, `never more than the scope's five at once (saw ${seen.most})`);
  for (const name of names) {
    const runs = (await call(h.app, "GET", `/api/admin/functions/schedules/${name}/runs`, { key: ADMIN })).body.runs;
    assert.equal(runs[0].outcome, "ok", name);
  }
});

test("a delivery waits for the scope's place only so long: past it, refused function_busy and tried again as before", async () => {
  const h = await setup({ slotWaitMs: 30 });
  await deploy(h, "1");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  // Players' calls hold every place of the scope in this process (each player runs two at most).
  const [bob, carol] = [await signIn(h.app, "bob"), await signIn(h.app, "carol")];
  const releaseAll = held(h);
  const running = [play(h), play(h), playAs(h, bob), playAs(h, bob), playAs(h, carol)];
  await settle();
  assert.equal(h.invoked.length, 5);
  await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } });
  assert.equal(await h.app.runDueEvents(), 1);
  assert.equal(h.invoked.length, 5, "never ran");
  const runs = (await call(h.app, "GET", "/api/admin/events/rules/every/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "function_busy");
  releaseAll();
  for (const res of await Promise.all(running)) assert.equal(res.status, 200);
  h.clock.now = new Date(h.clock.now.getTime() + 61_000);
  assert.equal(await h.app.runDueEvents(), 1, "tried again a minute later");
  assert.equal(h.invoked.length, 6);
});

test("a player's call past the scope's five is still refused at once, never queued behind deliveries", async () => {
  const h = await setup();
  await deploy(h, "1");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < 8; i++) await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } });
  const releaseAll = held(h);
  const round = h.app.runDueEvents();
  await settle();
  assert.equal(h.invoked.length, 5, "five deliveries run, three wait in this process");
  const busy = await play(h);
  assert.deepEqual([busy.status, busy.body.code], [429, "function_busy"]);
  releaseAll();
  assert.equal(await round, 8);
  assert.equal(h.invoked.length, 8);
});

test("a scheduled run refused before the code ran never counts toward the schedule's pause", async () => {
  for (const reason of ["throttled", "not_ready", "stopped"] as const) {
    const h = await setup();
    await deploy(h, "1");
    const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
    assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
    h.state.runtime = async () => {
      throw new HostedRuntimeError(reason, "no");
    };
    for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
      h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
      assert.equal(await h.app.runDueSchedules(), 1, `${reason}: run ${i}`);
    }
    const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
    assert.deepEqual([listed.failures, listed.pausedAt], [0, null], reason);
    const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
    assert.notEqual(runs[0].outcome, "ok", "the run history still says why");
  }
});

// A function stopped by the kill switch used to be invoked still on every call, each one a
// Lambda 429 that kept the account-throttles alarm red.
test("after a stopped answer the scope's version is not invoked for 5 minutes: functions_paused at once", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = async () => {
    throw new HostedRuntimeError("stopped", "no");
  };
  assert.equal((await play(h)).body.code, "functions_paused");
  assert.equal(h.invoked.length, 1);
  for (const res of [await play(h), await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: {} })]) {
    assert.deepEqual([res.status, res.body.code], [503, "functions_paused"], res.text);
    assert.ok(Number(res.headers.get("retry-after")) >= 1);
  }
  assert.equal(h.invoked.length, 1, "not invoked while it is known stopped");
  h.clock.now = new Date(h.clock.now.getTime() + 5 * 60_000);
  assert.equal((await play(h)).body.code, "functions_paused");
  assert.equal(h.invoked.length, 2, "asked again after 5 minutes");
});

test("a deploy or any change of the scope's hosting clears the stopped skip at once", async () => {
  const h = await setup();
  await deploy(h, "1");
  h.state.runtime = async () => {
    throw new HostedRuntimeError("stopped", "no");
  };
  assert.equal((await play(h)).body.code, "functions_paused");
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  await deploy(h, "2");
  assert.equal((await play(h)).status, 200, "a new version is asked at once");
  h.state.runtime = async () => {
    throw new HostedRuntimeError("stopped", "no");
  };
  assert.equal((await play(h)).body.code, "functions_paused");
  // The row saved again (a rollback, hosting turned off and on): asked at once.
  const record = (await h.settings.get(OWNER))!;
  assert.ok(await h.settings.put(OWNER, { ...record }, { at: h.clock.now.toISOString(), expected: record.revision }));
  h.state.runtime = async () => ({ kind: "answer", body: Buffer.from('{"result":1}') });
  assert.equal((await play(h)).status, 200);
});

test("a log that cannot be kept never fails the call", async () => {
  const broken = createMemoryFunctionLogStore();
  broken.append = async () => {
    throw new Error("the log store is down");
  };
  const h = await setup({ logs: broken });
  await deploy(h, "1");
  h.state.runtime = replying({ result: 1, logs: ["lost"] });
  const res = await play(h);
  assert.deepEqual([res.status, res.body], [200, { result: 1 }], res.text);
});

// The lapse, a deletion and a suspension reach schedules and rules only through the website's
// allowance answer. A worker's run has no request that `resolve` checked, so with no answer from the website now
// (`unverified`) it is not run: never "not lapsed" by default. Not the run's failure, so nothing pauses; a player's
// call (checked by `resolve`) still runs on the per-process fallback.
test("with no answer from the website a schedule's and a rule's runs do not run, and nothing pauses; a player's call still runs", async () => {
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: true, unverified: true } };
  const allowance: FunctionAllowance = { check: async () => verdict.now, month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null], "not the schedule's failure");
  const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "function_allowance_unavailable");
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    assert.equal((await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } })).status, 202);
  }
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0], "not the rule's failure");
  assert.equal(h.invoked.length, 0, "no worker run ran unchecked");
  assert.equal((await play(h)).status, 200, "a player's call, checked by resolve, still runs");
  verdict.now = { allowed: true };
  h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
  const before = h.invoked.length;
  assert.equal(await h.app.runDueSchedules(), 1);
  assert.equal(h.invoked.length, before + 1, "answered again, the schedule runs");
});

// A project taken off the website's gate (`backendServes` false) keeps no
// queued run going: its schedules' and rules' runs are not run (`backend_not_enabled`), are not their failure (nothing
// pauses), and run again as they were once the project is served again. A player's call of it is refused the same way.
test("a project the backend no longer serves runs none of its schedules or rules, and nothing pauses", async () => {
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: true } };
  const allowance: FunctionAllowance = { check: async () => verdict.now, month: async () => null };
  const h = await setup({ allowance });
  await deploy(h, "1");
  const schedules = { version: 1, schedules: [{ name: "tick", function: "claim", everyMinutes: 30 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/schedules", { key: ADMIN, body: schedules })).status, 200);
  const rules = { version: 1, rules: [{ name: "every", event: "custom.ping", function: "claim", perPlayerPerMinute: 60 }] };
  assert.equal((await call(h.app, "PUT", "/api/admin/events/rules", { key: ADMIN, body: rules })).status, 200);
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    assert.equal((await call(h.app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: h.alice.playerId } })).status, 202);
  }
  verdict.now = { allowed: false, notServed: true };
  for (let i = 0; i < PAUSE_AFTER_FAILURES + 2; i++) {
    h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
    assert.equal(await h.app.runDueSchedules(), 1, `run ${i}`);
  }
  const listed = (await call(h.app, "GET", "/api/admin/functions/schedules", { key: ADMIN })).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null], "not the schedule's failure");
  const runs = (await call(h.app, "GET", "/api/admin/functions/schedules/tick/runs", { key: ADMIN })).body.runs;
  assert.equal(runs[0].outcome, "backend_not_enabled");
  let rounds = 0;
  while ((await h.app.runDueEvents()) > 0 && rounds++ < 20) h.clock.now = new Date(h.clock.now.getTime() + 3 * 3600_000);
  const rule = (await call(h.app, "GET", "/api/admin/events/rules", { key: ADMIN })).body.rules[0];
  assert.deepEqual([rule.pausedAt, rule.failures], [null, 0], "not the rule's failure");
  assert.equal(h.invoked.length, 0, "no run of a project off the gate");
  verdict.now = { allowed: true };
  h.clock.now = new Date(h.clock.now.getTime() + 30 * 60_000);
  assert.equal(await h.app.runDueSchedules(), 1);
  assert.equal(h.invoked.length, 1, "served again, the schedule runs");
});
