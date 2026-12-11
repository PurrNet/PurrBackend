import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, MAX_INVENTORY_OPERATIONS, PRIVACY_RECORD_RETENTION_MS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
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
import type { InventoryStore, ObjectStorage } from "../src/ports.ts";
import {
  createCatalogReader,
  ITEMS_SCHEMA,
  MAX_INSTANCE_DATA_BYTES,
  MAX_INSTANCES_PER_REQUEST,
  MAX_ITEM_COUNT,
  MAX_ITEM_DURATION,
  MAX_ITEMS,
  validateItems,
} from "../src/items.ts";
import { MAX_INSTANCES_PER_HOLDER } from "../src/ports.ts";

// Items and inventory. The catalog is the project's configuration (admin key); stacks
// are per player, or per entity of a type an item is kept per. Only the game's server grants; a player consumes
// only what the catalog lets them, and buys at the catalog's price, paid in the same step.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_SECRET = "sk_other";
const OTHER_ADMIN = "ak_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const MAX = Number.MAX_SAFE_INTEGER;

const CATALOG = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "gems", kind: "currency", maxStack: 100000 },
    { name: "potion", maxStack: 20, price: { gold: 50 }, consume: "player" },
    { name: "key", maxStack: 5 },
    { name: "relic", description: "Granted by the server only." },
    { name: "char.gold", kind: "currency", entity: "characters" },
    { name: "sword.iron", price: { "char.gold": 300 }, entity: "characters" },
    { name: "ghost.orb", entity: "ghosts" },
    { name: "dragon.egg", entity: "dragons" },
  ],
};
const POLICY = {
  version: 1,
  data: { default: "write", rules: [] },
  files: { default: "write", rules: [] },
  entities: [
    { name: "characters", player: "write", maxPerPlayer: 3 },
    { name: "ghosts", player: "none", maxPerPlayer: 1 },
  ],
};

function setup(
  options: { wrapInventory?: (store: InventoryStore) => InventoryStore; privacyInDatabase?: boolean; limits?: Partial<typeof DEFAULT_LIMITS> } = {}
) {
  const db = openDatabase(":memory:");
  const inventory = createSqliteInventoryStore(db);
  const privacy = options.privacyInDatabase ? createSqlitePrivacyLog(db) : undefined;
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [ADMIN, "p1"],
        [OTHER_PUBLIC, "p2"],
        [OTHER_SECRET, "p2"],
        [OTHER_ADMIN, "p2"],
      ]),
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: (options.wrapInventory ?? ((s) => s))(inventory),
    ...(privacy ? { privacy } : {}),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => new Date(clock),
  });
  return { app, inventory, privacy, advance: (ms: number) => void (clock += ms), now: () => clock };
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown; raw?: string };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.8" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId: string, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "POST", "/api/lobby/auth", { ...options, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const playerId = res.body.playerId as string;
  return { session: res.body.sessionToken as string, playerId, server: `/api/server/players/${encodeURIComponent(playerId)}` };
}

type Player = Awaited<ReturnType<typeof signIn>>;

/** The project's policy (two entity types) and catalog, in a scope. */
async function configure(app: App, options: { key?: string; scope?: string; catalog?: unknown } = {}) {
  const { catalog = CATALOG, ...where } = options;
  const key = options.key ?? ADMIN;
  assert.equal((await call(app, "PUT", "/api/admin/policy", { ...where, key, body: POLICY })).status, 200);
  const res = await call(app, "PUT", "/api/admin/items", { ...where, key, body: catalog });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

/** The catalog of part 2: a membership, a boost, a starter pack once ever, a daily deal, a chest and a bond. */
const SHOP = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "gems", kind: "currency" },
    { name: "potion", maxStack: 20, price: { gold: 50 }, consume: "player" },
    { name: "membership", duration: 2592000, price: { gems: 500 } },
    { name: "boost", duration: 3600 },
    { name: "starter", price: { gems: 100 }, contents: { gold: 1000, potion: 5, boost: 2 }, purchaseLimit: { count: 1, per: "ever" } },
    { name: "deal", price: { gold: 10 }, maxStack: 100, purchaseLimit: { count: 2, per: "daily" } },
    { name: "chest", maxStack: 10, consumeGrants: { gold: 250, potion: 1 }, consume: "player" },
    { name: "bond", consumeGrants: { membership: 1 } },
    { name: "char.gold", kind: "currency", entity: "characters" },
    { name: "char.kit", contents: { "char.gold": 50 }, entity: "characters" },
  ],
};
const DAY = 86_400_000;
const HOUR = 3_600_000;
const revoke = (item: string) => ({ op: "revoke", item });
/** A holder's history as [actor, op, item, delta, count, ref], newest first, as the route answers it. */
const historyOf = async (app: App, path: string, options: Options) =>
  (await call(app, "GET", `${path}/history`, options)).body.entries.map((e: any) => [e.actor, e.op, e.item, e.delta, e.count, e.ref]);
/** The player's stacks as [item, count, active, expiresAt], as the game's server reads them. */
const timedOf = async (app: App, player: Player) =>
  (await call(app, "GET", `${player.server}/inventory`, { key: SECRET })).body.items.map((s: any) => [s.item, s.count, s.active, s.expiresAt]);

const grant = (item: string, amount: number) => ({ op: "grant", item, amount });
const consume = (item: string, amount: number) => ({ op: "consume", item, amount });
const purchase = (item: string, amount: number) => ({ op: "purchase", item, amount });
const serverChange = (app: App, player: Player, operations: unknown[], options: Options = {}) =>
  call(app, "POST", `${player.server}/inventory`, { key: SECRET, ...options, body: { operations } });
const playerChange = (app: App, player: Player, operations: unknown[], options: Options = {}) =>
  call(app, "POST", "/api/player/inventory", { session: player.session, ...options, body: { operations } });
/** The player's stacks as [item, count], as the game's server reads them. */
const stacksOf = async (app: App, player: Player, options: Options = {}) =>
  (await call(app, "GET", `${player.server}/inventory`, { key: SECRET, ...options })).body.items.map((s: any) => [s.item, s.count]);

async function character(app: App, player: Player): Promise<string> {
  const res = await call(app, "POST", "/api/player/entities/characters", { session: player.session, body: { name: "Hero" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.id as string;
}

// --- the catalog -----------------------------------------------------------------

test("the catalog schema and the validator agree on which fields exist", () => {
  const item = ITEMS_SCHEMA.properties.items.items;
  // Battle passes (`passes`) have their own test, in passes.test.ts; the trading settings (`trading`) in trades.test.ts;
  // products (`products`) in products.test.ts.
  assert.deepEqual(Object.keys(ITEMS_SCHEMA.properties).sort(), ["items", "passes", "products", "trading", "version"]);
  // No one item can have every field (a bundle is never timed), so each field is tried on an item it fits.
  const full = { name: "x", kind: "item", maxStack: 3, price: { gold: 2 }, consume: "player", entity: "characters", description: "d" };
  const gold = { name: "gold", kind: "currency", entity: "characters" };
  const potion = { name: "potion", entity: "characters" };
  const fits: Record<string, Record<string, unknown>> = {
    duration: { name: "x", duration: 3600, entity: "characters" },
    contents: { name: "x", contents: { potion: 2 }, entity: "characters" },
    consumeGrants: { name: "x", consumeGrants: { potion: 1 }, entity: "characters" },
    purchaseLimit: { name: "x", price: { gold: 2 }, purchaseLimit: { count: 1, per: "daily" }, entity: "characters" },
    instanced: { name: "x", instanced: true, entity: "characters" },
    data: { name: "x", instanced: true, data: { level: 1 }, entity: "characters" },
    // Traded only at the player level.
    tradable: { name: "x", tradable: true },
    // Only a currency is bought with money.
    paid: { name: "x", kind: "currency", paid: true },
    listed: { name: "x", listed: false, entity: "characters" },
  };
  assert.deepEqual(Object.keys(item.properties).sort(), [...Object.keys(full), ...Object.keys(fits)].sort());
  for (const base of [full, ...Object.values(fits)]) assert.ok(validateItems({ version: 1, items: [gold, base, potion] }).ok, JSON.stringify(base));
  const bad: Record<string, unknown[]> = {
    kind: [42, "weapon", null],
    maxStack: [0, -1, 1.5, "nonsense", MAX_ITEM_COUNT + 1, null],
    price: [42, "nonsense", null, {}, { gold: 0 }, { gold: 1.5 }, { gold: "1" }, { nope: 1 }, { x: 1 }],
    consume: [42, "anyone", null],
    entity: [42, "Not A Type", "", null],
    description: [42, "x".repeat(201)],
    duration: [42, 59, MAX_ITEM_DURATION + 1, 3600.5, "3600", null],
    contents: [42, null, {}, { potion: 0 }, { potion: 1.5 }, { potion: "1" }, { nope: 1 }, { x: 1 }, { "not a name!": 1 }],
    consumeGrants: [42, null, {}, { potion: 0 }, { potion: MAX_ITEM_COUNT + 1 }, { nope: 1 }, { x: 1 }],
    purchaseLimit: [42, null, {}, { count: 1 }, { per: "daily" }, { count: 0, per: "daily" }, { count: 1001, per: "daily" }, { count: 1, per: "yearly" }, { count: 1, per: "daily", x: 1 }],
    instanced: [42, "yes", null, 1],
    data: [42, "x", null, [], [1], { big: "x".repeat(MAX_INSTANCE_DATA_BYTES) }],
    tradable: [42, "yes", null, 1],
    listed: [42, "no", null, 0],
  };
  for (const field of Object.keys(item.properties)) {
    for (const value of bad[field] ?? [42, "not a name!"]) {
      const checked = validateItems({ version: 1, items: [gold, { ...(fits[field] ?? full), [field]: value }, potion] });
      assert.ok(!checked.ok && checked.problems.some((p) => p.path.startsWith(`/items/1/${field}`)), `${field}: ${JSON.stringify(value)}`);
    }
  }
  for (const required of item.required) {
    const { [required]: _, ...without } = full;
    assert.equal(validateItems({ version: 1, items: [gold, without] }).ok, false, required);
  }
});

test("timed items, bundles, consumeGrants and purchase limits keep every cross-rule of the design", () => {
  const base = [
    { name: "gold", kind: "currency" },
    { name: "potion", maxStack: 20 },
    { name: "membership", duration: 2592000 },
    { name: "starter", price: { gold: 100 }, contents: { potion: 3, gold: 10, membership: 1 }, purchaseLimit: { count: 1, per: "ever" } },
    { name: "bond", consumeGrants: { membership: 1 } },
    { name: "char.gold", kind: "currency", entity: "characters" },
  ];
  const checked = validateItems({ version: 1, items: base });
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(checked.catalog.items[3], {
    name: "starter",
    kind: "item",
    maxStack: 1,
    consume: "server",
    price: { gold: 100 },
    contents: { potion: 3, gold: 10, membership: 1 },
    purchaseLimit: { count: 1, per: "ever" },
  });
  assert.deepEqual(validateItems(JSON.parse(JSON.stringify(checked.catalog))), checked, "what is stored validates again, defaults and all");
  assert.equal(checked.catalog.items[2].duration, 2592000);
  assert.deepEqual(checked.catalog.items[4].consumeGrants, { membership: 1 });
  /** The problem paths of the base catalog with one more item. */
  const problems = (extra: Record<string, unknown>) => {
    const result = validateItems({ version: 1, items: [...base, extra] });
    return result.ok ? [] : result.problems.map((p) => p.path);
  };
  const at = `/items/${base.length}`;
  const cases: [Record<string, unknown>, string][] = [
    // No duration on a currency or a bundle; a timed item has no maxStack and is never consumed into anything.
    [{ name: "x", kind: "currency", duration: 3600 }, `${at}/duration`],
    [{ name: "x", contents: { potion: 1 }, duration: 3600 }, `${at}/duration`],
    [{ name: "x", duration: 3600, maxStack: 2 }, `${at}/maxStack`],
    [{ name: "x", duration: 3600, consumeGrants: { potion: 1 } }, `${at}/consumeGrants`],
    // A bundle is never held: never a currency, no maxStack, never consumed.
    [{ name: "x", kind: "currency", contents: { potion: 1 } }, `${at}/contents`],
    [{ name: "x", contents: { potion: 1 }, maxStack: 2 }, `${at}/maxStack`],
    [{ name: "x", contents: { potion: 1 }, consumeGrants: { potion: 1 } }, `${at}/consumeGrants`],
    // Contents and consumeGrants name items of the same level, never a bundle, never the item itself.
    [{ name: "x", contents: { starter: 1 } }, `${at}/contents/starter`],
    [{ name: "x", consumeGrants: { starter: 1 } }, `${at}/consumeGrants/starter`],
    [{ name: "x", contents: { "char.gold": 1 } }, `${at}/contents/char.gold`],
    [{ name: "x", consumeGrants: { gold: 1 }, entity: "characters" }, `${at}/consumeGrants/gold`],
    [{ name: "x", contents: { x: 1 } }, `${at}/contents/x`],
    [{ name: "x", consumeGrants: { x: 1 } }, `${at}/consumeGrants/x`],
    [{ name: "x", contents: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`i${i}`, 1])) }, `${at}/contents`],
    // A purchase limit needs a price: nothing else is ever bought.
    [{ name: "x", purchaseLimit: { count: 1, per: "daily" } }, `${at}/purchaseLimit`],
  ];
  for (const [extra, path] of cases) assert.ok(problems(extra).includes(path), `${JSON.stringify(extra)}: ${JSON.stringify(problems(extra))}`);
  // No cycles: consuming one never leads back to it.
  const cycle = validateItems({
    version: 1,
    items: [{ name: "chest.a", consumeGrants: { "chest.b": 1 } }, { name: "chest.b", consumeGrants: { "chest.c": 1 } }, { name: "chest.c", consumeGrants: { "chest.a": 1 } }],
  });
  assert.ok(!cycle.ok && cycle.problems.some((p) => p.path === "/items/0/consumeGrants" && p.message.includes("chest.a")), JSON.stringify(cycle));
  assert.ok(validateItems({ version: 1, items: [{ name: "chest.a", consumeGrants: { "chest.b": 1 } }, { name: "chest.b", consumeGrants: { key: 1 } }, { name: "key" }] }).ok);
  // The bounds as published.
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.duration.minimum, 60);
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.duration.maximum, 315360000);
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.contents.maxProperties, 10);
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.purchaseLimit.properties.count.maximum, 1000);
});

