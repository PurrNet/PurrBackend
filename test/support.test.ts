import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryPrivacyLog,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
} from "../src/local/stores.ts";
import type { IdentityService, KeyType, PrivacyLog, Resolved } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// The dashboard's support view: the project's owner looking at one player's
// saved data to help them. It works only with a support grant (minted by the
// website for the owner, never a key a studio holds), only reads, and every
// look is in the privacy log.

const ALICE = "steam:76561198000000001";
const BOB = "steam:76561198000000002";
/** The website's binding of a grant to one player (`grantPlayer`, `backend-dashboard-grant.ts`): no id, a hash of it. */
const boundTo = (playerId: string) => createHash("sha256").update(`purrnet-grant-player-v1\n${playerId}`).digest("base64url");
// A support grant names the one player whose view it was minted for, or none for the leaderboard (`board_`).
const KEYS: Record<string, { projectId: string; keyType: KeyType; grantPlayer?: string | null }> = {
  support_a: { projectId: "game-a", keyType: "support", grantPlayer: boundTo(ALICE) },
  support_b: { projectId: "game-b", keyType: "support", grantPlayer: boundTo(ALICE) },
  board_a: { projectId: "game-a", keyType: "support", grantPlayer: null },
  board_b: { projectId: "game-b", keyType: "support", grantPlayer: null },
  sk_a: { projectId: "game-a", keyType: "secret" },
  ak_a: { projectId: "game-a", keyType: "admin" },
  pk_pub_a: { projectId: "game-a", keyType: "public" },
};
const SERVER = `/api/server/players/${encodeURIComponent(ALICE)}`;
const SUPPORT = `/api/support/players/${encodeURIComponent(ALICE)}`;
const ENT = "ent_AAAAAAAAAAAAAAAAAAAAAA";

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
    const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
    const player = sessionToken === "alice-session" && key.keyType === "public" ? { playerId: ALICE, displayName: "Alice", provider: "steam" } : null;
    return {
      project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" },
      keyType: key.keyType,
      player,
      grantPlayer: key.grantPlayer ?? null,
    };
  },
};

function setup(privacy?: PrivacyLog, now?: () => Date): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    // In the stores' database, as `AppDeps.privacy` asks: a deletion's steps check it there (`DeletionFence`).
    privacy: privacy ?? createSqlitePrivacyLog(db),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
    now,
  });
}

