import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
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
import type { InventoryStore, ObjectStorage, PlayerDataStore } from "../src/ports.ts";

// Legacy imports: a studio moving its players from PlayFab (or anything else) stages
// each old account's state as one bundle with the secret key, and the game's server applies it, once, to the Purr
// player it has verified the old account belongs to. Applying is safe to send again: nothing is granted, created or
// counted twice. Bundles wait under the project scope; what was applied is a mapping old id → player (and old
// character ids → entity ids) that goes with the player's account.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_SECRET = "sk_other";
const OTHER_PUBLIC = "pk_pub_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

const POLICY = {
  version: 1,
  data: { default: "write", rules: [] },
  files: { default: "write", rules: [] },
  entities: [{ name: "characters", player: "read", maxPerPlayer: 4, public: true }],
};
const CATALOG = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "pet.cat", maxStack: 1 },
    { name: "hat", maxStack: 10 },
    { name: "membership", duration: 2592000 },
    { name: "char.coin", kind: "currency", entity: "characters" },
  ],
};
const STATS = {
  version: 1,
  stats: [
    { name: "timePlayed", aggregation: "sum" },
    { name: "totalLevel", aggregation: "max", entity: "characters" },
    { name: "deaths", aggregation: "sum", entity: "characters" },
    { name: "fastestRun", aggregation: "min", order: "asc", entity: "characters" },
  ],
};

/** One PlayFab player as the migration tool makes it: account values, playtime, currency and cosmetics, two characters. */
const ALICE_BUNDLE = {
  data: { adminLevel: 0, muteList: ["someone"] },
  stats: { timePlayed: 5000 },
  items: { gold: 1200, "pet.cat": 1, hat: 3 },
  entities: [
    { id: "C0FFEE01", type: "characters", name: "Alicia", data: { stats: { hp: 99 }, bank: [1, 2, 3], hotbar: [5] }, public: ["stats"], stats: { totalLevel: 120, deaths: 4, fastestRun: 300 } },
    { id: "C0FFEE02", type: "characters", name: "Alt", data: { stats: { hp: 10 } }, stats: { totalLevel: 3 } },
  ],
};

