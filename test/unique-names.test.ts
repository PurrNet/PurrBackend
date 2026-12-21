import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteInventoryStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import { cleanName, nameKey } from "../src/names.ts";
import { DEFAULT_POLICY, validatePolicy } from "../src/policy.ts";
import type { IdentityService, KeyType, Resolved } from "../src/ports.ts";

// Unique names: an entity type may keep its names unique in a project scope (or share one pool with other types),
// renames free the old name, and a rename may cost an item from the player's own inventory.

const KEYS: Record<string, { projectId: string; keyType: KeyType }> = {
  pk_a: { projectId: "game-a", keyType: "public" },
  sk_a: { projectId: "game-a", keyType: "secret" },
  ak_a: { projectId: "game-a", keyType: "admin" },
  pk_b: { projectId: "game-b", keyType: "public" },
  ak_b: { projectId: "game-b", keyType: "admin" },
};
const ALICE = "steam:76561198000000001";
const BOB = "steam:76561198000000002";
const SESSIONS: Record<string, string> = { "alice-session": ALICE, "bob-session": BOB };
const OWNER = "project:game-a:scope:production";
const SERVER_ALICE = `/api/server/players/${encodeURIComponent(ALICE)}`;
const alice = { session: "alice-session" };
const bob = { session: "bob-session" };

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope, sessionToken }): Promise<Resolved> {
    const key = KEYS[apiKey] ?? { projectId: "none", keyType: "public" as const };
    const playerId = sessionToken ? SESSIONS[sessionToken] : undefined;
    const player = playerId && key.keyType === "public" ? { playerId, displayName: playerId === ALICE ? "Alice" : "Bob", provider: "steam" } : null;
    return { project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: "acme" }, keyType: key.keyType, player, grantPlayer: null };
  },
};

function setup() {
  const db = openDatabase(":memory:");
  let clock = Date.UTC(2026, 11, 21, 12, 0, 0);
  const stores = {
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    configLog: createSqliteConfigLog(db),
    stats: createSqliteStatsStore(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    privacy: createSqlitePrivacyLog(db),
  };
  const app = createApp({
    identity,
    ...stores,
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => new Date(clock),
  });
  return { app, ...stores, advance: (ms: number) => void (clock += ms) };
}
type Env = ReturnType<typeof setup>;

async function call(app: App, method: string, path: string, key: string, options: { session?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, body: (await response.json()) as any };
}

const HEROES = { name: "heroes", player: "write", maxPerPlayer: 4, uniqueNames: true };
const PETS = { name: "pets", player: "write", maxPerPlayer: 4 };
const CATALOG = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "rename-token", maxStack: 10 },
    { name: "hero.badge", entity: "heroes" },
    { name: "membership", duration: 3600 },
  ],
};

async function declare(env: Env, entities: unknown[], key = "ak_a") {
  const policy = { version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] }, entities };
  const res = await call(env.app, "PUT", "/api/admin/policy", key, { body: policy });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

