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
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import type { InventoryStore, ObjectStorage } from "../src/ports.ts";
import { SEASON_CLAIM_DAYS } from "../src/ports.ts";
import { ITEMS_SCHEMA, MAX_INSTANCES_PER_REQUEST, MAX_PASS_TIERS, MAX_PASSES, validateItems } from "../src/items.ts";

// Battle passes: defined in the item catalog for a season of the project's
// season calendar. A seasonal stat's value in that season unlocks tiers; each tier's free rewards are claimed once,
// and its premium ones once by a holder of the pass item, which runs out when the season ends. Claims stay open for
// SEASON_CLAIM_DAYS after the end.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_SECRET = "sk_other";
const OTHER_ADMIN = "ak_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const DAY = 86_400_000;
const START = "2026-12-01T00:00:00.000Z";
const END = "2027-01-01T00:00:00.000Z";
/** Before every season: when the calendar is set. */
const BEFORE = "2026-11-20T12:00:00.000Z";
/** The middle of season s1. */
const MID = "2026-12-10T12:00:00.000Z";

const CALENDAR = {
  version: 1,
  seasons: [
    { name: "s1", startsAt: "2026-12-01T00:00:00Z", endsAt: "2027-01-01T00:00:00Z" },
    { name: "s2", startsAt: "2027-02-01T00:00:00Z", endsAt: "2027-03-01T00:00:00Z" },
  ],
};
const CATALOG = {
  version: 1,
  items: [
    { name: "gold", kind: "currency" },
    { name: "gems", kind: "currency" },
    { name: "s1.pass", price: { gems: 100 } },
    { name: "s1.skin" },
    { name: "sword", instanced: true, maxStack: 100, data: { level: 1 } },
    { name: "pass.pack", price: { gems: 150 }, contents: { "s1.pass": 1, gold: 100 } },
    { name: "voucher", consumeGrants: { "s1.pass": 1 }, consume: "player" },
    { name: "char.gold", kind: "currency", entity: "characters" },
    { name: "c1.pass", entity: "characters" },
    { name: "s2.pass", price: { gems: 100 } },
    { name: "s9.pass" },
    { name: "plain" },
  ],
  passes: [
    {
      season: "s1",
      stat: "xp",
      pass: "s1.pass",
      tiers: [
        { at: 100, free: { gold: 50 } },
        { at: 300, free: { gold: 50 }, premium: { "s1.skin": 1 } },
        { at: 600, premium: { gems: 20 } },
        { at: 1000, free: { sword: 2 } },
        { at: 2000, free: { sword: 20 } },
        { at: 3000, premium: { sword: 10 } },
      ],
    },
    { season: "s1", stat: "cxp", pass: "c1.pass", tiers: [{ at: 10, free: { "char.gold": 5 }, premium: { "char.gold": 10 } }] },
    { season: "s2", stat: "xp", pass: "s2.pass", tiers: [{ at: 1, free: { gold: 1 } }] },
    { season: "s9", stat: "xp", pass: "s9.pass", tiers: [{ at: 1, free: { gold: 1 } }] },
  ],
};
const STATS = {
  version: 1,
  stats: [
    { name: "xp", aggregation: "sum", reset: "season" },
    { name: "cxp", aggregation: "max", reset: "season", entity: "characters" },
  ],
};
const POLICY = {
  version: 1,
  data: { default: "write", rules: [] },
  files: { default: "write", rules: [] },
  entities: [{ name: "characters", player: "write", maxPerPlayer: 3 }],
};

function setup(options: { wrapInventory?: (store: InventoryStore) => InventoryStore } = {}) {
  const db = openDatabase(":memory:");
  const inventory = createSqliteInventoryStore(db);
  let clock = Date.parse(BEFORE);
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
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => new Date(clock),
  });
  return { app, inventory, advance: (ms: number) => void (clock += ms), setClock: (iso: string) => void (clock = Date.parse(iso)) };
}

type Options = { key?: string; session?: string; scope?: string; body?: unknown };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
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

