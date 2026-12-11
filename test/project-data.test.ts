import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// Project data: values that belong to one game (one project and scope), not to a player and not to the studio's
// other games. PlayFab's title data and title internal data. A global XP boost, an event's end, a kill switch.
//
//   the game's players read it (except names under "private.")
//   the game's servers read all of it and write it: it is the game's shared state, changed while the game runs
//   the admin key reads and writes it too (the dashboard and the MCP), and those changes are in the history
//
// Two games here, A and B, each with its own keys.

const A = { pub: "pk_pub_a", secret: "sk_a", admin: "ak_a" };
const B = { pub: "pk_pub_b", secret: "sk_b", admin: "ak_b" };
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function setup(options: { limits?: typeof DEFAULT_LIMITS } = {}): App {
  const db = openDatabase(":memory:");
  const projects = new Map<string, string>();
  for (const [game, keys] of [["game-a", A], ["game-b", B]] as const) {
    for (const key of Object.values(keys)) projects.set(key, game);
  }
  return createApp({
    identity: createLocalIdentity({ db, projects }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: options.limits,
  });
}

async function call(
  app: App,
  method: string,
  path: string,
  options: { key: string; session?: string; scope?: string; body?: unknown; headers?: Record<string, string> }
) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.12" }
  );
  return { status: response.status, etag: response.headers.get("etag"), body: (await response.json().catch(() => null)) as any };
}