async function catalog(env: Env, key = "ak_a") {
  const res = await call(env.app, "PUT", "/api/admin/items", key, { body: CATALOG });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

const make = (env: Env, type: string, name: string, who = alice) => call(env.app, "POST", `/api/player/entities/${type}`, "pk_a", { ...who, body: { name } });
const rename = (env: Env, type: string, id: string, name: string, who = alice) =>
  call(env.app, "PATCH", `/api/player/entities/${type}/${id}`, "pk_a", { ...who, body: { name } });

test("names are compared ignoring case, look-alike forms, invisible characters and spacing; each keeps its spelling", () => {
  for (const same of ["ASH", "ash", "Ａｓｈ", "A\u200bsh", "A\u00adsh", "\u202eAsh", "Ash\ufe0f"]) assert.equal(nameKey(cleanName(same) ?? ""), "ash", same);
  assert.equal(nameKey("Sir  Ash"), nameKey("sir ash"));
  assert.notEqual(nameKey("Ash"), nameKey("Asha"));
  assert.equal(cleanName("  Ａｓｈ\u200b  "), "Ａｓｈ", "the shown name keeps the player's spelling, without hidden characters");
});

test("with uniqueNames a name another player's entity of the type holds is refused with name_taken, whatever its spelling", async () => {
  const env = setup();
  await declare(env, [HEROES, PETS]);
  const ash = await make(env, "heroes", "Ash");
  assert.equal(ash.status, 200, JSON.stringify(ash.body));
  for (const spelling of ["ASH", "Ａｓｈ", "A\u200bsh", " ash "]) {
    const taken = await make(env, "heroes", spelling, bob);
    assert.deepEqual([taken.status, taken.body.code, taken.body.field, taken.body.pool], [409, "name_taken", "name", "type:heroes"], spelling);
    assert.match(taken.body.error, /taken/);
  }
  assert.deepEqual((await call(env.app, "GET", "/api/player/entities/heroes", "pk_a", bob)).body.entities, [], "nothing was created");
  // The same player's second hero too: a name is one entity's.
  assert.equal((await make(env, "heroes", "ash")).body.code, "name_taken");
  // Another type keeps no unique names, and has its own pool anyway; another project is another pool.
  assert.equal((await make(env, "pets", "Ash", bob)).status, 200);
  assert.equal((await make(env, "pets", "Ash", bob)).status, 200, "pets may repeat names");
  await declare(env, [HEROES], "ak_b");
  assert.equal((await call(env.app, "POST", "/api/player/entities/heroes", "pk_b", { ...bob, body: { name: "Ash" } })).status, 200);
  // A name of nothing but invisible characters is no name.
  assert.equal((await make(env, "heroes", "\u200b\u00ad", bob)).body.code, "invalid_entity_name");
});

test("a name group is one pool shared by its types", async () => {
  const env = setup();
  await declare(env, [{ ...HEROES, nameGroup: "living" }, { ...PETS, uniqueNames: true, nameGroup: "living" }]);
  assert.equal((await make(env, "heroes", "Rex")).status, 200);
  const taken = await make(env, "pets", "rex", bob);
  assert.deepEqual([taken.status, taken.body.code, taken.body.pool], [409, "name_taken", "group:living"]);
});

test("a rename frees the old name at once, a change of case keeps it, and deleting the entity or the account frees it", async () => {
  const env = setup();
  await declare(env, [HEROES]);
  const id = (await make(env, "heroes", "Ash")).body.id as string;
  assert.equal((await rename(env, "heroes", id, "ASH")).body.name, "ASH", "case only: the name is still its own");
  assert.equal((await rename(env, "heroes", id, "Bea")).status, 200);
  const bobs = await make(env, "heroes", "Ash", bob);
  assert.equal(bobs.status, 200, "the old name was freed");
  assert.equal((await rename(env, "heroes", bobs.body.id, "Bea", bob)).body.code, "name_taken");
  assert.deepEqual((await call(env.app, "DELETE", `/api/player/entities/heroes/${id}`, "pk_a", alice)).body, { deleted: true });
  assert.equal((await rename(env, "heroes", bobs.body.id, "Bea", bob)).status, 200, "deleting the entity freed its name");
  const cy = await make(env, "heroes", "Cy");
  assert.equal(cy.status, 200);
  assert.equal((await call(env.app, "DELETE", "/api/player", "pk_a", alice)).status, 200);
  assert.deepEqual(await env.entities.names(OWNER, ALICE), [], "the account's deletion took every name with it");
  assert.equal((await make(env, "heroes", "Cy", bob)).status, 200);
});

test("turning uniqueNames on keeps the duplicates there are: only names given from then on are checked", async () => {
  const env = setup();
  await declare(env, [{ ...HEROES, uniqueNames: false }]);
  const first = (await make(env, "heroes", "Ash")).body.id as string;
  assert.equal((await make(env, "heroes", "Ash", bob)).status, 200);
  await declare(env, [HEROES]);
  assert.equal((await call(env.app, "GET", `/api/player/entities/heroes/${first}`, "pk_a", alice)).body.name, "Ash", "both keep their name");
  // Neither claimed it, so a new one may; from then on it is held.
  assert.equal((await make(env, "heroes", "ash")).status, 200);
  assert.equal((await make(env, "heroes", "ASH", bob)).body.code, "name_taken");
});

test("with releaseAfter an old name stays its player's until it runs out; then anyone takes it", async () => {
  const env = setup();
  await declare(env, [{ ...HEROES, releaseAfter: 3600 }]);
  const id = (await make(env, "heroes", "Ash")).body.id as string;
  await rename(env, "heroes", id, "Bea");
  assert.equal((await make(env, "heroes", "Ash", bob)).body.code, "name_taken", "kept for its player");
  assert.deepEqual((await env.entities.names(OWNER, ALICE)).map((n) => [n.key, n.reservedUntil]).sort(), [
    ["ash", "2026-12-21T13:00:00.000Z"],
    ["bea", null],
  ]);
  const exported = (await call(env.app, "GET", "/api/player/export", "pk_a", alice)).body;
  assert.deepEqual(exported.entityNames.map((n: any) => n.key).sort(), ["ash", "bea"], "the export shows the names kept for them");
  env.advance(3600_000);
  assert.equal((await make(env, "heroes", "Ash", bob)).status, 200, "run out");
  // A schema problem names the rule: releaseAfter only with uniqueNames.
  const bad = validatePolicy({ version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] }, entities: [{ ...PETS, releaseAfter: 60 }] });
  assert.equal(bad.ok, false);
});