async function configure(app: App, options: { key?: string; scope?: string; catalog?: unknown; stats?: unknown; calendar?: unknown } = {}) {
  const { catalog = CATALOG, stats = STATS, calendar = CALENDAR, ...where } = options;
  const key = options.key ?? ADMIN;
  assert.equal((await call(app, "PUT", "/api/admin/policy", { ...where, key, body: POLICY })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/stats", { ...where, key, body: stats })).status, 200);
  const seasons = await call(app, "PUT", "/api/admin/seasons", { ...where, key, body: calendar });
  assert.equal(seasons.status, 200, JSON.stringify(seasons.body));
  const res = await call(app, "PUT", "/api/admin/items", { ...where, key, body: catalog });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

/** An app configured before the seasons, its clock then in the middle of s1. */
async function ready(options: { catalog?: unknown; stats?: unknown; scopes?: string[]; wrapInventory?: (store: InventoryStore) => InventoryStore } = {}) {
  const made = setup(options);
  await configure(made.app, options);
  for (const scope of options.scopes ?? []) await configure(made.app, { ...options, scope });
  made.setClock(MID);
  return made;
}

const xp = (app: App, player: Player, value: number, path = player.server) =>
  call(app, "POST", `${path}/stats`, { key: SECRET, body: { updates: [{ name: path.includes("/entities/") ? "cxp" : "xp", value }] } });
const serverChange = (app: App, player: Player, operations: unknown[], options: Options = {}) =>
  call(app, "POST", `${player.server}/inventory`, { key: SECRET, ...options, body: { operations } });
const playerChange = (app: App, player: Player, operations: unknown[], options: Options = {}) =>
  call(app, "POST", "/api/player/inventory", { session: player.session, ...options, body: { operations } });
const claim = (app: App, player: Player, season: string, body: unknown = {}, options: Options = {}) =>
  call(app, "POST", `/api/player/passes/${season}/claim`, { session: player.session, ...options, body });
const passesOf = async (app: App, player: Player, options: Options = {}) => (await call(app, "GET", "/api/player/passes", { session: player.session, ...options })).body;
/** The player's stacks as [item, count], as the game's server reads them. */
const stacksOf = async (app: App, player: Player, options: Options = {}) =>
  (await call(app, "GET", `${player.server}/inventory`, { key: SECRET, ...options })).body.items.map((s: any) => [s.item, s.count]);

async function character(app: App, player: Player): Promise<string> {
  const res = await call(app, "POST", "/api/player/entities/characters", { session: player.session, body: { name: "Hero" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.id as string;
}

// --- the catalog ---------------------------------------------------------------------------------------------------

test("the catalog schema and the validator agree on which fields a battle pass and a tier have", () => {
  assert.deepEqual(Object.keys(ITEMS_SCHEMA.properties).sort(), ["items", "passes", "products", "trading", "version"]);
  const pass = ITEMS_SCHEMA.properties.passes.items;
  assert.deepEqual(Object.keys(pass.properties).sort(), ["pass", "season", "stat", "tiers"]);
  assert.deepEqual([...pass.required].sort(), ["pass", "season", "stat", "tiers"]);
  assert.deepEqual(Object.keys(pass.properties.tiers.items.properties).sort(), ["at", "free", "premium"]);
  const checked = validateItems(CATALOG);
  assert.ok(checked.ok, JSON.stringify(!checked.ok && checked.problems));
  for (const required of pass.required) {
    const { [required]: _, ...without } = CATALOG.passes[0];
    assert.equal(validateItems({ ...CATALOG, passes: [without] }).ok, false, required);
  }
  // Left out, a catalog has no passes field at all, so one without reads back as it was written.
  const plain = validateItems({ version: 1, items: [] });
  assert.ok(plain.ok && !("passes" in plain.catalog));
});

test("battle passes keep every rule of the design: the season, the pass item, the tiers and their rewards", () => {
  const base = CATALOG.passes[0];
  const tier = base.tiers[0];
  const items = CATALOG.items;
  const only = (pass: unknown) => ({ ...CATALOG, passes: [pass] });
  /** Each case: a catalog change, and where its problem is reported. */
  const cases: [string, unknown, string][] = [
    ["not a list", { ...CATALOG, passes: {} }, "/passes"],
    ["too many", { ...CATALOG, passes: Array.from({ length: MAX_PASSES + 1 }, (_, i) => ({ ...base, season: `s${i}`, pass: i === 0 ? "s1.pass" : "plain" })) }, "/passes"],
    ["not an object", { ...CATALOG, passes: [42] }, "/passes/0"],
    ["an unknown field", only({ ...base, color: "red" }), "/passes/0/color"],
    ["a season off the name rule", only({ ...base, season: "season one!" }), "/passes/0/season"],
    ["a stat off the name rule", only({ ...base, stat: "x p" }), "/passes/0/stat"],
    ["two passes of one season and level", { ...CATALOG, passes: [base, { ...base, pass: "s2.pass" }] }, "/passes/1/season"],
    ["a pass item not in the catalog", only({ ...base, pass: "nope" }), "/passes/0/pass"],
    ["a currency as the pass", only({ ...base, pass: "gems" }), "/passes/0/pass"],
    ["a timed pass", { ...CATALOG, items: [...items, { name: "vip", duration: 3600 }], passes: [{ ...base, pass: "vip" }] }, "/passes/0/pass"],
    ["a bundle as the pass", only({ ...base, pass: "pass.pack" }), "/passes/0/pass"],
    ["an instanced pass", only({ ...base, pass: "sword" }), "/passes/0/pass"],
    ["a pass that grants when consumed", only({ ...base, pass: "voucher" }), "/passes/0/pass"],
    ["a pass held more than once", { ...CATALOG, items: [...items, { name: "many", maxStack: 3 }], passes: [{ ...base, pass: "many" }] }, "/passes/0/pass"],
    ["one pass item for two passes", { ...CATALOG, passes: [base, { ...base, season: "s2" }] }, "/passes/1/pass"],
    ["no tiers", only({ ...base, tiers: [] }), "/passes/0/tiers"],
    ["too many tiers", only({ ...base, tiers: Array.from({ length: MAX_PASS_TIERS + 1 }, (_, i) => ({ at: i, free: { gold: 1 } })) }), "/passes/0/tiers"],
    ["a tier that is no object", only({ ...base, tiers: [7] }), "/passes/0/tiers/0"],
    ["a tier's unknown field", only({ ...base, tiers: [{ ...tier, xp: 1 }] }), "/passes/0/tiers/0/xp"],
    ["a negative at", only({ ...base, tiers: [{ ...tier, at: -1 }] }), "/passes/0/tiers/0/at"],
    ["a fractional at", only({ ...base, tiers: [{ ...tier, at: 1.5 }] }), "/passes/0/tiers/0/at"],
    ["ats not increasing", only({ ...base, tiers: [tier, { ...tier, at: 100 }] }), "/passes/0/tiers/1/at"],
    ["a tier with no rewards", only({ ...base, tiers: [{ at: 1 }] }), "/passes/0/tiers/0"],
    ["rewards that are no object", only({ ...base, tiers: [{ at: 1, free: [] }] }), "/passes/0/tiers/0/free"],
    ["no rewards named", only({ ...base, tiers: [{ at: 1, premium: {} }] }), "/passes/0/tiers/0/premium"],
    ["too many rewards", only({ ...base, tiers: [{ at: 1, free: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`r${i}`, 1])) }] }), "/passes/0/tiers/0/free"],
    ["a reward not in the catalog", only({ ...base, tiers: [{ at: 1, free: { nope: 1 } }] }), "/passes/0/tiers/0/free/nope"],
    ["a bundle as a reward", only({ ...base, tiers: [{ at: 1, free: { "pass.pack": 1 } }] }), "/passes/0/tiers/0/free/pass.pack"],
    ["a pass as a reward", { ...CATALOG, passes: [{ ...base, tiers: [{ at: 1, premium: { "s2.pass": 1 } }] }, CATALOG.passes[2]] }, "/passes/0/tiers/0/premium/s2.pass"],
    ["a reward of the other level", only({ ...base, tiers: [{ at: 1, free: { "char.gold": 1 } }] }), "/passes/0/tiers/0/free/char.gold"],
    ["an amount of 0", only({ ...base, tiers: [{ at: 1, free: { gold: 0 } }] }), "/passes/0/tiers/0/free/gold"],
    ["an amount past 2^53 - 1", only({ ...base, tiers: [{ at: 1, free: { gold: 2 ** 53 } }] }), "/passes/0/tiers/0/free/gold"],
    ["a tier past the instance bound", only({ ...base, tiers: [{ at: 1, free: { sword: 20 }, premium: { sword: 6 } }] }), "/passes/0/tiers/0"],
    ["a bundle that grants two passes", { ...CATALOG, items: items.map((i) => (i.name === "pass.pack" ? { ...i, contents: { "s1.pass": 2 } } : i)) }, "/items/5/contents/s1.pass"],
  ];
  for (const [what, catalog, path] of cases) {
    const checked = validateItems(catalog);
    assert.ok(!checked.ok, `${what}: accepted`);
    assert.ok(checked.problems.some((p) => p.path === path), `${what}: ${JSON.stringify(checked.problems)}`);
  }
  // At the bounds: a tier at 0, exactly the instance bound, one pass per level of one season.
  const edge = only({ ...base, tiers: [{ at: 0, free: { sword: 20 }, premium: { sword: 5 } }] });
  assert.ok(validateItems(edge).ok, JSON.stringify(validateItems(edge)));
});

test("making an item a pass item, no longer one, or another season's deletes its stacks; check names it first", async () => {
  const { app, setClock } = setup();
  await configure(app, { catalog: { ...CATALOG, passes: [] } });
  setClock(MID);
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }, { op: "grant", item: "gold", amount: 5 }]);
  const check = await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: CATALOG });
  assert.deepEqual(check.body.stacksDeleted, ["s1.pass", "c1.pass", "s2.pass", "s9.pass"]);
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: CATALOG })).status, 200);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 5]]);
  // Its tiers changing keeps the passes; its season changing does not.
  const tiersOnly = { ...CATALOG, passes: CATALOG.passes.map((p) => (p.pass === "s1.pass" ? { ...p, tiers: [{ at: 1, free: { gold: 1 } }] } : p)) };
  assert.deepEqual((await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: tiersOnly })).body.stacksDeleted, []);
  const moved = { ...CATALOG, passes: CATALOG.passes.filter((p) => p.season !== "s2").map((p) => (p.pass === "s1.pass" ? { ...p, season: "s2" } : p)) };
  assert.ok((await call(app, "POST", "/api/admin/items/check", { key: ADMIN, body: moved })).body.stacksDeleted.includes("s1.pass"));
});