async function signIn(app: App, key: string, deviceId: string, scope?: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { key, scope, body: { provider: "system-uuid", credentials: { deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { key, scope, session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const serverPut = (app: App, key: string, name: string, value: unknown, extra: Record<string, unknown> = {}, scope?: string) =>
  call(app, "PUT", `/api/server/project/data/${name}`, { key, scope, body: { value, ...extra } });

test("what a game's server writes, its players read: the global XP boost", async () => {
  const app = setup();
  const written = await serverPut(app, A.secret, "xpBoost", { multiplier: 2, endsAt: "2026-12-01T00:00:00Z" });
  assert.deepEqual([written.status, written.body.key, written.body.version], [200, "xpBoost", 1]);
  assert.match(written.body.updatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(written.body.visibility, undefined, "project data has no per-value visibility: the name decides");

  const alice = await signIn(app, A.pub, "alice");
  const one = await call(app, "GET", "/api/project/data/xpBoost", alice);
  assert.deepEqual([one.status, one.body.value, one.body.version], [200, { multiplier: 2, endsAt: "2026-12-01T00:00:00Z" }, 1]);
  assert.deepEqual((await call(app, "GET", "/api/project/data", alice)).body.entries.map((e: any) => e.key), ["xpBoost"]);
  assert.equal((await call(app, "GET", "/api/server/project/data/xpBoost", { key: A.secret })).body.value.multiplier, 2);
  assert.equal((await call(app, "GET", "/api/admin/project/data/xpBoost", { key: A.admin })).body.value.multiplier, 2);
});

test("writes are version-checked: two servers changing the same value never lose one of the changes", async () => {
  const app = setup();
  assert.equal((await serverPut(app, A.secret, "xpBoost", { minutes: 30 }, { ifVersion: 0 })).body.version, 1);
  // ifVersion 0 means "only if it does not exist yet".
  const created = await serverPut(app, A.secret, "xpBoost", { minutes: 60 }, { ifVersion: 0 });
  assert.deepEqual([created.status, created.body.code, created.body.version], [409, "version_conflict", 1]);
  // Two servers read version 1 and both add time; the second must read again.
  assert.equal((await serverPut(app, A.secret, "xpBoost", { minutes: 45 }, { ifVersion: 1 })).body.version, 2);
  const stale = await serverPut(app, A.secret, "xpBoost", { minutes: 50 }, { ifVersion: 1 });
  assert.deepEqual([stale.status, stale.body.code, stale.body.version], [409, "version_conflict", 2]);
  assert.equal((await call(app, "GET", "/api/server/project/data/xpBoost", { key: A.secret })).body.value.minutes, 45);

  // A delete can be guarded the same way.
  const staleDelete = await call(app, "DELETE", "/api/server/project/data/xpBoost?ifVersion=1", { key: A.secret });
  assert.deepEqual([staleDelete.status, staleDelete.body.code, staleDelete.body.version], [409, "version_conflict", 2]);
  assert.deepEqual((await call(app, "DELETE", "/api/server/project/data/xpBoost?ifVersion=2", { key: A.secret })).body, { deleted: true });
  assert.deepEqual((await call(app, "DELETE", "/api/server/project/data/xpBoost", { key: A.secret })).body, { deleted: false });
});

test("a server changes several values as one change: all of them or none", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", 2);
  await serverPut(app, A.secret, "dropRate", 1);
  const change = (operations: unknown[]) => call(app, "POST", "/api/server/project/data", { key: A.secret, body: { operations } });

  const refused = await change([
    { op: "set", key: "xpBoost", value: 3, ifVersion: 1 },
    { op: "set", key: "dropRate", value: 2, ifVersion: 7 },
  ]);
  assert.deepEqual([refused.status, refused.body.code, refused.body.index, refused.body.key, refused.body.version], [409, "version_conflict", 1, "dropRate", 1]);
  assert.equal((await call(app, "GET", "/api/server/project/data/xpBoost", { key: A.secret })).body.value, 2, "nothing of a refused change lands");

  const done = await change([
    { op: "set", key: "xpBoost", value: 3, ifVersion: 1 },
    { op: "delete", key: "dropRate", ifVersion: 1 },
    { op: "set", key: "eventName", value: "Harvest", ifVersion: 0 },
  ]);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.results.map((r: any) => [r.op, r.key, r.version ?? r.deleted]), [["set", "xpBoost", 2], ["delete", "dropRate", true], ["set", "eventName", 1]]);
  assert.equal(done.body.results[0].visibility, undefined);

  // Project data has no visibility to set, so a change that names one is refused, not ignored.
  const withVisibility = await change([{ op: "set", key: "xpBoost", value: 4, visibility: "public" }]);
  assert.deepEqual([withVisibility.status, withVisibility.body.code], [400, "unknown_field"]);
  const single = await serverPut(app, A.secret, "xpBoost", 4, { visibility: "public" });
  assert.deepEqual([single.status, single.body.code], [400, "unknown_field"]);
});

test("names under private. are for the game's servers: to a player they do not exist", async () => {
  const app = setup();
  await serverPut(app, A.secret, "private.expMulti", 1.5);
  await serverPut(app, A.secret, "privateer", "a public value whose name merely looks alike");
  await serverPut(app, A.secret, "freeTeleportSpells", true);
  const alice = await signIn(app, A.pub, "alice");

  const hidden = await call(app, "GET", "/api/project/data/private.expMulti", alice);
  const absent = await call(app, "GET", "/api/project/data/private.nothing-here", alice);
  assert.deepEqual([hidden.status, hidden.body], [absent.status, absent.body], "hidden is answered exactly like absent");
  assert.equal(hidden.status, 404);
  assert.deepEqual((await call(app, "GET", "/api/project/data", alice)).body.entries.map((e: any) => e.key), ["freeTeleportSpells", "privateer"]);
  assert.deepEqual(
    (await call(app, "GET", "/api/server/project/data", { key: A.secret })).body.entries.map((e: any) => e.key),
    ["freeTeleportSpells", "private.expMulti", "privateer"]
  );
});

test("a player only reads: no write of project data on the player path", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", 2);
  const alice = await signIn(app, A.pub, "alice");
  for (const method of ["PUT", "DELETE", "POST", "PATCH"]) {
    const res = await call(app, method, "/api/project/data/xpBoost", { ...alice, body: method === "DELETE" ? undefined : { value: 100 } });
    assert.equal(res.status, 405, method);
  }
  const batch = await call(app, "POST", "/api/project/data", { ...alice, body: { operations: [{ op: "set", key: "xpBoost", value: 100 }] } });
  assert.equal(batch.status, 405);
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", alice)).body.value, 2);
});

test("each path takes exactly its own kind of key", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", 2);
  const alice = await signIn(app, A.pub, "alice");

  for (const options of [{ key: A.admin }, { key: A.pub }, alice]) {
    for (const [method, path] of [["GET", "/api/server/project/data"], ["GET", "/api/server/project/data/xpBoost"], ["PUT", "/api/server/project/data/xpBoost"], ["DELETE", "/api/server/project/data/xpBoost"], ["POST", "/api/server/project/data"]]) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" ? { value: 0 } : method === "POST" ? { operations: [{ op: "delete", key: "xpBoost" }] } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${method} ${path}`);
      assert.equal(res.body.value, undefined);
    }
  }
  for (const options of [{ key: A.secret }, { key: A.pub }, alice]) {
    for (const [method, path] of [["GET", "/api/admin/project/data"], ["GET", "/api/admin/project/data/xpBoost"], ["PUT", "/api/admin/project/data/xpBoost"], ["DELETE", "/api/admin/project/data/xpBoost"]]) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" ? { value: 0 } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], `${method} ${path}`);
      assert.equal(res.body.entries, undefined);
    }
  }
  assert.equal((await call(app, "GET", "/api/project/data", { key: A.secret, session: alice.session })).body.code, "public_key_required");
  assert.equal((await call(app, "GET", "/api/project/data", { key: A.admin, session: alice.session })).body.code, "public_key_required");
  assert.equal((await call(app, "GET", "/api/project/data", { key: A.pub })).status, 401, "a player route needs a signed-in player");
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", alice)).body.value, 2);
});

