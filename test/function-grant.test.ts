import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { grantKey, MAX_GRANT_TTL_MS, mintGrant, readGrant, type FunctionGrant } from "../src/functions/grant.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import { createWebsiteFunctionAllowance } from "../src/website/function-allowance.ts";
import type { FunctionAllowance, FunctionAllowanceVerdict, IdentityService, ObjectStorage, PlayerDataStore } from "../src/ports.ts";

// The call grant (`fg_`): what a studio's function acts with for the one player who called it. Accepted on
// /api/server/players/<that player>/... of its project and scope only, never sent to the identity service, never
// for deleting the account or taking its export.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_SECRET = "sk_other";
const SEALING = Buffer.alloc(32, 5);
const KEY = grantKey(SEALING);
const NOW = new Date("2026-12-01T12:00:00.000Z");
const ENT = "ent_AAAAAAAAAAAAAAAAAAAAAA";
const TRADE = "trd_AAAAAAAAAAAAAAAAAAAAAA";
const ORDER = "ord_AAAAAAAAAAAAAAAAAAAAAA";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup(options: { sealing?: Buffer | null; limits?: Partial<Limits>; allowance?: FunctionAllowance; data?: (db: ReturnType<typeof openDatabase>) => PlayerDataStore } = {}) {
  const db = openDatabase(":memory:");
  const local = createLocalIdentity({
    db,
    projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_SECRET, "p2"]]),
  });
  const sentToIdentity: string[] = [];
  const identity: IdentityService = {
    ...local,
    describe: () => local.describe(),
    resolve: (request) => {
      sentToIdentity.push(request.apiKey);
      return local.resolve(request);
    },
  };
  const app = createApp({
    identity,
    data: options.data ? options.data(db) : createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => NOW,
    ...(options.allowance ? { functionAllowance: options.allowance } : {}),
    functions: { key: options.sealing === undefined ? SEALING : options.sealing },
  });
  return { app, sentToIdentity };
}