test("instanced items and their data keep every rule of the design", () => {
  const base = [
    { name: "gold", kind: "currency" },
    { name: "potion", maxStack: 20 },
    { name: "sword", instanced: true, maxStack: 10, price: { gold: 10 }, data: { level: 1, tags: ["new"] } },
    { name: "relic", instanced: true },
    { name: "kit", contents: { sword: 2, gold: 5 } },
    { name: "chest", consumeGrants: { relic: 1 }, consume: "player" },
    { name: "char.blade", instanced: true, entity: "characters", data: {} },
  ];
  const checked = validateItems({ version: 1, items: base });
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(checked.catalog.items[2], {
    name: "sword",
    kind: "item",
    maxStack: 10,
    consume: "server",
    price: { gold: 10 },
    instanced: true,
    data: { level: 1, tags: ["new"] },
  });
  assert.deepEqual(checked.catalog.items[3], { name: "relic", kind: "item", maxStack: 1, consume: "server", instanced: true });
  assert.deepEqual(validateItems(JSON.parse(JSON.stringify(checked.catalog))), checked, "what is stored validates again, defaults and all");
  // `instanced: false` is the default: accepted, and not stored.
  const off = validateItems({ version: 1, items: [{ name: "x", instanced: false }] });
  assert.deepEqual(off.ok && off.catalog.items[0], { name: "x", kind: "item", maxStack: 1, consume: "server" });
  // The data is a copy: changing what was given changes nothing stored.
  const given = { name: "x", instanced: true, data: { nested: { a: 1 } } };
  const copied = validateItems({ version: 1, items: [given] });
  given.data.nested.a = 2;
  assert.deepEqual(copied.ok && copied.catalog.items[0].data, { nested: { a: 1 } });

  const problems = (extra: Record<string, unknown>) => {
    const result = validateItems({ version: 1, items: [...base, extra] });
    return result.ok ? [] : result.problems.map((p) => p.path);
  };
  const at = `/items/${base.length}`;
  const cases: [Record<string, unknown>, string][] = [
    // Never a currency, a timed item or a bundle.
    [{ name: "x", kind: "currency", instanced: true }, `${at}/instanced`],
    [{ name: "x", duration: 3600, instanced: true }, `${at}/instanced`],
    [{ name: "x", contents: { potion: 1 }, instanced: true }, `${at}/instanced`],
    // Data only on an instanced item, an object of at most 4 KB as JSON (UTF-8).
    [{ name: "x", data: { level: 1 } }, `${at}/data`],
    [{ name: "x", instanced: false, data: { level: 1 } }, `${at}/data`],
    [{ name: "x", instanced: true, data: { text: "é".repeat(MAX_INSTANCE_DATA_BYTES / 2) } }, `${at}/data`],
    // A holder has at most 500 instances in all: a larger cap could never be reached.
    [{ name: "x", instanced: true, maxStack: MAX_INSTANCES_PER_HOLDER + 1 }, `${at}/maxStack`],
    // A bundle or consumeGrants creates at most 25 instances of one item per one: more could never be granted.
    [{ name: "x", contents: { sword: MAX_INSTANCES_PER_REQUEST + 1 } }, `${at}/contents/sword`],
    [{ name: "x", consumeGrants: { relic: MAX_INSTANCES_PER_REQUEST + 1 } }, `${at}/consumeGrants/relic`],
  ];
  for (const [extra, path] of cases) assert.ok(problems(extra).includes(path), `${JSON.stringify(extra)}: ${JSON.stringify(problems(extra))}`);
  // The bounds themselves are fine.
  assert.deepEqual(problems({ name: "x", instanced: true, maxStack: MAX_INSTANCES_PER_HOLDER, data: { text: "x".repeat(MAX_INSTANCE_DATA_BYTES - 11) } }), []);
  assert.equal(JSON.stringify({ text: "x".repeat(MAX_INSTANCE_DATA_BYTES - 11) }).length, MAX_INSTANCE_DATA_BYTES);
  assert.deepEqual(problems({ name: "x", contents: { sword: MAX_INSTANCES_PER_REQUEST } }), []);
  // Published.
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.instanced.type, "boolean");
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.data.type, "object");
});

test("making an item instanced or not deletes its stacks; changing its data keeps them; players read both fields", async () => {
  const { app } = setup();
  const catalog = {
    version: 1,
    items: [
      { name: "gold", kind: "currency" },
      { name: "sword", instanced: true, maxStack: 10, data: { level: 1 } },
      { name: "relic", instanced: true },
      { name: "potion", maxStack: 20 },
    ],
  };
  await configure(app, { catalog });
  const alice = await signIn(app, "alice");
  const items = (await call(app, "GET", "/api/catalog", { session: alice.session })).body.items;
  assert.deepEqual(items.map((i: any) => [i.name, i.instanced, i.data]), [
    ["gold", false, null],
    ["sword", true, { level: 1 }],
    ["relic", true, null],
    ["potion", false, null],
  ]);
  const next = {
    version: 1,
    items: [{ name: "gold", kind: "currency" }, { name: "sword", instanced: true, maxStack: 10, data: { level: 2 } }, { name: "relic" }, { name: "potion", maxStack: 20, instanced: true }],
  };
  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next });
  assert.deepEqual([check.body.valid, check.body.stacksDeleted], [true, ["relic", "potion"]]);
});

test("a stored catalog is parsed and validated once per exact text, in a small bounded cache that cannot be changed", () => {
  const read = createCatalogReader(2);
  const text = JSON.stringify(CATALOG);
  const first = read(text);
  assert.ok(first.ok);
  assert.equal(read(text), first, "the same text: the same result, not parsed again");
  assert.deepEqual(first.catalog, (validateItems(CATALOG) as any).catalog);
  assert.throws(() => ((first.catalog.items[2].price as Record<string, number>).gold = 1), TypeError, "frozen: no caller changes it for the next");
  assert.throws(() => first.catalog.items.push({ name: "x", kind: "item", maxStack: 1, consume: "server" }), TypeError);
  assert.equal(read("{not json").ok, false);
  assert.equal(read('{"version":1,"items":"broken"}').ok, false);
  // Two other texts since: the first was evicted, and is read again into an equal, new result.
  const again = read(text);
  assert.notEqual(again, first);
  assert.deepEqual(again, first);
  assert.equal(read(` ${text}`) === again, false, "keyed by the exact text");
});

test("the admin key defines the catalog in a published schema; every default is filled in", async () => {
  const { app } = setup();
  assert.deepEqual((await call(app, "GET", "/api/admin/items", { key: ADMIN })).body, { definitions: { version: 1, items: [] }, isDefault: true });
  const res = await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: CATALOG });
  assert.equal(res.status, 200);
  const items = res.body.definitions.items;
  assert.deepEqual(items[0], { name: "gold", kind: "currency", maxStack: MAX, consume: "server" });
  assert.deepEqual(items[2], { name: "potion", kind: "item", maxStack: 20, consume: "player", price: { gold: 50 } });
  assert.deepEqual(items[4], { name: "relic", kind: "item", maxStack: 1, consume: "server", description: "Granted by the server only." });
  assert.equal(res.body.isDefault, false);
  assert.deepEqual((await call(app, "GET", "/api/admin/items", { key: ADMIN })).body.definitions, res.body.definitions);
  // The schema describes the service, so a credential reads it and an outsider finds no such path.
  assert.equal((await app.fetch(new Request("http://backend.test/api/schema/items"))).status, 404);
  const schema = await app.fetch(new Request("http://backend.test/api/schema/items", { headers: { authorization: `Bearer ${PUBLIC}` } }));
  assert.equal(schema.status, 200);
  assert.equal(((await schema.json()) as any).title, ITEMS_SCHEMA.title);
});

test("a catalog that does not validate changes nothing and says where, prices checked against the whole catalog", async () => {
  const { app } = setup();
  await configure(app);
  const cases: [unknown, string][] = [
    [{ version: 1, items: [{ name: "gold", kind: "currency", colour: "yellow" }] }, "/items/0/colour"],
    [{ version: 1, items: [{ name: "sword", price: { sword: 1 } }] }, "/items/0/price/sword"],
    [{ version: 1, items: [{ name: "gem" }, { name: "sword", price: { gem: 1 } }] }, "/items/1/price/gem"],
    [{ version: 1, items: [{ name: "sword", price: { gold: 1 } }] }, "/items/0/price/gold"],
    [{ version: 1, items: [{ name: "gold", kind: "currency", entity: "characters" }, { name: "sword", price: { gold: 1 } }] }, "/items/1/price/gold"],
    [{ version: 1, items: [{ name: "a", kind: "currency" }, { name: "b", kind: "currency" }, { name: "c", kind: "currency" }, { name: "d", kind: "currency" }, { name: "e", kind: "currency" }, { name: "x", price: { a: 1, b: 1, c: 1, d: 1, e: 1 } }] }, "/items/5/price"],
    [{ version: 1, items: [{ name: "gold" }, { name: "gold" }] }, "/items/1/name"],
    [{ version: 1, items: Array.from({ length: MAX_ITEMS + 1 }, (_, i) => ({ name: `i${i}` })) }, "/items"],
    [{ version: 1, items: [], extra: true }, "/extra"],
    [{ version: 2, items: [] }, "/version"],
  ];
  for (const [catalog, path] of cases) {
    const res = await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: catalog });
    assert.deepEqual([res.status, res.body.code, res.body.schema], [400, "invalid_items", "/api/schema/items"], path);
    assert.ok(res.body.problems.some((p: any) => p.path === path), `${path}: ${JSON.stringify(res.body.problems)}`);
    const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: catalog });
    assert.deepEqual([check.status, check.body.valid], [200, false], path);
  }
  assert.equal((await call(app, "GET", "/api/admin/items", { key: ADMIN })).body.definitions.items.length, CATALOG.items.length);
});

test("only the admin key configures the catalog; changes are in the configuration history", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  for (const [who, options] of [["secret key", { key: SECRET }], ["public key", {}], ["player", { session: alice.session }]] as const) {
    for (const [method, path] of [["GET", "/api/admin/items"], ["PUT", "/api/admin/items"], ["DELETE", "/api/admin/items"], ["POST", "/api/admin/items/check"]]) {
      const res = await call(app, method, path, { ...options, body: method === "PUT" || method === "POST" ? CATALOG : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.definitions], [403, "admin_key_required", undefined], `${who} ${method} ${path}`);
    }
  }
  await configure(app);
  assert.equal((await call(app, "DELETE", "/api/admin/items", { key: ADMIN })).body.isDefault, true);
  const records = (await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records;
  assert.deepEqual(
    records.filter((r: any) => r.area === "items").map((r: any) => [r.action, r.key]),
    [["reset", null], ["replaced", null]]
  );
});

