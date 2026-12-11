import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { grantKey, mintGrant } from "../src/functions/grant.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteBanStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
} from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// Player bans (README, "Player bans"): a studio's game server bans a player id of its project and scope, for a time
// or for good. A banned player's own routes and the local sign-in answer 403 `player_banned`; a ticket of theirs
// is not valid. The ban is stored as a keyed hash of (owner, player id) and its end, nothing else, and outlives the
// account: deleting it and signing in again under the same id does not lift it.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_SECRET = "sk_other";
const SEALING = Buffer.alloc(32, 7);
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup() {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-11-24T12:00:00.000Z") };
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_SECRET, "p2"]]),
      now: () => clock.now,
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    bans: createSqliteBanStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => clock.now,
    functions: { key: SEALING },
  });
  return { app, db, clock };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string, options: { scope?: string } = {}) {
  const res = await call(app, "POST", "/api/lobby/auth", { ...options, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  const playerId = res.body.playerId as string;
  return { session: res.body.sessionToken as string, playerId, ban: `/api/server/players/${encodeURIComponent(playerId)}/ban` };
}

const LATER = "2026-11-25T12:00:00.000Z";

test("a game server bans a player for a time or for good, reads the ban and lifts it", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: false, expiresAt: null });

  const timed = await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  assert.deepEqual([timed.status, timed.body], [200, { banned: true, expiresAt: LATER }]);
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: true, expiresAt: LATER });

  // A time with an offset is the same moment, answered as UTC.
  const offset = await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: "2026-11-25T14:00:00+02:00" } });
  assert.deepEqual(offset.body, { banned: true, expiresAt: LATER });

  const forGood = await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: null } });
  assert.deepEqual([forGood.status, forGood.body], [200, { banned: true, expiresAt: null }]);
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: true, expiresAt: null });

  assert.deepEqual((await call(app, "DELETE", alice.ban, { key: SECRET })).body, { lifted: true });
  assert.deepEqual((await call(app, "DELETE", alice.ban, { key: SECRET })).body, { lifted: false });
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: false, expiresAt: null });
  // An id that never signed in can be banned too: a server may know a cheater's id before they play.
  assert.equal((await call(app, "PUT", "/api/server/players/steam:76561198000000000/ban", { key: SECRET, body: { expiresAt: null } })).status, 200);
});

test("a ban's body is checked: unknown fields, a missing or malformed time, and a time not in the future are refused", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const cases: [unknown, number, string][] = [
    [{ expiresAt: null, reason: "cheating" }, 400, "unknown_field"],
    [{}, 400, "invalid_ban_expiry"],
    [{ expiresAt: "tomorrow" }, 400, "invalid_ban_expiry"],
    [{ expiresAt: 1764000000000 }, 400, "invalid_ban_expiry"],
    [{ expiresAt: "2026-02-30T12:00:00.000Z" }, 400, "invalid_ban_expiry"],
    [{ expiresAt: "2026-11-24T12:00:00.000Z" }, 400, "invalid_ban_expiry"],
    [{ expiresAt: "2026-11-24T11:00:00.000Z" }, 400, "invalid_ban_expiry"],
    [{ expiresAt: `2026-11-25T12:00:00.${"0".repeat(200)}Z` }, 400, "invalid_ban_expiry"],
    [[], 400, "invalid_body"],
  ];
  for (const [body, status, code] of cases) {
    const res = await call(app, "PUT", alice.ban, { key: SECRET, body });
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(body));
  }
  const bad = await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: "tomorrow" } });
  assert.equal(bad.body.field, "expiresAt");
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: false, expiresAt: null }, "nothing was stored");
  // GET and DELETE take no body; other methods are not there.
  assert.equal((await call(app, "DELETE", alice.ban, { key: SECRET, body: { expiresAt: null } })).body.code, "unknown_field");
  assert.equal((await call(app, "POST", alice.ban, { key: SECRET, body: { expiresAt: null } })).status, 405);
});