test("a rename cost takes the item from the player's own inventory in the same step; without it the rename is refused and nothing changes", async () => {
  const env = setup();
  await catalog(env);
  await declare(env, [{ ...HEROES, renameCost: { item: "rename-token", amount: 2 } }]);
  const made = await make(env, "heroes", "Ash");
  assert.equal(made.status, 200, "naming one when it is created is free");
  const id = made.body.id as string;
  const refused = await rename(env, "heroes", id, "Bea");
  assert.deepEqual([refused.status, refused.body.code, refused.body.item, refused.body.amount], [402, "rename_item_required", "rename-token", 2]);
  assert.equal((await call(env.app, "GET", `/api/player/entities/heroes/${id}`, "pk_a", alice)).body.name, "Ash");
  assert.equal((await make(env, "heroes", "Bea", bob)).status, 200, "the refused rename claimed nothing");
  await call(env.app, "POST", `${SERVER_ALICE}/inventory`, "sk_a", { body: { operations: [{ op: "grant", item: "rename-token", amount: 3 }] } });
  // Taken: refused, and the token is still there.
  assert.equal((await rename(env, "heroes", id, "bea")).body.code, "name_taken");
  const paid = await rename(env, "heroes", id, "Cy");
  assert.deepEqual([paid.status, paid.body.name], [200, "Cy"]);
  const held = (await call(env.app, "GET", "/api/player/inventory", "pk_a", alice)).body.items;
  assert.deepEqual(held.map((s: any) => [s.item, s.count]), [["rename-token", 1]]);
  const history = (await call(env.app, "GET", "/api/player/inventory/history", "pk_a", alice)).body.entries;
  assert.deepEqual([history[0].op, history[0].item, history[0].delta, history[0].ref], ["consume", "rename-token", -2, `rename:${id}`]);
  // The same name again: nothing to do, nothing to pay.
  assert.equal((await rename(env, "heroes", id, "Cy")).status, 200);
  assert.equal((await rename(env, "heroes", id, "Dee")).body.code, "rename_item_required", "1 left of the 2 it takes");
});

test("a server's rename is free unless it asks to charge; a player's client cannot ask", async () => {
  const env = setup();
  await catalog(env);
  await declare(env, [{ ...HEROES, renameCost: { item: "rename-token", amount: 1 } }]);
  const id = (await make(env, "heroes", "Ash")).body.id as string;
  const path = `${SERVER_ALICE}/entities/heroes/${id}`;
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Bea" } })).status, 200, "free for the server");
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Cy", charge: true } })).body.code, "rename_item_required");
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Cy", charge: "yes" } })).body.code, "invalid_charge");
  const byClient = await call(env.app, "PATCH", `/api/player/entities/heroes/${id}`, "pk_a", { ...alice, body: { name: "Cy", charge: false } });
  assert.deepEqual([byClient.status, byClient.body.code], [400, "unknown_field"]);
});

