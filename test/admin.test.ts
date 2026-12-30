import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import { DEFAULT_POLICY, type AccessPolicy } from "../src/policy.ts";
import type { ObjectStorage } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";

// The Admin API: a project's configuration, changed with a key of its own.
// Three keys, three jobs, and no key does another's:
//   public (pk_pub_)  ships in the game, speaks for the signed-in player only
//   secret (sk_)      a trusted game server, acts on any player's data
//   admin  (ak_)      the studio's tooling, changes configuration, touches no player

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const ENT = "ent_AAAAAAAAAAAAAAAAAAAAAA";
const TRADE = "trd_AAAAAAAAAAAAAAAAAAAAAA";
const ORDER = "ord_AAAAAAAAAAAAAAAAAAAAAA";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

const STRICT: AccessPolicy = {
  version: 1,
  data: { default: "read", rules: [] },
  files: { default: "none", rules: [] },
};
/** What a leaked game-server key would want: everything writable by players, nothing hidden. */
const WIDE_OPEN: AccessPolicy = {
  version: 1,
  data: { default: "write", rules: [] },
  files: { default: "write", rules: [] },
};

function setup(limits = DEFAULT_LIMITS): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], ["ak_other", "p2"], ["pk_pub_other", "p2"]]),
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits,
  });
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function signIn(app: App, deviceId: string, key = PUBLIC) {
  const res = await call(app, "POST", "/api/lobby/auth", { key, body: { provider: "system-uuid", credentials: { deviceId, displayName: "Mittens" } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string, server: `/api/server/players/${res.body.playerId}` };
}

test("the admin key reads, replaces and resets the access policy", async () => {
  const app = setup();
  const asAdmin = { key: ADMIN };
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", asAdmin)).body, { policy: DEFAULT_POLICY, isDefault: true });

  const put = await call(app, "PUT", "/api/admin/policy", { ...asAdmin, body: STRICT });
  assert.deepEqual([put.status, put.body], [200, { policy: STRICT, isDefault: false }]);
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", asAdmin)).body, { policy: STRICT, isDefault: false });

  // It is in force: a player can no longer write.
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: 1 } })).status, 403);

  assert.deepEqual((await call(app, "DELETE", "/api/admin/policy", asAdmin)).body, { policy: DEFAULT_POLICY, isDefault: true });
  assert.equal((await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: 1 } })).status, 200);
  assert.equal((await call(app, "POST", "/api/admin/policy", asAdmin)).status, 405);
});

test("the admin key checks a policy without storing it: valid ones come back as they would be stored", async () => {
  const app = setup();
  const ok = await call(app, "POST", "/api/admin/policy/check", { key: ADMIN, body: STRICT });
  assert.deepEqual([ok.status, ok.body], [200, { valid: true, policy: STRICT }]);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).body.isDefault, true, "a check stores nothing");
  assert.deepEqual((await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records, [], "a check is not a change");
});

test("a policy check names every problem, as a refused replacement would, and changes nothing", async () => {
  const app = setup();
  const bad = await call(app, "POST", "/api/admin/policy/check", { key: ADMIN, body: { version: 1, data: { default: "everything" }, extra: 1 } });
  assert.equal(bad.status, 200);
  assert.equal(bad.body.valid, false);
  assert.ok(bad.body.problems.length >= 2, JSON.stringify(bad.body));
  assert.ok(bad.body.problems.every((p: any) => typeof p.path === "string" && typeof p.message === "string"));
  assert.equal(bad.body.policy, undefined);
  const refused = await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { version: 1, data: { default: "everything" }, extra: 1 } });
  assert.deepEqual(bad.body.problems, refused.body.problems, "the check and the replacement judge the same way");
  // Not JSON at all is still the caller's error, as everywhere.
  const notObject = await call(app, "POST", "/api/admin/policy/check", { key: ADMIN, body: [1] });
  assert.equal(notObject.status, 400);
});