// --- progress, listing and claims ----------------------------------------------------------------------------------

test("a player lists the passes of seasons that started, with progress, the pass, and each tier unlocked by the stat's value", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  let listed = await passesOf(app, alice);
  // s2 has not started, s9 is not in the calendar, and c1.pass is kept per character.
  assert.deepEqual(listed.passes.map((p: any) => p.season), ["s1"]);
  const [s1] = listed.passes;
  assert.deepEqual(
    { ...s1, tiers: undefined },
    { season: "s1", startsAt: START, endsAt: END, claimsUntil: new Date(Date.parse(END) + SEASON_CLAIM_DAYS * DAY).toISOString(), stat: "xp", pass: "s1.pass", progress: 0, passHeld: false, misconfigured: false, tiers: undefined }
  );
  assert.deepEqual(s1.tiers[1], { tier: 2, at: 300, free: { gold: 50 }, premium: { "s1.skin": 1 }, unlocked: false, claimed: { free: false, premium: false } });
  assert.deepEqual(s1.tiers[2].free, null);
  await xp(app, alice, 250);
  await xp(app, alice, 100);
  listed = await passesOf(app, alice);
  assert.equal(listed.passes[0].progress, 350);
  assert.deepEqual(listed.passes[0].tiers.map((t: any) => t.unlocked), [true, true, false, false, false, false]);
  // The server reads the same for the player.
  assert.deepEqual((await call(app, "GET", `${alice.server}/passes`, { key: SECRET })).body, listed);
});