test("another game, and another scope of the same game, see none of it and change none of it", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", "game A live");
  await serverPut(app, A.secret, "xpBoost", "game A editor", {}, "editor");
  const bob = await signIn(app, B.pub, "bob");
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", bob)).status, 404);
  assert.deepEqual((await call(app, "GET", "/api/server/project/data", { key: B.secret })).body, { entries: [] });
  assert.deepEqual((await call(app, "DELETE", "/api/server/project/data/xpBoost", { key: B.secret })).body, { deleted: false });
  assert.equal((await serverPut(app, B.secret, "xpBoost", "game B")).body.version, 1, "B writing the same name makes B's own value");

  const live = await signIn(app, A.pub, "alice");
  const editor = await signIn(app, A.pub, "alice", "editor");
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", live)).body.value, "game A live");
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", editor)).body.value, "game A editor");
  // Not publisher data either: the two never mix.
  assert.equal((await call(app, "GET", "/api/server/publisher/data/xpBoost", { key: A.secret })).status, 404);
});

test("project data is not player data: no player id reaches it, and deleting a player leaves it alone", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", "for everyone");
  const alice = await signIn(app, A.pub, "alice");
  await call(app, "PUT", "/api/player/data/xpBoost", { ...alice, body: { value: "alice's own key of the same name" } });
  assert.equal((await call(app, "GET", "/api/project/data/xpBoost", alice)).body.value, "for everyone");
  assert.equal((await call(app, "GET", "/api/player/data/xpBoost", alice)).body.value, "alice's own key of the same name");

  // The row set is kept under a subject no player id can be: a server naming one is refused or reaches nothing.
  for (const id of [":project", "project:shared", "project", "%3Aproject"]) {
    const res = await call(app, "GET", `/api/server/players/${encodeURIComponent(id)}/data`, { key: A.secret });
    assert.notDeepEqual(res.body?.entries?.map((e: any) => e.value), ["for everyone"], id);
    assert.notEqual(res.status, 500, id);
  }
  const exported = await call(app, "GET", "/api/player/export", alice);
  assert.deepEqual(exported.body.data.map((e: any) => e.value), ["alice's own key of the same name"]);
  assert.equal((await call(app, "DELETE", "/api/player", alice)).body.account, true);
  assert.equal((await call(app, "GET", "/api/server/project/data/xpBoost", { key: A.secret })).body.value, "for everyone");
});

test("players read it with a conditional GET: a client that has it already gets a 304 and no body", async () => {
  const app = setup();
  await serverPut(app, A.secret, "xpBoost", 2);
  const alice = await signIn(app, A.pub, "alice");
  const first = await call(app, "GET", "/api/project/data", alice);
  assert.ok(first.etag);
  const again = await call(app, "GET", "/api/project/data", { ...alice, headers: { "if-none-match": first.etag! } });
  assert.equal(again.status, 304);
  await serverPut(app, A.secret, "xpBoost", 3);
  assert.equal((await call(app, "GET", "/api/project/data", { ...alice, headers: { "if-none-match": first.etag! } })).status, 200);
});

test("admin writes are in the configuration history; a server's are game state and are not", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/project/data/eventName", { key: A.admin, body: { value: "Harvest" } });
  await serverPut(app, A.secret, "xpBoost", 2);
  await call(app, "DELETE", "/api/admin/project/data/eventName", { key: A.admin });
  const history = await call(app, "GET", "/api/admin/config-log", { key: A.admin });
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.deepEqual(
    history.body.records.filter((r: any) => r.area === "project_data").map((r: any) => [r.action, r.key]),
    [["deleted", "eventName"], ["written", "eventName"]]
  );
});

test("bounds: names, value size, how many keys a game may hold, and the server's budget", async () => {
  const app = setup({ limits: { ...DEFAULT_LIMITS, maxProjectDataKeys: 3, maxDataValueBytes: 64, serverPerMinute: 100 } });
  for (const name of ["has space", "-leading", "a".repeat(65), "sl%2Fash"]) {
    assert.equal((await serverPut(app, A.secret, name, 1)).status, 400, name);
  }
  assert.equal((await call(app, "PUT", "/api/server/project/data/x", { key: A.secret, body: {} })).status, 400);
  assert.equal((await serverPut(app, A.secret, "x", 1, { ifVersion: -1 })).status, 400);
  assert.deepEqual((await serverPut(app, A.secret, "x", "y".repeat(200))).body.code, "value_too_large");
  for (const name of ["one", "two", "three"]) assert.equal((await serverPut(app, A.secret, name, 1)).status, 200);
  const full = await serverPut(app, A.secret, "four", 1);
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "key_limit", 3]);
  assert.equal((await call(app, "PUT", "/api/admin/project/data/four", { key: A.admin, body: { value: 1 } })).body.code, "key_limit");
  assert.equal((await serverPut(app, A.secret, "two", 2)).status, 200, "replacing an existing one is not refused");
  assert.equal((await serverPut(app, B.secret, "four", 1)).status, 200, "another game has its own allowance");

  const budgeted = setup({ limits: { ...DEFAULT_LIMITS, serverPerMinute: 2 } });
  assert.equal((await serverPut(budgeted, A.secret, "a", 1)).status, 200);
  assert.equal((await serverPut(budgeted, A.secret, "b", 1)).status, 200);
  assert.equal((await serverPut(budgeted, A.secret, "c", 1)).status, 429);
});