test("a stats check names the stats whose values the replacement would delete, using the stored definitions", async () => {
  const app = setup();
  const two = { version: 1, stats: [
    { name: "coins", aggregation: "sum", order: "desc" },
    { name: "kills", aggregation: "sum", order: "desc", reset: "weekly" },
  ] };
  assert.equal((await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body: two })).status, 200);
  const changed = await call(app, "POST", "/api/admin/stats/check", { key: ADMIN, body: { version: 1, stats: [
    { name: "coins", aggregation: "sum", order: "desc", reset: "never" },
    { name: "kills", aggregation: "sum", order: "desc", reset: "daily" },
  ] } });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.valid, true);
  assert.deepEqual(changed.body.valuesDeleted, ["kills"]);
  assert.equal(changed.body.definitions.stats.length, 2);
  assert.equal((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats[1].reset, "weekly", "a check stores nothing");

  const bad = await call(app, "POST", "/api/admin/stats/check", { key: ADMIN, body: { version: 1, stats: [{ name: "x", aggregation: "most" }] } });
  assert.deepEqual([bad.status, bad.body.valid], [200, false]);
  assert.ok(bad.body.problems.length > 0);
});

test("the admin key lists its project's scopes: production always, and every scope with a configuration history", async () => {
  const app = setup();
  assert.deepEqual((await call(app, "GET", "/api/admin/scopes", { key: ADMIN })).body, { scopes: ["production"], more: false });

  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, scope: "editor", body: STRICT });
  await call(app, "PUT", "/api/admin/stats", { key: ADMIN, scope: "qa", body: { version: 1, stats: [] } });
  await call(app, "DELETE", "/api/admin/policy", { key: ADMIN, scope: "Staging" });
  // A check changes nothing, so it makes no scope.
  await call(app, "POST", "/api/admin/policy/check", { key: ADMIN, scope: "drafts", body: STRICT });
  // Another project's scopes are its own.
  await call(app, "PUT", "/api/admin/policy", { key: "ak_other", scope: "secret-plans", body: STRICT });

  const listed = await call(app, "GET", "/api/admin/scopes", { key: ADMIN, scope: "whatever" });
  assert.deepEqual(listed.body, { scopes: ["editor", "production", "qa", "staging"], more: false });
  assert.deepEqual((await call(app, "GET", "/api/admin/scopes", { key: "ak_other" })).body.scopes, ["production", "secret-plans"]);
});

test("listing scopes takes the admin key only, and GET only", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    const res = await call(app, "GET", "/api/admin/scopes", options);
    assert.deepEqual([res.status, res.body.code, res.body.scopes], [403, "admin_key_required", undefined], who);
  }
  assert.equal((await call(app, "POST", "/api/admin/scopes", { key: ADMIN })).status, 405);
  assert.equal((await call(app, "GET", "/api/admin/scopes?limit=5", { key: ADMIN })).body.code, "unknown_parameter");
});

test("a check is a POST: anything else is 405", async () => {
  const app = setup();
  for (const path of ["/api/admin/policy/check", "/api/admin/stats/check", "/api/admin/items/check", "/api/admin/seasons/check"]) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      assert.equal((await call(app, method, path, { key: ADMIN })).status, 405, `${method} ${path}`);
    }
  }
});