test("players read the catalog, prices included, without items of a type closed to them; a server's key cannot", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const res = await call(app, "GET", "/api/catalog", { session: alice.session });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.items.map((i: any) => i.name),
    ["gold", "gems", "potion", "key", "relic", "char.gold", "sword.iron"],
    "nothing kept per a type that is closed (ghosts) or not declared (dragons)"
  );
  assert.deepEqual(res.body.items[2], {
    name: "potion",
    kind: "item",
    maxStack: 20,
    price: { gold: 50 },
    consume: "player",
    entity: null,
    description: null,
    duration: null,
    contents: null,
    consumeGrants: null,
    purchaseLimit: null,
    instanced: false,
    data: null,
    tradable: false,
    paid: false,
    listed: true,
  });
  assert.equal(res.body.items[6].entity, "characters");
  assert.equal((await call(app, "GET", "/api/catalog")).body.code, "session_required");
  assert.equal((await call(app, "GET", "/api/catalog", { key: SECRET })).body.code, "public_key_required");
  assert.equal((await call(app, "GET", "/api/catalog?all=1", { session: alice.session })).body.code, "unknown_parameter");
  assert.equal((await call(app, "POST", "/api/catalog", { session: alice.session, body: {} })).status, 405);
});

/** CATALOG with the potion unlisted, and a listed pack that contains one. */
const UNLISTED = {
  version: 1,
  items: [
    ...CATALOG.items.map((i) => (i.name === "potion" ? { ...i, listed: false } : i)),
    { name: "pack", price: { gold: 10 }, contents: { potion: 1 } },
  ],
};

test("an unlisted item is out of the catalog players read and is never bought, yet held, granted, consumed and bundled as before", async () => {
  const { app } = setup();
  await configure(app, { catalog: UNLISTED });
  // Left out, an item is listed: the stored catalog keeps listed only where it is false.
  const stored = (await call(app, "GET", "/api/admin/items", { key: ADMIN })).body.definitions.items;
  assert.deepEqual(stored.filter((i: any) => "listed" in i).map((i: any) => [i.name, i.listed]), [["potion", false]]);
  const alice = await signIn(app, "alice");
  const catalog = (await call(app, "GET", "/api/catalog", { session: alice.session })).body.items.map((i: any) => i.name);
  assert.ok(!catalog.includes("potion") && catalog.includes("pack"), JSON.stringify(catalog));
  await serverChange(app, alice, [grant("gold", 100)]);
  // Nobody buys it: the player, nor the game's server.
  for (const change of [playerChange, serverChange]) {
    const res = await change(app, alice, [purchase("potion", 1)]);
    assert.deepEqual([res.status, res.body.code, res.body.item], [400, "not_listed", "potion"], JSON.stringify(res.body));
  }
  // The server grants it, a listed bundle grants it, and the holder sees it with what it needs to show it.
  assert.equal((await serverChange(app, alice, [grant("potion", 2)])).status, 200);
  assert.equal((await playerChange(app, alice, [purchase("pack", 1)])).status, 200);
  const held = (await call(app, "GET", "/api/player/inventory", { session: alice.session })).body.items.find((s: any) => s.item === "potion");
  assert.deepEqual([held.count, held.definition.name, held.definition.listed, held.definition.consume], [3, "potion", false, "player"]);
  // The player consumes it as its rules say.
  assert.equal((await playerChange(app, alice, [consume("potion", 1)])).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 90], ["potion", 2]]);
});

test("the admin's player view is exactly what players read from the catalog, and names what is left out and why", async () => {
  const { app } = setup();
  await configure(app, { catalog: UNLISTED });
  const alice = await signIn(app, "alice");
  const players = (await call(app, "GET", "/api/catalog", { session: alice.session })).body;
  const view = await call(app, "GET", "/api/admin/items/player-view", { key: ADMIN });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.deepEqual([view.body.items, view.body.trading], [players.items, players.trading]);
  assert.deepEqual(view.body.leftOut, [
    { name: "potion", reason: "unlisted" },
    { name: "ghost.orb", reason: "entity_hidden" },
    { name: "dragon.egg", reason: "entity_undeclared" },
  ]);
  // Another scope's view is its own; it takes no parameter and no other method.
  assert.deepEqual((await call(app, "GET", "/api/admin/items/player-view", { key: ADMIN, scope: "editor" })).body, { items: [], trading: players.trading, leftOut: [] });
  assert.equal((await call(app, "GET", "/api/admin/items/player-view?all=1", { key: ADMIN })).body.code, "unknown_parameter");
  assert.equal((await call(app, "POST", "/api/admin/items/player-view", { key: ADMIN, body: {} })).status, 405);
});

// --- changing an inventory -------------------------------------------------------

test("a player can never grant: refused by name, and nothing of the request changes", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("potion", 2)]);
  for (const operations of [[grant("gold", 1000)], [consume("potion", 1), grant("relic", 1)]]) {
    const res = await playerChange(app, alice, operations);
    assert.deepEqual([res.status, res.body.code, res.body.item], [403, "server_only", operations.at(-1)!.item], JSON.stringify(operations));
  }
  assert.deepEqual(await stacksOf(app, alice), [["potion", 2]]);
});

test("the game's server grants; the player reads their own stacks with each item's kind", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const res = await serverChange(app, alice, [grant("gold", 500), grant("relic", 1)]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.items.map((s: any) => [s.item, s.kind, s.count]), [["gold", "currency", 500], ["relic", "item", 1]]);
  const own = await call(app, "GET", "/api/player/inventory", { session: alice.session });
  assert.deepEqual(own.body.items, [
    { item: "gold", kind: "currency", count: 500, updatedAt: "2026-12-01T12:00:00.000Z", active: true, expiresAt: null },
    { item: "relic", kind: "item", count: 1, updatedAt: "2026-12-01T12:00:00.000Z", active: true, expiresAt: null },
  ]);
  assert.equal((await call(app, "GET", "/api/player/inventory?item=gold", { session: alice.session })).body.code, "unknown_parameter");
});

test("a player consumes only items the catalog lets players consume; the server consumes any", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("potion", 3), grant("key", 2)]);
  const refused = await playerChange(app, alice, [consume("potion", 1), consume("key", 1)]);
  assert.deepEqual([refused.status, refused.body.code, refused.body.index, refused.body.item], [403, "server_only", 1, "key"]);
  const used = await playerChange(app, alice, [consume("potion", 3)]);
  assert.deepEqual([used.status, used.body.items], [200, [{ item: "potion", kind: "item", count: 0, updatedAt: "2026-12-01T12:00:00.000Z", active: false, expiresAt: null }]]);
  assert.equal((await serverChange(app, alice, [consume("key", 2)])).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [], "a stack at 0 is gone");
  const over = await serverChange(app, alice, [consume("key", 1)]);
  assert.deepEqual([over.status, over.body.code, over.body.index, over.body.item], [409, "insufficient_items", 0, "key"]);
});

test("a purchase pays the catalog's price, in the same step; one that cannot be paid changes nothing and names the currency", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 120)]);
  const bought = await playerChange(app, alice, [purchase("potion", 2)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count]), [["potion", 2], ["gold", 20]], "the stack bought and the price paid");
  const short = await playerChange(app, alice, [purchase("potion", 1)]);
  assert.deepEqual([short.status, short.body.code, short.body.index, short.body.item], [409, "insufficient_items", 0, "gold"]);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 20], ["potion", 2]]);
  // Gold granted in the same request pays, in order.
  assert.equal((await serverChange(app, alice, [grant("gold", 30), purchase("potion", 1)])).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["potion", 3]]);
  // No price: only ever granted, for the server too.
  for (const change of [playerChange, serverChange]) {
    const res = await change(app, alice, [purchase("relic", 1)]);
    assert.deepEqual([res.status, res.body.code, res.body.index, res.body.item], [400, "not_for_sale", 0, "relic"]);
  }
});

test("a purchase with the price the client showed goes through only at that price; any other refuses the whole request", async () => {
  const { app } = setup();
  await configure(app);
  const elixir = { name: "elixir", maxStack: 10, price: { gold: 10, gems: 2 }, consume: "player" };
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: { ...CATALOG, items: [...CATALOG.items, elixir] } })).status, 200);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 1000), grant("gems", 100)]);
  const shown = (item: string, amount: number, price: unknown) => ({ ...purchase(item, amount), price });

  const bought = await playerChange(app, alice, [shown("elixir", 2, { gems: 2, gold: 10 }), shown("potion", 1, { gold: 50 })]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(await stacksOf(app, alice), [["elixir", 2], ["gems", 96], ["gold", 930], ["potion", 1]], "the per-unit price, in any key order");

  for (const price of [{ gold: 49 }, { gold: 50, gems: 1 }, { gems: 50 }]) {
    const res = await playerChange(app, alice, [shown("elixir", 1, { gold: 10, gems: 2 }), shown("potion", 1, price)]);
    assert.deepEqual([res.status, res.body.code, res.body.index, res.body.item, res.body.price], [409, "price_changed", 1, "potion", { gold: 50 }], JSON.stringify(price));
  }
  const missing = await serverChange(app, alice, [grant("key", 1), shown("elixir", 1, { gold: 10 })]);
  assert.deepEqual([missing.status, missing.body.code, missing.body.index, missing.body.price], [409, "price_changed", 1, { gold: 10, gems: 2 }]);
  assert.deepEqual(await stacksOf(app, alice), [["elixir", 2], ["gems", 96], ["gold", 930], ["potion", 1]], "nothing of a refused request changed");
});

test("an expected price is checked strictly, before any work, and only a purchase takes one", async () => {
  let applied = 0;
  const { app } = setup({ wrapInventory: (store) => ({ ...store, apply: (...args) => (applied++, store.apply(...args)) }) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const bad: unknown[] = [
    null, 50, "50", [], [50], {}, { a: 1, b: 1, c: 1, d: 1, e: 1 }, { "../gold": 50 }, { "": 50 },
    { gold: 0 }, { gold: -1 }, { gold: 1.5 }, { gold: "50" }, { gold: MAX + 1 }, { gold: null },
  ];
  for (const price of bad) {
    const res = await serverChange(app, alice, [grant("gold", 1), { ...purchase("potion", 1), price }]);
    assert.deepEqual([res.status, res.body.code, res.body.index, res.body.item], [400, "invalid_price", 1, "potion"], JSON.stringify(price));
  }
  for (const operation of [grant("gold", 1), consume("gold", 1)]) {
    const res = await serverChange(app, alice, [{ ...operation, price: { gold: 1 } }]);
    assert.deepEqual([res.status, res.body.code, res.body.field, res.body.index], [400, "unknown_field", "price", 0], operation.op);
  }
  assert.equal(applied, 0, "no refused request reached the store");
});

test("an expected price is judged against the catalog the change is written under: a price raised in between refuses it", async () => {
  let app: App | undefined;
  let armed = false;
  const { app: built } = setup({
    wrapInventory: (store) => ({
      ...store,
      apply: async (...args) => {
        // The admin raises the potion's price after the request was decided, before it is written.
        if (armed) {
          armed = false;
          const potion = { name: "potion", maxStack: 20, price: { gold: 60 }, consume: "player" };
          const res = await call(app!, "PUT", "/api/admin/items", { key: ADMIN, body: { ...CATALOG, items: CATALOG.items.map((i) => (i.name === "potion" ? potion : i)) } });
          assert.equal(res.status, 200);
        }
        return store.apply(...args);
      },
    }),
  });
  app = built;
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 100)]);
  armed = true;
  const res = await playerChange(app, alice, [{ ...purchase("potion", 1), price: { gold: 50 } }]);
  assert.deepEqual([res.status, res.body.code, res.body.price], [409, "price_changed", { gold: 60 }], JSON.stringify(res.body));
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100]]);
  // Without an expected price, the catalog's price at landing is paid, as before.
  assert.equal((await playerChange(app, alice, [purchase("potion", 1)])).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 40], ["potion", 1]]);
});

test("concurrent purchases never spend the same gold", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 500)]);
  const results = await Promise.all(Array.from({ length: 16 }, () => playerChange(app, alice, [purchase("potion", 1)])));
  assert.equal(results.filter((r) => r.status === 200).length, 10, JSON.stringify(results.map((r) => r.body.code)));
  assert.ok(results.every((r) => r.status === 200 || r.body.code === "insufficient_items"));
  assert.deepEqual(await stacksOf(app, alice), [["potion", 10]]);
});

test("a stack never passes its maxStack: refused whole, naming the item and its cap", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 10000), grant("potion", 19)]);
  const res = await playerChange(app, alice, [purchase("potion", 2)]);
  assert.deepEqual([res.status, res.body.code, res.body.index, res.body.item, res.body.maxStack], [409, "stack_limit", 0, "potion", 20]);
  const relic = await serverChange(app, alice, [grant("gems", 1), grant("relic", 2)]);
  assert.deepEqual([relic.body.code, relic.body.index, relic.body.maxStack], ["stack_limit", 1, 1], "an item's default cap is 1");
  assert.deepEqual(await stacksOf(app, alice), [["gold", 10000], ["potion", 19]]);
});