test("a claim grants the free rewards of every unlocked tier once; the premium ones wait for the pass and are then claimed too", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 700);
  const first = await claim(app, alice, "s1");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.claimed, [{ tier: 1, track: "free" }, { tier: 2, track: "free" }]);
  assert.deepEqual(first.body.items.map((s: any) => [s.item, s.count]), [["gold", 100]]);
  assert.equal(first.body.season, "s1");
  // Nothing left without the pass: an empty claim, nothing written.
  assert.deepEqual((await claim(app, alice, "s1")).body, { season: "s1", claimed: [], items: [] });
  // The pass bought later, from gems: the premium rewards of tiers already claimed free.
  await serverChange(app, alice, [{ op: "grant", item: "gems", amount: 100 }]);
  const bought = await playerChange(app, alice, [{ op: "purchase", item: "s1.pass", amount: 1 }]);
  const pass = bought.body.items.find((s: any) => s.item === "s1.pass");
  assert.deepEqual([pass.count, pass.active, pass.expiresAt], [1, true, END]);
  const premium = await claim(app, alice, "s1");
  assert.deepEqual(premium.body.claimed, [{ tier: 2, track: "premium" }, { tier: 3, track: "premium" }]);
  assert.deepEqual(await stacksOf(app, alice), [["gems", 20], ["gold", 100], ["s1.pass", 1], ["s1.skin", 1]]);
  const history = (await call(app, "GET", "/api/player/inventory/history", { session: alice.session })).body.entries;
  assert.deepEqual(history.slice(0, 2).map((e: any) => [e.actor, e.op, e.item, e.delta, e.ref]), [["player", "claim", "gems", 20, "s1"], ["player", "claim", "s1.skin", 1, "s1"]]);
  const listed = (await passesOf(app, alice)).passes[0];
  assert.equal(listed.passHeld, true);
  assert.deepEqual(listed.tiers.slice(0, 3).map((t: any) => t.claimed), [{ free: true, premium: false }, { free: true, premium: true }, { free: false, premium: true }]);
});

test("named tiers are claimed whole or not at all, each refusal naming the tier and its rule", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 400);
  const refused = async (body: unknown, status: number, code: string, extra: Record<string, unknown> = {}) => {
    const res = await claim(app, alice, "s1", body);
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(body));
    for (const [field, value] of Object.entries(extra)) assert.deepEqual(res.body[field], value, `${JSON.stringify(body)} ${field}`);
    return res;
  };
  await refused({ tiers: [1, 3] }, 409, "tier_locked", { tier: 3, at: 600, progress: 400 });
  await refused({ tiers: [] }, 400, "invalid_tiers");
  await refused({ tiers: [0] }, 400, "invalid_tiers");
  await refused({ tiers: [7] }, 400, "invalid_tiers", { tier: 7 });
  await refused({ tiers: [1, 1] }, 400, "invalid_tiers");
  await refused({ tiers: [1.5] }, 400, "invalid_tiers");
  await refused({ tiers: "all" }, 400, "invalid_tiers");
  await refused({ tiers: Array.from({ length: MAX_PASS_TIERS + 1 }, (_, i) => i + 1) }, 400, "invalid_tiers");
  await refused({ tier: 1 }, 400, "unknown_field");
  assert.deepEqual(await stacksOf(app, alice), [], "nothing of a refused claim is granted");
  assert.equal((await claim(app, alice, "s1", { tiers: [2] })).status, 200);
  await refused({ tiers: [1, 2] }, 409, "pass_required", { tier: 2, pass: "s1.pass" });
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  assert.equal((await claim(app, alice, "s1", { tiers: [2] })).status, 200);
  await refused({ tiers: [1, 2] }, 409, "tier_claimed", { tier: 2 });
  assert.deepEqual(await stacksOf(app, alice), [["gold", 50], ["s1.pass", 1], ["s1.skin", 1]]);
  // An unknown season, one without a pass at this holder's level, one not started, one not in the calendar.
  for (const [season, status, code] of [["nope", 404, "unknown_season"], ["bad name!", 404, "unknown_season"], ["s2", 409, "season_closed"], ["s9", 409, "season_misconfigured"]] as const) {
    const res = await claim(app, alice, encodeURIComponent(season));
    assert.deepEqual([res.status, res.body.code], [status, code], season);
  }
});

test("two claims at once never grant a tier twice", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 400);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => claim(app, alice, "s1", i % 2 === 0 ? {} : { tiers: [1, 2] })));
  assert.ok(results.every((r) => r.status === 200 || r.body.code === "tier_claimed"), JSON.stringify(results.map((r) => r.body)));
  assert.equal(results.filter((r) => r.status === 200 && r.body.claimed.length > 0).length, 1);
  assert.deepEqual(await stacksOf(app, alice), [["gold", 100]]);
});

test("a claim that would create more than the per-request instances is refused: claim fewer tiers", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 3000);
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  // Tiers 4, 5 and 6 give 2, 20 and 10 swords: 32 instances.
  const res = await claim(app, alice, "s1");
  assert.deepEqual([res.status, res.body.code, res.body.limit], [409, "claim_too_large", MAX_INSTANCES_PER_REQUEST]);
  assert.match(res.body.error, /fewer tiers/);
  assert.deepEqual(await stacksOf(app, alice), [["s1.pass", 1]]);
  assert.equal((await claim(app, alice, "s1", { tiers: [1, 2, 3, 4, 5] })).status, 200);
  const rest = await claim(app, alice, "s1");
  assert.deepEqual(rest.body.claimed, [{ tier: 6, track: "premium" }]);
  assert.deepEqual(rest.body.items.map((s: any) => [s.item, s.count, s.instances.length]), [["sword", 32, 32]]);
});

// --- the pass ------------------------------------------------------------------------------------------------------