async function call(app: App, method: string, path: string, options: { key: string; session?: string; scope?: string; body?: unknown }) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { key: PUBLIC, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

function grantFor(playerId: string, patch: Partial<FunctionGrant> = {}, key = KEY): string {
  return mintGrant(key, { projectId: "p1", scope: "production", playerId, generation: "", callId: "call_test", expiresAt: NOW.getTime() + 10_000, ...patch });
}

// ---- The token ----

test("a grant reads back as minted, and not at all once changed, expired, from another key or living too long", () => {
  const token = grantFor("system-uuid:alice");
  assert.deepEqual(readGrant(KEY, token, NOW.getTime()), {
    projectId: "p1", scope: "production", playerId: "system-uuid:alice", generation: "", callId: "call_test", expiresAt: NOW.getTime() + 10_000,
  });
  const unversioned = Buffer.from(JSON.stringify({ v: 1, p: "p1", s: "production", pl: "system-uuid:alice", c: "call_test", e: NOW.getTime() + 10_000 })).toString("base64url");
  assert.equal(readGrant(KEY, `fg_${unversioned}.${createHmac("sha256", KEY).update(unversioned).digest("base64url")}`, NOW.getTime()), null, "a grant without its account is never read as an id never deleted");
  assert.equal(readGrant(KEY, token, NOW.getTime() + 10_000), null, "expired at its expiry");
  assert.equal(readGrant(grantKey(Buffer.alloc(32, 6)), token, NOW.getTime()), null, "another sealing key");
  assert.equal(readGrant(SEALING, token, NOW.getTime()), null, "the sealing key itself is not the grant key");
  const [payload, tag] = token.slice(3).split(".");
  const other = Buffer.from(JSON.stringify({ v: 1, p: "p1", s: "production", pl: "system-uuid:bob", c: "call_test", e: NOW.getTime() + 10_000 })).toString("base64url");
  assert.equal(readGrant(KEY, `fg_${other}.${tag}`, NOW.getTime()), null, "another player under the same mac");
  assert.equal(readGrant(KEY, `fg_${payload}.${tag.slice(0, -1)}A`, NOW.getTime()), null);
  assert.equal(readGrant(KEY, `fg_${payload}.${tag}.x`, NOW.getTime()), null);
  assert.equal(readGrant(KEY, `sk_${payload}.${tag}`, NOW.getTime()), null);
  assert.equal(readGrant(KEY, grantFor("system-uuid:alice", { expiresAt: NOW.getTime() + MAX_GRANT_TTL_MS + 1 }), NOW.getTime()), null, "too long");
  assert.equal(readGrant(KEY, `fg_${"A".repeat(2000)}.${tag}`, NOW.getTime()), null);
});

// ---- Where it is accepted ----

test("a grant acts on its own player's server routes, as a server, and the writes are that player's", async () => {
  const { app, sentToIdentity } = setup();
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const server = `/api/server/players/${alice.playerId}`;
  const put = await call(app, "PUT", `${server}/data/private.reward`, { key: grant, body: { value: { day: 3 } } });
  assert.equal(put.status, 200, put.text);
  const read = await call(app, "GET", `${server}/data/private.reward`, { key: SECRET });
  assert.deepEqual(read.body.value, { day: 3 }, "a game server sees what the function wrote");
  for (const [method, path] of [
    ["GET", `${server}/data`], ["GET", `${server}/data/private.reward`], ["GET", `${server}/files`], ["GET", `${server}/stats`],
    ["GET", `${server}/inventory`], ["GET", `${server}/inventory/history`], ["GET", `${server}/entities`], ["GET", `${server}/friends`],
    ["GET", `${server}/friend-code`], ["GET", `${server}/passes`], ["GET", `${server}/purchases`],
  ] as const) {
    const res = await call(app, method, path, { key: grant });
    assert.ok(![401, 403].includes(res.status), `${method} ${path}: ${res.status} ${res.text}`);
  }
  assert.ok(sentToIdentity.every((key) => !key.startsWith("fg_")), "a grant never goes to the identity service");
});

test("a grant is for one player: another player's routes are refused, even in its own project", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await call(app, "PUT", `/api/server/players/${bob.playerId}/data/coins`, { key: SECRET, body: { value: 5 } });
  const grant = grantFor(alice.playerId);
  for (const [method, path] of [
    ["GET", `/api/server/players/${bob.playerId}/data/coins`], ["PUT", `/api/server/players/${bob.playerId}/data/coins`],
    ["GET", `/api/server/players/${bob.playerId}/inventory`], ["POST", `/api/server/players/${bob.playerId}/stats`],
    ["GET", "/api/server/players/not-an-id/data"],
  ] as const) {
    const res = await call(app, method, path, { key: grant, body: method === "PUT" ? { value: 999 } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "function_grant_other_player"], `${method} ${path}`);
  }
  assert.equal((await call(app, "GET", `/api/server/players/${bob.playerId}/data/coins`, { key: SECRET })).body.value, 5);
});

test("a grant reaches only its own project and scope", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const path = `/api/server/players/${alice.playerId}/data/coins`;
  // Minted for p2: it writes into p2's namespace, never p1's.
  const forOther = grantFor(alice.playerId, { projectId: "p2" });
  assert.equal((await call(app, "PUT", path, { key: forOther, body: { value: 1 } })).status, 200);
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 404, "p1 has nothing");
  assert.equal((await call(app, "GET", path, { key: OTHER_SECRET })).body.value, 1, "p2 has it");
  // A scope sent with it must be the grant's own.
  const grant = grantFor(alice.playerId);
  assert.deepEqual((await call(app, "GET", path, { key: grant, scope: "editor" })).body.code, "function_grant_invalid_scope");
  assert.equal((await call(app, "GET", path, { key: grant, scope: "production" })).status, 404, "its own scope is fine");
  const editor = grantFor(alice.playerId, { scope: "editor" });
  assert.equal((await call(app, "PUT", path, { key: editor, body: { value: 2 } })).status, 200);
  assert.equal((await call(app, "GET", path, { key: SECRET, scope: "editor" })).body.value, 2);
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 404, "production still has nothing");
});