test("an amount, a price times an amount, or a total past 2^53 - 1 is refused and changes nothing", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", MAX - 5)]);
  const total = await serverChange(app, alice, [grant("gold", 6)]);
  assert.deepEqual([total.status, total.body.code, total.body.index, total.body.item, total.body.max], [400, "item_out_of_range", 0, "gold", MAX]);
  const product = await serverChange(app, alice, [purchase("potion", Math.floor(MAX / 10))]);
  assert.deepEqual([product.status, product.body.code, product.body.item], [400, "item_out_of_range", "gold"]);
  for (const amount of [0, -1, 1.5, MAX + 1, "1", null]) {
    const res = await serverChange(app, alice, [grant("gold", amount as number)]);
    assert.deepEqual([res.status, res.body.code, res.body.index, res.body.min, res.body.max], [400, "invalid_amount", 0, 1, MAX], String(amount));
  }
  assert.deepEqual(await stacksOf(app, alice), [["gold", MAX - 5]]);
});

test("whether a change fits never depends on the order of its operations: only the final counts are judged", async () => {
  for (const order of ["grant first", "purchase first"]) {
    const { app } = setup();
    await configure(app);
    const alice = await signIn(app, "alice");
    await serverChange(app, alice, [grant("gold", 10)]);
    // 10 + (MAX - 5) - 50 ends within range, though the running count passes 2^53 - 1 when the grant comes first.
    const operations = [grant("gold", MAX - 5), purchase("potion", 1)];
    const res = await serverChange(app, alice, order === "grant first" ? operations : operations.reverse());
    assert.equal(res.status, 200, `${order}: ${JSON.stringify(res.body)}`);
    assert.deepEqual(await stacksOf(app, alice), [["gold", MAX - 45], ["potion", 1]], order);
  }
});

test("an unknown item, and an item of a type closed to players, are unknown_item; an item of the other level is refused by name", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  for (const item of ["nothing", "ghost.orb", "dragon.egg"]) {
    const res = await playerChange(app, alice, [purchase(item, 1)]);
    assert.deepEqual([res.status, res.body.code, res.body.item, res.body.index], [404, "unknown_item", item, 0], item);
    assert.equal(JSON.stringify(res.body).includes("ghosts"), false, "a closed type is never named");
  }
  // The server knows every declared type: the ghost's orb is an item kept per ghost, not one of a player.
  assert.deepEqual((await serverChange(app, alice, [grant("ghost.orb", 1)])).body.code, "item_wrong_entity");
  assert.deepEqual((await serverChange(app, alice, [grant("nothing", 1)])).body.code, "unknown_item", "a server never adds to the catalog");
  const perEntity = await serverChange(app, alice, [grant("gold", 1), grant("char.gold", 1)]);
  assert.deepEqual([perEntity.status, perEntity.body.code, perEntity.body.index, perEntity.body.item, perEntity.body.entity], [400, "item_wrong_entity", 1, "char.gold", "characters"]);
  const path = `/api/player/entities/characters/${hero}/inventory`;
  const perPlayer = await call(app, "POST", path, { session: alice.session, body: { operations: [purchase("potion", 1)] } });
  assert.deepEqual([perPlayer.status, perPlayer.body.code, perPlayer.body.entity], [400, "item_wrong_entity", null]);
  assert.deepEqual(await stacksOf(app, alice), []);
});

test("an entity holds its own stacks: the server grants, the player buys with the entity's own currency", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  const serverPath = `${alice.server}/entities/characters/${hero}/inventory`;
  const playerPath = `/api/player/entities/characters/${hero}/inventory`;
  assert.equal((await call(app, "POST", serverPath, { key: SECRET, body: { operations: [grant("char.gold", 400)] } })).status, 200);
  const bought = await call(app, "POST", playerPath, { session: alice.session, body: { operations: [purchase("sword.iron", 1)] } });
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count]), [["sword.iron", 1], ["char.gold", 100]]);
  assert.deepEqual((await call(app, "GET", playerPath, { session: alice.session })).body.items.map((s: any) => [s.item, s.kind, s.count]), [
    ["char.gold", "currency", 100],
    ["sword.iron", "item", 1],
  ]);
  assert.deepEqual(await stacksOf(app, alice), [], "nothing of the entity's is the player's");
  // A type closed to players' clients is not there for them at all; an id nobody has is not_found.
  assert.equal((await call(app, "GET", `/api/player/entities/ghosts/${hero}/inventory`, { session: alice.session })).body.code, "unknown_entity_type");
  assert.equal((await call(app, "GET", "/api/player/entities/characters/ent_AAAAAAAAAAAAAAAAAAAAAA/inventory", { session: alice.session })).body.code, "not_found");
  assert.equal((await call(app, "GET", `${playerPath}/extra`, { session: alice.session })).status, 404);
});

test("inventories never reach another player, scope or project", async () => {
  const { app } = setup();
  await configure(app);
  await configure(app, { key: OTHER_ADMIN });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await serverChange(app, alice, [grant("gold", 100)]);
  // Bob's purchase is paid from Bob's gold only.
  assert.equal((await playerChange(app, bob, [purchase("potion", 1)])).body.code, "insufficient_items");
  assert.deepEqual((await call(app, "GET", "/api/player/inventory", { session: bob.session })).body.items, []);
  // Another project's secret key naming Alice reaches its own project's rows only.
  assert.equal((await serverChange(app, alice, [grant("gold", 7)], { key: OTHER_SECRET })).status, 200);
  assert.deepEqual(await stacksOf(app, alice, { key: OTHER_SECRET }), [["gold", 7]]);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100]]);
  // Another scope has no catalog of its own yet: nothing is defined there.
  assert.equal((await serverChange(app, alice, [grant("gold", 1)], { scope: "editor" })).body.code, "unknown_item");
  await configure(app, { scope: "editor" });
  assert.equal((await serverChange(app, alice, [grant("gold", 3)], { scope: "editor" })).status, 200);
  assert.deepEqual(await stacksOf(app, alice, { scope: "editor" }), [["gold", 3]]);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100]]);
  // Another player's character is not found for Alice, whatever it holds.
  const bobs = await character(app, bob);
  assert.equal((await call(app, "GET", `/api/player/entities/characters/${bobs}/inventory`, { session: alice.session })).body.code, "not_found");
});

test("removing an item, or changing what it is kept per, deletes its stacks; check names them first", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gold", 100), grant("potion", 3), grant("key", 1)]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.gold", 5)] } });
  const next = {
    version: 1,
    items: [
      { name: "gold", kind: "currency" },
      { name: "potion", maxStack: 2, price: { gold: 80 } },
      { name: "char.gold", kind: "currency" },
    ],
  };
  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next });
  assert.deepEqual([check.body.valid, check.body.stacksDeleted], [true, ["gems", "key", "relic", "char.gold", "sword.iron", "ghost.orb", "dragon.egg"]]);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100], ["key", 1], ["potion", 3]], "a check changes nothing");
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: next })).status, 200);
  // Kept: gold, and the potions (a lowered cap cuts nothing). Gone: the key, and the character's gold, now per player.
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100], ["potion", 3]]);
  assert.deepEqual((await call(app, "GET", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET })).body.items, []);
  assert.equal((await call(app, "DELETE", "/api/admin/items", { key: ADMIN })).status, 200);
  assert.deepEqual(await stacksOf(app, alice), []);
});

test("a stored catalog nobody can read: check and a replacement agree, keeping the stacks of every item the new one names", async () => {
  const { app, inventory } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gold", 100), grant("potion", 3), grant("key", 1)]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.gold", 5)] } });
  await inventory.setDefinitions("project:p1:scope:production", '{"version":1,"items":"broken"}', { remove: [] });
  const next = { version: 1, items: [{ name: "gold", kind: "currency" }, { name: "potion", maxStack: 20 }, { name: "char.gold", kind: "currency", entity: "characters" }] };

  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next });
  assert.equal(check.status, 200);
  assert.deepEqual([check.body.valid, check.body.storedUnreadable, check.body.stacksDeleted], [true, true, []], JSON.stringify(check.body));
  assert.deepEqual(await stacksOf(app, alice), [], "while unreadable, no item exists");

  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: next })).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100], ["potion", 3]], "the stacks of named items stay; the key's go");
  assert.deepEqual(
    (await call(app, "GET", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET })).body.items.map((s: any) => [s.item, s.count]),
    [["char.gold", 5]]
  );
  // Readable again: check says so.
  assert.equal((await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next })).body.storedUnreadable, false);
});

// --- privacy -------------------------------------------------------------------------

test("a player's export lists every stack they and their entities hold; deleting the account removes them all", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gold", 10), grant("relic", 1)]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.gold", 4)] } });
  const exported = (await call(app, "GET", "/api/player/export", { session: alice.session })).body;
  assert.deepEqual(exported.inventory.map((s: any) => [s.item, s.count]), [["gold", 10], ["relic", 1]]);
  assert.deepEqual(exported.entities.map((e: any) => [e.entityId, e.inventory.map((s: any) => [s.item, s.count])]), [[hero, [["char.gold", 4]]]]);

  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  const after = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
  assert.deepEqual([after.inventory, after.entities], [[], undefined]);

  // The studio's server erasing a player removes them too.
  const bob = await signIn(app, "bob");
  await serverChange(app, bob, [grant("gold", 3)]);
  assert.equal((await call(app, "DELETE", bob.server, { key: SECRET })).status, 200);
  assert.deepEqual((await call(app, "GET", `${bob.server}/export`, { key: SECRET })).body.inventory, []);
});

test("deleting an entity deletes the stacks it held, and only its own", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  const other = await character(app, alice);
  for (const id of [hero, other]) {
    await call(app, "POST", `${alice.server}/entities/characters/${id}/inventory`, { key: SECRET, body: { operations: [grant("char.gold", 9)] } });
  }
  await serverChange(app, alice, [grant("gold", 1)]);
  assert.equal((await call(app, "DELETE", `/api/player/entities/characters/${hero}`, { session: alice.session })).status, 200);
  const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
  assert.deepEqual(left.entities.map((e: any) => e.entityId), [other]);
  assert.deepEqual(left.inventory.map((s: any) => s.item), ["gold"]);
});

// --- bounds and rate limits -------------------------------------------------------------

test("every change is bounded and checked before any work, and every refusal names its rule", async () => {
  let applied = 0;
  const { app } = setup({ wrapInventory: (store) => ({ ...store, apply: (...args) => (applied++, store.apply(...args)) }) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const cases: [unknown, string, Record<string, unknown>][] = [
    [{}, "invalid_body", {}],
    [{ operations: [] }, "invalid_body", {}],
    [{ operations: "grant" }, "invalid_body", {}],
    [{ operations: [grant("gold", 1)], dryRun: true }, "unknown_field", { field: "dryRun" }],
    [{ operations: [{ ...grant("gold", 1), note: "x" }] }, "unknown_field", { field: "note", index: 0 }],
    [{ operations: [grant("gold", 1), 7] }, "invalid_operation", { index: 1 }],
    [{ operations: [{ op: "give", item: "gold", amount: 1 }] }, "invalid_operation", { index: 0 }],
    [{ operations: [{ op: "grant", item: "../gold", amount: 1 }] }, "invalid_item_name", { index: 0 }],
    [{ operations: [grant("gold", 1), consume("gold", 1)] }, "duplicate_item", { index: 1, item: "gold" }],
    [{ operations: Array.from({ length: MAX_INVENTORY_OPERATIONS + 1 }, (_, i) => grant(`i${i}`, 1)) }, "too_many_operations", { limit: MAX_INVENTORY_OPERATIONS }],
  ];
  for (const [body, code, extra] of cases) {
    const res = await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.code, code, JSON.stringify(body));
    for (const [field, value] of Object.entries(extra)) assert.deepEqual(res.body[field], value, `${code}: ${field}`);
  }
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, raw: "{" })).body.code, "invalid_json");
  assert.equal((await call(app, "PUT", `${alice.server}/inventory`, { key: SECRET, body: {} })).status, 405);
  assert.equal(applied, 0, "no refused request reached the store");
});

test("each operation in a change spends one request of the caller's budget", async () => {
  const { app } = setup({ limits: { serverPerMinute: 6 } });
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await serverChange(app, alice, [grant("gold", 1000)])).status, 200);
  // One request so far; five operations spend five, which is the budget.
  const five = await serverChange(app, alice, [grant("gems", 1), grant("key", 1), grant("relic", 1), grant("potion", 1), consume("gold", 1)]);
  assert.equal(five.status, 200, JSON.stringify(five.body));
  const next = await serverChange(app, alice, [grant("gold", 1)]);
  assert.deepEqual([next.status, next.body.code], [429, "rate_limited"]);
});