test("a pass runs out when its season ends, however it is bought or granted; never twice, never outside its season", async () => {
  const { app, setClock } = await ready();
  const [alice, bob, carol] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol")];
  for (const p of [alice, bob, carol]) await serverChange(app, p, [{ op: "grant", item: "gems", amount: 1000 }, { op: "grant", item: "voucher", amount: 1 }]);
  const passOf = async (p: Player) => (await call(app, "GET", `${p.server}/inventory`, { key: SECRET })).body.items.find((s: any) => s.item === "s1.pass");
  // Bought, in a bundle, from a voucher, or granted: every one until the end.
  assert.equal((await playerChange(app, alice, [{ op: "purchase", item: "s1.pass", amount: 1 }])).status, 200);
  assert.equal((await playerChange(app, bob, [{ op: "purchase", item: "pass.pack", amount: 1 }])).status, 200);
  assert.equal((await playerChange(app, carol, [{ op: "consume", item: "voucher", amount: 1 }])).status, 200);
  for (const p of [alice, bob, carol]) assert.deepEqual([(await passOf(p))?.expiresAt, (await passOf(p))?.active], [END, true]);
  // Held already: refused, nothing paid.
  const twice = await playerChange(app, alice, [{ op: "purchase", item: "s1.pass", amount: 1 }]);
  assert.deepEqual([twice.status, twice.body.code, twice.body.maxStack], [409, "stack_limit", 1]);
  const two = await serverChange(app, await signIn(app, "dave"), [{ op: "grant", item: "s1.pass", amount: 2 }]);
  assert.deepEqual([two.status, two.body.code], [409, "stack_limit"]);
  // A pass is never consumed; a server revokes it (a refund).
  const consumed = await serverChange(app, alice, [{ op: "consume", item: "s1.pass", amount: 1 }]);
  assert.deepEqual([consumed.status, consumed.body.code], [400, "not_consumable"]);
  assert.equal((await serverChange(app, carol, [{ op: "revoke", item: "s1.pass" }])).status, 200);
  assert.equal(await passOf(carol), undefined);
  // Outside its season: s2's pass before it starts, s9's whose season is not in the calendar, s1's after it ended.
  const early = await playerChange(app, alice, [{ op: "purchase", item: "s2.pass", amount: 1 }]);
  assert.deepEqual([early.status, early.body.code, early.body.item, early.body.season], [409, "season_closed", "s2.pass", "s2"]);
  assert.equal((await serverChange(app, alice, [{ op: "grant", item: "s9.pass", amount: 1 }])).body.code, "season_closed");
  setClock(END);
  assert.equal(await passOf(alice), undefined, "run out at the end");
  assert.equal((await serverChange(app, carol, [{ op: "grant", item: "voucher", amount: 1 }])).status, 200);
  for (const [p, operations] of [
    [bob, [{ op: "purchase", item: "s1.pass", amount: 1 }]],
    [bob, [{ op: "purchase", item: "pass.pack", amount: 1 }]],
    [carol, [{ op: "consume", item: "voucher", amount: 1 }]],
    [bob, [{ op: "grant", item: "s1.pass", amount: 1 }]],
  ] as const) {
    const res = await serverChange(app, p, [...operations]);
    assert.deepEqual([res.status, res.body.code], [409, "season_closed"], JSON.stringify(operations));
  }
});

test("a pass held moves with its season's end when the calendar moves it", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  const later = "2027-01-15T00:00:00.000Z";
  const moved = { ...CALENDAR, seasons: [{ ...CALENDAR.seasons[0], endsAt: later }, CALENDAR.seasons[1]] };
  assert.equal((await call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body: moved })).status, 200);
  const items = (await call(app, "GET", `${alice.server}/inventory`, { key: SECRET })).body.items;
  assert.equal(items.find((s: any) => s.item === "s1.pass").expiresAt, later);
  // One bought now runs until the new end too.
  const bob = await signIn(app, "bob");
  const granted = await serverChange(app, bob, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  assert.equal(granted.body.items[0].expiresAt, later);
});

test("a catalog change racing a calendar's move never leaves a pass held at the season's old end", async () => {
  let race: (() => Promise<void>) | null = null;
  const { app } = await ready({
    wrapInventory: (store) => ({
      ...store,
      setSeasons: async (...args) => {
        const run = race;
        race = null;
        if (run) await run();
        return store.setSeasons(...args);
      },
    }),
  });
  const alice = await signIn(app, "alice");
  // After the calendar route read the catalog, and before its write: s1's pass becomes another item, and alice gets it.
  race = async () => {
    const swapped = {
      ...CATALOG,
      items: [...CATALOG.items, { name: "s1.pass2" }],
      passes: CATALOG.passes.map((p) => (p.pass === "s1.pass" ? { ...p, pass: "s1.pass2" } : p)),
    };
    assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, body: swapped })).status, 200);
    assert.equal((await serverChange(app, alice, [{ op: "grant", item: "s1.pass2", amount: 1 }])).status, 200);
  };
  const later = "2027-01-15T00:00:00.000Z";
  const moved = { ...CALENDAR, seasons: [{ ...CALENDAR.seasons[0], endsAt: later }, CALENDAR.seasons[1]] };
  assert.equal((await call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body: moved })).status, 200);
  const items = (await call(app, "GET", `${alice.server}/inventory`, { key: SECRET })).body.items;
  assert.equal(items.find((s: any) => s.item === "s1.pass2")?.expiresAt, later);
});