function setup(
  options: {
    wrapInventory?: (store: InventoryStore) => InventoryStore;
    wrapData?: (store: PlayerDataStore) => PlayerDataStore;
    limits?: Partial<typeof DEFAULT_LIMITS>;
  } = {}
) {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [ADMIN, "p1"],
        [OTHER_PUBLIC, "p2"],
        [OTHER_SECRET, "p2"],
      ]),
    }),
    data: (options.wrapData ?? ((s) => s))(createSqlitePlayerDataStore(db)),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: (options.wrapInventory ?? ((s) => s))(createSqliteInventoryStore(db)),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
  });
  return app;
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown; raw?: string };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? SECRET}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function signIn(app: App, deviceId: string, key = PUBLIC) {
  const res = await call(app, "POST", "/api/lobby/auth", { key, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const playerId = res.body.playerId as string;
  return { session: res.body.sessionToken as string, playerId, server: `/api/server/players/${encodeURIComponent(playerId)}` };
}

async function configure(app: App, key = ADMIN) {
  assert.equal((await call(app, "PUT", "/api/admin/policy", { key, body: POLICY })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/items", { key, body: CATALOG })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/stats", { key, body: STATS })).status, 200);
}

const stage = (app: App, legacyId: string, bundle: unknown, query = "") =>
  call(app, "PUT", `/api/server/imports/playfab/${legacyId}${query}`, { body: bundle });
const claim = (app: App, player: { server: string }, legacyId: string, key = SECRET) =>
  call(app, "POST", `${player.server}/imports/playfab/${legacyId}`, { key, body: {} });

test("a staged PlayFab player is applied once to the Purr player the server verified: data, stats, items, characters", async () => {
  const app = setup();
  await configure(app);
  const staged = await stage(app, "A1B2C3D4E5F60708", ALICE_BUNDLE);
  assert.equal(staged.status, 200, JSON.stringify(staged.body));
  assert.deepEqual([staged.body.state, staged.body.changed], ["staged", true]);

  const alice = await signIn(app, "alice");
  const applied = await claim(app, alice, "A1B2C3D4E5F60708");
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.state, "applied");
  assert.equal(applied.body.playerId, alice.playerId);
  const ids = applied.body.entities as Record<string, string>;
  assert.deepEqual(Object.keys(ids).sort(), ["C0FFEE01", "C0FFEE02"]);
  for (const id of Object.values(ids)) assert.match(id, /^ent_[A-Za-z0-9_-]{22}$/);

  // The player's own values, stats and inventory.
  assert.deepEqual((await call(app, "GET", `${alice.server}/data/muteList`)).body.value, ["someone"]);
  const stats = (await call(app, "GET", `${alice.server}/stats`)).body.stats;
  assert.equal(stats.find((s: any) => s.name === "timePlayed").value, 5000);
  const items = (await call(app, "GET", `${alice.server}/inventory`)).body.items;
  assert.deepEqual(items.map((i: any) => [i.item, i.count]).sort(), [["gold", 1200], ["hat", 3], ["pet.cat", 1]]);
  // The items came as one order of the old account: in the player's purchases, honestly named.
  const orders = (await call(app, "GET", `${alice.server}/export`)).body.orders;
  assert.deepEqual(orders.map((o: any) => [o.provider, o.product, o.state]), [["import", "playfab", "granted"]]);

  // The characters, under their new ids, with their saves and stats; "public" keys are public.
  const main = `${alice.server}/entities/characters/${ids.C0FFEE01}`;
  assert.equal((await call(app, "GET", main)).body.name, "Alicia");
  assert.deepEqual((await call(app, "GET", `${main}/data/bank`)).body.value, [1, 2, 3]);
  assert.equal((await call(app, "GET", `${main}/data/stats`)).body.visibility, "public");
  assert.equal((await call(app, "GET", `${main}/data/bank`)).body.visibility, "owner");
  const charStats = (await call(app, "GET", `${main}/stats`)).body.stats;
  assert.deepEqual(
    ["totalLevel", "deaths", "fastestRun"].map((n) => charStats.find((s: any) => s.name === n).value),
    [120, 4, 300]
  );
  // The player sees what is theirs as any other value.
  assert.deepEqual((await call(app, "GET", `/api/player/entities/characters`, { key: PUBLIC, session: alice.session })).body.entities.length, 2);

  // The mapping stays, the bundle is gone.
  const mapping = await call(app, "GET", "/api/server/imports/playfab/A1B2C3D4E5F60708");
  assert.deepEqual([mapping.body.state, mapping.body.playerId, mapping.body.entities], ["applied", alice.playerId, ids]);
  assert.equal(mapping.body.bundle, undefined);
});

test("applying again is safe: nothing is granted, created or counted twice, and the answer is the same mapping", async () => {
  const app = setup();
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  const alice = await signIn(app, "alice");
  const first = await claim(app, alice, "LEGACY1");
  const again = await claim(app, alice, "LEGACY1");
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual([again.body.state, again.body.entities, again.body.alreadyApplied], ["applied", first.body.entities, true]);
  const items = (await call(app, "GET", `${alice.server}/inventory`)).body.items;
  assert.equal(items.find((i: any) => i.item === "gold").count, 1200);
  assert.equal((await call(app, "GET", `${alice.server}/entities/characters`)).body.entities.length, 2);
  const stats = (await call(app, "GET", `${alice.server}/stats`)).body.stats;
  assert.equal(stats.find((s: any) => s.name === "timePlayed").value, 5000);
});