test("publishing a policy whose rename cost names an item the catalog cannot take is refused, and the check says why", async () => {
  const env = setup();
  const policy = (item: string) => ({
    version: 1,
    data: { default: "write", rules: [] },
    files: { default: "write", rules: [] },
    entities: [{ ...HEROES, renameCost: { item, amount: 1 } }],
  });
  const missing = await call(env.app, "PUT", "/api/admin/policy", "ak_a", { body: policy("rename-token") });
  assert.deepEqual([missing.status, missing.body.code, missing.body.problems[0].path], [400, "invalid_policy", "/entities/0/renameCost/item"]);
  assert.match(missing.body.error, /not in this scope's item catalog/);
  await catalog(env);
  for (const item of ["hero.badge", "membership"]) {
    const res = await call(env.app, "POST", "/api/admin/policy/check", "ak_a", { body: policy(item) });
    assert.deepEqual([res.status, res.body.valid, res.body.problems[0].path], [200, false, "/entities/0/renameCost/item"], item);
  }
  assert.equal((await call(env.app, "PUT", "/api/admin/policy", "ak_a", { body: policy("rename-token") })).status, 200);
  assert.equal((await call(env.app, "PUT", "/api/admin/policy", "ak_a", { body: policy("gold") })).status, 200, "a currency pays too");
});

test("the policy schema declares every naming field, and the validator keeps them only where they mean something", () => {
  const base = { version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] } };
  const ok = validatePolicy({ ...base, entities: [{ ...HEROES, nameGroup: "living", renameCost: { item: "t", amount: 1 }, releaseAfter: 60 }] });
  assert.ok(ok.ok);
  assert.deepEqual(ok.policy.entities?.[0], { name: "heroes", player: "write", maxPerPlayer: 4, public: false, uniqueNames: true, nameGroup: "living", renameCost: { item: "t", amount: 1 }, releaseAfter: 60 });
  for (const bad of [
    { nameGroup: "living" },
    { uniqueNames: "yes" },
    { uniqueNames: true, nameGroup: "Living" },
    { renameCost: { item: "t", amount: 0 } },
    { renameCost: { item: "t", amount: 1, extra: 1 } },
    { uniqueNames: true, releaseAfter: 0 },
    { uniqueNames: true, releaseAfter: 90 * 86400 + 1 },
  ]) {
    assert.equal(validatePolicy({ ...base, entities: [{ ...PETS, ...bad }] }).ok, false, JSON.stringify(bad));
  }
});

test("renameCooldown spaces a player's own renames of an entity; a server's is free of it unless it charges", async () => {
  const env = setup();
  await declare(env, [{ ...PETS, renameCooldown: 3600 }]);
  const id = (await make(env, "pets", "Rex")).body.id as string;
  assert.equal((await rename(env, "pets", id, "Max")).status, 200, "creating one starts no cooldown");
  const waiting = await rename(env, "pets", id, "Bo");
  assert.deepEqual([waiting.status, waiting.body.code, waiting.body.until], [409, "rename_cooldown", "2026-12-21T13:00:00.000Z"]);
  assert.equal((await call(env.app, "GET", `/api/player/entities/pets/${id}`, "pk_a", alice)).body.name, "Max");

  const path = `${SERVER_ALICE}/entities/pets/${id}`;
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Bo" } })).status, 200, "a server's rename does not wait");
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Cy", charge: true } })).body.code, "rename_cooldown");
  env.advance(3600_000);
  assert.equal((await call(env.app, "PATCH", path, "sk_a", { body: { name: "Cy", charge: true } })).status, 200);
  assert.equal((await rename(env, "pets", id, "Dee")).body.code, "rename_cooldown", "charged: counted as the player's own");
});

test("a rename refused for its cooldown takes no rename cost", async () => {
  const env = setup();
  await catalog(env);
  await declare(env, [{ ...HEROES, renameCost: { item: "rename-token", amount: 1 }, renameCooldown: 3600 }]);
  const id = (await make(env, "heroes", "Ash")).body.id as string;
  await call(env.app, "POST", `${SERVER_ALICE}/inventory`, "sk_a", { body: { operations: [{ op: "grant", item: "rename-token", amount: 3 }] } });
  assert.equal((await rename(env, "heroes", id, "Bea")).status, 200);
  assert.equal((await rename(env, "heroes", id, "Cy")).body.code, "rename_cooldown");
  const held = (await call(env.app, "GET", "/api/player/inventory", "pk_a", alice)).body.items;
  assert.deepEqual(held.map((s: any) => [s.item, s.count]), [["rename-token", 2]], "one token for the one rename");
});