test("a banned player is refused on every player route with player_banned, until the ban runs out", async () => {
  const { app, clock } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });

  const routes: [string, string][] = [
    ["GET", "/api/player"], ["PATCH", "/api/player"], ["GET", "/api/lobby/auth"], ["GET", "/api/lobby/auth/links"],
    ["GET", "/api/player/data"], ["PUT", "/api/player/data/loadout"], ["GET", "/api/player/files"], ["POST", "/api/player/ticket"],
    ["GET", "/api/player/stats"], ["GET", "/api/leaderboards/highscore"], ["GET", "/api/player/friends"],
    ["GET", "/api/player/inventory"], ["GET", "/api/player/trades"], ["GET", "/api/player/purchases"], ["GET", "/api/player/passes"],
    ["GET", "/api/player/entities"], ["GET", `/api/players/${bob.playerId}/data`], ["GET", "/api/project/data"],
    ["POST", "/api/functions/claimDailyReward"],
  ];
  for (const [method, path] of routes) {
    const res = await call(app, method, path, { session: alice.session, body: method === "GET" ? undefined : { value: 1 } });
    assert.deepEqual([res.status, res.body.code, res.body.expiresAt], [403, "player_banned", LATER], `${method} ${path}: ${res.text}`);
  }
  // Nobody else is.
  assert.equal((await call(app, "GET", "/api/player/data", { session: bob.session })).status, 200);
  // A server still reads and writes the banned player's data.
  assert.equal((await call(app, "PUT", `/api/server/players/${alice.playerId}/data/private.note`, { key: SECRET, body: { value: "x" } })).status, 200);

  // An ended ban is no ban.
  clock.now = new Date(LATER);
  assert.equal((await call(app, "GET", "/api/player/data", { session: alice.session })).status, 200);
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: false, expiresAt: null });
});

test("a permanently banned player is answered player_banned with expiresAt null", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: null } });
  const res = await call(app, "GET", "/api/player", { session: alice.session });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, "player_banned");
  assert.ok("expiresAt" in res.body);
  assert.equal(res.body.expiresAt, null);
});

test("a banned player still exports their data and deletes their account", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  const exported = await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.equal(exported.status, 200, exported.text);
  assert.deepEqual(exported.body.ban, { expiresAt: LATER }, "the ban is data about them");
  const deleted = await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.equal(deleted.status, 200, deleted.text);
});

test("an export holds the ban, or null when there is none", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "GET", "/api/player/export", { session: alice.session })).body.ban, null);
  assert.equal((await call(app, "GET", `/api/server/players/${alice.playerId}/export`, { key: SECRET })).body.ban, null);
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: null } });
  assert.deepEqual((await call(app, "GET", `/api/server/players/${alice.playerId}/export`, { key: SECRET })).body.ban, { expiresAt: null });
});

test("the local sign-in refuses a banned player with player_banned, and lets them in once it is lifted", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  const refused = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "alice" } } });
  assert.deepEqual([refused.status, refused.body.code, refused.body.expiresAt, refused.body.sessionToken], [403, "player_banned", LATER, undefined]);
  await call(app, "DELETE", alice.ban, { key: SECRET });
  assert.equal((await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "alice" } } })).status, 200);
});

test("a ticket of a banned player is not valid: the server is told player_banned", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const { ticket } = (await call(app, "POST", "/api/player/ticket", { session: alice.session })).body;
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  const res = await call(app, "POST", "/api/server/tickets/verify", { key: SECRET, body: { playerId: alice.playerId, ticket } });
  assert.deepEqual([res.status, res.body.code, res.body.expiresAt, res.body.valid], [403, "player_banned", LATER, undefined]);
  // The ticket was used up: lifting the ban does not make it valid again.
  await call(app, "DELETE", alice.ban, { key: SECRET });
  const again = await call(app, "POST", "/api/server/tickets/verify", { key: SECRET, body: { playerId: alice.playerId, ticket } });
  assert.equal(again.body.code, "ticket_rejected");
});

test("a ban survives deleting the account and binds the same id when it signs in again", async () => {
  for (const who of ["player", "server"] as const) {
    const { app } = setup();
    const alice = await signIn(app, "alice");
    await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: null } });
    const deleted =
      who === "player"
        ? await call(app, "DELETE", "/api/player", { session: alice.session })
        : await call(app, "DELETE", `/api/server/players/${alice.playerId}`, { key: SECRET });
    assert.equal(deleted.status, 200, deleted.text);
    assert.deepEqual([deleted.body.kept, deleted.body.retained], [1, { fraud_prevention: 1 }], `${who}: counted, named nowhere`);
    const log = await call(app, "GET", `/api/admin/privacy-log?playerId=${encodeURIComponent(alice.playerId)}`, { key: ADMIN });
    assert.deepEqual(log.body.records[0].retained, { fraud_prevention: 1 }, who);

    assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: true, expiresAt: null }, who);
    const back = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "alice" } } });
    assert.deepEqual([back.status, back.body.code], [403, "player_banned"], who);
  }
});