test("an apply that failed halfway finishes on the next try, without doubling what it had done", async () => {
  // The inventory refuses the first time: characters and values were written already, the grant was not.
  let failNext = true;
  const app = setup({
    wrapInventory: (store) => ({
      ...store,
      apply: async (...args) => {
        if (failNext && args[3].order) {
          failNext = false;
          throw new Error("database went away");
        }
        return store.apply(...args);
      },
    }),
  });
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  const alice = await signIn(app, "alice");
  const failed = await claim(app, alice, "LEGACY1");
  assert.equal(failed.status, 500);
  const midway = await call(app, "GET", "/api/server/imports/playfab/LEGACY1");
  assert.deepEqual([midway.body.state, midway.body.playerId], ["applying", alice.playerId]);

  const retried = await claim(app, alice, "LEGACY1");
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.equal((await call(app, "GET", `${alice.server}/entities/characters`)).body.entities.length, 2, "no character twice");
  const items = (await call(app, "GET", `${alice.server}/inventory`)).body.items;
  assert.equal(items.find((i: any) => i.item === "gold").count, 1200);
  const stats = (await call(app, "GET", `${alice.server}/stats`)).body.stats;
  assert.equal(stats.find((s: any) => s.name === "timePlayed").value, 5000, "a sum stat is imported as the old value, never added twice");
});

test("one old account goes to one player, and one player takes one old account per source", async () => {
  const app = setup();
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  await stage(app, "LEGACY2", { items: { gold: 5 } });
  const alice = await signIn(app, "alice");
  const mallory = await signIn(app, "mallory");
  assert.equal((await claim(app, alice, "LEGACY1")).status, 200);

  const stolen = await claim(app, mallory, "LEGACY1");
  assert.deepEqual([stolen.status, stolen.body.code], [409, "import_claimed"]);
  assert.deepEqual((await call(app, "GET", `${mallory.server}/inventory`)).body.items, []);

  const second = await claim(app, alice, "LEGACY2");
  assert.deepEqual([second.status, second.body.code, second.body.legacyId], [409, "player_already_imported", "LEGACY1"]);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY2")).body.state, "staged", "the other bundle still waits");
  assert.equal((await claim(app, mallory, "LEGACY2")).status, 200);
});

test("a player's values written before the import are theirs: the import never overwrites one", async () => {
  const app = setup();
  await configure(app);
  await stage(app, "LEGACY1", { data: { adminLevel: 0, settings: { volume: 1 } } });
  const alice = await signIn(app, "alice");
  await call(app, "PUT", `${alice.server}/data/settings`, { body: { value: { volume: 0.2 } } });
  const applied = await claim(app, alice, "LEGACY1");
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.deepEqual(applied.body.kept, ["settings"]);
  assert.deepEqual((await call(app, "GET", `${alice.server}/data/settings`)).body.value, { volume: 0.2 });
  assert.equal((await call(app, "GET", `${alice.server}/data/adminLevel`)).body.value, 0);
});

test("an imported stat keeps the better of the two by the board's order, whatever the stat's aggregation", async () => {
  // A "set" (last value) board ranked low first used to take the higher, slower time.
  const app = setup();
  await configure(app);
  const stats = { version: 1, stats: [...STATS.stats, { name: "bestLap", aggregation: "set", order: "asc" }, { name: "rank", aggregation: "set" }] };
  assert.equal((await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body: stats })).status, 200);
  const alice = await signIn(app, "alice");
  const wrote = await call(app, "POST", `${alice.server}/stats`, { body: { updates: [{ name: "bestLap", value: 50 }, { name: "rank", value: 7 }] } });
  assert.equal(wrote.status, 200, JSON.stringify(wrote.body));
  await stage(app, "LEGACY1", { stats: { bestLap: 80, rank: 3 } });
  assert.equal((await claim(app, alice, "LEGACY1")).status, 200);
  const after = (await call(app, "GET", `${alice.server}/stats`)).body.stats;
  assert.equal(after.find((s: any) => s.name === "bestLap").value, 50, "the faster time stays");
  assert.equal(after.find((s: any) => s.name === "rank").value, 7, "a board ranked high first keeps the higher");
});