test("claims stay open for the claim days after the end, the premium ones for whoever held the pass at the end", async () => {
  const { app, setClock, advance } = await ready();
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  for (const p of [alice, bob]) await xp(app, p, 700);
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  setClock(END);
  advance(DAY);
  // Alice's pass ran out at the end, yet another write since does not take away what it proves; the season's
  // progress stays readable though no season runs.
  await serverChange(app, alice, [{ op: "grant", item: "gold", amount: 1 }]);
  const late = await claim(app, alice, "s1");
  assert.deepEqual(late.body.claimed.map((c: any) => [c.tier, c.track]), [[1, "free"], [2, "free"], [2, "premium"], [3, "premium"]]);
  const listed = (await passesOf(app, alice)).passes[0];
  assert.deepEqual([listed.passHeld, listed.progress], [true, 700]);
  // Too late to buy one now.
  await serverChange(app, bob, [{ op: "grant", item: "gems", amount: 100 }]);
  assert.equal((await playerChange(app, bob, [{ op: "purchase", item: "s1.pass", amount: 1 }])).body.code, "season_closed");
  setClock(new Date(Date.parse(END) + SEASON_CLAIM_DAYS * DAY - 1).toISOString());
  assert.deepEqual((await claim(app, bob, "s1")).body.claimed.length, 2);
  advance(1);
  const closed = await claim(app, bob, "s1");
  assert.deepEqual([closed.status, closed.body.code, closed.body.season], [409, "season_closed", "s1"]);
  assert.deepEqual((await passesOf(app, bob)).passes, [], "no longer listed");
});

test("a pass revoked after its season ended no longer counts for the premium rewards: a refund after the end takes them", async () => {
  const { app, setClock } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 700);
  await serverChange(app, alice, [{ op: "grant", item: "s1.pass", amount: 1 }]);
  // A day after the end the pass has run out, but its row still proves it was held, for the claim days.
  setClock(new Date(Date.parse(END) + DAY).toISOString());
  assert.equal((await passesOf(app, alice)).passes[0].passHeld, true);
  const revoked = await serverChange(app, alice, [{ op: "revoke", item: "s1.pass" }]);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal((await passesOf(app, alice)).passes[0].passHeld, false);
  const claimed = await claim(app, alice, "s1");
  assert.deepEqual(claimed.body.claimed, [{ tier: 1, track: "free" }, { tier: 2, track: "free" }], "no premium reward of a refunded pass");
  const [last] = (await call(app, "GET", `${alice.server}/inventory/history?limit=3`, { key: SECRET })).body.entries.filter((e: any) => e.item === "s1.pass");
  assert.deepEqual([last.actor, last.op, last.delta, last.count], ["server", "revoke", 0, 0]);
});

test("a season shorter than the claim days keeps its progress until its claims close, whatever seasons began since", async () => {
  const short = {
    version: 1,
    seasons: [
      { name: "s1", startsAt: "2026-12-01T00:00:00Z", endsAt: "2026-12-03T00:00:00Z" },
      { name: "s2", startsAt: "2026-12-03T00:00:00Z", endsAt: "2026-12-05T00:00:00Z" },
      { name: "s3", startsAt: "2026-12-05T00:00:00Z", endsAt: "2026-12-07T00:00:00Z" },
      { name: "s4", startsAt: "2026-12-09T00:00:00Z", endsAt: "2026-12-12T00:00:00Z" },
    ],
  };
  const { app, setClock } = setup();
  await configure(app, { calendar: short });
  setClock("2026-12-02T00:00:00Z");
  const alice = await signIn(app, "alice");
  assert.equal((await xp(app, alice, 400)).status, 200);
  // Writes in the two seasons after it: s1 is no longer the current or the previous period, yet its claims are open.
  setClock("2026-12-04T00:00:00Z");
  await xp(app, alice, 1);
  setClock("2026-12-06T00:00:00Z");
  await xp(app, alice, 1);
  assert.equal((await passesOf(app, alice)).passes.find((p: any) => p.season === "s1").progress, 400);
  const res = await claim(app, alice, "s1");
  assert.deepEqual([res.status, res.body.claimed], [200, [{ tier: 1, track: "free" }, { tier: 2, track: "free" }]], JSON.stringify(res.body));
  // Once its claims have closed, the next write lets it go.
  setClock(new Date(Date.parse("2026-12-03T00:00:00Z") + SEASON_CLAIM_DAYS * DAY).toISOString());
  await xp(app, alice, 1);
  const periods = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.stats.map((s: any) => s.period);
  assert.ok(!periods.some((p: string) => p.startsWith("season:s1@")), JSON.stringify(periods));
});

test("a season removed once its claims closed takes its claims along; a later season of the same name starts from nothing", async () => {
  const { app, setClock } = await ready();
  const alice = await signIn(app, "alice");
  await xp(app, alice, 400);
  assert.equal((await claim(app, alice, "s1")).body.claimed.length, 2);
  setClock(new Date(Date.parse(END) + SEASON_CLAIM_DAYS * DAY).toISOString());
  const [, s2] = CALENDAR.seasons;
  assert.equal((await call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body: { version: 1, seasons: [s2] } })).status, 200);
  assert.deepEqual(await exportedClaims(app, alice), [], "its claims went with it");
  // The name again, for a season after s2: its progress and claims are its own.
  const again = { name: "s1", startsAt: "2027-03-01T00:00:00Z", endsAt: "2027-04-01T00:00:00Z" };
  assert.equal((await call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body: { version: 1, seasons: [s2, again] } })).status, 200);
  setClock("2027-03-10T00:00:00Z");
  const [listed] = (await passesOf(app, alice)).passes.filter((p: any) => p.season === "s1");
  assert.deepEqual([listed.progress, listed.tiers[0].claimed.free], [0, false]);
  await xp(app, alice, 100);
  assert.deepEqual((await claim(app, alice, "s1")).body.claimed, [{ tier: 1, track: "free" }]);
});