test("a game server's key cannot change configuration: a leaked secret key does not open the policy", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: STRICT });

  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const [method, body] of [["GET", undefined], ["PUT", WIDE_OPEN], ["DELETE", undefined]] as const) {
      const res = await call(app, method, "/api/admin/policy", { ...options, body });
      assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], `${who} ${method}`);
      assert.equal(res.body.policy, undefined, `${who} ${method} must not be shown the policy`);
    }
  }
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).body.policy, STRICT);
  // Nor read or change the stat definitions.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await call(app, method, "/api/admin/stats", { ...options, body: method === "PUT" ? { version: 1, stats: [] } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.definitions], [403, "admin_key_required", undefined], `${who} ${method} stats`);
    }
  }
  // Nor read or change the item catalog.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await call(app, method, "/api/admin/items", { ...options, body: method === "PUT" ? { version: 1, items: [] } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.definitions], [403, "admin_key_required", undefined], `${who} ${method} items`);
    }
    const view = await call(app, "GET", "/api/admin/items/player-view", options);
    assert.deepEqual([view.status, view.body.code, view.body.leftOut], [403, "admin_key_required", undefined], `${who} items player view`);
  }
  // Nor read or change the season calendar.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await call(app, method, "/api/admin/seasons", { ...options, body: method === "PUT" ? { version: 1, seasons: [] } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.definitions], [403, "admin_key_required", undefined], `${who} ${method} seasons`);
    }
  }
  // Nor check a policy, stats or a catalog against the project's stored ones.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const [path, body] of [
      ["/api/admin/policy/check", WIDE_OPEN],
      ["/api/admin/stats/check", { version: 1, stats: [] }],
      ["/api/admin/items/check", { version: 1, items: [] }],
      ["/api/admin/seasons/check", { version: 1, seasons: [] }],
    ] as const) {
      const res = await call(app, "POST", path, { ...options, body });
      assert.deepEqual([res.status, res.body.code, res.body.valid], [403, "admin_key_required", undefined], `${who} ${path}`);
    }
  }
  // Nor read or change the payment settings, nor test them against a store.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const [method, path] of [
      ["GET", "/api/admin/payments"], ["GET", "/api/admin/payments/test"], ["PUT", "/api/admin/payments/test"],
      ["DELETE", "/api/admin/payments/test"], ["POST", "/api/admin/payments/test/test"],
    ] as const) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" ? { enabled: true } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.providers], [403, "admin_key_required", undefined], `${who} ${method} ${path}`);
    }
  }
  // Nor read or change the cloud code functions, nor make or remove their signing keys.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const [method, path] of [
      ["GET", "/api/admin/functions"], ["PUT", "/api/admin/functions"], ["DELETE", "/api/admin/functions"],
      ["POST", "/api/admin/functions/signing-keys"], ["DELETE", "/api/admin/functions/signing-keys/fk_AAAAAAAAAAAAAAAA"],
      ["GET", "/api/admin/functions/github"], ["PUT", "/api/admin/functions/github"], ["DELETE", "/api/admin/functions/github"],
      ["GET", "/api/admin/functions/usage"],
      ["GET", "/api/admin/functions/secrets"], ["PUT", "/api/admin/functions/secrets/API_TOKEN"], ["DELETE", "/api/admin/functions/secrets/API_TOKEN"],
      ["GET", "/api/admin/functions/hosting"], ["PUT", "/api/admin/functions/hosting"], ["DELETE", "/api/admin/functions/hosting"],
      ["GET", "/api/admin/functions/hosts"], ["PUT", "/api/admin/functions/hosts"],
      ["GET", "/api/admin/functions/schedules"], ["PUT", "/api/admin/functions/schedules"], ["DELETE", "/api/admin/functions/schedules"],
      ["POST", "/api/admin/functions/schedules/weekly/run"], ["GET", "/api/admin/functions/schedules/weekly/runs"],
      ["GET", "/api/admin/events/rules"], ["PUT", "/api/admin/events/rules"], ["DELETE", "/api/admin/events/rules"],
      ["POST", "/api/admin/events/rules/check"], ["POST", "/api/admin/events/rules/slayer/test"], ["GET", "/api/admin/events/rules/slayer/runs"],
      ["POST", "/api/admin/events/rules/slayer/resume"],
      ["GET", "/api/admin/events/analytics"], ["PUT", "/api/admin/events/analytics"], ["DELETE", "/api/admin/events/analytics"],
    ] as const) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" ? { version: 1, functions: [] } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.registry, res.body.secret], [403, "admin_key_required", undefined, undefined], `${who} ${method} ${path}`);
    }
  }
  // Nor read who changed the configuration.
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    const res = await call(app, "GET", "/api/admin/config-log", options);
    assert.deepEqual([res.status, res.body.code, res.body.records], [403, "admin_key_required", undefined], who);
  }

  // The route the policy used to live on, under the secret key, is gone.
  for (const key of [SECRET, ADMIN]) {
    assert.equal((await call(app, "GET", "/api/server/policy", { key })).status, 404);
    assert.equal((await call(app, "PUT", "/api/server/policy", { key, body: WIDE_OPEN })).status, 404);
  }
});