test("a dry run checks a bundle against the project's configuration and stores nothing; staging refuses the same", async () => {
  const app = setup();
  await configure(app);
  const bad = {
    data: { "has space": 1 },
    stats: { unknownStat: 3, deaths: 1 },
    items: { nope: 1, membership: 1, "char.coin": 5, "pet.cat": 2 },
    entities: [{ id: "C1", type: "pets", name: "Rex" }],
  };
  const dry = await stage(app, "LEGACY9", bad, "?dryRun=true");
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.ok, false);
  const codes = dry.body.problems.map((p: any) => `${p.at}:${p.code}`).sort();
  assert.deepEqual(codes, [
    "data.has space:invalid_key",
  ], "shape problems come first, alone: the rest is checked once the shape is right");

  const shapeOk = { stats: { unknownStat: 3, deaths: 1 }, items: { nope: 1, membership: 1, "char.coin": 5, "pet.cat": 2 }, entities: [{ id: "C1", type: "pets", name: "Rex" }] };
  const checked = await stage(app, "LEGACY9", shapeOk, "?dryRun=true");
  assert.deepEqual(checked.body.problems.map((p: any) => `${p.at}:${p.code}`).sort(), [
    "entities[0].type:unknown_entity_type",
    "items.char.coin:item_wrong_entity",
    "items.membership:import_item_unsupported",
    "items.nope:unknown_item",
    "items.pet.cat:stack_limit",
    "stats.deaths:stat_wrong_entity",
    "stats.unknownStat:unknown_stat",
  ]);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY9")).status, 404, "a dry run stores nothing");

  const refused = await stage(app, "LEGACY9", shapeOk);
  assert.deepEqual([refused.status, refused.body.code, refused.body.problems.length], [400, "import_invalid", 7]);
  const good = await stage(app, "LEGACY9", { items: { gold: 1 } }, "?dryRun=true");
  assert.deepEqual(good.body, { ok: true, problems: [] });
});

test("staging again replaces a bundle that waits, says when nothing changed, and never touches one already claimed", async () => {
  const app = setup();
  await configure(app);
  assert.equal((await stage(app, "LEGACY1", { items: { gold: 1 } })).body.changed, true);
  assert.equal((await stage(app, "LEGACY1", { items: { gold: 1 } })).body.changed, false, "a re-run of the tool is a no-op");
  assert.equal((await stage(app, "LEGACY1", { items: { gold: 2 } })).body.changed, true);
  const alice = await signIn(app, "alice");
  await claim(app, alice, "LEGACY1");
  const late = await stage(app, "LEGACY1", { items: { gold: 999 } });
  assert.deepEqual([late.status, late.body.code], [409, "import_claimed"]);
  assert.equal((await call(app, "GET", `${alice.server}/inventory`)).body.items[0].count, 2);
  // A staged bundle can be removed; a claimed one cannot.
  await stage(app, "LEGACY2", { items: { gold: 1 } });
  assert.deepEqual((await call(app, "DELETE", "/api/server/imports/playfab/LEGACY2")).body, { deleted: true });
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY2")).status, 404);
  assert.equal((await call(app, "DELETE", "/api/server/imports/playfab/LEGACY1")).status, 409);
});

test("a claim that lands between staging's check and its write stops the restage or removal: the claimed bundle stays", async () => {
  // Staging used to check the claim and changed the bundle in two steps, so a claim landing between
  // them let a restage swap the bundle under an apply (a retry applied another one) or a removal strand it.
  const hook = { armed: false, playerId: "" };
  const app = setup({
    wrapData: (inner) => ({
      ...inner,
      async get(...args: Parameters<PlayerDataStore["get"]>) {
        const read = await inner.get(...args);
        if (args[2] === "claim" && hook.armed) {
          // Read as unclaimed; a player's claim lands right after (as the apply writes it, with nothing applied yet).
          hook.armed = false;
          const claimed = { playerId: hook.playerId, state: "applying", entities: {}, claimedAt: new Date().toISOString(), appliedAt: null };
          assert.equal((await inner.set(args[0], args[1], "claim", JSON.stringify(claimed), { ifVersion: 0, maxKeys: 8 })).ok, true);
        }
        return read;
      },
    }),
  });
  await configure(app);
  const alice = await signIn(app, "alice");
  hook.playerId = alice.playerId;

  await stage(app, "LEGACY1", { items: { gold: 1 } });
  hook.armed = true;
  const restaged = await stage(app, "LEGACY1", { items: { gold: 999 } });
  assert.deepEqual([restaged.status, restaged.body.code], [409, "import_claimed"]);
  assert.equal((await claim(app, alice, "LEGACY1")).status, 200, "the apply finishes the bundle it claimed");
  assert.equal((await call(app, "GET", `${alice.server}/inventory`)).body.items[0].count, 1);

  await stage(app, "LEGACY2", { items: { gold: 1 } });
  hook.armed = true;
  const removed = await call(app, "DELETE", "/api/server/imports/playfab/LEGACY2");
  assert.deepEqual([removed.status, removed.body.code], [409, "import_claimed"]);
  // Alice took LEGACY1 already, so the claim of LEGACY2 is not one she can finish; what matters is the bundle stayed.
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY2")).body.state, "applying");
});