/** The player's season claims, as the export lists them: [season, tier, track]. */
async function exportedClaims(app: App, player: Player) {
  return (await call(app, "GET", `${player.server}/export`, { key: SECRET })).body.seasonClaims.map((c: any) => [c.season, c.tier, c.track]);
}

test("a battle pass's progress only grows: a negative write to its sum stat is refused, so a claim never reads progress that shrank", async () => {
  const stats = { version: 1, stats: [...STATS.stats, { name: "kills", aggregation: "sum", reset: "season" }] };
  const { app } = await ready({ stats });
  const alice = await signIn(app, "alice");
  await xp(app, alice, 300);
  const lowered = await xp(app, alice, -100);
  assert.deepEqual([lowered.status, lowered.body.code, lowered.body.name, lowered.body.index], [400, "stat_only_grows", "xp", 0]);
  assert.equal((await passesOf(app, alice)).passes[0].progress, 300, "nothing of the refused write");
  // A seasonal sum no battle pass reads still goes both ways.
  const kills = await call(app, "POST", `${alice.server}/stats`, { key: SECRET, body: { updates: [{ name: "kills", value: 5 }, { name: "xp", value: 0 }] } });
  assert.equal(kills.status, 200);
  assert.equal((await call(app, "POST", `${alice.server}/stats`, { key: SECRET, body: { updates: [{ name: "kills", value: -2 }] } })).status, 200);
});

test("the stats routes read the season calendar only for a stat that starts over each season", async () => {
  let reads = 0;
  const counted = (store: InventoryStore): InventoryStore => ({ ...store, getSeasons: async (owner) => (reads++, store.getSeasons(owner)) });
  const { app } = await ready({ stats: { version: 1, stats: [{ name: "kills", aggregation: "sum" }, { name: "xp", aggregation: "sum", reset: "season" }] }, wrapInventory: counted });
  const alice = await signIn(app, "alice");
  reads = 0;
  assert.equal((await call(app, "POST", `${alice.server}/stats`, { key: SECRET, body: { updates: [{ name: "kills", value: 1 }] } })).status, 200);
  assert.equal((await call(app, "GET", "/api/leaderboards/kills", { session: alice.session })).status, 200);
  assert.equal(reads, 0, "nothing seasonal was asked for");
  assert.equal((await xp(app, alice, 1)).status, 200);
  assert.ok(reads > 0, "a seasonal write reads it");
});

// --- levels, misconfiguration and who may claim ----------------------------------------------------------------

test("a pass whose progress stat players write is season_misconfigured: a modified client never claims the tiers it made up", async () => {
  const { app } = await ready({ stats: { version: 1, stats: [{ name: "xp", aggregation: "sum", reset: "season", writes: "player" }] } });
  const alice = await signIn(app, "alice");
  const written = await call(app, "POST", "/api/player/stats", { session: alice.session, body: { updates: [{ name: "xp", value: 3000 }] } });
  assert.equal(written.status, 200, "the stat itself is the players' to write");
  const res = await claim(app, alice, "s1");
  assert.deepEqual([res.status, res.body.code, res.body.stat], [409, "season_misconfigured", "xp"]);
  assert.deepEqual(await stacksOf(app, alice), []);
  const [s1] = (await passesOf(app, alice)).passes;
  assert.deepEqual([s1.misconfigured, s1.progress, s1.tiers[0].unlocked], [true, null, false]);
});

test("a pass kept per entity is listed and claimed through the entity, with the entity's stat", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  const own = `/api/player/entities/characters/${hero}`;
  const server = `${alice.server}/entities/characters/${hero}`;
  await xp(app, alice, 12, server);
  const listed = (await call(app, "GET", `${own}/passes`, { session: alice.session })).body.passes;
  assert.deepEqual(listed.map((p: any) => [p.season, p.pass, p.progress, p.tiers[0].unlocked]), [["s1", "c1.pass", 12, true]]);
  await call(app, "POST", `${server}/inventory`, { key: SECRET, body: { operations: [{ op: "grant", item: "c1.pass", amount: 1 }] } });
  const claimed = await call(app, "POST", `${own}/passes/s1/claim`, { session: alice.session, body: {} });
  assert.deepEqual(claimed.body.claimed, [{ tier: 1, track: "free" }, { tier: 1, track: "premium" }]);
  assert.deepEqual(claimed.body.items.map((s: any) => [s.item, s.count]), [["char.gold", 15]]);
  // The player's own claims of s1 are another pass's, and the server reads the entity's as claimed.
  assert.deepEqual((await claim(app, alice, "s1")).body.claimed, []);
  assert.deepEqual((await call(app, "POST", `${server}/passes/s1/claim`, { key: SECRET, body: { tiers: [1] } })).body.code, "tier_claimed");
});

test("a pass whose stat is missing, of another level, not seasonal or not only growing is season_misconfigured, listed as such", async () => {
  for (const stat of [
    null,
    { name: "xp", aggregation: "sum", reset: "season", entity: "characters" },
    { name: "xp", aggregation: "sum", reset: "never" },
    { name: "xp", aggregation: "set", reset: "season" },
    { name: "xp", aggregation: "min", order: "asc", reset: "season" },
  ]) {
    const { app } = await ready({ stats: { version: 1, stats: stat ? [stat] : [] } });
    const alice = await signIn(app, "alice");
    const res = await claim(app, alice, "s1");
    assert.deepEqual([res.status, res.body.code, res.body.stat], [409, "season_misconfigured", "xp"], JSON.stringify(stat));
    const [s1] = (await passesOf(app, alice)).passes;
    assert.deepEqual([s1.misconfigured, s1.progress, s1.tiers[0].unlocked], [true, null, false]);
  }
});