test("a deletion with no ban in force keeps nothing for it", async () => {
  const { app, clock } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  clock.now = new Date(LATER);
  const deleted = await call(app, "DELETE", `/api/server/players/${alice.playerId}`, { key: SECRET });
  assert.deepEqual([deleted.body.kept, deleted.body.retained], [0, {}]);
});

test("a ban row holds no player id", async () => {
  const { app, db } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  const rows = db.prepare("SELECT * FROM player_bans").all() as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  const stored = JSON.stringify(rows);
  for (const part of [alice.playerId, alice.playerId.split(":")[1], "alice", "system-uuid"]) assert.ok(!stored.includes(part), `${part} in ${stored}`);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["expires_at", "owner_id", "subject"]);
  assert.match(String(rows[0].subject), /^[0-9a-f]{64}$/);
});

test("a public key, an admin key, a support grant's kind of key or another project's secret key cannot ban", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  for (const method of ["GET", "PUT", "DELETE"]) {
    const body = method === "PUT" ? { expiresAt: null } : undefined;
    const asPlayer = await call(app, method, alice.ban, { session: alice.session, body });
    assert.deepEqual([asPlayer.status, asPlayer.body.code], [403, "secret_key_required"], `public ${method}`);
    const asAdmin = await call(app, method, alice.ban, { key: ADMIN, body });
    assert.deepEqual([asAdmin.status, asAdmin.body.code], [403, "secret_key_required"], `admin ${method}`);
  }
  assert.equal((await call(app, "GET", "/api/player", { session: alice.session })).status, 200, "she is not banned");
});

test("a call grant cannot ban, read or lift a ban, not even of the player who called", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: LATER } });
  const grant = mintGrant(grantKey(SEALING), {
    projectId: "p1",
    scope: "production",
    playerId: alice.playerId,
    generation: "",
    callId: "call_test",
    expiresAt: Date.parse("2026-11-24T12:00:10.000Z"),
  });
  for (const method of ["GET", "PUT", "DELETE"]) {
    const res = await call(app, method, alice.ban, { key: grant, body: method === "PUT" ? { expiresAt: null } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "function_grant_not_accepted"], method);
  }
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: true, expiresAt: LATER }, "unchanged");
});

test("another scope or another project neither sees, binds nor lifts a ban", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const editor = await signIn(app, "alice", { scope: "editor" });
  assert.equal(editor.playerId, alice.playerId);
  await call(app, "PUT", alice.ban, { key: SECRET, body: { expiresAt: null } });

  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET, scope: "editor" })).body, { banned: false, expiresAt: null });
  assert.deepEqual((await call(app, "DELETE", alice.ban, { key: SECRET, scope: "editor" })).body, { lifted: false });
  assert.equal((await call(app, "GET", "/api/player", { session: editor.session, scope: "editor" })).status, 200, "she plays in the editor scope");
  assert.deepEqual((await call(app, "GET", alice.ban, { key: OTHER_SECRET })).body, { banned: false, expiresAt: null });
  assert.deepEqual((await call(app, "DELETE", alice.ban, { key: OTHER_SECRET })).body, { lifted: false });

  // Bans there are theirs alone.
  await call(app, "PUT", alice.ban, { key: SECRET, scope: "editor", body: { expiresAt: LATER } });
  await call(app, "DELETE", alice.ban, { key: SECRET, scope: "editor" });
  assert.deepEqual((await call(app, "GET", alice.ban, { key: SECRET })).body, { banned: true, expiresAt: null }, "still banned in production");
});

test("ban routes spend the server's budget", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    bans: createSqliteBanStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, serverPerMinute: 2 },
  });
  const path = "/api/server/players/steam:1/ban";
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 200);
  assert.equal((await call(app, "GET", path, { key: SECRET })).status, 200);
  assert.equal((await call(app, "GET", path, { key: SECRET })).body.code, "rate_limited");
});