test("two applies of one import at once keep the player's mapping, so their export lists it and their deletion removes it", async () => {
  // The first apply's claim is held back until the second's has landed: the first then loses the claim to the same player.
  const db = openDatabase(":memory:");
  const base = createSqlitePlayerDataStore(db);
  let claims = 0;
  let releaseFirst!: () => void;
  const secondLanded = new Promise<void>((resolve) => (releaseFirst = resolve));
  let indexWritten!: () => void;
  const firstTookIndex = new Promise<void>((resolve) => (indexWritten = resolve));
  // Never waits for ever: a second apply that stops before its claim releases the first after a moment.
  const atMost = (promise: Promise<void>) => Promise.race([promise, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: {
      ...base,
      set: async (...args) => {
        if (args[2] === "playfab" && String(args[1]).startsWith("player:")) {
          const result = await base.set(...args);
          indexWritten();
          return result;
        }
        if (args[2] !== "claim") return base.set(...args);
        const mine = ++claims;
        if (mine === 1) await atMost(secondLanded);
        const result = await base.set(...args);
        if (mine === 2) releaseFirst();
        return result;
      },
    },
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  const alice = await signIn(app, "alice");
  // The second starts once the first has taken the player's index row, so it sees the row and goes on to the claim.
  const first = claim(app, alice, "LEGACY1");
  await atMost(firstTookIndex);
  const results = await Promise.all([first, claim(app, alice, "LEGACY1")]);
  assert.ok(results.some((r) => r.status === 200), JSON.stringify(results.map((r) => [r.status, r.body.code])));
  // Whatever the losers answered, the next try finishes it.
  assert.equal((await claim(app, alice, "LEGACY1")).status, 200);
  const exported = await call(app, "GET", "/api/player/export", { key: PUBLIC, session: alice.session });
  assert.deepEqual(exported.body.imports.map((i: any) => [i.legacyId, i.state]), [["LEGACY1", "applied"]], "the mapping is still found by the player");
  assert.equal((await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1")).status, 404, "nothing names the deleted player");
});

test("an import marked applied whose bundle could not be removed removes it on the next try", async () => {
  let failDelete = true;
  const db = openDatabase(":memory:");
  const base = createSqlitePlayerDataStore(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: {
      ...base,
      delete: async (...args) => {
        if (failDelete && args[2] === "bundle") {
          failDelete = false;
          throw new Error("database went away");
        }
        return base.delete(...args);
      },
    },
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  });
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  const alice = await signIn(app, "alice");
  assert.equal((await claim(app, alice, "LEGACY1")).status, 500);
  const again = await claim(app, alice, "LEGACY1");
  assert.equal(again.status, 200);
  assert.equal(again.body.alreadyApplied, true);
  assert.equal(await base.get("imports:p1:scope:production", "legacy:playfab:LEGACY1", "bundle"), null, "the staged bundle is gone");
});

const FUTURE = "2099-01-01T00:00:00.000Z";
const banOf = async (app: App, player: { server: string }) => (await call(app, "GET", `${player.server}/ban`)).body;

test("an old account's ban comes with it: the player who takes it is banned, and the reason is only the server's to read", async () => {
  const app = setup();
  await configure(app);
  assert.equal((await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: { ...POLICY, data: { default: "write", rules: [{ match: "private.*", player: "none" }] } } })).status, 200);
  for (const [device, expiresAt] of [["alice", FUTURE], ["bob", null]] as const) {
    const legacyId = `BANNED-${device}`;
    const staged = await stage(app, legacyId, { data: { muted: true }, ban: { expiresAt, reason: "Aimbot" } });
    assert.equal(staged.status, 200, JSON.stringify(staged.body));
    const player = await signIn(app, device);
    assert.deepEqual(await banOf(app, player), { banned: false, expiresAt: null }, "staging bans nobody");
    assert.equal((await claim(app, player, legacyId)).status, 200);
    assert.deepEqual(await banOf(app, player), { banned: true, expiresAt });
    const refused = await call(app, "GET", "/api/player/data", { key: PUBLIC, session: player.session });
    assert.deepEqual([refused.status, refused.body.code], [403, "player_banned"]);
    assert.deepEqual((await call(app, "GET", `${player.server}/data/private.ban`)).body.value, { reason: "Aimbot", expiresAt });
    // Lifted by the studio, it stays lifted: applying again bans nobody again.
    assert.equal((await call(app, "DELETE", `${player.server}/ban`)).body.lifted, true);
    assert.equal((await claim(app, player, legacyId)).body.alreadyApplied, true);
    assert.equal((await banOf(app, player)).banned, false);
    const values = await call(app, "GET", "/api/player/data", { key: PUBLIC, session: player.session });
    assert.deepEqual(values.body.entries.map((e: any) => e.key), ["muted"], "the player never sees the reason");
  }
});

test("an import never shortens a ban the game set, and a ban that ran out while the bundle waited is not one", async () => {
  const app = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "PUT", `${alice.server}/ban`, { body: { expiresAt: null } })).status, 200);
  assert.equal((await stage(app, "SHORTER", { ban: { expiresAt: FUTURE } })).status, 200);
  assert.equal((await claim(app, alice, "SHORTER")).status, 200);
  assert.deepEqual(await banOf(app, alice), { banned: true, expiresAt: null });

  const bob = await signIn(app, "bob");
  assert.equal((await stage(app, "ENDED", { data: { muted: true }, ban: { expiresAt: "2020-01-01T00:00:00Z" } })).status, 200);
  assert.equal((await claim(app, bob, "ENDED")).status, 200);
  assert.deepEqual(await banOf(app, bob), { banned: false, expiresAt: null });
});