test("each inventory route takes exactly one kind of key", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  for (const key of [SECRET, ADMIN]) {
    for (const method of ["GET", "POST"]) {
      const res = await call(app, method, "/api/player/inventory", { key, session: alice.session, body: method === "POST" ? { operations: [grant("gold", 1)] } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], `${key} ${method}`);
    }
  }
  for (const key of [PUBLIC, ADMIN]) {
    for (const method of ["GET", "POST"]) {
      const res = await call(app, method, `${alice.server}/inventory`, { key, session: alice.session, body: method === "POST" ? { operations: [grant("gold", 1)] } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${key} ${method}`);
    }
  }
  assert.deepEqual(await stacksOf(app, alice), []);
});

// --- part 2: history, timed items, bundles, consumeGrants, purchase limits ----------------------

test("players read the new catalog fields; every one not set is null", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const items = (await call(app, "GET", "/api/catalog", { session: alice.session })).body.items;
  const starter = items.find((i: any) => i.name === "starter");
  assert.deepEqual([starter.contents, starter.purchaseLimit, starter.duration, starter.consumeGrants], [{ gold: 1000, potion: 5, boost: 2 }, { count: 1, per: "ever" }, null, null]);
  assert.equal(items.find((i: any) => i.name === "membership").duration, 2592000);
  assert.deepEqual(items.find((i: any) => i.name === "bond").consumeGrants, { membership: 1 });
});

test("every change is in the holder's history, newest first, paged with before; a player reads their own, a server anyone's", async () => {
  const { app, advance } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 120)]);
  advance(1000);
  await playerChange(app, alice, [purchase("potion", 2)]);
  const own = { session: alice.session };
  assert.deepEqual(await historyOf(app, "/api/player/inventory", own), [
    ["player", "pay", "gold", -100, 20, "potion"],
    ["player", "purchase", "potion", 2, 2, null],
    ["server", "grant", "gold", 120, 120, null],
  ]);
  const page = (await call(app, "GET", "/api/player/inventory/history?limit=2", own)).body;
  assert.deepEqual(Object.keys(page.entries[0]).sort(), ["actor", "at", "count", "delta", "expiresAt", "instance", "item", "op", "ref"]);
  assert.equal(page.entries[0].instance, null);
  assert.equal(typeof page.next, "string");
  const rest = (await call(app, "GET", `/api/player/inventory/history?limit=2&before=${page.next}`, own)).body;
  assert.deepEqual([rest.entries.map((e: any) => e.op), rest.next], [["grant"], null]);
  assert.deepEqual(await historyOf(app, `${alice.server}/inventory`, { key: SECRET }), await historyOf(app, "/api/player/inventory", own));
  // Bounds, before any work.
  for (const [query, code] of [["limit=0", "invalid_limit"], ["limit=101", "invalid_limit"], ["limit=x", "invalid_limit"], ["before=abc", "invalid_cursor"], ["before=-1", "invalid_cursor"], ["after=1", "unknown_parameter"]]) {
    const res = await call(app, "GET", `/api/player/inventory/history?${query}`, own);
    assert.deepEqual([res.status, res.body.code], [400, code], query);
  }
  assert.equal((await call(app, "POST", "/api/player/inventory/history", own)).status, 405);
  assert.equal((await call(app, "GET", "/api/player/inventory/history/x", own)).status, 404);
});

test("the history cursor is opaque and its holder's own: it never shows how many writes the whole service made", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  for (let i = 0; i < 3; i++) await serverChange(app, alice, [grant("gold", 1)]);
  await serverChange(app, bob, [grant("gold", 1)]);
  const own = { session: alice.session };
  const first = (await call(app, "GET", "/api/player/inventory/history?limit=1", own)).body;
  assert.match(first.next, /^[A-Za-z0-9_-]{48}$/);
  assert.ok(!/^\d+$/.test(first.next), "no sequence number");
  assert.equal(first.entries[0].id, undefined, "no entry carries one either");
  const second = (await call(app, "GET", `/api/player/inventory/history?limit=1&before=${first.next}`, own)).body;
  assert.deepEqual(second.entries.map((e: any) => e.count), [2]);
  // Another holder's cursor, a changed one, or a bare number is no cursor at all.
  const forged = first.next.slice(0, -2) + (first.next.endsWith("AA") ? "BB" : "AA");
  for (const [cursor, options] of [[first.next, { session: bob.session }], [forged, own], ["5", own]] as const) {
    const res = await call(app, "GET", `/api/player/inventory/history?before=${cursor}`, options);
    assert.deepEqual([res.status, res.body.code], [400, "invalid_cursor"], cursor);
  }
  const fromServer = await call(app, "GET", `${alice.server}/inventory/history?limit=1&before=${first.next}`, { key: SECRET });
  assert.deepEqual(fromServer.body.entries.map((e: any) => e.count), [2], "the same holder through the server's route");
});

test("history never reaches another player, entity, scope or project", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  await configure(app, { catalog: SHOP, key: OTHER_ADMIN });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gold", 1)]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.gold", 3)] } });
  assert.deepEqual(await historyOf(app, "/api/player/inventory", { session: bob.session }), []);
  assert.deepEqual(await historyOf(app, `${alice.server}/inventory`, { key: OTHER_SECRET }), [], "another project's key names Alice in its own project");
  assert.deepEqual(await historyOf(app, `${alice.server}/inventory`, { key: SECRET, scope: "editor" }), []);
  // The entity's history is its own, and the player's is not the entity's.
  assert.deepEqual(await historyOf(app, `/api/player/entities/characters/${hero}/inventory`, { session: alice.session }), [["server", "grant", "char.gold", 3, 3, null]]);
  assert.deepEqual((await historyOf(app, "/api/player/inventory", { session: alice.session })).map((e: any) => e[2]), ["gold"]);
  assert.equal((await call(app, "GET", `/api/player/entities/characters/${hero}/inventory/history`, { session: bob.session })).body.code, "not_found");
  assert.equal((await call(app, "GET", `/api/player/entities/characters/${hero}/inventory/other`, { session: alice.session })).status, 404);
});

test("a timed item: granted or bought it runs from when it runs out, ten years ahead at most; expired it is absent", async () => {
  const { app, advance, now } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const start = now();
  const at = (ms: number) => new Date(start + ms).toISOString();
  await serverChange(app, alice, [grant("gems", 1000), grant("boost", 2)]);
  assert.deepEqual(await timedOf(app, alice), [["boost", 1, true, at(2 * HOUR)], ["gems", 1000, true, null]]);
  advance(HOUR);
  const bought = await playerChange(app, alice, [purchase("membership", 1)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  await serverChange(app, alice, [grant("boost", 1)]);
  assert.deepEqual(await timedOf(app, alice), [["boost", 1, true, at(3 * HOUR)], ["gems", 500, true, null], ["membership", 1, true, at(HOUR + 30 * DAY)]]);
  // Ten years ahead at most: refused whole, naming the limit in seconds.
  const tooLong = await serverChange(app, alice, [grant("gems", 1), grant("membership", 122)]);
  assert.deepEqual([tooLong.status, tooLong.body.code, tooLong.body.index, tooLong.body.item, tooLong.body.max], [409, "duration_limit", 1, "membership", MAX_ITEM_DURATION]);
  // Run out: absent for the player and the server alike, and a grant counts from now.
  advance(3 * HOUR);
  assert.deepEqual((await call(app, "GET", "/api/player/inventory", { session: alice.session })).body.items.map((s: any) => s.item), ["gems", "membership"]);
  const again = await serverChange(app, alice, [grant("boost", 1)]);
  assert.deepEqual(again.body.items.map((s: any) => [s.item, s.count, s.active, s.expiresAt]), [["boost", 1, true, at(5 * HOUR)]]);
  assert.deepEqual((await historyOf(app, `${alice.server}/inventory`, { key: SECRET }))[0], ["server", "grant", "boost", 3600, 1, null]);
});

test("a timed item is never consumed; only the game's server revokes it, which is recorded", async () => {
  const { app, advance } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("boost", 1), grant("potion", 1)]);
  for (const change of [serverChange, playerChange]) {
    const res = await change(app, alice, [consume("boost", 1)]);
    assert.deepEqual([res.status, res.body.code, res.body.index, res.body.item], [400, "not_consumable", 0, "boost"]);
  }
  const byPlayer = await playerChange(app, alice, [revoke("boost")]);
  assert.deepEqual([byPlayer.status, byPlayer.body.code], [403, "server_only"]);
  const notTimed = await serverChange(app, alice, [revoke("potion")]);
  assert.deepEqual([notTimed.status, notTimed.body.code, notTimed.body.item], [400, "not_timed", "potion"]);
  for (const body of [{ ...revoke("boost"), amount: 1 }, { op: "revoke" }]) {
    assert.equal((await serverChange(app, alice, [body])).status, 400, JSON.stringify(body));
  }
  advance(600_000);
  const revoked = await serverChange(app, alice, [revoke("boost")]);
  assert.deepEqual(revoked.body.items.map((s: any) => [s.item, s.count, s.active, s.expiresAt]), [["boost", 0, false, null]]);
  assert.deepEqual(await timedOf(app, alice), [["potion", 1, true, null]]);
  assert.deepEqual((await historyOf(app, `${alice.server}/inventory`, { key: SECRET }))[0], ["server", "revoke", "boost", -3000, 0, null]);
  assert.equal((await serverChange(app, alice, [revoke("boost")])).status, 200, "revoking what is not held changes nothing");
});

test("a bundle grants its contents, its price paid once per bundle; it is never held, and only a server grants it", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gems", 150)]);
  const bought = await playerChange(app, alice, [purchase("starter", 1)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count]), [["gold", 1000], ["potion", 5], ["boost", 1], ["gems", 50]]);
  assert.deepEqual((await stacksOf(app, alice)).map((s: any) => s[0]), ["boost", "gems", "gold", "potion"], "the bundle itself is never held");
  assert.deepEqual((await historyOf(app, "/api/player/inventory", { session: alice.session })).slice(0, 4), [
    ["player", "pay", "gems", -100, 50, "starter"],
    ["player", "bundle", "boost", 7200, 1, "starter"],
    ["player", "bundle", "potion", 5, 5, "starter"],
    ["player", "bundle", "gold", 1000, 1000, "starter"],
  ]);
  assert.deepEqual((await playerChange(app, alice, [grant("starter", 1)])).body.code, "server_only");
  assert.deepEqual((await serverChange(app, alice, [consume("starter", 1)])).body.code, "not_consumable");
  // A server grants one the same way, paying nothing; its contents keep their caps.
  assert.deepEqual((await serverChange(app, alice, [grant("starter", 4)])).body.code, "stack_limit");
  assert.equal((await serverChange(app, alice, [grant("starter", 1)])).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["boost", 1], ["gems", 50], ["gold", 2000], ["potion", 10]]);
  // An entity's bundle grants the entity's items.
  const kit = await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.kit", 2)] } });
  assert.deepEqual(kit.body.items.map((s: any) => [s.item, s.count]), [["char.gold", 100]]);
});

test("consuming an item with consumeGrants grants them in the same step, as the player's own use", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("chest", 2), grant("bond", 1)]);
  const opened = await playerChange(app, alice, [consume("chest", 2)]);
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  assert.deepEqual(opened.body.items.map((s: any) => [s.item, s.count]), [["chest", 0], ["gold", 500], ["potion", 2]]);
  assert.deepEqual((await historyOf(app, "/api/player/inventory", { session: alice.session })).slice(0, 3), [
    ["player", "use", "potion", 2, 2, "chest"],
    ["player", "use", "gold", 500, 500, "chest"],
    ["player", "consume", "chest", -2, 0, null],
  ]);
  // A bond is the server's to consume; it becomes 30 days of membership.
  assert.equal((await playerChange(app, alice, [consume("bond", 1)])).body.code, "server_only");
  const used = await serverChange(app, alice, [consume("bond", 1)]);
  assert.deepEqual(used.body.items.map((s: any) => [s.item, s.count, s.active]), [["bond", 0, false], ["membership", 1, true]]);
});

test("a purchase limit holds per holder and UTC period, and is refused naming the limit", async () => {
  const { app, advance, now } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  for (const player of [alice, bob]) await serverChange(app, player, [grant("gold", 1000), grant("gems", 1000)]);
  assert.equal((await playerChange(app, alice, [purchase("deal", 2)])).status, 200);
  const refused = await playerChange(app, alice, [purchase("potion", 1), purchase("deal", 1)]);
  assert.deepEqual([refused.status, refused.body.code, refused.body.index, refused.body.item, refused.body.limit, refused.body.per], [409, "purchase_limit", 1, "deal", 2, "daily"]);
  assert.deepEqual(await stacksOf(app, alice), [["deal", 2], ["gems", 1000], ["gold", 980]], "nothing of the refused request changed");
  assert.equal((await playerChange(app, bob, [purchase("deal", 2)])).status, 200, "another player's own");
  // A server's grant never counts; the limit is on buying, the server's purchases included.
  assert.equal((await serverChange(app, alice, [grant("deal", 5)])).status, 200);
  assert.equal((await serverChange(app, alice, [purchase("deal", 1)])).body.code, "purchase_limit");
  // The next UTC day starts over (the clock starts at noon).
  advance(12 * HOUR);
  assert.equal(new Date(now()).getUTCHours(), 0);
  assert.equal((await playerChange(app, alice, [purchase("deal", 2)])).status, 200);
  // Once ever is once ever.
  assert.equal((await playerChange(app, alice, [purchase("starter", 1)])).status, 200);
  advance(400 * DAY);
  assert.deepEqual((await playerChange(app, alice, [purchase("starter", 1)])).body.code, "purchase_limit");
});

test("two purchases at once never pass a purchase limit together", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 1000)]);
  const results = await Promise.all(Array.from({ length: 10 }, () => playerChange(app, alice, [purchase("deal", 1)])));
  assert.equal(results.filter((r) => r.status === 200).length, 2, JSON.stringify(results.map((r) => r.body.code)));
  assert.ok(results.every((r) => r.status === 200 || r.body.code === "purchase_limit"));
  assert.deepEqual(await stacksOf(app, alice), [["deal", 2], ["gold", 980]]);
});

test("a catalog change records the stacks it removes in their holders' history; a timed or bundle change counts as a removal", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 5), grant("boost", 1), grant("chest", 1)]);
  // The boost stops being timed, the chest becomes a bundle: both lose their stacks, like a removed item.
  const next = { ...SHOP, items: SHOP.items.map((i) => (i.name === "boost" ? { name: "boost" } : i.name === "chest" ? { name: "chest", contents: { gold: 1 } } : i)) };
  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next });
  assert.deepEqual(check.body.stacksDeleted, ["boost", "chest"]);
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: next })).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 5]]);
  const removed = (await historyOf(app, "/api/player/inventory", { session: alice.session })).filter((e: any) => e[1] === "removed");
  assert.deepEqual(removed, [["admin", "removed", "chest", -1, 0, null], ["admin", "removed", "boost", -3600, 0, null]]);
});

test("history and purchase counts are exported and go with the account and with an entity", async () => {
  const { app } = setup();
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [grant("gold", 100), grant("boost", 1)]);
  await playerChange(app, alice, [purchase("deal", 1)]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [grant("char.kit", 1)] } });
  const exported = (await call(app, "GET", "/api/player/export", { session: alice.session })).body;
  assert.deepEqual(exported.inventoryHistory.map((e: any) => [e.op, e.item]), [["pay", "gold"], ["purchase", "deal"], ["grant", "boost"], ["grant", "gold"]]);
  assert.deepEqual(exported.purchaseCounts.map((c: any) => [c.item, c.count]), [["deal", 1]]);
  assert.ok(exported.inventory.find((s: any) => s.item === "boost").expiresAt);
  assert.deepEqual(exported.entities[0].inventoryHistory.map((e: any) => [e.op, e.item, e.ref]), [["bundle", "char.gold", "char.kit"]]);

  assert.equal((await call(app, "DELETE", `/api/player/entities/characters/${hero}`, { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.entities, undefined, "nothing of the entity is left");
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  const after = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
  assert.deepEqual([after.inventory, after.inventoryHistory, after.purchaseCounts, after.entities], [[], [], [], undefined]);
});

// --- writes that land after a deletion ---------------------------------------------------

/**
 * Holds the first call of a store method that passes through it, once armed, until `open()`: a request that
 * passed its session check and has not written yet. `reached` resolves once that call is waiting.
 */
function gate() {
  let armed = false;
  let open = () => {};
  let arrived = () => {};
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    arm: () => void (armed = true),
    get armed() {
      return armed;
    },
    reached,
    open: () => open(),
    async pass() {
      if (!armed) return;
      armed = false;
      arrived();
      await opened;
    },
  };
}

/** The store's `apply`, held before its write (`held`) and, for the call that was held, after it (`landed`). */
function twoGates(store: InventoryStore, held: ReturnType<typeof gate>, landed: ReturnType<typeof gate>): InventoryStore {
  return {
    ...store,
    apply: async (...args) => {
      const late = held.armed;
      await held.pass();
      const result = await store.apply(...args);
      if (late) await landed.pass();
      return result;
    },
  };
}

test("a late grant or purchase never mixes into the same id's new account: the new account's stacks are its own alone", async () => {
  const held = gate();
  const landed = gate();
  const { app, advance } = setup({ wrapInventory: (store) => twoGates(store, held, landed) });
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 100)]);
  held.arm();
  landed.arm();
  // The game server posts the old account's loot: 50 gold and a potion bought with it.
  const late = serverChange(app, alice, [grant("gold", 50), purchase("potion", 1)]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  const again = await signIn(app, "alice");
  held.open();
  await landed.reached;
  // The late change is in; before it is checked, the new account gets its first gold and spends it.
  const first = await serverChange(app, again, [grant("gold", 60)]);
  assert.deepEqual(first.body.items.map((s: any) => [s.item, s.count]), [["gold", 60]], "nothing of the late change is built on");
  const bought = await playerChange(app, again, [purchase("potion", 1)]);
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count]), [["potion", 1], ["gold", 10]], "the late potion is never the new account's");
  landed.open();
  assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"]);
  assert.deepEqual(await stacksOf(app, again), [["gold", 10], ["potion", 1]]);
});

test("a late request of a deleted account removes only what it wrote, never what the same id wrote after signing in again", async () => {
  for (const sameItem of [false, true]) {
    const held = gate();
    const landed = gate();
    const { app, advance } = setup({ wrapInventory: (store) => twoGates(store, held, landed) });
    await configure(app);
    const alice = await signIn(app, "alice");
    held.arm();
    landed.arm();
    const late = serverChange(app, alice, [grant("gold", 7), grant("relic", 1)]);
    await held.reached;
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(1000);
    const again = await signIn(app, "alice");
    assert.equal((await serverChange(app, again, [grant("key", 2)])).status, 200);
    held.open();
    await landed.reached;
    // The old request's stacks are in; before its check runs, the new account gets the same item, or another.
    advance(1000);
    assert.equal((await serverChange(app, again, [grant(sameItem ? "gold" : "gems", 3)])).status, 200);
    landed.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(sameItem));
    assert.deepEqual(await stacksOf(app, again), sameItem ? [["gold", 3], ["key", 2]] : [["gems", 3], ["key", 2]], String(sameItem));
  }
});

test("a late purchase of a limited bundle never mixes its history or purchase count into the same id's new account", async () => {
  const held = gate();
  const landed = gate();
  const { app, advance } = setup({ wrapInventory: (store) => twoGates(store, held, landed) });
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  held.arm();
  landed.arm();
  // The old account's loot buys the once-ever starter pack and today's deals; the game server sends it late.
  const late = serverChange(app, alice, [grant("gems", 500), grant("gold", 100), purchase("starter", 1), purchase("deal", 2)]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  const again = await signIn(app, "alice");
  held.open();
  await landed.reached;
  // The late change is in; before it is checked, the new account gets gems and buys the pack itself.
  await serverChange(app, again, [grant("gems", 100), grant("gold", 20)]);
  const own = await playerChange(app, again, [purchase("starter", 1), purchase("deal", 2)]);
  assert.equal(own.status, 200, `the old account's purchases count toward no limit of the new one: ${JSON.stringify(own.body)}`);
  landed.open();
  assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"]);
  const exported = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body;
  assert.deepEqual(exported.purchaseCounts.map((c: any) => [c.item, c.count]), [["deal", 2], ["starter", 1]]);
  assert.deepEqual(
    exported.inventoryHistory.map((e: any) => [e.actor, e.op, e.item]),
    [
      ["player", "pay", "gold"],
      ["player", "purchase", "deal"],
      ["player", "pay", "gems"],
      ["player", "bundle", "boost"],
      ["player", "bundle", "potion"],
      ["player", "bundle", "gold"],
      ["server", "grant", "gold"],
      ["server", "grant", "gems"],
    ],
    "the new account's own entries, and nothing of the late request"
  );
});

test("with the log in the stores' database, a late purchase writes no history and counts toward no limit", async () => {
  const held = gate();
  const { app } = setup({ privacyInDatabase: true, wrapInventory: (store) => ({ ...store, apply: async (...args) => (await held.pass(), store.apply(...args)) }) });
  await configure(app, { catalog: SHOP });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 100)]);
  held.arm();
  const late = serverChange(app, alice, [purchase("deal", 1)]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  held.open();
  assert.deepEqual([(await late).status, (await late).body.code], [409, "account_being_deleted"]);
  const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
  assert.deepEqual([left.inventory, left.inventoryHistory, left.purchaseCounts], [[], [], []]);
});

test("a late change to a deleted account's entity is removed with it", async () => {
  const held = gate();
  const { app } = setup({ wrapInventory: (store) => ({ ...store, apply: async (...args) => (await held.pass(), store.apply(...args)) }) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  held.arm();
  const late = call(app, "POST", `/api/player/entities/characters/${hero}/inventory`, { session: alice.session, body: { operations: [purchase("sword.iron", 1)] } });
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  held.open();
  // The entity went with the account before the change reached the store: nothing lands under it, and the
  // request is told the account is gone.
  assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"]);
  const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
  assert.deepEqual([left.inventory, left.entities], [[], undefined]);
});

test("with the log in the stores' database, a late change is refused in its own step: it never lands, not even for a moment", async () => {
  const held = gate();
  const landed: string[] = [];
  const { app } = setup({
    privacyInDatabase: true,
    wrapInventory: (store) => ({ ...store, apply: async (...args) => (await held.pass(), store.apply(...args).then((r) => (landed.push("inventory"), r))) }),
  });
  await configure(app);
  const alice = await signIn(app, "alice");
  held.arm();
  const late = serverChange(app, alice, [grant("gold", 9)]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  held.open();
  assert.deepEqual([(await late).status, (await late).body.code], [409, "account_being_deleted"]);
  assert.deepEqual(landed, []);
  assert.deepEqual(await stacksOf(app, alice), []);
});

test("a returning player's stacks stay theirs after the privacy log is pruned past their deletion record", async () => {
  // The id's live rows carry the generation of its newest account_deleted record. Were that record pruned, the
  // stacks would read as another generation's: a purchase refused for gold the player holds, a grant overwriting it.
  const { app, privacy, advance, now } = setup({ privacyInDatabase: true });
  await configure(app);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 7)]);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  let again = await signIn(app, "alice");
  assert.deepEqual((await serverChange(app, again, [grant("gold", 1000)])).body.items.map((s: any) => [s.item, s.count]), [["gold", 1000]]);

  advance(PRIVACY_RECORD_RETENTION_MS + 60_000);
  await privacy!.prune(new Date(now() - PRIVACY_RECORD_RETENTION_MS).toISOString());
  again = await signIn(app, "alice");

  assert.deepEqual((await call(app, "GET", "/api/player/inventory", { session: again.session })).body.items.map((s: any) => [s.item, s.count]), [["gold", 1000]]);
  const bought = await playerChange(app, again, [purchase("potion", 1)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count]), [["potion", 1], ["gold", 950]], "paid from the gold held");
  const granted = await serverChange(app, again, [grant("gold", 5)]);
  assert.deepEqual(granted.body.items.map((s: any) => [s.item, s.count]), [["gold", 955]], "added to, never overwriting");
  assert.deepEqual(await stacksOf(app, again), [["gold", 955], ["potion", 1]]);
});