test("the admin key touches no player: it is refused on every server route and every player route", async () => {
  const app = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: "hers" } });
  await call(app, "PUT", `${alice.server}/data/private.ban`, { key: SECRET, body: { value: true } });

  const serverRoutes: [string, string][] = [
    ["GET", `${alice.server}/data`], ["GET", `${alice.server}/data/loadout`], ["PUT", `${alice.server}/data/loadout`],
    ["DELETE", `${alice.server}/data/loadout`], ["POST", `${alice.server}/data`], ["GET", `${alice.server}/files`], ["GET", `${alice.server}/files/a`],
    ["PUT", `${alice.server}/files/a`], ["GET", `${alice.server}/export`], ["DELETE", alice.server],
    ["GET", "/api/server/publisher/data"], ["GET", "/api/server/publisher/data/news"], ["GET", "/api/server/purchases"],
    ["GET", "/api/server/project/data"], ["GET", "/api/server/project/data/xpBoost"], ["PUT", "/api/server/project/data/xpBoost"],
    ["DELETE", "/api/server/project/data/xpBoost"], ["POST", "/api/server/project/data"],
    ["GET", "/api/server/imports/playfab/A1B2"], ["PUT", "/api/server/imports/playfab/A1B2"], ["DELETE", "/api/server/imports/playfab/A1B2"],
    ["POST", `${alice.server}/imports/playfab/A1B2`],
    ["POST", "/api/server/tickets/verify"], ["POST", "/api/server/functions/rewardMatch"], ["POST", "/api/server/events"],
    ["GET", `${alice.server}/stats`], ["POST", `${alice.server}/stats`], ["GET", "/api/server/leaderboards/highscore"],
    ["GET", `${alice.server}/entities`],
    ["GET", `${alice.server}/entities/characters`], ["POST", `${alice.server}/entities/characters`],
    ["GET", `${alice.server}/entities/characters/${ENT}`], ["PATCH", `${alice.server}/entities/characters/${ENT}`],
    ["DELETE", `${alice.server}/entities/characters/${ENT}`],
    ["GET", `${alice.server}/entities/characters/${ENT}/data`], ["GET", `${alice.server}/entities/characters/${ENT}/data/level`],
    ["PUT", `${alice.server}/entities/characters/${ENT}/data/level`], ["DELETE", `${alice.server}/entities/characters/${ENT}/data/level`],
    ["POST", `${alice.server}/entities/characters/${ENT}/data`],
    ["GET", `${alice.server}/entities/characters/${ENT}/files`], ["GET", `${alice.server}/entities/characters/${ENT}/files/a`],
    ["PUT", `${alice.server}/entities/characters/${ENT}/files/a`], ["DELETE", `${alice.server}/entities/characters/${ENT}/files/a`],
    ["GET", `${alice.server}/entities/characters/${ENT}/stats`], ["POST", `${alice.server}/entities/characters/${ENT}/stats`],
    ["GET", `/api/server/entities/${ENT}`], ["GET", `/api/server/entities/${alice.playerId}`],
    ["GET", `${alice.server}/friends`], ["PUT", `${alice.server}/friends/system-uuid:bob`],
    ["POST", `${alice.server}/friends/system-uuid:bob/accept`], ["DELETE", `${alice.server}/friends/system-uuid:bob`],
    ["GET", `${alice.server}/blocked`], ["PUT", `${alice.server}/blocked/system-uuid:bob`], ["DELETE", `${alice.server}/blocked/system-uuid:bob`],
    ["GET", `${alice.server}/following`], ["PUT", `${alice.server}/following/system-uuid:bob`], ["DELETE", `${alice.server}/following/system-uuid:bob`],
    ["GET", `${alice.server}/followers`], ["DELETE", `${alice.server}/followers/system-uuid:bob`],
    ["GET", `${alice.server}/friend-code`], ["POST", `${alice.server}/friend-code/reset`], ["GET", "/api/server/friend-codes/AAAAABBBBB"],
    ["PATCH", alice.server], ["GET", "/api/server/names?name=Ash"], ["DELETE", "/api/server/names?name=Ash"],
    ["GET", `${alice.server}/inventory`], ["POST", `${alice.server}/inventory`],
    ["GET", `${alice.server}/entities/characters/${ENT}/inventory`], ["POST", `${alice.server}/entities/characters/${ENT}/inventory`],
    ["GET", `${alice.server}/inventory/history`], ["GET", `${alice.server}/entities/characters/${ENT}/inventory/history`],
    ["GET", `${alice.server}/passes`], ["POST", `${alice.server}/passes/s1/claim`],
    ["GET", `${alice.server}/entities/characters/${ENT}/passes`], ["POST", `${alice.server}/entities/characters/${ENT}/passes/s1/claim`],
    ["GET", `/api/server/trades/${TRADE}`], ["POST", `/api/server/trades/${TRADE}/approve`], ["POST", `/api/server/trades/${TRADE}/reject`],
    ["GET", `${alice.server}/purchases`], ["POST", `${alice.server}/purchases/redeem`], ["POST", `${alice.server}/purchases/checkout`],
    ["GET", `${alice.server}/purchases/${ORDER}`], ["POST", `${alice.server}/purchases/${ORDER}/finish`], ["POST", `${alice.server}/purchases/${ORDER}/refund`],
    ["POST", `${alice.server}/purchases/${ORDER}/grant`],
    ["GET", `${alice.server}/ban`], ["PUT", `${alice.server}/ban`], ["DELETE", `${alice.server}/ban`],
  ];
  for (const [method, path] of serverRoutes) {
    const res = await call(app, method, path, { key: ADMIN, body: method === "PUT" ? { value: 1 } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${method} ${path}`);
  }

  // Not even with a real player's session attached: the key is wrong for the job, whoever comes with it.
  const playerRoutes: [string, string][] = [
    ["GET", "/api/player"], ["DELETE", "/api/player"], ["GET", "/api/player/export"], ["GET", "/api/player/data"],
    ["GET", "/api/player/data/loadout"], ["PUT", "/api/player/data/loadout"], ["POST", "/api/player/data"], ["GET", "/api/player/files"],
    ["GET", "/api/lobby/auth"], ["GET", "/api/lobby/auth/links"],
    ["GET", "/api/publisher/data"], ["GET", "/api/publisher/data/news"], ["POST", "/api/player/ticket"],
    ["GET", "/api/project/data"], ["GET", "/api/project/data/xpBoost"],
    ["GET", "/api/player/stats"], ["POST", "/api/player/stats"], ["GET", "/api/leaderboards/highscore"], ["GET", "/api/leaderboards/highscore/me"],
    ["GET", `/api/players/${alice.playerId}/data`], ["GET", `/api/players/${alice.playerId}/data/loadout`],
    ["GET", `/api/players/${alice.playerId}/files`], ["GET", `/api/players/${alice.playerId}/files/a`],
    ["GET", "/api/player/entities"],
    ["GET", "/api/player/entities/characters"], ["POST", "/api/player/entities/characters"],
    ["GET", `/api/player/entities/characters/${ENT}`], ["PATCH", `/api/player/entities/characters/${ENT}`],
    ["DELETE", `/api/player/entities/characters/${ENT}`],
    ["GET", `/api/player/entities/characters/${ENT}/data`], ["GET", `/api/player/entities/characters/${ENT}/data/level`],
    ["PUT", `/api/player/entities/characters/${ENT}/data/level`], ["DELETE", `/api/player/entities/characters/${ENT}/data/level`],
    ["POST", `/api/player/entities/characters/${ENT}/data`],
    ["GET", `/api/player/entities/characters/${ENT}/files`], ["GET", `/api/player/entities/characters/${ENT}/files/a`],
    ["PUT", `/api/player/entities/characters/${ENT}/files/a`], ["DELETE", `/api/player/entities/characters/${ENT}/files/a`],
    ["GET", `/api/player/entities/characters/${ENT}/stats`], ["POST", `/api/player/entities/characters/${ENT}/stats`],
    ["GET", `/api/players/${alice.playerId}/entities/characters/${ENT}/data`], ["GET", `/api/players/${alice.playerId}/entities/characters/${ENT}/data/level`],
    ["GET", `/api/players/${alice.playerId}/entities/characters/${ENT}/files`], ["GET", `/api/players/${alice.playerId}/entities/characters/${ENT}/files/a`],
    ["GET", `/api/entities/${ENT}`], ["GET", `/api/entities/${alice.playerId}`],
    ["GET", "/api/player/friends"], ["PUT", "/api/player/friends/system-uuid:bob"], ["POST", "/api/player/friends/system-uuid:bob/accept"],
    ["DELETE", "/api/player/friends/system-uuid:bob"], ["GET", "/api/player/blocked"], ["PUT", "/api/player/blocked/system-uuid:bob"],
    ["DELETE", "/api/player/blocked/system-uuid:bob"], ["GET", "/api/player/following"], ["PUT", "/api/player/following/system-uuid:bob"],
    ["DELETE", "/api/player/following/system-uuid:bob"], ["GET", "/api/player/followers"], ["DELETE", "/api/player/followers/system-uuid:bob"],
    ["GET", "/api/leaderboards/highscore/friends"],
    ["GET", "/api/player/friend-code"], ["POST", "/api/player/friend-code/reset"], ["GET", "/api/player/friend-codes/AAAAABBBBB"],
    ["GET", "/api/player/name-check?name=Ash"], ["GET", "/api/players/by-name/Ash"],
    ["GET", "/api/catalog"], ["GET", "/api/player/inventory"], ["POST", "/api/player/inventory"],
    ["GET", `/api/player/entities/characters/${ENT}/inventory`], ["POST", `/api/player/entities/characters/${ENT}/inventory`],
    ["GET", "/api/player/inventory/history"], ["GET", `/api/player/entities/characters/${ENT}/inventory/history`],
    ["GET", "/api/seasons"], ["GET", "/api/player/passes"], ["POST", "/api/player/passes/s1/claim"],
    ["GET", `/api/player/entities/characters/${ENT}/passes`], ["POST", `/api/player/entities/characters/${ENT}/passes/s1/claim`],
    ["GET", "/api/player/trades"], ["POST", "/api/player/trades"], ["POST", `/api/player/trades/${TRADE}/accept`], ["DELETE", `/api/player/trades/${TRADE}`],
    ["GET", "/api/payments/options?platform=web"], ["GET", "/api/player/purchases"], ["POST", "/api/player/purchases/redeem"],
    ["POST", "/api/player/purchases/checkout"], ["GET", `/api/player/purchases/${ORDER}`], ["POST", `/api/player/purchases/${ORDER}/finish`],
    ["POST", "/api/functions/claimDailyReward"],
  ];
  for (const [method, path] of playerRoutes) {
    const res = await call(app, method, path, { key: ADMIN, session: alice.session, body: method === "PUT" ? { value: 1 } : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], `${method} ${path}`);
  }
  // Nor read a leaderboard through the support view: that is the website's grant, never a key.
  for (const path of ["/api/support/leaderboards/highscore", "/api/support/purchases", `/api/support/players/${alice.playerId}/data`]) {
    const res = await call(app, "GET", path, { key: ADMIN });
    assert.deepEqual([res.status, res.body.code], [403, "support_grant_required"], path);
  }
  // Nor delete a player through the dashboard's erasure route: that too is the website's grant, never a key.
  for (const key of [ADMIN, SECRET]) {
    const res = await call(app, "DELETE", `/api/erasure/players/${alice.playerId}`, { key });
    assert.deepEqual([res.status, res.body.code], [403, "erasure_grant_required"], key);
  }
  // Nor deploy, roll back or read hosted functions' logs (players' data): a member's hosting grant, never a key.
  for (const key of [ADMIN, SECRET]) {
    for (const [method, path] of [
      ["POST", "/api/hosting/deploy"], ["POST", "/api/hosting/rollback"], ["GET", "/api/hosting/versions"], ["GET", "/api/hosting/logs"],
    ] as const) {
      const res = await call(app, method, path, { key, body: method === "POST" ? { files: [], replaces: null } : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.logs], [403, "hosting_grant_required", undefined], `${key} ${method} ${path}`);
    }
  }

  // Nor can it create players.
  const created = await call(app, "POST", "/api/lobby/auth", { key: ADMIN, body: { provider: "system-uuid", credentials: { deviceId: "made-by-admin" } } });
  assert.deepEqual([created.status, created.body.code], [403, "public_key_required"]);

  // Nothing happened to her.
  assert.equal((await call(app, "GET", "/api/player/data/loadout", { session: alice.session })).body.value, "hers");
  assert.equal((await call(app, "GET", `${alice.server}/data/private.ban`, { key: SECRET })).body.value, true);
});

test("an admin key configures its own project and scope, and no other", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: STRICT });
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN, scope: "editor" })).body.isDefault, true);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: "ak_other" })).body.isDefault, true);

  await call(app, "PUT", "/api/admin/policy", { key: "ak_other", body: WIDE_OPEN });
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).body.policy, STRICT);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: "ak_unknown" })).status, 401);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN, scope: "no such scope!" })).status, 400);
});

test("an invalid policy changes nothing, and says what is wrong", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: STRICT });
  const bad = await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...STRICT, data: { default: "everything", rules: [] } } });
  assert.deepEqual([bad.status, bad.body.code, bad.body.schema], [400, "invalid_policy", "/api/schema/policy"]);
  assert.deepEqual((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).body.policy, STRICT);
});

test("admin calls have a budget of their own per project, apart from the game server's", async () => {
  const app = setup({ ...DEFAULT_LIMITS, adminPerMinute: 3 });
  const alice = await signIn(app, "alice");
  for (let i = 0; i < 3; i++) assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).status, 200);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: ADMIN })).status, 429);
  // A runaway admin script does not stop the game's server, or another project's admin.
  assert.equal((await call(app, "GET", `${alice.server}/data`, { key: SECRET })).status, 200);
  assert.equal((await call(app, "GET", "/api/admin/policy", { key: "ak_other" })).status, 200);
  // And a key that is not an admin key does not spend the admin budget of the project.
  const fresh = setup({ ...DEFAULT_LIMITS, adminPerMinute: 3 });
  for (let i = 0; i < 5; i++) await call(fresh, "GET", "/api/admin/policy", { key: SECRET });
  assert.equal((await call(fresh, "GET", "/api/admin/policy", { key: ADMIN })).status, 200);
});

test("with website identity, only the exact word 'admin' is an admin key", async () => {
  // A word the code does not know is an answer it cannot use (503), never a lesser key.
  for (const [keyType, expected] of [["admin", 200], ["secret", 403], ["public", 403], ["ADMIN", 503], ["admin ", 503], [true, 503], [undefined, 403], [["admin"], 503]] as const) {
    const identity = createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () =>
        Response.json({ projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType, player: null })) as typeof fetch,
    });
    const db = openDatabase(":memory:");
    const app = createApp({
      identity,
      data: createSqlitePlayerDataStore(db),
      files: createSqlitePlayerFileIndex(db),
      policies: createSqlitePolicyStore(db),
      storage: noStorage,
      limiter: createMemoryRateLimiter(),
    });
    assert.equal((await call(app, "GET", "/api/admin/policy", { key: "ak_" + "a".repeat(64) })).status, expected, JSON.stringify(keyType));
    // An admin key the website vouches for is still no server key.
    if (keyType === "admin") {
      const res = await call(app, "GET", "/api/server/players/steam:1/data", { key: "ak_" + "a".repeat(64) });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"]);
    }
  }
});

test("the well-known local admin key is refused off this machine, like the other default keys", () => {
  const local = loadConfig({});
  assert.ok(local.identity.mode === "local" && local.identity.projects.has("ak_local"));
  assert.throws(
    () => loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `pk_pub_${"a".repeat(32)}=00000000-0000-4000-8000-000000000001,ak_local=00000000-0000-4000-8000-000000000001` }),
    // Named by its kind and length, never printed whole.
    /Refusing to listen .* "ak_\.\.\." \(8 characters\)/
  );
});