test("an apply that fails after the claim has banned the player already", async () => {
  let broken = true;
  const app = setup({
    wrapInventory: (store) => ({ ...store, apply: async (...args) => { if (broken) throw new Error("down"); return store.apply(...args); } }),
  });
  await configure(app);
  const alice = await signIn(app, "alice");
  await stage(app, "HALF", { items: { gold: 5 }, ban: { expiresAt: null } });
  assert.equal((await claim(app, alice, "HALF")).status, 500);
  assert.equal((await banOf(app, alice)).banned, true);
  broken = false;
  assert.equal((await claim(app, alice, "HALF")).status, 200);
});

test("a ban's reason the player could read is refused, and so is a ban that is not one", async () => {
  const app = setup();
  await configure(app); // this policy lets players read and write every name, private.* included
  const visible = await stage(app, "R1", { ban: { expiresAt: null, reason: "Aimbot" } }, "?dryRun=true");
  assert.deepEqual(visible.body.problems.map((p: any) => [p.at, p.code]), [["ban.reason", "ban_reason_visible"]]);
  assert.equal((await stage(app, "R1", { ban: { expiresAt: null, reason: "Aimbot" } })).status, 400);
  assert.equal((await stage(app, "R1", { ban: { expiresAt: null } })).status, 200, "a ban without a reason needs no hidden name");

  const wrong: [unknown, string, string][] = [
    [true, "ban", "invalid_field"],
    [{}, "ban.expiresAt", "invalid_ban_expiry"],
    [{ expiresAt: "soon" }, "ban.expiresAt", "invalid_ban_expiry"],
    [{ expiresAt: "2099-02-30T00:00:00Z" }, "ban.expiresAt", "invalid_ban_expiry"],
    [{ expiresAt: null, reason: 5 }, "ban.reason", "invalid_ban_reason"],
    [{ expiresAt: null, reason: "x".repeat(1001) }, "ban.reason", "invalid_ban_reason"],
    [{ expiresAt: null, by: "me" }, "ban.by", "unknown_field"],
  ];
  for (const [ban, at, code] of wrong) {
    const answer = await stage(app, "R2", { ban }, "?dryRun=true");
    assert.deepEqual(answer.body.problems.map((p: any) => [p.at, p.code]), [[at, code]], JSON.stringify(ban));
  }
  const twice = await stage(app, "R3", { data: { "private.ban": 1 }, ban: { expiresAt: null, reason: "x" } }, "?dryRun=true");
  assert.ok(twice.body.problems.some((p: any) => p.at === "ban.reason" && p.code === "duplicate_key"), JSON.stringify(twice.body));
});