test("whether a late change is late never depends on how far apart two instances' clocks are", async () => {
  for (const skew of [-60_000, 60_000]) {
    const held = gate();
    const { app, advance } = setup({ wrapInventory: (store) => ({ ...store, apply: async (...args) => (await held.pass(), store.apply(...args)) }) });
    await configure(app);
    const alice = await signIn(app, "alice");
    // The game server's request starts on an instance whose clock is a minute off from the one that deletes.
    advance(skew);
    held.arm();
    const late = serverChange(app, alice, [grant("gold", 9)]);
    await held.reached;
    advance(-skew);
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(skew);
    held.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(skew));
    assert.deepEqual(await stacksOf(app, alice), [], String(skew));
    // And a server's change that begins once the deletion is over is the next account's, at once, either way.
    assert.equal((await serverChange(app, alice, [grant("gold", 4)])).status, 200, String(skew));
    assert.deepEqual(await stacksOf(app, alice), [["gold", 4]], String(skew));
  }
});

// --- part 2, phase 2: instances, items whose units each have an id and data --------------------

const GEAR = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "potion", maxStack: 20, consume: "player" },
    { name: "sword", instanced: true, maxStack: 50, price: { gold: 10 }, data: { level: 1 }, consume: "player" },
    { name: "relic", instanced: true, maxStack: 5 },
    { name: "kit", price: { gold: 1 }, contents: { sword: 3, gold: 5 } },
    { name: "chest", maxStack: 30, consumeGrants: { sword: 2 }, consume: "player" },
    { name: "char.blade", instanced: true, entity: "characters", maxStack: 10, data: { edge: 1 } },
    ...Array.from({ length: 10 }, (_, i) => ({ name: `gem${i}`, instanced: true, maxStack: 50 })),
  ],
};
const INSTANCE_ID = /^ins_[A-Za-z0-9_-]{22}$/;
const NOBODYS = "ins_AAAAAAAAAAAAAAAAAAAAAA";
const forge = (item: string, amount: number, data?: unknown) => ({ op: "grant", item, amount, ...(data !== undefined ? { data } : {}) });
const consumeIds = (item: string, instances: unknown) => ({ op: "consume", item, instances });
const update = (instance: string, change: Record<string, unknown>) => ({ op: "update", instance, ...change });
/** A holder's instances of `item`, as `path` (an inventory route) answers them. */
const instancesAt = async (app: App, path: string, item: string, options: Options = { key: SECRET }): Promise<any[]> =>
  (await call(app, "GET", path, options)).body.items.find((s: any) => s.item === item)?.instances ?? [];