test("an expired, forged or foreign grant is one answer, and without the sealing key none is valid", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const path = `/api/server/players/${alice.playerId}/data`;
  for (const [what, token] of [
    ["expired", grantFor(alice.playerId, { expiresAt: NOW.getTime() - 1 })],
    ["another key", grantFor(alice.playerId, {}, grantKey(Buffer.alloc(32, 8)))],
    ["garbage", "fg_garbage"],
    ["too long-lived", grantFor(alice.playerId, { expiresAt: NOW.getTime() + 60_000 })],
  ] as const) {
    const res = await call(app, "GET", path, { key: token });
    assert.deepEqual([res.status, res.body.code], [401, "function_grant_invalid"], what);
  }
  const { app: off } = setup({ sealing: null });
  const bob = await signIn(off, "bob");
  const res = await call(off, "GET", `/api/server/players/${bob.playerId}/data`, { key: grantFor(bob.playerId) });
  assert.deepEqual([res.status, res.body.code], [401, "function_grant_invalid"]);
});

test("a grant never deletes the player's account, takes their export, nor bans them, reads or lifts their ban", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const ban = `/api/server/players/${alice.playerId}/ban`;
  for (const [method, path] of [
    ["DELETE", `/api/server/players/${alice.playerId}`], ["GET", `/api/server/players/${alice.playerId}/export`],
    ["GET", ban], ["PUT", ban], ["DELETE", ban],
  ] as const) {
    const res = await call(app, method, path, { key: grant });
    assert.deepEqual([res.status, res.body.code], [403, "function_grant_not_accepted"], `${method} ${path}`);
  }
  assert.equal((await call(app, "GET", "/api/player", { key: PUBLIC, session: alice.session })).status, 200, "the account is still there");
});

test("a grant minted before the account was deleted writes nothing after it, so nothing reaches the id's next account", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId); // minted while the id was never deleted
  const deleted = await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session });
  assert.equal(deleted.status, 200, deleted.text);
  const put = await call(app, "PUT", `/api/server/players/${alice.playerId}/data/loot`, { key: grant, body: { value: 1 } });
  assert.deepEqual([put.status, put.body.code], [410, "account_deleted"], put.text);
  const again = await signIn(app, "alice");
  assert.equal(again.playerId, alice.playerId);
  const read = await call(app, "GET", `/api/server/players/${alice.playerId}/data/loot`, { key: SECRET });
  assert.equal(read.status, 404, "the next account under the id holds nothing the old grant wrote");
});

test("a grant minted for the account the id has now still writes", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session });
  await signIn(app, "alice");
  const log = await call(app, "GET", `/api/admin/privacy-log?playerId=${encodeURIComponent(alice.playerId)}`, { key: ADMIN });
  const generation = log.body.records.find((r: { action: string }) => r.action === "account_deleted").id as string;
  const put = await call(app, "PUT", `/api/server/players/${alice.playerId}/data/loot`, { key: grantFor(alice.playerId, { generation }), body: { value: 1 } });
  assert.equal(put.status, 200, put.text);
});

test("a grant never creates a stat definition: that stays with the secret key", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const res = await call(app, "POST", `/api/server/players/${alice.playerId}/stats`, {
    key: grantFor(alice.playerId), body: { updates: [{ name: "chosen_by_player", value: 1 }] },
  });
  assert.deepEqual([res.status, res.body.code], [404, "unknown_stat"], res.text);
  const defs = await call(app, "GET", "/api/admin/stats", { key: ADMIN });
  assert.ok(!JSON.stringify(defs.body).includes("chosen_by_player"), "no definition was created");
});