test("deleting the player removes their import mapping; their export lists it", async () => {
  const app = setup();
  await configure(app);
  await stage(app, "LEGACY1", ALICE_BUNDLE);
  const alice = await signIn(app, "alice");
  await claim(app, alice, "LEGACY1");
  const exported = await call(app, "GET", "/api/player/export", { key: PUBLIC, session: alice.session });
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  assert.deepEqual(exported.body.imports.map((i: any) => [i.source, i.legacyId, i.state]), [["playfab", "LEGACY1", "applied"]]);

  assert.equal((await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session })).status, 200);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1")).status, 404, "nothing names the deleted player");
});

test("another project and another scope see none of a project's bundles", async () => {
  const app = setup();
  await configure(app);
  await configure(app, ADMIN);
  await stage(app, "LEGACY1", { items: { gold: 1 } });
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1", { key: OTHER_SECRET })).status, 404);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1", { scope: "editor" })).status, 404);
  const bob = await signIn(app, "bob", OTHER_PUBLIC);
  const res = await call(app, "POST", `${bob.server}/imports/playfab/LEGACY1`, { key: OTHER_SECRET, body: {} });
  assert.deepEqual([res.status, res.body.code], [404, "import_not_found"]);
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1")).body.state, "staged");
});

test("only a game server stages and applies: never a player, never the admin key", async () => {
  const app = setup();
  await configure(app);
  await stage(app, "LEGACY1", { items: { gold: 1 } });
  const alice = await signIn(app, "alice");
  for (const key of [ADMIN, PUBLIC]) {
    for (const [method, path] of [
      ["PUT", "/api/server/imports/playfab/LEGACY1"],
      ["GET", "/api/server/imports/playfab/LEGACY1"],
      ["DELETE", "/api/server/imports/playfab/LEGACY1"],
      ["POST", `${alice.server}/imports/playfab/LEGACY1`],
    ]) {
      const res = await call(app, method, path, { key, session: alice.session, body: method === "GET" || method === "DELETE" ? undefined : { items: { gold: 5 } } });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${key} ${method} ${path}`);
    }
  }
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/LEGACY1")).body.state, "staged");
});

test("bounds: names, the bundle's size, and unknown fields", async () => {
  const app = setup({ limits: { maxDataValueBytes: 64 } });
  await configure(app);
  for (const [source, id] of [["Play Fab", "X"], ["playfab", "has space"], ["playfab", "-x"], ["a".repeat(33), "X"]]) {
    const res = await call(app, "PUT", `/api/server/imports/${encodeURIComponent(source)}/${encodeURIComponent(id)}`, { body: {} });
    assert.equal(res.status, 400, `${source}/${id}`);
  }
  const big = await stage(app, "X", { data: { save: "y".repeat(200) } }, "?dryRun=true");
  assert.deepEqual(big.body.problems.map((p: any) => p.code), ["value_too_large"]);
  const unknown = await stage(app, "X", { wallet: 5 }, "?dryRun=true");
  assert.deepEqual(unknown.body.problems.map((p: any) => p.code), ["unknown_field"]);
  const huge = await call(app, "PUT", "/api/server/imports/playfab/X", { raw: JSON.stringify({ data: { a: "z".repeat(3 * 1024 * 1024) } }) });
  assert.equal(huge.status, 413);
  const query = await stage(app, "X", {}, "?dryrun=1");
  assert.equal(query.status, 400, "an unknown parameter is refused");
});

test("staged bundles count toward the project's stored data cap: staging past it is 403 project_data_full, in any scope", async () => {
  // Written without the cap, the ledger would let a secret key stage
  // 2 MiB bundles under new legacy ids and scope names for ever.
  const app = setup({ limits: { maxDataBytesPerProject: 3_000 } });
  const bundle = { data: { save: "x".repeat(1_000) } };
  assert.equal((await stage(app, "L1", bundle)).status, 200);
  assert.equal((await call(app, "PUT", "/api/server/imports/playfab/L2", { body: bundle, scope: "editor" })).status, 200);
  const full = await call(app, "PUT", "/api/server/imports/playfab/L3", { body: bundle, scope: "other" });
  assert.deepEqual([full.status, full.body?.code], [403, "project_data_full"], "a staged bundle was stored past the project's cap");
  assert.equal((await call(app, "GET", "/api/server/imports/playfab/L3", { scope: "other" })).status, 404, "nothing was staged");
  // Ordinary data of the project sees the staged bytes too; another project has its own cap.
  const write = await call(app, "PUT", "/api/server/players/steam:1/data/k", { body: { value: "x".repeat(1_000) } });
  assert.deepEqual([write.status, write.body?.code], [403, "project_data_full"]);
  assert.equal((await call(app, "PUT", "/api/server/imports/playfab/L1", { key: OTHER_SECRET, body: bundle })).status, 200);
});

test("a staged bundle near the project's cap still applies: the bytes it releases make the room its values need", async () => {
  // Applying used to need room for the bundle and the values it holds at once, so an import staged near the
  // cap stopped part way (the claim, the values, the final claim) and only an operator could free room for it.
  const app = setup({ limits: { maxDataBytesPerProject: 1_400 } });
  await configure(app);
  assert.equal((await stage(app, "L1", { data: { save: "x".repeat(1_000) } })).status, 200);
  const alice = await signIn(app, "alice");
  const applied = await claim(app, alice, "L1");
  assert.equal(applied.status, 200, `the import was stranded near the cap: ${JSON.stringify(applied.body)}`);
  assert.equal(applied.body.state, "applied");
  assert.equal((await call(app, "GET", `${alice.server}/data/save`)).body.value, "x".repeat(1_000));
  // The bundle went, and the cap holds again for everything else: room for what it freed, no more.
  const over = await call(app, "PUT", `${alice.server}/data/more`, { body: { value: "y".repeat(400) } });
  assert.deepEqual([over.status, over.body?.code], [403, "project_data_full"]);
});

test("the room an import's bundle releases is that import's alone: other writes of the project still see the cap", async () => {
  // The credit is no wider than the apply it is for: a staged bundle never lets another write past the cap.
  const app = setup({ limits: { maxDataBytesPerProject: 1_400 } });
  await configure(app);
  assert.equal((await stage(app, "L1", { data: { save: "x".repeat(1_000) } })).status, 200);
  const bob = await signIn(app, "bob");
  const write = await call(app, "PUT", `${bob.server}/data/k`, { body: { value: "y".repeat(500) } });
  assert.deepEqual([write.status, write.body?.code], [403, "project_data_full"]);
});

test("admin-key requests are counted per project across scopes too: a new scope never brings a new budget", async () => {
  // A budget per scope alone is not enough: any scope name is accepted.
  const app = setup({ limits: { adminPerMinute: 3, adminPerProjectPerMinute: 4 } as Partial<typeof DEFAULT_LIMITS> });
  const read = (scope: string) => call(app, "GET", "/api/admin/policy", { key: ADMIN, scope });
  for (let i = 0; i < 3; i++) assert.equal((await read("production")).status, 200);
  assert.equal((await read("editor")).status, 200);
  const limited = await read("scope3");
  assert.deepEqual([limited.status, limited.body?.code], [429, "rate_limited"], "a new scope name brought a new admin budget");
  assert.match(limited.body.error, /all its scopes/);
});