async function call(app: App, method: string, path: string, key: string, options: { body?: unknown; session?: string; scope?: string; raw?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.30" });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function seed(app: App) {
  await call(app, "PUT", `${SERVER}/data/loadout`, "sk_a", { body: { value: { hat: "wizard" } } });
  await call(app, "PUT", `${SERVER}/data/server.coins`, "sk_a", { body: { value: 120 } });
  await call(app, "PUT", `${SERVER}/data/private.ban`, "sk_a", { body: { value: { reason: "cheating" } } });
  await call(app, "PUT", `${SERVER}/files/slot1.sav`, "sk_a", { raw: "save bytes" });
}

test("a support grant reads all of a player's data, hidden names included, and their file list", async () => {
  const app = setup();
  await seed(app);
  const data = await call(app, "GET", `${SUPPORT}/data`, "support_a");
  assert.equal(data.status, 200);
  assert.deepEqual(data.body.entries.map((e: any) => e.key), ["loadout", "private.ban", "server.coins"]);
  assert.deepEqual((await call(app, "GET", `${SUPPORT}/data/private.ban`, "support_a")).body.value, { reason: "cheating" });
  const files = await call(app, "GET", `${SUPPORT}/files`, "support_a");
  assert.deepEqual(files.body.files.map((f: any) => [f.name, f.size]), [["slot1.sav", 10]]);
});

test("a support grant only reads: no write, no delete, no file bytes, no account deletion or export", async () => {
  const app = setup();
  await seed(app);
  for (const [method, path] of [
    ["PUT", `${SUPPORT}/data/server.coins`],
    ["DELETE", `${SUPPORT}/data/private.ban`],
    ["POST", `${SUPPORT}/data`],
    ["PUT", `${SUPPORT}/files/slot1.sav`],
    ["DELETE", `${SUPPORT}/files/slot1.sav`],
  ] as const) {
    const res = await call(app, method, path, "support_a", { body: { value: 0 } });
    assert.ok(res.status === 405 || res.status === 404, `${method} ${path}: ${res.status}`);
  }
  for (const path of [`${SUPPORT}/files/slot1.sav`, SUPPORT, `${SUPPORT}/export`, `${SUPPORT}/data/a/b`, `${SUPPORT}/stats`, `${SUPPORT}/inventory`, `${SUPPORT}/inventory/history`]) {
    assert.equal((await call(app, "GET", path, "support_a")).status, 404, path);
  }
  assert.equal((await call(app, "DELETE", SUPPORT, "support_a")).status, 404);
  // Nothing changed.
  assert.deepEqual((await call(app, "GET", `${SERVER}/data/server.coins`, "sk_a")).body.value, 120);
  assert.equal((await call(app, "GET", `${SERVER}/data/private.ban`, "sk_a")).status, 200);
});

test("a support grant is refused everywhere else: player, server, admin, publisher routes and sign-in", async () => {
  const app = setup();
  await seed(app);
  const refusals: [string, string, string][] = [
    ["GET", "/api/player/data", "public_key_required"],
    ["POST", "/api/player/data", "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/data`, "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/data/loadout`, "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/files`, "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/files/a`, "public_key_required"],
    ["GET", "/api/player", "public_key_required"],
    ["GET", "/api/publisher/data", "public_key_required"],
    ["GET", `${SERVER}/data`, "secret_key_required"],
    ["POST", `${SERVER}/data`, "secret_key_required"],
    ["DELETE", SERVER, "secret_key_required"],
    ["GET", `${SERVER}/export`, "secret_key_required"],
    ["GET", `${SERVER}/ban`, "secret_key_required"],
    ["PUT", `${SERVER}/ban`, "secret_key_required"],
    ["DELETE", `${SERVER}/ban`, "secret_key_required"],
    ["GET", "/api/server/publisher/data", "secret_key_required"],
    ["GET", "/api/server/purchases", "secret_key_required"],
    ["GET", `${SERVER}/purchases`, "secret_key_required"],
    ["GET", "/api/player/purchases", "public_key_required"],
    ["GET", "/api/admin/payments", "admin_key_required"],
    ["GET", "/api/admin/policy", "admin_key_required"],
    ["GET", "/api/admin/privacy-log", "admin_key_required"],
    ["GET", "/api/admin/config-log", "admin_key_required"],
    ["PUT", "/api/admin/publisher/data/news", "admin_key_required"],
    ["POST", "/api/lobby/auth", "public_key_required"],
    ["POST", "/api/player/ticket", "public_key_required"],
    ["POST", "/api/server/tickets/verify", "secret_key_required"],
    ["GET", "/api/player/stats", "public_key_required"],
    ["POST", "/api/player/stats", "public_key_required"],
    ["GET", "/api/leaderboards/highscore", "public_key_required"],
    ["GET", "/api/leaderboards/highscore/me", "public_key_required"],
    ["GET", `${SERVER}/stats`, "secret_key_required"],
    ["POST", `${SERVER}/stats`, "secret_key_required"],
    ["GET", "/api/server/leaderboards/highscore", "secret_key_required"],
    ["GET", "/api/admin/stats", "admin_key_required"],
    ["PUT", "/api/admin/stats", "admin_key_required"],
    ["DELETE", "/api/admin/stats", "admin_key_required"],
    ["POST", "/api/admin/policy/check", "admin_key_required"],
    ["POST", "/api/admin/stats/check", "admin_key_required"],
    ["GET", "/api/admin/scopes", "admin_key_required"],
    // Entities: the support grant gets nothing of them, not a list, not a lookup.
    ["GET", "/api/player/entities", "public_key_required"],
    ["GET", `${SERVER}/entities`, "secret_key_required"],
    ["GET", "/api/player/entities/characters", "public_key_required"],
    ["POST", "/api/player/entities/characters", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}`, "public_key_required"],
    ["PATCH", `/api/player/entities/characters/${ENT}`, "public_key_required"],
    ["DELETE", `/api/player/entities/characters/${ENT}`, "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/data`, "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/data/level`, "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/files`, "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/files/save`, "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/stats`, "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/entities/characters/${ENT}/data`, "public_key_required"],
    ["GET", `/api/players/${encodeURIComponent(ALICE)}/entities/characters/${ENT}/files/save`, "public_key_required"],
    ["GET", `/api/entities/${ENT}`, "public_key_required"],
    ["GET", `/api/server/entities/${ENT}`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters`, "secret_key_required"],
    ["POST", `${SERVER}/entities/characters`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}`, "secret_key_required"],
    ["DELETE", `${SERVER}/entities/characters/${ENT}`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/data`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/files`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/files/save`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/stats`, "secret_key_required"],
    ["GET", "/api/player/friends", "public_key_required"],
    ["PUT", "/api/player/friends/system-uuid:bob", "public_key_required"],
    ["PUT", "/api/player/blocked/system-uuid:bob", "public_key_required"],
    ["GET", `${SERVER}/friends`, "secret_key_required"],
    ["PUT", `${SERVER}/friends/system-uuid:bob`, "secret_key_required"],
    ["GET", `${SERVER}/blocked`, "secret_key_required"],
    ["PUT", "/api/player/following/system-uuid:bob", "public_key_required"],
    ["GET", "/api/player/followers", "public_key_required"],
    ["GET", "/api/leaderboards/highscore/friends", "public_key_required"],
    ["GET", `${SERVER}/followers`, "secret_key_required"],
    ["POST", "/api/player/friends/system-uuid:bob/accept", "public_key_required"],
    ["DELETE", "/api/player/friends/system-uuid:bob", "public_key_required"],
    ["GET", "/api/player/blocked", "public_key_required"],
    ["DELETE", "/api/player/blocked/system-uuid:bob", "public_key_required"],
    ["GET", "/api/player/following", "public_key_required"],
    ["DELETE", "/api/player/following/system-uuid:bob", "public_key_required"],
    ["DELETE", "/api/player/followers/system-uuid:bob", "public_key_required"],
    ["POST", `${SERVER}/friends/system-uuid:bob/accept`, "secret_key_required"],
    ["DELETE", `${SERVER}/friends/system-uuid:bob`, "secret_key_required"],
    ["PUT", `${SERVER}/blocked/system-uuid:bob`, "secret_key_required"],
    ["DELETE", `${SERVER}/blocked/system-uuid:bob`, "secret_key_required"],
    ["GET", `${SERVER}/following`, "secret_key_required"],
    ["PUT", `${SERVER}/following/system-uuid:bob`, "secret_key_required"],
    ["DELETE", `${SERVER}/following/system-uuid:bob`, "secret_key_required"],
    ["DELETE", `${SERVER}/followers/system-uuid:bob`, "secret_key_required"],
    // Inventory: the support grant reaches none of it in v1, not even the catalog.
    ["GET", "/api/catalog", "public_key_required"],
    ["GET", "/api/player/inventory", "public_key_required"],
    ["POST", "/api/player/inventory", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/inventory`, "public_key_required"],
    ["POST", `/api/player/entities/characters/${ENT}/inventory`, "public_key_required"],
    ["GET", `${SERVER}/inventory`, "secret_key_required"],
    ["POST", `${SERVER}/inventory`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/inventory`, "secret_key_required"],
    ["POST", `${SERVER}/entities/characters/${ENT}/inventory`, "secret_key_required"],
    ["GET", "/api/player/inventory/history", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/inventory/history`, "public_key_required"],
    ["GET", `${SERVER}/inventory/history`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/inventory/history`, "secret_key_required"],
    ["GET", "/api/admin/items", "admin_key_required"],
    ["PUT", "/api/admin/items", "admin_key_required"],
    ["DELETE", "/api/admin/items", "admin_key_required"],
    ["POST", "/api/admin/items/check", "admin_key_required"],
    ["GET", "/api/seasons", "public_key_required"],
    ["GET", "/api/player/passes", "public_key_required"],
    ["POST", "/api/player/passes/s1/claim", "public_key_required"],
    ["GET", `/api/player/entities/characters/${ENT}/passes`, "public_key_required"],
    ["POST", `/api/player/entities/characters/${ENT}/passes/s1/claim`, "public_key_required"],
    ["GET", `${SERVER}/passes`, "secret_key_required"],
    ["POST", `${SERVER}/passes/s1/claim`, "secret_key_required"],
    ["GET", `${SERVER}/entities/characters/${ENT}/passes`, "secret_key_required"],
    ["POST", `${SERVER}/entities/characters/${ENT}/passes/s1/claim`, "secret_key_required"],
    ["GET", "/api/player/trades", "public_key_required"],
    ["POST", "/api/player/trades", "public_key_required"],
    ["POST", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/accept", "public_key_required"],
    ["DELETE", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA", "public_key_required"],
    ["GET", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA", "secret_key_required"],
    ["POST", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/approve", "secret_key_required"],
    ["POST", "/api/server/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/reject", "secret_key_required"],
    ["GET", "/api/admin/seasons", "admin_key_required"],
    ["PUT", "/api/admin/seasons", "admin_key_required"],
    ["DELETE", "/api/admin/seasons", "admin_key_required"],
    ["POST", "/api/admin/seasons/check", "admin_key_required"],
  ];
  for (const [method, path, code] of refusals) {
    const res = await call(app, method, path, "support_a", {
      session: "alice-session",
      body: method === "GET" || method === "DELETE" ? undefined : { value: 1, provider: "system-uuid", credentials: { deviceId: "x" } },
    });
    assert.deepEqual([res.status, res.body.code], [403, code], `${method} ${path}`);
  }
});

test("only a support grant opens the support view: not the public, secret or admin key", async () => {
  const app = setup();
  await seed(app);
  for (const key of ["pk_pub_a", "sk_a", "ak_a"]) {
    const res = await call(app, "GET", `${SUPPORT}/data`, key, { session: "alice-session" });
    assert.deepEqual([res.status, res.body.code, res.body.entries], [403, "support_grant_required", undefined], key);
  }
});

// --- the leaderboard: what any signed-in player of the project already sees ---------------------------------

async function seedBoard(app: App) {
  // A server's write creates the stat, defaults and all.
  for (const [player, value] of [[ALICE, 500], ["steam:76561198000000002", 800]] as const) {
    const res = await call(app, "POST", `/api/server/players/${encodeURIComponent(player)}/stats`, "sk_a", { body: { updates: [{ name: "highscore", value }] } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
}

test("a support grant reads a leaderboard: the same page, parameters and shape as the server's and a player's", async () => {
  const app = setup();
  await seedBoard(app);
  // A player's read stores their leaderboard name; once it has, every reader sees the same page.
  await call(app, "GET", "/api/leaderboards/highscore", "pk_pub_a", { session: "alice-session" });
  for (const query of ["", "?limit=1", "?limit=1&offset=1", "?period=current"]) {
    const support = await call(app, "GET", `/api/support/leaderboards/highscore${query}`, "board_a");
    assert.equal(support.status, 200, query);
    assert.deepEqual(support.body, (await call(app, "GET", `/api/server/leaderboards/highscore${query}`, "sk_a")).body, query);
    assert.deepEqual(support.body, (await call(app, "GET", `/api/leaderboards/highscore${query}`, "pk_pub_a", { session: "alice-session" })).body, query);
  }
  assert.deepEqual((await call(app, "GET", "/api/support/leaderboards/highscore", "board_a")).body.entries.map((e: any) => e.value), [800, 500]);
  // The same refusals as the other leaderboard routes, by the same codes.
  for (const [query, code] of [["?limit=0", "invalid_limit"], ["?offset=-1", "invalid_offset"], ["?period=last", "invalid_period"], ["?radius=1", "unknown_parameter"]]) {
    assert.equal((await call(app, "GET", `/api/support/leaderboards/highscore${query}`, "board_a")).body.code, code, query);
  }
  assert.equal((await call(app, "GET", "/api/support/leaderboards/nope", "board_a")).body.code, "unknown_stat");
});

test("a support grant's leaderboard read records nothing per player and changes nothing", async () => {
  const app = setup();
  await seedBoard(app);
  await call(app, "GET", "/api/support/leaderboards/highscore", "board_a");
  const log = await call(app, "GET", "/api/admin/privacy-log", "ak_a");
  assert.deepEqual(log.body.records, []);
  for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
    const res = await call(app, method, "/api/support/leaderboards/highscore", "board_a", { body: { updates: [{ name: "highscore", value: 1 }] } });
    assert.deepEqual([res.status, res.body.code], [405, "method_not_allowed"], method);
  }
  for (const path of ["/api/support/leaderboards/highscore/me", "/api/support/leaderboards", `/api/support/players/${encodeURIComponent(ALICE)}/stats`]) {
    assert.equal((await call(app, "GET", path, "support_a")).status, 404, path);
  }
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/highscore", "sk_a")).body.entries.map((e: any) => e.value), [800, 500]);
});

test("only a support grant reads the support leaderboard: not the public, secret or admin key", async () => {
  const app = setup();
  await seedBoard(app);
  for (const key of ["pk_pub_a", "sk_a", "ak_a"]) {
    const res = await call(app, "GET", "/api/support/leaderboards/highscore", key, { session: "alice-session" });
    assert.deepEqual([res.status, res.body.code, res.body.entries], [403, "support_grant_required", undefined], key);
  }
});

test("a support grant's leaderboard is its own project and scope only", async () => {
  const app = setup();
  await seedBoard(app);
  assert.equal((await call(app, "GET", "/api/support/leaderboards/highscore", "board_b")).body.code, "unknown_stat");
  assert.equal((await call(app, "GET", "/api/support/leaderboards/highscore", "board_a", { scope: "editor" })).body.code, "unknown_stat");
});

test("a support grant's leaderboard reads spend the support budget", async () => {
  const app = setup();
  await seedBoard(app);
  let last = 0;
  for (let i = 0; i < 61; i++) last = (await call(app, "GET", "/api/support/leaderboards/highscore", "board_a")).status;
  assert.equal(last, 429);
  // The same budget as the support view's player reads.
  assert.equal((await call(app, "GET", `${SUPPORT}/data`, "support_a")).status, 429);
});

test("a support grant minted for one player opens no other player's view", async () => {
  const app = setup();
  await seed(app);
  await call(app, "PUT", `/api/server/players/${encodeURIComponent(BOB)}/data/loadout`, "sk_a", { body: { value: { hat: "crown" } } });
  const bob = `/api/support/players/${encodeURIComponent(BOB)}`;
  for (const path of [`${bob}/data`, `${bob}/data/loadout`, `${bob}/files`]) {
    const res = await call(app, "GET", path, "support_a");
    assert.deepEqual([res.status, res.body.code, res.body.entries, res.body.value], [403, "grant_other_player", undefined, undefined], path);
  }
  // A grant for the leaderboard names no player, so it opens no player's view either.
  const board = await call(app, "GET", `${SUPPORT}/data`, "board_a");
  assert.deepEqual([board.status, board.body.code], [403, "grant_other_player"]);
  // Nothing was looked at, so nothing is recorded.
  assert.deepEqual((await call(app, "GET", "/api/admin/privacy-log", "ak_a")).body.records, []);
});

test("a support grant minted for a player's view does not open the leaderboard; one minted for the leaderboard does", async () => {
  const app = setup();
  await seedBoard(app);
  const bound = await call(app, "GET", "/api/support/leaderboards/highscore", "support_a");
  assert.deepEqual([bound.status, bound.body.code], [403, "grant_other_player"]);
  assert.equal((await call(app, "GET", "/api/support/leaderboards/highscore", "board_a")).status, 200);
});

test("a support grant the identity service does not bind is refused on every support route", async () => {
  const unbound: IdentityService = {
    describe: () => "test",
    async resolve({ scope }): Promise<Resolved> {
      // No `grantPlayer` at all: never read as "no player" (the leaderboard) or as any player.
      return { project: { projectId: "game-a", scope, ownerId: `project:game-a:scope:${scope}`, publisherId: "acme" }, keyType: "support", player: null };
    },
  };
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: unbound,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createMemoryPrivacyLog(),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
  for (const path of [`${SUPPORT}/data`, "/api/support/leaderboards/highscore"]) {
    assert.deepEqual((await call(app, "GET", path, "anything")).body.code, "grant_other_player", path);
  }
});

test("a support grant sees only its own project and scope", async () => {
  const app = setup();
  await seed(app);
  assert.deepEqual((await call(app, "GET", `${SUPPORT}/data`, "support_b")).body.entries, []);
  assert.deepEqual((await call(app, "GET", `${SUPPORT}/data`, "support_a", { scope: "editor" })).body.entries, []);
  assert.equal((await call(app, "GET", "/api/support/players/not%20an%20id/data", "support_a")).status, 400);
});

test("every look is in the privacy log, once per player per hour, and the player sees it in their export", async () => {
  let clock = Date.UTC(2026, 10, 16, 12, 0);
  const app = setup(createMemoryPrivacyLog(), () => new Date(clock));
  await seed(app);
  await call(app, "GET", `${SUPPORT}/data`, "support_a");
  await call(app, "GET", `${SUPPORT}/files`, "support_a");
  clock += 61 * 60_000;
  await call(app, "GET", `${SUPPORT}/data/loadout`, "support_a");

  const log = await call(app, "GET", `/api/admin/privacy-log?playerId=${encodeURIComponent(ALICE)}`, "ak_a");
  assert.deepEqual(log.body.records.map((r: any) => [r.action, r.actor]), [["data_viewed", "support"], ["data_viewed", "support"]]);
  // No player id, no data, no key names in the log.
  assert.doesNotMatch(JSON.stringify(log.body), /76561198000000001|loadout|wizard/);

  const exported = await call(app, "GET", "/api/player/export", "pk_pub_a", { session: "alice-session" });
  assert.deepEqual(exported.body.requests.filter((r: any) => r.action === "data_viewed").length, 2);
});

test("deleting the player removes the records of looks at their data; the deletion record stays", async () => {
  const app = setup();
  await seed(app);
  await call(app, "GET", `${SUPPORT}/data`, "support_a");
  assert.equal((await call(app, "DELETE", SERVER, "sk_a")).status, 200);
  const log = await call(app, "GET", `/api/admin/privacy-log?playerId=${encodeURIComponent(ALICE)}`, "ak_a");
  assert.deepEqual(log.body.records.map((r: any) => r.action), ["account_deleted"]);
});

test("a look that cannot be recorded shows nothing", async () => {
  const memory = createMemoryPrivacyLog();
  const failing: PrivacyLog = { ...memory, append: async () => Promise.reject(new Error("disk full")) };
  const app = setup(failing);
  await seed(app);
  const res = await call(app, "GET", `${SUPPORT}/data`, "support_a");
  assert.deepEqual([res.status, res.body.code, res.body.entries], [503, "not_recorded", undefined]);
});

test("with website identity, 'support' is a support grant only by the exact word, and never carries a player", async () => {
  // A word the code does not know is an answer it cannot use (503), never a lesser key.
  for (const [keyType, expected] of [["support", "support"], ["Support", 503], ["support ", 503], [["support"], 503]] as const) {
    const website = createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () =>
        Response.json({
          projectId: "p",
          scope: "production",
          ownerId: "project:p:scope:production",
          keyType,
          player: { playerId: "steam:1", displayName: "A", provider: "steam" },
          grantPlayer: boundTo(ALICE),
        })) as typeof fetch,
    });
    const resolved = await website.resolve({ apiKey: "akd_" + "a".repeat(40), scope: "production", sessionToken: "t" });
    if (expected === 503) {
      assert.ok("status" in resolved && resolved.status === 503, JSON.stringify(keyType));
      continue;
    }
    assert.ok(!("error" in resolved));
    assert.equal(resolved.keyType, expected, JSON.stringify(keyType));
    if (expected === "support") assert.equal(resolved.player, null);
    if (expected === "support") assert.equal(resolved.grantPlayer, boundTo(ALICE));
  }
});

test("with website identity, a support or erasure answer without a well-formed player binding is unusable (503)", async () => {
  const answer = (keyType: string, binding: Record<string, unknown>) =>
    createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () => Response.json({ projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType, player: null, ...binding })) as typeof fetch,
    }).resolve({ apiKey: "aks_" + "a".repeat(40), scope: "production", sessionToken: null });
  for (const keyType of ["support", "erasure"]) {
    for (const binding of [{}, { grantPlayer: "" }, { grantPlayer: "x".repeat(42) + "=" }, { grantPlayer: 7 }, { grantPlayer: boundTo(ALICE).slice(1) }]) {
      const resolved = await answer(keyType, binding);
      assert.ok("status" in resolved && resolved.status === 503, `${keyType} ${JSON.stringify(binding)}`);
    }
    assert.equal(((await answer(keyType, { grantPlayer: boundTo(ALICE) })) as Resolved).grantPlayer, boundTo(ALICE));
  }
  // Only a support grant may name no player (the leaderboard view); an erasure grant always names one.
  assert.equal(((await answer("support", { grantPlayer: null })) as Resolved).grantPlayer, null);
  const erasure = await answer("erasure", { grantPlayer: null });
  assert.ok("status" in erasure && erasure.status === 503);
  // Any other key carries no binding, whatever the answer says.
  assert.equal(((await answer("admin", { grantPlayer: boundTo(ALICE) })) as Resolved).grantPlayer, undefined);
});