test("a player checks an entity name before using it, in the type's pool", async () => {
  const env = setup();
  await declare(env, [HEROES, PETS, { name: "secrets", player: "none", maxPerPlayer: 1, uniqueNames: true }]);
  const ash = (await make(env, "heroes", "Ash")).body.id as string;
  const check = (query: string, who = bob) => call(env.app, "GET", `/api/player/name-check?${query}`, "pk_a", who);
  assert.deepEqual((await check("name=ash&type=heroes")).body, { name: "ash", unique: true, available: false });
  assert.deepEqual((await check("name=Bea&type=heroes")).body, { name: "Bea", unique: true, available: true });
  assert.deepEqual((await check("name=Ash&type=pets")).body, { name: "Ash", unique: false, available: true });
  assert.deepEqual((await check(`name=ASH&type=heroes&entityId=${ash}`, alice)).body.available, true, "the entity's own name");
  assert.deepEqual((await check("name=ASH&type=heroes", alice)).body.available, false, "another of the player's entities holds it");
  assert.equal((await check("name=Ash&type=nope")).body.code, "unknown_entity_type");
  assert.equal((await check("name=Ash&type=secrets")).body.code, "unknown_entity_type", "a type closed to players is absent");
  assert.equal((await check("name=&type=heroes")).body.code, "invalid_entity_name");
});

test("a studio's server sees who holds an entity name and frees a reservation, never a name in use", async () => {
  const env = setup();
  await declare(env, [{ ...HEROES, releaseAfter: 3600 }]);
  const id = (await make(env, "heroes", "Ash")).body.id as string;
  await rename(env, "heroes", id, "Bea");
  const held = await call(env.app, "GET", "/api/server/names?name=ASH&type=heroes", "sk_a");
  assert.deepEqual(held.body, { pool: "type:heroes", holder: { playerId: ALICE, entityId: id, reservedUntil: "2026-12-21T13:00:00.000Z" } });
  assert.equal((await call(env.app, "DELETE", "/api/server/names?name=Bea&type=heroes", "sk_a")).body.code, "name_in_use");
  assert.equal((await call(env.app, "DELETE", "/api/server/names?name=Ash&type=heroes", "sk_a")).status, 200);
  assert.equal((await make(env, "heroes", "Ash", bob)).status, 200, "freed for anyone");
  assert.equal((await call(env.app, "GET", "/api/server/names?name=Ash&type=nope", "sk_a")).body.code, "unknown_entity_type");
  assert.deepEqual((await call(env.app, "GET", "/api/server/names?name=Ash&type=heroes", "sk_b")).body.code !== undefined, true, "another project's key");
});

test("renameCooldown is a whole number of seconds up to a year, on any type", () => {
  const ok = (type: Record<string, unknown>) => validatePolicy({ ...DEFAULT_POLICY, entities: [{ ...PETS, ...type }] }).ok;
  assert.equal(ok({ renameCooldown: 1 }), true);
  assert.equal(ok({ renameCooldown: 365 * 86400 }), true);
  for (const renameCooldown of [0, 366 * 86400, 2.5, "60"]) assert.equal(ok({ renameCooldown }), false, String(renameCooldown));
});

test("an export shows when the player last renamed each entity, never a server's free rename", async () => {
  const env = setup();
  await declare(env, [{ ...PETS, renameCooldown: 60 }]);
  const rex = (await make(env, "pets", "Rex")).body.id as string;
  const max = (await make(env, "pets", "Max")).body.id as string;
  await rename(env, "pets", rex, "Rexy");
  await call(env.app, "PATCH", `${SERVER_ALICE}/entities/pets/${max}`, "sk_a", { body: { name: "Maxi" } });
  const exported = (await call(env.app, "GET", "/api/player/export", "pk_a", alice)).body.entities;
  const of = (id: string) => exported.find((e: any) => e.entityId === id);
  assert.equal(of(rex).renamedAt, "2026-12-21T12:00:00.000Z");
  assert.equal(of(max).renamedAt, undefined);
  assert.equal((await call(env.app, "GET", `/api/player/entities/pets/${rex}`, "pk_a", alice)).body.renamedAt, undefined, "not part of the entity's answer");
});