test("a grant is refused on every route that is not its player's server route, and never sent to the identity service", async () => {
  const { app, sentToIdentity } = setup();
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const before = sentToIdentity.length;
  const routes: [string, string][] = [
    // The player's own routes, even with their session.
    ["GET", "/api/player"], ["DELETE", "/api/player"], ["GET", "/api/player/export"], ["GET", "/api/player/data"], ["PUT", "/api/player/data/a"],
    ["GET", "/api/player/files"], ["GET", "/api/player/stats"], ["POST", "/api/player/stats"], ["GET", "/api/player/inventory"],
    ["POST", "/api/player/inventory"], ["GET", "/api/player/friends"], ["POST", "/api/player/ticket"], ["GET", "/api/catalog"],
    ["GET", "/api/player/purchases"], ["POST", "/api/player/purchases/checkout"], ["GET", "/api/player/trades"],
    ["GET", `/api/players/${alice.playerId}/data`], ["GET", "/api/leaderboards/highscore"], ["GET", "/api/publisher/data"],
    ["GET", "/api/payments/options?platform=web"], ["GET", `/api/entities/${ENT}`], ["GET", "/api/seasons"],
    ["POST", "/api/lobby/auth"], ["GET", "/api/lobby/auth/links"], ["POST", "/api/functions/claimDailyReward"],
    // Server routes that are not one player's.
    ["GET", "/api/server/leaderboards/highscore"], ["GET", "/api/server/publisher/data"], ["POST", "/api/server/tickets/verify"],
    ["GET", "/api/server/project/data"], ["PUT", "/api/server/project/data/xpBoost"], ["POST", "/api/server/project/data"],
    ["GET", "/api/project/data"], ["GET", "/api/admin/project/data"],
    ["GET", "/api/server/imports/playfab/A1B2"], ["PUT", "/api/server/imports/playfab/A1B2"],
    ["GET", `/api/server/entities/${ENT}`], ["GET", "/api/server/friend-codes/AAAAABBBBB"], ["GET", `/api/server/trades/${TRADE}`],
    ["GET", "/api/server/names?name=Ash"], ["DELETE", "/api/server/names?name=Ash"],
    ["POST", `/api/server/trades/${TRADE}/approve`], ["POST", "/api/server/functions/rewardMatch"], ["POST", "/api/server/events"],
    // Configuration, support and erasure.
    ["GET", "/api/admin/policy"], ["PUT", "/api/admin/policy"], ["GET", "/api/admin/functions"], ["POST", "/api/admin/functions/signing-keys"],
    ["GET", "/api/admin/functions/usage"], ["GET", "/api/admin/functions/schedules"], ["POST", "/api/admin/functions/schedules/weekly/run"],
    ["GET", "/api/admin/events/rules"], ["POST", "/api/admin/events/rules/slayer/test"], ["POST", "/api/admin/events/rules/slayer/resume"],
    ["GET", "/api/admin/events/analytics"],
    ["PUT", "/api/admin/events/analytics"],
    ["GET", "/api/admin/config-log"], ["GET", "/api/admin/payments"], ["GET", "/api/admin/items"], ["GET", "/api/admin/stats"],
    ["GET", `/api/support/players/${alice.playerId}/data`], ["GET", "/api/support/leaderboards/highscore"],
    ["GET", "/api/support/purchases"], ["GET", "/api/server/purchases"],
    ["DELETE", `/api/erasure/players/${alice.playerId}`],
  ];
  for (const [method, path] of routes) {
    const res = await call(app, method, path, { key: grant, session: alice.session, body: method === "GET" || method === "DELETE" ? undefined : {} });
    assert.deepEqual([res.status, res.body?.code], [403, "function_grant_not_accepted"], `${method} ${path}: ${res.text}`);
  }
  assert.equal(sentToIdentity.length, before, "none of them asked the identity service about the grant");
  // A purchase of that player through the server routes is theirs, and stays reachable.
  assert.ok(![401, 403].includes((await call(app, "GET", `/api/server/players/${alice.playerId}/purchases/${ORDER}`, { key: grant })).status));
});