test("passes never reach another player, scope or project; a server claims for any player, a player only for themselves", async () => {
  const { app } = await ready({ scopes: ["editor"] });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await xp(app, alice, 400);
  // Bob's own progress is his, and so are his claims.
  assert.equal((await passesOf(app, bob)).passes[0].progress, 0);
  assert.equal((await claim(app, bob, "s1", { tiers: [1] })).body.code, "tier_locked");
  // A server claims for alice; then alice has nothing left to claim.
  const byServer = await call(app, "POST", `${alice.server}/passes/s1/claim`, { key: SECRET, body: { tiers: [1] } });
  assert.deepEqual(byServer.body.claimed, [{ tier: 1, track: "free" }]);
  const history = (await call(app, "GET", `${alice.server}/inventory/history`, { key: SECRET })).body.entries;
  assert.deepEqual([history[0].actor, history[0].op, history[0].ref], ["server", "claim", "s1"]);
  assert.equal((await claim(app, alice, "s1", { tiers: [1] })).body.code, "tier_claimed");
  // Another scope: alice there has her own progress and claims; another project has no passes at all.
  const editorAlice = await signIn(app, "alice", { scope: "editor" });
  const editor = (await passesOf(app, editorAlice, { scope: "editor" })).passes[0];
  assert.deepEqual([editor.progress, editor.tiers[0].claimed], [0, { free: false, premium: false }]);
  const elsewhere = await signIn(app, "alice", { key: OTHER_PUBLIC });
  assert.deepEqual(await passesOf(app, elsewhere, { key: OTHER_PUBLIC }), { passes: [] });
  assert.equal((await claim(app, elsewhere, "s1", {}, { key: OTHER_PUBLIC })).body.code, "unknown_season");
  // Keys: a secret key on the player's route, a public key on the server's, and an admin key on either are refused.
  assert.equal((await call(app, "GET", "/api/player/passes", { key: SECRET, session: alice.session })).status, 403);
  assert.equal((await call(app, "POST", `${alice.server}/passes/s1/claim`, { key: PUBLIC, body: {} })).status, 403);
  assert.equal((await call(app, "GET", "/api/player/passes", { key: ADMIN, session: alice.session })).status, 403);
  assert.equal((await call(app, "GET", `${alice.server}/passes`, { key: OTHER_SECRET })).body.passes?.length ?? 0, 0);
  // Neither route takes a query, nor another method.
  assert.equal((await call(app, "GET", "/api/player/passes?all=1", { session: alice.session })).status, 400);
  assert.equal((await call(app, "DELETE", "/api/player/passes/s1/claim", { session: alice.session })).status, 405);
  assert.equal((await call(app, "GET", "/api/player/passes/s1/claim", { session: alice.session })).status, 405);
  assert.equal((await call(app, "POST", "/api/player/passes/s1", { session: alice.session, body: {} })).status, 404);
});

// --- player data ---------------------------------------------------------------------------------------------------

test("claims are exported, and go with the account and with an entity", async () => {
  const { app } = await ready();
  const alice = await signIn(app, "alice");
  const hero = await character(app, alice);
  await xp(app, alice, 400);
  await xp(app, alice, 12, `${alice.server}/entities/characters/${hero}`);
  await claim(app, alice, "s1");
  await call(app, "POST", `/api/player/entities/characters/${hero}/passes/s1/claim`, { session: alice.session, body: {} });
  const exported = (await call(app, "GET", "/api/player/export", { session: alice.session })).body;
  assert.deepEqual(exported.seasonClaims.map((c: any) => [c.season, c.tier, c.track]), [["s1", 1, "free"], ["s1", 2, "free"]]);
  assert.equal(typeof exported.seasonClaims[0].claimedAt, "string");
  const heroExport = exported.entities.find((e: any) => e.entityId === hero);
  assert.deepEqual(heroExport.seasonClaims.map((c: any) => [c.season, c.tier, c.track]), [["s1", 1, "free"]]);
  // The entity's deletion takes its claims; the account's deletion the rest.
  assert.equal((await call(app, "DELETE", `/api/player/entities/characters/${hero}`, { session: alice.session })).status, 200);
  const after = (await call(app, "GET", "/api/player/export", { session: alice.session })).body;
  assert.equal(after.entities, undefined);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  const again = await signIn(app, "alice");
  await xp(app, again, 400);
  assert.deepEqual((await claim(app, again, "s1")).body.claimed.length, 2, "the new account claims its own");
});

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

test("a late claim of a deleted account never mixes into the same id's new account, and is removed", async () => {
  const held = gate();
  const landed = gate();
  const { app, advance, inventory } = await ready({ wrapInventory: (store) => twoGates(store, held, landed) });
  const alice = await signIn(app, "alice");
  await xp(app, alice, 400);
  held.arm();
  landed.arm();
  const late = claim(app, alice, "s1");
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  const again = await signIn(app, "alice");
  await xp(app, again, 150);
  held.open();
  await landed.reached;
  // The late claim is in; before it is checked, the new account claims its own tier 1: it was never claimed by it.
  const own = await claim(app, again, "s1");
  assert.deepEqual(own.body.claimed, [{ tier: 1, track: "free" }]);
  assert.deepEqual(own.body.items.map((s: any) => [s.item, s.count]), [["gold", 50]], "the late gold is never built on");
  landed.open();
  assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"]);
  assert.deepEqual(await stacksOf(app, again), [["gold", 50]]);
  assert.deepEqual((await inventory.claims("project:p1:scope:production", again.playerId)).map((c) => [c.tier, c.track]), [[1, "free"]]);
});