const idsAt = async (app: App, path: string, item: string, options?: Options): Promise<string[]> => (await instancesAt(app, path, item, options)).map((i) => i.id);
/** A holder's history as [actor, op, item, delta, instance], newest first. */
const instanceHistoryOf = async (app: App, path: string, options: Options = { key: SECRET }) =>
  (await call(app, "GET", `${path}/history`, options)).body.entries.map((e: any) => [e.actor, e.op, e.item, e.delta, e.instance]);

test("a late write landing after the same id's new account wrote the same instanced item never takes the new account's instances", async () => {
  const held = gate();
  // Only the held gate: the late write is refused in the store, so it never reaches a gate after its write.
  const { app, advance } = setup({ wrapInventory: (store) => twoGates(store, held, gate()) });
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  held.arm();
  // The old account's loot: a sword, held back until the new account has written its own.
  const late = serverChange(app, alice, [forge("sword", 1)]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  const again = await signIn(app, "alice");
  const own = await serverChange(app, again, [forge("sword", 2), forge("relic", 1)]);
  assert.equal(own.status, 200);
  const swords = (own.body.items as any[]).find((s) => s.item === "sword").instances.map((i: any) => i.id);
  held.open();
  // A row of a newer account under the id means the write is late: refused in its step, nothing written.
  assert.deepEqual([(await late).status, (await late).body.code], [409, "account_being_deleted"]);
  assert.deepEqual((await idsAt(app, `${again.server}/inventory`, "sword")).sort(), [...swords].sort());
  assert.deepEqual(await stacksOf(app, again), [["relic", 1], ["sword", 2]]);
});

test("a server grants instances with the catalog's data or its own; everyone reads them by when they were created, then id", async () => {
  const { app, advance, now } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  const granted = await serverChange(app, alice, [forge("sword", 2), forge("relic", 1, { name: "Old Relic", runes: [1, 2] }), grant("gold", 100), forge("gem0", 1)]);
  assert.equal(granted.status, 200, JSON.stringify(granted.body));
  const [swords, relics, gold, gem] = granted.body.items;
  assert.deepEqual([swords.item, swords.count, swords.instances.length], ["sword", 2, 2]);
  const created = new Date(now()).toISOString();
  for (const instance of swords.instances) {
    assert.deepEqual(Object.keys(instance).sort(), ["bound", "createdAt", "data", "id", "version"]);
    assert.ok(INSTANCE_ID.test(instance.id), instance.id);
    assert.deepEqual([instance.data, instance.version, instance.bound, instance.createdAt], [{ level: 1 }, 1, false, created]);
  }
  assert.deepEqual(relics.instances.map((i: any) => i.data), [{ name: "Old Relic", runes: [1, 2] }], "the server's own data");
  assert.deepEqual(gem.instances.map((i: any) => i.data), [{}], "no data in the catalog: {}");
  assert.equal(gold.instances, undefined, "only an instanced stack lists instances");
  // A player's purchase creates one with the catalog's data.
  advance(1000);
  const bought = await playerChange(app, alice, [purchase("sword", 1)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count, s.instances?.length]), [["sword", 3, 3], ["gold", 90, undefined]]);
  const listed = (await call(app, "GET", "/api/player/inventory", { session: alice.session })).body.items.find((s: any) => s.item === "sword");
  const firstTwo = swords.instances.map((i: any) => i.id).sort();
  assert.deepEqual(listed.instances.map((i: any) => i.id).slice(0, 2), firstTwo, "the same moment: by id");
  assert.equal(listed.instances[2].createdAt, new Date(now()).toISOString(), "the newest last");
  assert.deepEqual(listed.instances[2].data, { level: 1 });
  assert.deepEqual(listed.instances, await instancesAt(app, `${alice.server}/inventory`, "sword"), "the player reads what the server reads");
  // History names each instance; nothing else names one.
  const history = await instanceHistoryOf(app, `${alice.server}/inventory`);
  assert.deepEqual(history.slice(0, 2).map((e: any) => e.slice(0, 4)), [["player", "pay", "gold", -10], ["player", "purchase", "sword", 1]]);
  assert.deepEqual([history[0][4], history[1][4]], [null, listed.instances[2].id]);
  assert.equal(history.filter((e: any) => e[2] === "sword" && e[1] === "grant").length, 2);
});

test("only the game's server writes instance data or binds an instance: a player's grant with data, or update, is server_only", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [forge("sword", 1)]);
  const [id] = await idsAt(app, `${alice.server}/inventory`, "sword");
  const asPlayer = [[forge("sword", 1, { level: 99 })], [update(id, { data: { level: 99 } })], [update(id, { bound: false })], [update(NOBODYS, { bound: true })]];
  for (const operations of asPlayer) {
    const res = await playerChange(app, alice, operations);
    assert.deepEqual([res.status, res.body.code, res.body.index], [403, "server_only", 0], JSON.stringify(operations));
  }
  assert.deepEqual((await instancesAt(app, `${alice.server}/inventory`, "sword")).map((i) => [i.data, i.version, i.bound]), [[{ level: 1 }, 1, false]]);
});

test("a server's update replaces the data, binds or frees an instance, counts its version, and honours ifVersion", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [forge("sword", 2)]);
  const [id, other] = await idsAt(app, `${alice.server}/inventory`, "sword");
  const changed = await serverChange(app, alice, [update(id, { data: { level: 2, gems: ["ruby"] } })]);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.deepEqual(changed.body.items.map((s: any) => [s.item, s.count]), [["sword", 2]]);
  const after = changed.body.items[0].instances.find((i: any) => i.id === id);
  assert.deepEqual([after.data, after.version, after.bound], [{ level: 2, gems: ["ruby"] }, 2, false]);
  assert.equal((await serverChange(app, alice, [update(id, { bound: true })])).status, 200);
  const bound = (await instancesAt(app, `${alice.server}/inventory`, "sword")).find((i) => i.id === id);
  assert.deepEqual([bound.data, bound.version, bound.bound], [{ level: 2, gems: ["ruby"] }, 3, true], "binding keeps the data");
  const stale = await serverChange(app, alice, [update(other, { data: {} }), update(id, { bound: false, ifVersion: 2 })]);
  assert.deepEqual([stale.status, stale.body.code, stale.body.index, stale.body.instance, stale.body.version], [409, "version_conflict", 1, id, 3]);
  assert.equal((await instancesAt(app, `${alice.server}/inventory`, "sword")).find((i) => i.id === other).version, 1, "nothing of the refused request changed");
  // The server frees it again.
  assert.equal((await serverChange(app, alice, [update(id, { bound: false, ifVersion: 3 })])).status, 200);
  assert.deepEqual((await instancesAt(app, `${alice.server}/inventory`, "sword")).find((i) => i.id === id).bound, false);
  assert.deepEqual((await instanceHistoryOf(app, `${alice.server}/inventory`)).slice(0, 3), Array(3).fill(["server", "update", "sword", 0, id]));
  // An entity's instance is updated through the entity's inventory.
  const hero = await character(app, alice);
  const heroPath = `${alice.server}/entities/characters/${hero}/inventory`;
  await call(app, "POST", heroPath, { key: SECRET, body: { operations: [forge("char.blade", 1)] } });
  const [blade] = await idsAt(app, heroPath, "char.blade");
  assert.equal((await serverChange(app, alice, [update(blade, { bound: true })])).body.code, "not_found", "not the player's own");
  assert.equal((await call(app, "POST", heroPath, { key: SECRET, body: { operations: [update(blade, { bound: true })] } })).status, 200);
  assert.equal((await instancesAt(app, heroPath, "char.blade"))[0].bound, true);
});

test("a consume by id takes only the holder's own instances; anyone else's answers exactly like one that does not exist", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  await configure(app, { catalog: GEAR, key: OTHER_ADMIN });
  await configure(app, { catalog: GEAR, scope: "editor" });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const hero = await character(app, alice);
  const own = `${alice.server}/inventory`;
  await serverChange(app, alice, [forge("sword", 3), forge("relic", 1)]);
  await serverChange(app, bob, [forge("sword", 1)]);
  await serverChange(app, alice, [forge("sword", 1)], { key: OTHER_SECRET });
  await serverChange(app, alice, [forge("sword", 1)], { scope: "editor" });
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [forge("char.blade", 1)] } });
  const mine = await idsAt(app, own, "sword");
  const [relic] = await idsAt(app, own, "relic");
  const others = [
    ...(await idsAt(app, `${bob.server}/inventory`, "sword")),
    ...(await idsAt(app, own, "sword", { key: OTHER_SECRET })),
    ...(await idsAt(app, own, "sword", { key: SECRET, scope: "editor" })),
    ...(await idsAt(app, `${alice.server}/entities/characters/${hero}/inventory`, "char.blade")),
    relic,
  ];
  assert.equal(others.length, 5);
  /** A refusal with the id it names taken out: what it says about the instance, beyond the caller's own input. */
  const shape = (body: any, id: string) => ({ ...body, instance: undefined, error: String(body.error).replace(id, "<id>") });
  const absentAsPlayer = await playerChange(app, alice, [consumeIds("sword", [mine[0], NOBODYS])]);
  const absentAsServer = await serverChange(app, alice, [update(NOBODYS, { bound: true })]);
  assert.deepEqual([absentAsPlayer.status, absentAsPlayer.body.code, absentAsPlayer.body.index, absentAsPlayer.body.instance], [404, "not_found", 0, NOBODYS]);
  for (const id of others) {
    const asPlayer = await playerChange(app, alice, [consumeIds("sword", [mine[0], id])]);
    assert.deepEqual([asPlayer.status, shape(asPlayer.body, id)], [404, shape(absentAsPlayer.body, NOBODYS)], id);
    assert.equal(asPlayer.body.instance, id);
    // An update names no item: the relic is Alice's own, and only the others are absent for it.
    if (id === relic) continue;
    const asServer = await serverChange(app, alice, [update(id, { bound: true })]);
    assert.deepEqual([asServer.status, shape(asServer.body, id)], [404, shape(absentAsServer.body, NOBODYS)], id);
  }
  // Nothing anywhere changed.
  assert.deepEqual(await idsAt(app, own, "sword"), mine);
  assert.deepEqual((await instancesAt(app, `${bob.server}/inventory`, "sword")).map((i) => [i.version, i.bound]), [[1, false]]);
  assert.equal((await idsAt(app, own, "sword", { key: OTHER_SECRET })).length, 1);
  // The player's own: taken, and recorded by id.
  const used = await playerChange(app, alice, [consumeIds("sword", [mine[2], mine[0]])]);
  assert.equal(used.status, 200, JSON.stringify(used.body));
  assert.deepEqual(used.body.items.map((s: any) => [s.item, s.count, s.instances.map((i: any) => i.id)]), [["sword", 1, [mine[1]]]]);
  assert.deepEqual(
    (await instanceHistoryOf(app, own)).slice(0, 2).sort(),
    [["player", "consume", "sword", -1, mine[0]], ["player", "consume", "sword", -1, mine[2]]].sort()
  );
  assert.equal((await playerChange(app, alice, [consumeIds("sword", [mine[0]])])).body.code, "not_found", "taken once");
  // Who may consume is the item's rule, by id as by amount.
  assert.deepEqual((await playerChange(app, alice, [consumeIds("relic", [relic])])).body.code, "server_only");
  assert.equal((await serverChange(app, alice, [consumeIds("relic", [relic])])).status, 200);
  // Bob's inventory never lists Alice's.
  assert.deepEqual((await call(app, "GET", "/api/player/inventory", { session: bob.session })).body.items.map((s: any) => [s.item, s.count]), [["sword", 1]]);
});