test("functions have a budget of their own: they never use up the game servers'", async () => {
  const { app } = setup({ limits: { serverPerMinute: 3 } });
  const alice = await signIn(app, "alice");
  const path = `/api/server/players/${alice.playerId}/data`;
  for (let i = 0; i < 3; i++) assert.equal((await call(app, "GET", path, { key: grantFor(alice.playerId) })).status, 200);
  assert.deepEqual((await call(app, "GET", path, { key: grantFor(alice.playerId) })).body.code, "rate_limited");
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 200, "the game server's budget is untouched");
});

test("one player's function calls never use up the functions' budget of every other player", async () => {
  const { app } = setup({ limits: { functionGrantsPerPlayerPerMinute: 3 } });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const aliceData = `/api/server/players/${alice.playerId}/data`;
  for (let i = 0; i < 3; i++) assert.equal((await call(app, "GET", aliceData, { key: grantFor(alice.playerId) })).status, 200);
  assert.equal((await call(app, "GET", aliceData, { key: grantFor(alice.playerId) })).body.code, "rate_limited");
  assert.equal((await call(app, "GET", `/api/server/players/${bob.playerId}/data`, { key: grantFor(bob.playerId) })).status, 200, "bob's function still works");
});

test("a function's batch spends its extra operations from the functions' budget too, never the game servers'", async () => {
  const { app } = setup({ limits: { serverPerMinute: 3 } });
  const alice = await signIn(app, "alice");
  const path = `/api/server/players/${alice.playerId}/data`;
  const operations = [1, 2, 3].map((n) => ({ op: "set", key: `k${n}`, value: n }));
  assert.equal((await call(app, "POST", path, { key: grantFor(alice.playerId), body: { operations } })).status, 200);
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 200, "the game server's budget is untouched");
  assert.equal((await call(app, "GET", path, { key: grantFor(alice.playerId) })).body.code, "rate_limited", "the functions' budget is spent");
});

// A grant never meets `resolve`, so on its own it would miss a lapse that began after its call was checked (or a call
// already running when the project lapsed). The grant asks the website's allowance answer (kept 30 s) too:
// lapsed, it reads and writes nothing; deleted, it does nothing. A month past its fair-use limit is billing, not this.
test("a grant writes nothing while the project's backend service is lapsed, and nothing at all once the project is deleted", async () => {
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: true } };
  const { app } = setup({ allowance: { check: async () => verdict.now, month: async () => null } });
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const server = `/api/server/players/${alice.playerId}`;
  const put = (value: number) => call(app, "PUT", `${server}/data/coins`, { key: grant, body: { value } });
  assert.equal((await put(1)).status, 200);
  verdict.now = { allowed: true, unverified: true };
  const unanswered = await put(2);
  // No answer is no word on the gate, so the grant waits.
  assert.deepEqual([unanswered.status, unanswered.body.code], [503, "function_allowance_unavailable"], "no answer now: nothing is done");
  verdict.now = { allowed: true };
  assert.equal((await put(2)).status, 200);
  verdict.now = { allowed: false, scope: "project", used: 10, limit: 10, resetsAt: "2027-01-01T00:00:00.000Z" };
  assert.equal((await put(3)).status, 200, "a month past its limit stops new calls, not a running one's grant");
  verdict.now = { allowed: false, lapsed: true };
  const refused = await put(4);
  assert.deepEqual([refused.status, refused.body.code], [403, "backend_service_lapsed"], refused.text);
  const read = await call(app, "GET", `${server}/data/coins`, { key: grant });
  assert.deepEqual([read.status, read.body.value], [200, 3], "it still reads");
  const code = await call(app, "GET", `${server}/friend-code`, { key: grant });
  assert.deepEqual([code.status, code.body], [200, { code: null }], "and its reads write nothing by the way");
  verdict.now = { allowed: false, deleted: true };
  for (const res of [await put(5), await call(app, "GET", `${server}/data/coins`, { key: grant })]) {
    assert.deepEqual([res.status, res.body.code], [403, "project_deleted"], res.text);
  }
  verdict.now = { allowed: true };
  assert.equal((await put(6)).status, 200, "renewed, it writes again");
});

// Requests on a call grant used to skip the per-player gate (and the player's call
// itself is ungated), so one call fanning out writes held as many database connections as it sent. They wait in a lane
// of their own per player (`concurrentGrantRequestsPerPlayer`, 4), apart from the player's and the server's lanes.
test("a call's grant requests for one player run at most 4 at once, the rest wait their turn, and the player's own lane is apart", async () => {
  let opened!: () => void;
  const gate = new Promise<void>((resolve) => (opened = resolve));
  const state = { player: "", reached: 0 };
  const { app } = setup({
    data: (db) => {
      const inner = createSqlitePlayerDataStore(db);
      return {
        ...inner,
        async list(...args: Parameters<PlayerDataStore["list"]>) {
          if (args[1] === state.player) {
            state.reached++;
            await gate;
          }
          return inner.list(...args);
        },
      };
    },
  });
  const alice = await signIn(app, "alice");
  state.player = alice.playerId;
  const grant = grantFor(alice.playerId);
  const sent = Array.from({ length: 10 }, () => call(app, "GET", `/api/server/players/${alice.playerId}/data`, { key: grant }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(state.reached, 4, "at most four of the call's requests reach the store at once");
  // The player's own lane is not this one: their request is not held behind the call's.
  const own = await call(app, "GET", "/api/player", { key: PUBLIC, session: alice.session });
  assert.equal(own.status, 200, own.text);
  opened();
  for (const res of await Promise.all(sent)) assert.equal(res.status, 200, res.text);
  assert.equal(state.reached, 10);
});

// A grant acts only on the website's positive word that the backend serves the project.
// A fresh or evicted instance in a website outage gets the billing fallback (`unverified`), which says nothing of the
// gate: that is no word, so the grant waits (503 `function_allowance_unavailable`), as a schedule's run does. An answer
// without `backendServes` (a website of before it) is no word either, and never lifts a denial already known.
test("a grant acts only while the website says now that the backend serves the project: no answer, or one without the gate, is no word", async () => {
  const answers: (() => Response)[] = [];
  const allowance = createWebsiteFunctionAllowance({
    websiteUrl: "https://purrnet.test",
    sharedSecret: "s".repeat(40),
    fetch: (async () => {
      const next = answers.shift();
      if (!next) throw new TypeError("fetch failed");
      return next();
    }) as typeof fetch,
    warn: () => {},
    now: () => clock.now,
  });
  const clock = { now: 0 };
  const { app } = setup({ allowance });
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const server = `/api/server/players/${alice.playerId}`;
  const put = (value: number) => call(app, "PUT", `${server}/data/coins`, { key: grant, body: { value } });
  const month = { month: "2026-12", resetsAt: "2027-01-01T00:00:00.000Z", plan: "free", project: { used: 0, allowed: 10 }, account: null, allowed: true, refusedBy: null };

  // A fresh instance, the website down: no answer at all, so nothing is known of the gate.
  for (const res of [await put(1), await call(app, "GET", `${server}/data/coins`, { key: grant })]) {
    assert.deepEqual([res.status, res.body.code], [503, "function_allowance_unavailable"], res.text);
  }
  // An answer without `backendServes`: the month only.
  clock.now += 31_000;
  answers.push(() => Response.json(month));
  const monthOnly = await put(2);
  assert.deepEqual([monthOnly.status, monthOnly.body.code], [503, "function_allowance_unavailable"], monthOnly.text);
  // The website says it serves the project: the grant acts.
  clock.now += 31_000;
  answers.push(() => Response.json({ ...month, backendServes: true }));
  assert.equal((await put(3)).status, 200);
  // Taken off the gate, then an answer that leaves the field out: the denial stands.
  clock.now += 31_000;
  answers.push(() => Response.json({ ...month, backendServes: false }));
  assert.deepEqual((await put(4)).body.code, "backend_not_enabled");
  clock.now += 31_000;
  answers.push(() => Response.json(month));
  const still = await put(5);
  assert.deepEqual([still.status, still.body.code], [403, "backend_not_enabled"], "an answer without the field never lifts the denial");
  // And through an outage after it.
  clock.now += 31_000;
  assert.deepEqual((await put(6)).body.code, "backend_not_enabled");
  const read = await call(app, "GET", `${server}/data/coins`, { key: grant });
  assert.deepEqual([read.status, read.body.code], [403, "backend_not_enabled"]);
});

// A project whose month was refused while the website said it serves the
// project kept that refusal through a later outage without `unverified`, so its grants still acted although the website
// could have taken it off the gate meanwhile. The positive word on the gate is the website's now or nothing: in an
// outage the kept refusal is billing only, and the grant waits (503).
test("a grant waits through an outage that follows a refused month: the cached refusal is no word on the gate", async () => {
  const answers: (() => Response)[] = [];
  const clock = { now: 0 };
  const allowance = createWebsiteFunctionAllowance({
    websiteUrl: "https://purrnet.test",
    sharedSecret: "s".repeat(40),
    fetch: (async () => {
      const next = answers.shift();
      if (!next) throw new TypeError("fetch failed");
      return next();
    }) as typeof fetch,
    warn: () => {},
    now: () => clock.now,
  });
  const { app } = setup({ allowance });
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const server = `/api/server/players/${alice.playerId}`;
  const refused = {
    month: "2026-12",
    resetsAt: "2027-01-01T00:00:00.000Z",
    plan: "free",
    project: { used: 10, allowed: 10 },
    account: null,
    allowed: false,
    refusedBy: "project",
    backendServes: true,
  };
  answers.push(() => Response.json(refused));
  assert.equal((await call(app, "PUT", `${server}/data/coins`, { key: grant, body: { value: 1 } })).status, 200, "served, month used up: a running call's grant still acts");
  // The website goes down past the answer's 30 s.
  clock.now += 31_000;
  for (const res of [
    await call(app, "PUT", `${server}/data/coins`, { key: grant, body: { value: 2 } }),
    await call(app, "GET", `${server}/data/coins`, { key: grant }),
  ]) {
    assert.deepEqual([res.status, res.body.code], [503, "function_allowance_unavailable"], res.text);
  }
});

// A project taken off the website's gate (off the allowlist, never enabled,
// switched off: `backendServes` false) is refused by `resolve` for every key, so a grant of a call that was running
// when it was taken off does nothing either: 403 `backend_not_enabled`, reads included.
test("a grant does nothing once the project is no longer served by the backend", async () => {
  const verdict: { now: FunctionAllowanceVerdict } = { now: { allowed: true } };
  const { app } = setup({ allowance: { check: async () => verdict.now, month: async () => null } });
  const alice = await signIn(app, "alice");
  const grant = grantFor(alice.playerId);
  const server = `/api/server/players/${alice.playerId}`;
  const put = (value: number) => call(app, "PUT", `${server}/data/coins`, { key: grant, body: { value } });
  assert.equal((await put(1)).status, 200);
  verdict.now = { allowed: false, notServed: true };
  for (const res of [await put(2), await call(app, "GET", `${server}/data/coins`, { key: grant })]) {
    assert.deepEqual([res.status, res.body.code], [403, "backend_not_enabled"], res.text);
  }
  verdict.now = { allowed: true };
  const read = await call(app, "GET", `${server}/data/coins`, { key: grant });
  assert.deepEqual([read.status, read.body.value], [200, 1], "nothing was written while it was off");
});