test("instance operations are checked before any work: ids, data, and which items take them; every refusal names its rule", async () => {
  let applied = 0;
  const { app } = setup({ wrapInventory: (store) => ({ ...store, apply: (...args) => (applied++, store.apply(...args)) }) });
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [forge("sword", 2), grant("potion", 1), grant("gold", 1000), grant("chest", 20)]);
  const [a, b] = await idsAt(app, `${alice.server}/inventory`, "sword");
  const big = { text: "x".repeat(MAX_INSTANCE_DATA_BYTES) };
  const cases: [unknown[], string, Record<string, unknown>][] = [
    // An instanced item is consumed by id; only an instanced one takes ids or data.
    [[consume("sword", 1)], "instances_required", { index: 0, item: "sword" }],
    [[{ ...consumeIds("sword", [a]), amount: 1 }], "instances_required", { index: 0, item: "sword" }],
    [[consumeIds("potion", [a])], "not_instanced", { index: 0, item: "potion" }],
    [[forge("potion", 1, { a: 1 })], "not_instanced", { index: 0, item: "potion" }],
    // Ids: shaped like one, 1-25 per consume, each once per request.
    [[consumeIds("sword", [])], "invalid_instance", { index: 0 }],
    [[consumeIds("sword", "ins_x")], "invalid_instance", { index: 0 }],
    [[consumeIds("sword", ["nope"])], "invalid_instance", { index: 0 }],
    [[update("ent_AAAAAAAAAAAAAAAAAAAAAA", { bound: true })], "invalid_instance", { index: 0 }],
    [[{ op: "update", bound: true }], "invalid_instance", { index: 0 }],
    [
      [consumeIds("sword", Array.from({ length: MAX_INSTANCES_PER_REQUEST + 1 }, (_, i) => `ins_${String(i).padStart(22, "0")}`))],
      "too_many_instances",
      { index: 0, limit: MAX_INSTANCES_PER_REQUEST },
    ],
    [[consumeIds("sword", [a, a])], "duplicate_instance", { index: 0, instance: a }],
    [[consumeIds("sword", [a]), update(a, { bound: true })], "duplicate_instance", { index: 1, instance: a }],
    [[update(b, { bound: true }), update(b, { data: {} })], "duplicate_instance", { index: 1, instance: b }],
    // Data: a JSON object of at most 4 KB.
    [[forge("sword", 1, "text")], "invalid_instance_data", { index: 0, maxBytes: MAX_INSTANCE_DATA_BYTES }],
    [[forge("sword", 1, [1])], "invalid_instance_data", { index: 0 }],
    [[forge("sword", 1, null)], "invalid_instance_data", { index: 0 }],
    [[forge("sword", 1, big)], "invalid_instance_data", { index: 0, maxBytes: MAX_INSTANCE_DATA_BYTES }],
    [[update(a, { data: big })], "invalid_instance_data", { index: 0 }],
    [[update(a, { data: 7 })], "invalid_instance_data", { index: 0 }],
    // An update changes something, exactly as asked.
    [[update(a, {})], "invalid_operation", { index: 0 }],
    [[update(a, { bound: 1 })], "invalid_operation", { index: 0 }],
    [[update(a, { data: {}, ifVersion: 0 })], "invalid_if_version", { index: 0 }],
    [[update(a, { data: {}, ifVersion: "1" })], "invalid_if_version", { index: 0 }],
    [[{ ...update(a, { bound: true }), item: "sword" }], "unknown_field", { index: 0, field: "item" }],
    [[{ ...purchase("sword", 1), data: {} }], "unknown_field", { index: 0, field: "data" }],
    [[{ ...consumeIds("sword", [a]), data: {} }], "unknown_field", { index: 0, field: "data" }],
    [[{ ...grant("gold", 1), instances: [a] }], "unknown_field", { index: 0, field: "instances" }],
    // At most 25 instances created by one request, bundles and consumeGrants included.
    [[forge("sword", MAX_INSTANCES_PER_REQUEST + 1)], "too_many_instances", { index: 0, limit: MAX_INSTANCES_PER_REQUEST }],
    [[forge("sword", 20), grant("kit", 2)], "too_many_instances", { index: 1, limit: MAX_INSTANCES_PER_REQUEST }],
    [[consume("chest", 13)], "too_many_instances", { index: 0, limit: MAX_INSTANCES_PER_REQUEST }],
    [[forge("relic", 2), forge("gem0", 2), forge("gem1", MAX)], "too_many_instances", { index: 2 }],
  ];
  const before = applied;
  for (const [operations, code, extra] of cases) {
    const res = await serverChange(app, alice, operations);
    assert.deepEqual([res.status, res.body.code], [400, code], JSON.stringify(operations).slice(0, 200));
    for (const [field, value] of Object.entries(extra)) assert.deepEqual(res.body[field], value, `${code}: ${field}`);
  }
  // A player's purchase is bounded the same way.
  assert.equal((await playerChange(app, alice, [purchase("sword", MAX_INSTANCES_PER_REQUEST + 1)])).body.code, "too_many_instances");
  assert.equal(applied, before, "no refused request reached the store");
  // The bounds themselves are fine.
  const exact = { text: "x".repeat(MAX_INSTANCE_DATA_BYTES - 11) };
  assert.equal((await serverChange(app, alice, [forge("sword", MAX_INSTANCES_PER_REQUEST - 2, exact), forge("relic", 2)])).status, 200);
  assert.equal((await serverChange(app, alice, [update(a, { data: exact, bound: true, ifVersion: 1 })])).status, 200);
});

test("a holder has at most 500 instances: purchases at once never pass it together, and taking away makes room", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 1000)]);
  // 495 instances: nine gems in full, and most of a tenth.
  for (let gem = 0; gem < 10; gem++) {
    for (const amount of gem < 9 ? [25, 25] : [25, 20]) assert.equal((await serverChange(app, alice, [forge(`gem${gem}`, amount)])).status, 200);
  }
  const results = await Promise.all(Array.from({ length: 10 }, () => playerChange(app, alice, [purchase("sword", 1)])));
  assert.equal(results.filter((r) => r.status === 200).length, 5, JSON.stringify(results.map((r) => r.body.code)));
  for (const refused of results.filter((r) => r.status !== 200)) {
    assert.deepEqual([refused.status, refused.body.code, refused.body.index, refused.body.limit], [409, "instance_limit", 0, MAX_INSTANCES_PER_HOLDER]);
  }
  assert.deepEqual((await stacksOf(app, alice)).find((s: any) => s[0] === "gold"), ["gold", 950], "only the five that landed were paid for");
  // Full: a bundle with instances in it is refused whole; consuming makes room.
  assert.equal((await playerChange(app, alice, [purchase("kit", 1)])).body.code, "instance_limit");
  const gems = await idsAt(app, `${alice.server}/inventory`, "gem0");
  assert.equal((await serverChange(app, alice, [consumeIds("gem0", gems.slice(0, 3)), forge("relic", 3)])).status, 200, "three out, three in");
  // Another holder counts its own.
  const hero = await character(app, alice);
  const blade = await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [forge("char.blade", 1)] } });
  assert.equal(blade.status, 200);
});

test("a bundle or consumeGrants creates instances with the catalog's data, each recorded by id", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [grant("gold", 10), grant("chest", 1)]);
  const bought = await playerChange(app, alice, [purchase("kit", 2)]);
  assert.equal(bought.status, 200, JSON.stringify(bought.body));
  assert.deepEqual(bought.body.items.map((s: any) => [s.item, s.count, s.instances?.length]), [["sword", 6, 6], ["gold", 18, undefined]]);
  assert.ok(bought.body.items[0].instances.every((i: any) => i.data.level === 1 && i.version === 1 && !i.bound));
  const ids = new Set(bought.body.items[0].instances.map((i: any) => i.id));
  const bundled = (await instanceHistoryOf(app, `${alice.server}/inventory`)).filter((e: any) => e[1] === "bundle" && e[2] === "sword");
  assert.deepEqual([bundled.length, new Set(bundled.map((e: any) => e[4]))], [6, ids]);
  const opened = await playerChange(app, alice, [consume("chest", 1)]);
  assert.deepEqual(opened.body.items.map((s: any) => [s.item, s.count, s.instances?.length]), [["chest", 0, undefined], ["sword", 8, 8]]);
  const used = (await instanceHistoryOf(app, `${alice.server}/inventory`)).slice(0, 3);
  assert.deepEqual(used.map((e: any) => [e[1], e[2], e[3]]), [["use", "sword", 1], ["use", "sword", 1], ["consume", "chest", -1]]);
  assert.ok(INSTANCE_ID.test(used[0][4]) && used[0][4] !== used[1][4] && used[2][4] === null);
});

test("a catalog change deletes the instances of an item removed or made plain, recording each as removed", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [forge("sword", 2), forge("relic", 1), grant("gold", 3)]);
  const swords = await idsAt(app, `${alice.server}/inventory`, "sword");
  const [relic] = await idsAt(app, `${alice.server}/inventory`, "relic");
  const next = {
    ...GEAR,
    items: GEAR.items.filter((i) => !["sword", "kit", "chest"].includes(i.name)).map((i) => (i.name === "relic" ? { name: "relic", maxStack: 5 } : i)),
  };
  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: next });
  assert.deepEqual(check.body.stacksDeleted, ["sword", "relic", "kit", "chest"]);
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: next })).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 3]]);
  const removed = (await instanceHistoryOf(app, `${alice.server}/inventory`)).filter((e: any) => e[1] === "removed");
  assert.deepEqual(
    removed.map((e: any) => [e[0], e[2], e[3], e[4]]).sort(),
    [["admin", "relic", -1, relic], ["admin", "sword", -1, swords[0]], ["admin", "sword", -1, swords[1]]].sort()
  );
  // Made instanced again, it starts over: nothing of the old instances comes back.
  await configure(app, { catalog: GEAR });
  assert.deepEqual(await stacksOf(app, alice), [["gold", 3]]);
  assert.equal((await serverChange(app, alice, [update(relic, { bound: true })])).body.code, "not_found");
});

test("a player's export lists every instance they and their entities hold; deleting the entity or the account removes them", async () => {
  const { app } = setup();
  await configure(app, { catalog: GEAR });
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await serverChange(app, alice, [forge("sword", 1, { level: 7 }), grant("gold", 2)]);
  const [id] = await idsAt(app, `${alice.server}/inventory`, "sword");
  await serverChange(app, alice, [update(id, { bound: true })]);
  await call(app, "POST", `${alice.server}/entities/characters/${hero}/inventory`, { key: SECRET, body: { operations: [forge("char.blade", 2)] } });
  const exported = (await call(app, "GET", "/api/player/export", { session: alice.session })).body;
  const sword = exported.inventory.find((s: any) => s.item === "sword");
  assert.deepEqual(sword.instances.map((i: any) => [i.id, i.data, i.version, i.bound]), [[id, { level: 7 }, 2, true]]);
  assert.equal(exported.inventory.find((s: any) => s.item === "gold").instances, undefined);
  assert.deepEqual(exported.inventoryHistory.map((e: any) => [e.op, e.item, e.instance]).slice(0, 1), [["update", "sword", id]]);
  assert.deepEqual(exported.entities[0].inventory[0].instances.map((i: any) => i.data), [{ edge: 1 }, { edge: 1 }]);

  assert.equal((await call(app, "DELETE", `/api/player/entities/characters/${hero}`, { session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.entities, undefined);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  const again = await signIn(app, "alice");
  const after = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body;
  assert.deepEqual([after.inventory, after.inventoryHistory, after.entities], [[], [], undefined]);
  assert.equal((await serverChange(app, again, [update(id, { bound: false })])).body.code, "not_found", "the old account's instance is gone for the new one");
});

test("a late grant of instances never mixes into the same id's new account, whether it gets the same item or another", async () => {
  for (const sameItem of [false, true]) {
    const held = gate();
    const landed = gate();
    const { app, advance } = setup({ wrapInventory: (store) => twoGates(store, held, landed) });
    await configure(app, { catalog: GEAR });
    const alice = await signIn(app, "alice");
    held.arm();
    landed.arm();
    const late = serverChange(app, alice, [forge("sword", 2, { stolen: true }), forge("relic", 1)]);
    await held.reached;
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(1000);
    const again = await signIn(app, "alice");
    held.open();
    await landed.reached;
    // The late instances are in; before the late request's check runs, the new account gets its own.
    const own = await serverChange(app, again, [forge(sameItem ? "sword" : "gem0", 1)]);
    assert.deepEqual(own.body.items.map((s: any) => [s.item, s.count, s.instances.length]), [[sameItem ? "sword" : "gem0", 1, 1]], "nothing of the late change is built on");
    if (sameItem) {
      const [mine] = await idsAt(app, `${again.server}/inventory`, "sword");
      assert.equal((await serverChange(app, again, [update(mine, { bound: true })])).status, 200);
    }
    landed.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(sameItem));
    const left = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body;
    const expected = sameItem ? [["sword", 1, [{ level: 1 }]]] : [["gem0", 1, [{}]]];
    assert.deepEqual(left.inventory.map((s: any) => [s.item, s.count, s.instances.map((i: any) => i.data)]), expected, String(sameItem));
    assert.ok(left.inventoryHistory.every((e: any) => e.item !== "relic"), "nor any history of it");
  }
});
