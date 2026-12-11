import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFriendStore,
  createMemoryInventoryStore,
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteFriendStore,
  createSqliteInventoryStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
  createSqliteTicketStore,
} from "../src/local/stores.ts";
import type { InventoryStore, ObjectStorage } from "../src/ports.ts";
import {
  DEFAULT_TRADING,
  ITEMS_SCHEMA,
  MAX_OFFER_TTL,
  MAX_OPEN_OFFERS,
  MAX_TRADE_HOLD,
  MAX_TRADE_LINES,
  MIN_OFFER_TTL,
  tradingOf,
  validateItems,
} from "../src/items.ts";

// Trading: direct offers between two players of one project and scope, as
// the studio configures them in the catalog (`trading`, and `tradable` per item). Nothing is held in escrow: an
// offer is checked again, whole, in one atomic step over both players when it is accepted.

// --- the catalog -------------------------------------------------------------------

test("the catalog's trading settings and tradable keep every rule of the design, with a safe default for each", () => {
  const trading = ITEMS_SCHEMA.properties.trading;
  assert.deepEqual(Object.keys(trading.properties).sort(), [
    "approval",
    "approvalWindow",
    "currencies",
    "dailyLimit",
    "hold",
    "maxLines",
    "maxOffersPerPair",
    "maxOpenOffers",
    "offerTtl",
    "with",
  ]);
  assert.deepEqual([trading.properties.approvalWindow.minimum, trading.properties.approvalWindow.maximum], [MIN_OFFER_TTL, MAX_OFFER_TTL]);
  assert.ok(trading.properties.approvalWindow.title && trading.properties.approvalWindow.description);
  assert.deepEqual([trading.properties.maxOffersPerPair.minimum, trading.properties.maxOffersPerPair.maximum], [1, MAX_OPEN_OFFERS]);
  assert.ok(trading.properties.maxOffersPerPair.title && trading.properties.maxOffersPerPair.description);
  assert.equal(ITEMS_SCHEMA.properties.items.items.properties.tradable.type, "boolean");
  // The bounds as published.
  assert.deepEqual([trading.properties.hold.minimum, trading.properties.hold.maximum], [0, MAX_TRADE_HOLD]);
  assert.equal(MAX_TRADE_HOLD, 30 * 86400);
  assert.deepEqual([trading.properties.maxOpenOffers.minimum, trading.properties.maxOpenOffers.maximum], [1, MAX_OPEN_OFFERS]);
  assert.equal(MAX_OPEN_OFFERS, 50);
  assert.deepEqual([trading.properties.maxLines.minimum, trading.properties.maxLines.maximum], [1, MAX_TRADE_LINES]);
  assert.equal(MAX_TRADE_LINES, 10);
  assert.deepEqual([trading.properties.offerTtl.minimum, trading.properties.offerTtl.maximum], [MIN_OFFER_TTL, MAX_OFFER_TTL]);
  assert.deepEqual([MIN_OFFER_TTL, MAX_OFFER_TTL], [300, 7 * 86400]);
  // Every field has a safe default: trading is off until the studio turns it on.
  assert.deepEqual(DEFAULT_TRADING, {
    with: "none",
    approval: "none",
    approvalWindow: 3600,
    hold: 0,
    maxOpenOffers: 10,
    maxOffersPerPair: 3,
    maxLines: 10,
    offerTtl: 86400,
    currencies: true,
  });

  const base = [
    { name: "gold", kind: "currency", tradable: true },
    { name: "gems", kind: "currency" },
    { name: "potion", maxStack: 20, tradable: true },
    { name: "sword", instanced: true, maxStack: 10, tradable: true },
    { name: "membership", duration: 3600 },
    { name: "starter", contents: { potion: 1 } },
    { name: "s1.pass" },
    { name: "char.gold", kind: "currency", entity: "characters" },
  ];
  const passes = [{ season: "s1", stat: "xp", pass: "s1.pass", tiers: [{ at: 0, free: { potion: 1 } }] }];
  const checked = validateItems({ version: 1, items: base, passes, trading: { with: "friends", dailyLimit: { gold: 1000 } } });
  assert.ok(checked.ok, JSON.stringify(checked));
  // Kept only when given, every default filled in; tradable only when true, like instanced.
  assert.deepEqual(checked.catalog.trading, { ...DEFAULT_TRADING, with: "friends", dailyLimit: { gold: 1000 } });
  assert.deepEqual(checked.catalog.items[0], { name: "gold", kind: "currency", maxStack: Number.MAX_SAFE_INTEGER, consume: "server", tradable: true });
  assert.deepEqual(validateItems(JSON.parse(JSON.stringify(checked.catalog))), checked, "what is stored validates again, defaults and all");
  const off = validateItems({ version: 1, items: [{ name: "x", tradable: false }] });
  assert.deepEqual(off.ok && off.catalog, { version: 1, items: [{ name: "x", kind: "item", maxStack: 1, consume: "server" }] });
  // A catalog without trading trades nothing.
  assert.deepEqual(tradingOf(off.ok ? off.catalog : { version: 1, items: [] }), DEFAULT_TRADING);

  const problems = (change: { item?: Record<string, unknown>; trading?: unknown }) => {
    const result = validateItems({ version: 1, items: [...base, ...(change.item ? [change.item] : [])], passes, ...("trading" in change ? { trading: change.trading } : {}) });
    return result.ok ? [] : result.problems.map((p) => p.path);
  };
  const at = `/items/${base.length}`;
  const cases: [{ item?: Record<string, unknown>; trading?: unknown }, string][] = [
    // Never a timed item, a bundle, a pass item, or an item kept per entity (player level only).
    [{ item: { name: "x", duration: 3600, tradable: true } }, `${at}/tradable`],
    [{ item: { name: "x", contents: { potion: 1 }, tradable: true } }, `${at}/tradable`],
    [{ item: { name: "x", entity: "characters", tradable: true } }, `${at}/tradable`],
    [{ item: { name: "x", tradable: "yes" } }, `${at}/tradable`],
    [{ item: { name: "x", tradable: 1 } }, `${at}/tradable`],
    // The settings: an object of known fields, each within its bounds.
    [{ trading: 42 }, "/trading"],
    [{ trading: { color: 1 } }, "/trading/color"],
    [{ trading: { with: "everyone" } }, "/trading/with"],
    [{ trading: { approval: "admin" } }, "/trading/approval"],
    [{ trading: { hold: -1 } }, "/trading/hold"],
    [{ trading: { hold: MAX_TRADE_HOLD + 1 } }, "/trading/hold"],
    [{ trading: { hold: 1.5 } }, "/trading/hold"],
    [{ trading: { maxOpenOffers: 0 } }, "/trading/maxOpenOffers"],
    [{ trading: { maxOpenOffers: MAX_OPEN_OFFERS + 1 } }, "/trading/maxOpenOffers"],
    [{ trading: { maxOffersPerPair: 0 } }, "/trading/maxOffersPerPair"],
    [{ trading: { maxOffersPerPair: MAX_OPEN_OFFERS + 1 } }, "/trading/maxOffersPerPair"],
    [{ trading: { maxOffersPerPair: "3" } }, "/trading/maxOffersPerPair"],
    [{ trading: { approvalWindow: MIN_OFFER_TTL - 1 } }, "/trading/approvalWindow"],
    [{ trading: { approvalWindow: MAX_OFFER_TTL + 1 } }, "/trading/approvalWindow"],
    [{ trading: { maxLines: 0 } }, "/trading/maxLines"],
    [{ trading: { maxLines: MAX_TRADE_LINES + 1 } }, "/trading/maxLines"],
    [{ trading: { offerTtl: MIN_OFFER_TTL - 1 } }, "/trading/offerTtl"],
    [{ trading: { offerTtl: MAX_OFFER_TTL + 1 } }, "/trading/offerTtl"],
    [{ trading: { currencies: "no" } }, "/trading/currencies"],
    // dailyLimit names tradable items of this catalog, each with a whole number.
    [{ trading: { dailyLimit: 42 } }, "/trading/dailyLimit"],
    [{ trading: { dailyLimit: { gems: 10 } } }, "/trading/dailyLimit/gems"],
    [{ trading: { dailyLimit: { nope: 10 } } }, "/trading/dailyLimit/nope"],
    [{ trading: { dailyLimit: { gold: 0 } } }, "/trading/dailyLimit/gold"],
    [{ trading: { dailyLimit: { gold: 1.5 } } }, "/trading/dailyLimit/gold"],
    [{ trading: { dailyLimit: { gold: Number.MAX_SAFE_INTEGER + 1 } } }, "/trading/dailyLimit/gold"],
  ];
  for (const [change, path] of cases) assert.ok(problems(change).includes(path), `${JSON.stringify(change)}: ${JSON.stringify(problems(change))}`);
  // A pass item is held until its season ends: never traded.
  const passTradable = validateItems({ version: 1, items: [...base.slice(0, 6), { name: "s1.pass", tradable: true }], passes });
  assert.ok(!passTradable.ok && passTradable.problems.some((p) => p.path === "/passes/0/pass"), JSON.stringify(passTradable));
  // The bounds themselves are fine.
  assert.deepEqual(problems({ trading: { with: "anyone", approval: "server", hold: MAX_TRADE_HOLD, maxOpenOffers: MAX_OPEN_OFFERS, maxOffersPerPair: MAX_OPEN_OFFERS, maxLines: 1, offerTtl: MIN_OFFER_TTL, currencies: false } }), []);
  assert.deepEqual(problems({ trading: { maxOffersPerPair: 1, approvalWindow: MIN_OFFER_TTL } }), []);
  assert.deepEqual(problems({ trading: { approvalWindow: MAX_OFFER_TTL } }), []);
  assert.deepEqual(problems({ trading: { hold: 0, maxOpenOffers: 1, maxLines: MAX_TRADE_LINES, offerTtl: MAX_OFFER_TTL, dailyLimit: { potion: Number.MAX_SAFE_INTEGER } } }), []);
});

// --- the routes ----------------------------------------------------------------------

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_ADMIN = "ak_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const HOUR = 3_600_000;

/**
 * The stores as a deployment wires them (one database, the privacy log in it, so both players' writes are fenced in
 * the trade's own step), or with `memory` the inventory and friends in memory and no log beside them (a late write
 * then lands, and the request must find out after).
 */
function setup(options: { memory?: boolean; limits?: Partial<Limits>; wrapInventory?: (store: InventoryStore) => InventoryStore } = {}) {
  const db = openDatabase(":memory:");
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const memoryFriends = createMemoryFriendStore();
  const stores = options.memory
    ? { friends: memoryFriends, inventory: createMemoryInventoryStore(undefined, memoryFriends) }
    : { friends: createSqliteFriendStore(db), inventory: createSqliteInventoryStore(db), privacy: createSqlitePrivacyLog(db) };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_PUBLIC, "p2"], [OTHER_ADMIN, "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    tickets: createSqliteTicketStore(db),
    ...stores,
    inventory: (options.wrapInventory ?? ((s) => s))(stores.inventory),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => new Date(clock),
  });
  return { app, db, advance: (ms: number) => void (clock += ms), at: (ms = 0) => new Date(clock + ms).toISOString() };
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
  const id = res.body.playerId as string;
  return { session: res.body.sessionToken as string, id, server: `/api/server/players/${encodeURIComponent(id)}` };
}
type Player = Awaited<ReturnType<typeof signIn>>;

const ITEMS = [
  { name: "gold", kind: "currency", tradable: true },
  { name: "gems", kind: "currency" },
  { name: "potion", maxStack: 20, consume: "player", tradable: true },
  { name: "sword", instanced: true, maxStack: 10, consume: "player", tradable: true, data: { level: 1 } },
  { name: "relic" },
  { name: "char.gold", kind: "currency", entity: "characters" },
];
const POLICY = { version: 1, data: { default: "write", rules: [] }, files: { default: "write", rules: [] }, entities: [{ name: "characters", player: "write", maxPerPlayer: 3 }] };

/** The catalog above with these trading settings (none: left out), in a scope. */
async function configure(app: App, trading?: Record<string, unknown>, options: { key?: string; scope?: string } = {}) {
  const key = options.key ?? ADMIN;
  assert.equal((await call(app, "PUT", "/api/admin/policy", { ...options, key, body: POLICY })).status, 200);
  const res = await call(app, "PUT", "/api/admin/items", { ...options, key, body: { version: 1, items: ITEMS, ...(trading ? { trading } : {}) } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
}

const as = (app: App, player: Player, method: string, path: string, options: Options = {}) => call(app, method, path, { session: player.session, ...options });
const grant = async (app: App, player: Player, item: string, amount: number, options: Options = {}) => {
  const res = await call(app, "POST", `${player.server}/inventory`, { key: SECRET, ...options, body: { operations: [{ op: "grant", item, amount }] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.items as any[];
};
const offer = (app: App, from: Player, body: Record<string, unknown>, options: Options = {}) => as(app, from, "POST", "/api/player/trades", { ...options, body });
const accept = (app: App, player: Player, id: string, options: Options = {}) => as(app, player, "POST", `/api/player/trades/${id}/accept`, options);
const list = async (app: App, player: Player, options: Options = {}) => {
  const res = await as(app, player, "GET", "/api/player/trades", options);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { incoming: any[]; outgoing: any[]; settled: any[] };
};
const held = async (app: App, player: Player, options: Options = {}) =>
  Object.fromEntries((await as(app, player, "GET", "/api/player/inventory", options)).body.items.map((s: any) => [s.item, s.count]));
const swords = async (app: App, player: Player) => (await as(app, player, "GET", "/api/player/inventory")).body.items.find((s: any) => s.item === "sword")?.instances ?? [];
async function friendsWith(app: App, a: Player, b: Player) {
  assert.equal((await as(app, a, "PUT", `/api/player/friends/${b.id}`)).status, 200);
  assert.equal((await as(app, b, "POST", `/api/player/friends/${a.id}/accept`)).status, 200);
}

test("trading is off until the studio turns it on; players read tradable and the trading settings in the catalog", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await grant(app, alice, "gold", 10);
  const catalog = (await as(app, alice, "GET", "/api/catalog")).body;
  assert.deepEqual(catalog.trading, DEFAULT_TRADING);
  assert.deepEqual(catalog.items.map((i: any) => [i.name, i.tradable]), [["gold", true], ["gems", false], ["potion", true], ["sword", true], ["relic", false], ["char.gold", false]]);
  const off = await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] });
  assert.deepEqual([off.status, off.body.code], [403, "trading_disabled"]);
  assert.deepEqual((await accept(app, bob, "trd_AAAAAAAAAAAAAAAAAAAAAA")).body.code, "trading_disabled");
  assert.deepEqual(await list(app, alice), { incoming: [], outgoing: [], settled: [] }, "the list is read whatever the settings");

  await configure(app, { with: "anyone", hold: 60 });
  assert.deepEqual((await as(app, alice, "GET", "/api/catalog")).body.trading, { ...DEFAULT_TRADING, with: "anyone", hold: 60 });
  assert.equal((await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).status, 200);
});

test("a swap: stacks, currencies and instances change hands in one step; each side's history names only the trade", async () => {
  const { app, at } = setup();
  await configure(app, { with: "anyone" });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await grant(app, alice, "gold", 100);
  await grant(app, alice, "sword", 1);
  await grant(app, bob, "potion", 5);
  const [sword] = await swords(app, alice);
  const made = await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 40 }, { instance: sword.id }], want: [{ item: "potion", amount: 3 }] });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const trade = made.body.trade;
  assert.match(trade.id, /^trd_[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(trade, {
    id: trade.id,
    from: alice.id,
    to: bob.id,
    give: [{ item: "gold", amount: 40 }, { instance: sword.id, item: "sword", version: 1, data: { level: 1 } }],
    want: [{ item: "potion", amount: 3 }],
    state: "open",
    createdAt: at(),
    expiresAt: at(24 * HOUR),
    settledAt: null,
  });
  assert.deepEqual((await list(app, bob)).incoming, [trade]);
  assert.deepEqual((await list(app, alice)).outgoing, [trade]);
  assert.deepEqual(await held(app, alice), { gold: 100, sword: 1 }, "nothing is held in escrow");

  const done = await accept(app, bob, trade.id);
  assert.deepEqual([done.status, done.body.trade.state, done.body.trade.settledAt], [200, "done", at()]);
  assert.deepEqual(await held(app, alice), { gold: 60, potion: 3 });
  assert.deepEqual(await held(app, bob), { gold: 40, potion: 2, sword: 1 });
  assert.deepEqual((await swords(app, bob)).map((i: any) => [i.id, i.version, i.data]), [[sword.id, 1, { level: 1 }]]);
  const history = async (p: Player) =>
    (await as(app, p, "GET", "/api/player/inventory/history")).body.entries.filter((e: any) => e.ref === trade.id).map((e: any) => [e.actor, e.op, e.item, e.delta, e.instance]);
  assert.deepEqual((await history(alice)).sort(), [["player", "trade_in", "potion", 3, null], ["player", "trade_out", "gold", -40, null], ["player", "trade_out", "sword", -1, sword.id]].sort());
  assert.deepEqual((await history(bob)).sort(), [["player", "trade_in", "gold", 40, null], ["player", "trade_in", "sword", 1, sword.id], ["player", "trade_out", "potion", -3, null]].sort());
  assert.deepEqual((await list(app, bob)).settled.map((t: any) => [t.id, t.state]), [[trade.id, "done"]]);
  const again = await accept(app, bob, trade.id);
  assert.deepEqual([again.status, again.body.code, again.body.state], [409, "trade_closed", "done"]);
});

test("with friends: an offer to an id with no account, to someone who blocked you, or to a non-friend is trade_refused, identically", async () => {
  const { app } = setup();
  await configure(app, { with: "friends" });
  const [alice, bob, carol, dave, eve] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol"), await signIn(app, "dave"), await signIn(app, "eve")];
  await grant(app, alice, "gold", 100);
  await grant(app, eve, "gold", 100);
  await friendsWith(app, alice, bob);
  await friendsWith(app, eve, carol);
  await as(app, carol, "PUT", `/api/player/blocked/${alice.id}`);
  const give = [{ item: "gold", amount: 1 }];
  assert.equal((await offer(app, alice, { to: bob.id, give })).status, 200);
  const answers = [];
  for (const to of [carol.id, dave.id, "system-uuid:nobody-has-this"]) answers.push(await offer(app, alice, { to, give }));
  assert.deepEqual(answers[0], { status: 403, body: { error: answers[0].body.error, code: "trade_refused" } });
  assert.deepEqual(answers[1], answers[0]);
  assert.deepEqual(answers[2], answers[0]);
  // A third player learns nothing of carol's block either: her friend eve offers as to anyone else.
  assert.equal((await offer(app, eve, { to: carol.id, give })).status, 200);
  assert.deepEqual(await offer(app, eve, { to: dave.id, give }), answers[0]);
});

test("with anyone: a block on the receiver's side, or no account, never changes an answer, to the sender or to a third player", async () => {
  const outcomes: unknown[] = [];
  for (const blocked of [false, true]) {
    const { app } = setup({ limits: { tradeWritesPerMinute: 100 } });
    await configure(app, { with: "anyone", maxOffersPerPair: 10 });
    const alice = await signIn(app, "alice");
    const mallory = await signIn(app, "mallory");
    const alts = [];
    for (let i = 0; i < 11; i++) alts.push(await signIn(app, `alt${i}`));
    for (const p of [mallory, ...alts]) await grant(app, p, "gold", 100);
    if (blocked) await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);
    // The first alt's offer is the oldest alice gets; ten of mallory's and ten more push it past her newest 20 unless
    // mallory's are hidden by the block. What the first alt (or mallory) sees must not say which.
    const first = await offer(app, alts[0], { to: alice.id, give: [{ item: "gold", amount: 1 }] });
    const own = [];
    for (let i = 0; i < 10; i++) own.push(await offer(app, mallory, { to: alice.id, give: [{ item: "gold", amount: 1 }] }));
    for (const alt of alts.slice(1)) await offer(app, alt, { to: alice.id, give: [{ item: "gold", amount: 1 }] });
    const nobody = await offer(app, mallory, { to: "system-uuid:nobody-has-this", give: [{ item: "gold", amount: 1 }] });
    const shape = (r: { status: number; body: any }) => [r.status, r.body.code ?? r.body.trade?.state];
    outcomes.push([
      shape(first),
      own.map(shape),
      shape(nobody),
      (await list(app, alts[0])).outgoing.map((t: any) => t.state),
      (await list(app, mallory)).outgoing.map((t: any) => t.state),
    ]);
    // Alice's own view is hers: what she blocked she does not see.
    assert.equal((await list(app, alice)).incoming.some((t: any) => t.from === mallory.id), !blocked);
  }
  assert.deepEqual(outcomes[0], [[200, "open"], Array(10).fill([200, "open"]), [409, "open_offer_limit"], ["open"], Array(10).fill("open")]);
  assert.deepEqual(outcomes[1], outcomes[0]);
});

/**
 * What a player's list and export say of trades, without the ids (random per run) but with everything else; rows
 * settled at the same moment are ordered by id, so each list is compared as a set.
 */
const tradeView = (body: { incoming: any[]; outgoing: any[]; settled: any[] }) =>
  Object.fromEntries(Object.entries(body).map(([k, rows]) => [k, rows.map(({ id: _, ...rest }: any) => JSON.stringify(rest)).sort()]));

for (const memory of [false, true]) {
  const where = memory ? "memory" : "sqlite";
  test(`the sender's block of the receiver reads to the receiver exactly as the sender cancelling: states, list, export, answers (${where})`, async () => {
    const outcomes: unknown[] = [];
    for (const how of ["cancel", "block"]) {
      const { app, advance } = setup({ memory });
      await configure(app, { with: "anyone", approval: "server" });
      const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
      await grant(app, alice, "gold", 100);
      await grant(app, bob, "gold", 100);
      const done = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
      assert.equal((await accept(app, bob, done)).status, 200);
      assert.equal((await call(app, "POST", `/api/server/trades/${done}/approve`, { key: SECRET })).status, 200);
      advance(1000);
      const waiting = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 2 }] })).body.trade.id;
      assert.equal((await accept(app, bob, waiting)).body.trade.state, "pending_approval");
      const open = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 3 }] })).body.trade.id;
      const fromBob = (await offer(app, bob, { to: alice.id, give: [{ item: "gold", amount: 4 }] })).body.trade.id;
      advance(1000);
      if (how === "cancel") {
        for (const id of [waiting, open]) assert.equal((await as(app, alice, "DELETE", `/api/player/trades/${id}`)).status, 200);
      } else {
        assert.equal((await as(app, alice, "PUT", `/api/player/blocked/${bob.id}`)).status, 200);
      }
      advance(1000);
      const answer = (r: { status: number; body: any }) => [r.status, r.body.code, r.body.state];
      outcomes.push({
        list: tradeView(await list(app, bob)),
        exported: tradeView((await as(app, bob, "GET", "/api/player/export")).body.trades),
        accept: [answer(await accept(app, bob, open)), answer(await accept(app, bob, waiting))],
        decline: answer(await as(app, bob, "DELETE", `/api/player/trades/${open}`)),
        approve: answer(await call(app, "POST", `/api/server/trades/${waiting}/approve`, { key: SECRET })),
        // Bob's own offer to alice reads open either way (hidden from alice by her own block only).
        own: (await list(app, bob)).outgoing.map((t: any) => [t.id === fromBob, t.state]),
      });
    }
    const [cancelled, blocked] = outcomes as any[];
    assert.deepEqual(cancelled.list.settled.map((t: string) => JSON.parse(t).state).sort(), ["cancelled", "cancelled", "done"], "settled trades stay");
    assert.deepEqual(cancelled.accept, [[409, "trade_closed", "cancelled"], [409, "trade_closed", "cancelled"]]);
    assert.deepEqual(blocked, cancelled);
  });
}

test("with friends, an unfriend and a block by the other player answer the receiver identically", async () => {
  const outcomes: unknown[] = [];
  for (const how of ["unfriend", "block"]) {
    const { app, advance } = setup();
    await configure(app, { with: "friends" });
    const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
    await grant(app, alice, "gold", 100);
    await grant(app, bob, "gold", 100);
    await friendsWith(app, alice, bob);
    const done = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
    assert.equal((await accept(app, bob, done)).status, 200);
    const open = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 2 }] })).body.trade.id;
    const fromBob = (await offer(app, bob, { to: alice.id, give: [{ item: "gold", amount: 3 }] })).body.trade.id;
    advance(1000);
    if (how === "unfriend") assert.equal((await as(app, alice, "DELETE", `/api/player/friends/${bob.id}`)).status, 200);
    else assert.equal((await as(app, alice, "PUT", `/api/player/blocked/${bob.id}`)).status, 200);
    advance(1000);
    const answer = (r: { status: number; body: any }) => [r.status, r.body.code, r.body.state ?? r.body.trade?.state];
    outcomes.push({
      list: tradeView(await list(app, bob)),
      exported: tradeView((await as(app, bob, "GET", "/api/player/export")).body.trades),
      accept: answer(await accept(app, bob, open)),
      offer: answer(await offer(app, bob, { to: alice.id, give: [{ item: "gold", amount: 1 }] })),
      cancelOwn: answer(await as(app, bob, "DELETE", `/api/player/trades/${fromBob}`)),
      friends: (await as(app, bob, "GET", "/api/player/friends")).body,
    });
  }
  assert.deepEqual(outcomes[1], outcomes[0]);
});

test("a kept block brought back by the receiver's accept cancels the blocker's offers, as a cancel would", async () => {
  const { app } = setup();
  await configure(app, { with: "anyone" });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  assert.equal((await as(app, alice, "PUT", `/api/player/blocked/${bob.id}`)).status, 200);
  assert.equal((await as(app, bob, "DELETE", "/api/player")).status, 200);
  const bobBack = await signIn(app, "bob");
  // Alice's kept block is no row: her offer to the id is made, as to anyone.
  const id = (await offer(app, alice, { to: bobBack.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
  const res = await accept(app, bobBack, id);
  assert.deepEqual([res.status, res.body.code, res.body.state], [409, "trade_closed", "cancelled"]);
  assert.deepEqual((await list(app, bobBack)).settled.map((t: any) => [t.id, t.state]), [[id, "cancelled"]]);
});

test("one sender has at most maxOffersPerPair open offers to one receiver, so two accounts cannot fill a receiver's 20 slots", async () => {
  const { app } = setup({ limits: { tradeWritesPerMinute: 100 } });
  await configure(app, { with: "anyone" });
  const [alice, friend, m1, m2] = [await signIn(app, "alice"), await signIn(app, "friend"), await signIn(app, "m1"), await signIn(app, "m2")];
  for (const p of [friend, m1, m2]) await grant(app, p, "gold", 100);
  const legit = (await offer(app, friend, { to: alice.id, give: [{ item: "gold", amount: 50 }] })).body.trade.id;
  for (const m of [m1, m2]) {
    for (let i = 0; i < DEFAULT_TRADING.maxOffersPerPair; i++) assert.equal((await offer(app, m, { to: alice.id, give: [{ item: "gold", amount: 1 }] })).status, 200);
    const more = await offer(app, m, { to: alice.id, give: [{ item: "gold", amount: 1 }] });
    assert.deepEqual([more.status, more.body.code, more.body.limit], [409, "pair_offer_limit", DEFAULT_TRADING.maxOffersPerPair]);
  }
  assert.ok((await list(app, alice)).incoming.some((t: any) => t.id === legit));
  assert.equal((await accept(app, alice, legit)).status, 200);
});

test("the export holds every offer naming the player: hidden by their own block and beyond the newest 20 included", async () => {
  const { app } = setup({ limits: { tradeWritesPerMinute: 100 } });
  await configure(app, { with: "anyone", maxOpenOffers: 50, maxOffersPerPair: 50 });
  const [alice, mallory, carol] = [await signIn(app, "alice"), await signIn(app, "mallory"), await signIn(app, "carol")];
  await grant(app, mallory, "gold", 100);
  await grant(app, carol, "gold", 100);
  await as(app, alice, "PUT", `/api/player/blocked/${mallory.id}`);
  const hidden = (await offer(app, mallory, { to: alice.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
  const sent = [];
  for (let i = 0; i < 22; i++) sent.push((await offer(app, carol, { to: alice.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id);
  assert.equal((await list(app, alice)).incoming.length, 20);
  const exported = (await as(app, alice, "GET", "/api/player/export")).body.trades;
  assert.deepEqual(exported.incoming.map((t: any) => t.id).sort(), [hidden, ...sent].sort());
});

test("an offer id that is not the player's answers not_found, like one that does not exist, in any scope or project", async () => {
  const { app } = setup();
  await configure(app, { with: "anyone" });
  await configure(app, { with: "anyone" }, { scope: "editor" });
  await configure(app, { with: "anyone" }, { key: OTHER_ADMIN });
  const [alice, bob, carol] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol")];
  await grant(app, alice, "gold", 10);
  const id = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
  const missing = "trd_AAAAAAAAAAAAAAAAAAAAAA";
  const notFound = async (res: Promise<{ status: number; body: any }>, why: string) => assert.deepEqual([(await res).status, (await res).body.code], [404, "not_found"], why);
  await notFound(accept(app, carol, id), "a third player's accept");
  await notFound(as(app, carol, "DELETE", `/api/player/trades/${id}`), "a third player's decline");
  await notFound(accept(app, alice, id), "the sender never accepts their own");
  await notFound(accept(app, bob, missing), "an id nobody holds");
  await notFound(accept(app, bob, "not-a-trade-id"), "an id of no trade's shape");
  const bobEditor = await signIn(app, "bob", { scope: "editor" });
  await notFound(accept(app, bobEditor, id, { scope: "editor" }), "the same player in another scope");
  const bobElsewhere = await signIn(app, "bob", { key: OTHER_PUBLIC });
  await notFound(accept(app, bobElsewhere, id, { key: OTHER_PUBLIC }), "another project");
  assert.deepEqual(await list(app, bobEditor, { scope: "editor" }), { incoming: [], outgoing: [], settled: [] });
  assert.deepEqual((await call(app, "GET", `/api/server/trades/${id}`, { key: SECRET, scope: "editor" })).body.code, "not_found");
  assert.deepEqual(await held(app, alice), { gold: 10 });
  assert.equal((await accept(app, bob, id)).status, 200);
});

test("an offer expires: it is no longer accepted, no longer counts toward the sender's open offers, and reads as expired", async () => {
  const { app, advance } = setup();
  await configure(app, { with: "anyone", maxOpenOffers: 1, offerTtl: 3600 });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 10);
  const give = [{ item: "gold", amount: 1 }];
  for (const expiresIn of [MIN_OFFER_TTL - 1, 3601, 1.5, "300"]) {
    assert.deepEqual((await offer(app, alice, { to: bob.id, give, expiresIn })).body.code, "invalid_expires_in", String(expiresIn));
  }
  const first = (await offer(app, alice, { to: bob.id, give, expiresIn: 300 })).body.trade;
  const limited = await offer(app, alice, { to: bob.id, give });
  assert.deepEqual([limited.status, limited.body.code, limited.body.limit], [409, "open_offer_limit", 1]);
  advance(300_000);
  const late = await accept(app, bob, first.id);
  assert.deepEqual([late.status, late.body.code, late.body.state], [409, "trade_closed", "expired"]);
  assert.equal((await offer(app, alice, { to: bob.id, give })).status, 200);
  assert.deepEqual((await list(app, alice)).settled.map((t: any) => [t.id, t.state]), [[first.id, "expired"]]);
  assert.deepEqual(await held(app, bob), {});
});

test("an accepted trade waits for approval for its own approvalWindow from the accept, not the offer's remaining time", async () => {
  const { app, advance, at } = setup();
  await configure(app, { with: "anyone", approval: "server", approvalWindow: 600 });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  const id = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }], expiresIn: 300 })).body.trade.id;
  advance(299_000);
  const waiting = await accept(app, bob, id);
  assert.deepEqual([waiting.body.trade.state, waiting.body.trade.expiresAt], ["pending_approval", at(600_000)]);
  advance(2_000);
  const approved = await call(app, "POST", `/api/server/trades/${id}/approve`, { key: SECRET });
  assert.deepEqual([approved.status, approved.body.trade?.state], [200, "done"], "the offer's own expiry has passed; the window has not");

  const late = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
  assert.equal((await accept(app, bob, late)).status, 200);
  advance(600_000);
  const expired = await call(app, "POST", `/api/server/trades/${late}/approve`, { key: SECRET });
  assert.deepEqual([expired.status, expired.body.code, expired.body.state], [409, "trade_closed", "expired"]);
  assert.deepEqual(await held(app, bob), { gold: 1 });
});

test("with server approval, an accepted trade waits; the server's approve checks everything again and moves it, or it rejects", async () => {
  const { app } = setup();
  await configure(app, { with: "anyone", approval: "server" });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  const id = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 60 }] })).body.trade.id;
  const waiting = await accept(app, bob, id);
  assert.deepEqual([waiting.status, waiting.body.trade.state], [200, "pending_approval"]);
  assert.deepEqual(await held(app, bob), {}, "nothing moves yet");
  assert.equal((await call(app, "GET", `/api/server/trades/${id}`, { key: SECRET })).body.trade.state, "pending_approval");
  // The game's server, with the secret key only.
  assert.deepEqual((await call(app, "POST", `/api/server/trades/${id}/approve`, { session: bob.session })).body.code, "secret_key_required");
  assert.deepEqual((await call(app, "POST", `/api/server/trades/${id}/approve`, { key: ADMIN })).body.code, "secret_key_required");
  await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, body: { operations: [{ op: "consume", item: "gold", amount: 50 }] } });
  assert.deepEqual((await call(app, "POST", `/api/server/trades/${id}/approve`, { key: SECRET })).body.code, "trade_unavailable");
  await grant(app, alice, "gold", 50);
  const approved = await call(app, "POST", `/api/server/trades/${id}/approve`, { key: SECRET });
  assert.deepEqual([approved.status, approved.body.trade.state], [200, "done"]);
  assert.deepEqual([await held(app, alice), await held(app, bob)], [{ gold: 40 }, { gold: 60 }]);
  assert.equal((await as(app, bob, "GET", "/api/player/inventory/history")).body.entries[0].actor, "server");

  const second = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade.id;
  assert.deepEqual((await call(app, "POST", `/api/server/trades/${second}/approve`, { key: SECRET })).body.state, "open", "nothing to approve before an accept");
  await accept(app, bob, second);
  const rejected = await call(app, "POST", `/api/server/trades/${second}/reject`, { key: SECRET });
  assert.deepEqual([rejected.status, rejected.body.trade.state], [200, "declined"]);
  assert.deepEqual((await call(app, "POST", `/api/server/trades/${second}/approve`, { key: SECRET })).body.code, "trade_closed");
  assert.deepEqual([await held(app, alice), await held(app, bob)], [{ gold: 40 }, { gold: 60 }]);
});

test("a trade hold: what is received is not traded on, consumed or spent by the player until then; the server consumes it", async () => {
  const { app, advance, at } = setup();
  await configure(app, { with: "anyone", hold: 3600 });
  const [alice, bob, carol] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol")];
  await grant(app, alice, "potion", 5);
  await grant(app, alice, "sword", 1);
  const [sword] = await swords(app, alice);
  const id = (await offer(app, alice, { to: bob.id, give: [{ item: "potion", amount: 5 }, { instance: sword.id }] })).body.trade.id;
  assert.equal((await accept(app, bob, id)).status, 200);
  const items = (await as(app, bob, "GET", "/api/player/inventory")).body.items;
  assert.deepEqual(items.find((s: any) => s.item === "potion"), { item: "potion", kind: "item", count: 5, updatedAt: at(), active: true, expiresAt: null, held: 5, heldUntil: at(HOUR) });
  assert.equal(items.find((s: any) => s.item === "sword").instances[0].heldUntil, at(HOUR));
  const consume = (operations: unknown[], key?: string) => call(app, "POST", key ? `${bob.server}/inventory` : "/api/player/inventory", key ? { key, body: { operations } } : { session: bob.session, body: { operations } });
  const potion = await consume([{ op: "consume", item: "potion", amount: 1 }]);
  assert.deepEqual([potion.status, potion.body.code, potion.body.item], [409, "item_held", "potion"]);
  const blade = await consume([{ op: "consume", item: "sword", instances: [sword.id] }]);
  assert.deepEqual([blade.status, blade.body.code, blade.body.instance], [409, "item_held", sword.id]);
  assert.deepEqual((await offer(app, bob, { to: carol.id, give: [{ item: "potion", amount: 1 }] })).body.code, "trade_unavailable");
  assert.deepEqual((await offer(app, bob, { to: carol.id, give: [{ instance: sword.id }] })).body.code, "trade_unavailable");
  assert.equal((await consume([{ op: "consume", item: "potion", amount: 1 }], SECRET)).status, 200, "the game's server consumes it");
  advance(HOUR);
  assert.equal((await consume([{ op: "consume", item: "potion", amount: 1 }])).status, 200);
  const after = (await as(app, bob, "GET", "/api/player/inventory")).body.items;
  assert.deepEqual(after.find((s: any) => s.item === "potion"), { item: "potion", kind: "item", count: 3, updatedAt: at(), active: true, expiresAt: null });
  assert.equal(after.find((s: any) => s.item === "sword").instances[0].heldUntil, undefined);
  assert.equal((await offer(app, bob, { to: carol.id, give: [{ instance: sword.id }] })).status, 200);
});

test("a daily limit caps what one player sends per UTC day; the sender's own is told, the other side's is not", async () => {
  const { app, advance } = setup();
  await configure(app, { with: "anyone", dailyLimit: { gold: 50 } });
  const [alice, bob, carol] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol")];
  await grant(app, alice, "gold", 200);
  await grant(app, bob, "gold", 200);
  await grant(app, carol, "potion", 10);
  const over = await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 51 }] });
  assert.deepEqual([over.status, over.body.code, over.body.item, over.body.limit], [409, "daily_limit", "gold", 50]);
  const gift = async () => (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 30 }] })).body.trade.id;
  assert.equal((await accept(app, bob, await gift())).status, 200);
  // The second passes alice's limit: bob is not told how much she traded today.
  const second = await accept(app, bob, await gift());
  assert.deepEqual([second.status, second.body.code], [409, "trade_unavailable"]);
  const asks = async (amount: number) => (await offer(app, carol, { to: bob.id, give: [{ item: "potion", amount: 1 }], want: [{ item: "gold", amount }] })).body.trade.id;
  assert.equal((await accept(app, bob, await asks(40))).status, 200);
  const own = await accept(app, bob, await asks(20));
  assert.deepEqual([own.status, own.body.code, own.body.item, own.body.limit], [409, "daily_limit", "gold", 50]);
  advance(24 * HOUR);
  assert.equal((await accept(app, bob, await asks(20))).status, 200, "a new UTC day starts over");
  const exported = (await as(app, bob, "GET", "/api/player/export")).body;
  assert.deepEqual(exported.tradeCounts, [{ item: "gold", day: "2026-12-02", amount: 20 }]);
});

test("currencies off, items not tradable, unknown or kept per entity are not_tradable; a bound instance is unavailable", async () => {
  const { app } = setup();
  await configure(app, { with: "anyone", currencies: false });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "potion", 5);
  await grant(app, alice, "sword", 2);
  const [bound, free] = await swords(app, alice);
  await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, body: { operations: [{ op: "update", instance: bound.id, bound: true }] } });
  for (const [side, item] of [
    ["give", "gold"],
    ["want", "gold"],
    ["give", "relic"],
    ["want", "nosuch"],
    ["give", "char.gold"],
    // An object's own names are no items either, never a 500.
    ["give", "constructor"],
    ["want", "toString"],
    ["give", "hasOwnProperty"],
  ]) {
    const body = side === "give" ? { to: bob.id, give: [{ item, amount: 1 }] } : { to: bob.id, give: [{ item: "potion", amount: 1 }], want: [{ item, amount: 1 }] };
    const res = await offer(app, alice, body);
    assert.deepEqual([res.status, res.body.code, res.body.side, res.body.index, res.body.item], [400, "not_tradable", side, 0, item], `${side} ${item}`);
  }
  assert.deepEqual((await offer(app, alice, { to: bob.id, give: [{ instance: bound.id }] })).body.code, "trade_unavailable");
  assert.equal((await offer(app, alice, { to: bob.id, give: [{ instance: free.id }, { item: "potion", amount: 5 }] })).status, 200);
});

test("every offer is checked whole before any work, and every refusal names its rule", async () => {
  // A refused offer spends the trade budget too; this test sends more than one minute's worth.
  const { app } = setup({ limits: { tradeWritesPerMinute: 100 } });
  await configure(app, { with: "anyone", maxLines: 2 });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  await grant(app, alice, "sword", 1);
  const [sword] = await swords(app, alice);
  const line = { item: "gold", amount: 1 };
  const cases: [unknown, number, string][] = [
    [[], 400, "invalid_body"],
    [{ to: bob.id, give: [line], note: "hi" }, 400, "unknown_field"],
    [{ give: [line] }, 400, "invalid_player_id"],
    [{ to: "not-an-id", give: [line] }, 400, "invalid_player_id"],
    [{ to: alice.id, give: [line] }, 400, "invalid_trade"],
    [{ to: bob.id }, 400, "invalid_trade"],
    [{ to: bob.id, give: [] }, 400, "invalid_trade"],
    [{ to: bob.id, give: line }, 400, "invalid_trade"],
    [{ to: bob.id, give: [line], want: {} }, 400, "invalid_trade"],
    [{ to: bob.id, give: [line, { item: "potion", amount: 1 }, { item: "gems", amount: 1 }] }, 400, "too_many_lines"],
    [{ to: bob.id, give: [line], want: [{ item: "potion", amount: 1 }, { item: "gems", amount: 1 }, { item: "relic", amount: 1 }] }, 400, "too_many_lines"],
    [{ to: bob.id, give: [42] }, 400, "invalid_trade_line"],
    [{ to: bob.id, give: [{ item: "gold" }] }, 400, "invalid_amount"],
    [{ to: bob.id, give: [{ item: "gold", amount: 0 }] }, 400, "invalid_amount"],
    [{ to: bob.id, give: [{ item: "gold", amount: 1.5 }] }, 400, "invalid_amount"],
    [{ to: bob.id, give: [{ item: "gold", amount: Number.MAX_SAFE_INTEGER + 1 }] }, 400, "invalid_amount"],
    [{ to: bob.id, give: [{ item: "not a name!", amount: 1 }] }, 400, "invalid_item_name"],
    [{ to: bob.id, give: [{ item: "gold", amount: 1, instance: sword.id }] }, 400, "unknown_field"],
    [{ to: bob.id, give: [{ instance: "ins_short" }] }, 400, "invalid_instance"],
    // A wanted instance may pin its version (1 or more); a given one is pinned by the store, as held.
    [{ to: bob.id, give: [line], want: [{ instance: sword.id, version: 0 }] }, 400, "invalid_trade_line"],
    [{ to: bob.id, give: [line], want: [{ instance: sword.id, version: 1.5 }] }, 400, "invalid_trade_line"],
    [{ to: bob.id, give: [line], want: [{ instance: sword.id, version: "1" }] }, 400, "invalid_trade_line"],
    [{ to: bob.id, give: [{ instance: sword.id, version: 1 }] }, 400, "unknown_field"],
    [{ to: bob.id, give: [line], want: [{ item: "gold", amount: 2 }] }, 400, "duplicate_item"],
    [{ to: bob.id, give: [{ instance: sword.id }], want: [{ instance: sword.id }] }, 400, "duplicate_instance"],
    [{ to: bob.id, give: [{ item: "sword", amount: 1 }] }, 400, "instances_required"],
  ];
  for (const [body, status, code] of cases) {
    const res = await offer(app, alice, body as Record<string, unknown>);
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(body));
  }
  assert.deepEqual((await as(app, alice, "POST", "/api/player/trades", { raw: "{" })).body.code, "invalid_json");
  assert.deepEqual((await as(app, alice, "GET", "/api/player/trades?all=1")).body.code, "unknown_parameter");
  assert.deepEqual((await as(app, alice, "PUT", "/api/player/trades")).status, 405);
  assert.deepEqual((await as(app, alice, "GET", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/accept")).status, 405);
  assert.deepEqual((await as(app, alice, "POST", "/api/player/trades/trd_AAAAAAAAAAAAAAAAAAAAAA/accept", { body: { why: 1 } })).body.code, "unknown_field");
  assert.deepEqual(await list(app, alice), { incoming: [], outgoing: [], settled: [] }, "nothing was made");
});

test("trade writes have a rate budget of their own, on top of the player's", async () => {
  const { app } = setup({ limits: { tradeWritesPerMinute: 2 } });
  await configure(app, { with: "anyone" });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  const give = [{ item: "gold", amount: 1 }];
  assert.equal((await offer(app, alice, { to: bob.id, give })).status, 200);
  assert.equal((await offer(app, alice, { to: bob.id, give })).status, 200);
  assert.deepEqual([(await offer(app, alice, { to: bob.id, give })).status, (await offer(app, alice, { to: bob.id, give })).body.code], [429, "rate_limited"]);
  assert.equal((await list(app, alice)).outgoing.length, 2, "reading is not a trade write");
  assert.equal((await accept(app, bob, (await list(app, bob)).incoming[0].id)).status, 200, "bob's budget is his own");
});

test("deleting either player removes the offers between them: the other side sees them gone; the export has the player's own", async () => {
  const { app } = setup();
  await configure(app, { with: "anyone" });
  const [alice, bob, carol] = [await signIn(app, "alice"), await signIn(app, "bob"), await signIn(app, "carol")];
  for (const p of [alice, bob, carol]) await grant(app, p, "gold", 10);
  const toBob = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 1 }] })).body.trade;
  const fromBob = (await offer(app, bob, { to: alice.id, give: [{ item: "gold", amount: 2 }] })).body.trade;
  const fromCarol = (await offer(app, carol, { to: alice.id, give: [{ item: "gold", amount: 3 }] })).body.trade;
  const exported = (await as(app, alice, "GET", "/api/player/export")).body;
  assert.deepEqual(exported.trades.outgoing.map((t: any) => t.id), [toBob.id]);
  assert.deepEqual(exported.trades.incoming.map((t: any) => t.id).sort(), [fromBob.id, fromCarol.id].sort());
  assert.deepEqual(exported.tradeCounts, []);

  assert.equal((await as(app, bob, "DELETE", "/api/player")).status, 200);
  const seen = await list(app, alice);
  assert.deepEqual([seen.outgoing, seen.incoming.map((t: any) => t.id), seen.settled], [[], [fromCarol.id], []]);
  assert.deepEqual((await accept(app, alice, fromBob.id)).body.code, "not_found");
  const bobBack = await signIn(app, "bob");
  assert.deepEqual(await list(app, bobBack), { incoming: [], outgoing: [], settled: [] }, "the id's new account inherits none");
  assert.equal((await call(app, "DELETE", carol.server, { key: SECRET })).status, 200);
  assert.deepEqual((await list(app, alice)).incoming, []);
  assert.deepEqual(await held(app, alice), { gold: 10 });
});

for (const memory of [false, true]) {
  const where = memory ? "in memory, found late" : "with the log in the stores' database, refused in its own step";
  test(`an accept that lands while its sender's account is deleted moves nothing and answers as for a gone offer (${where})`, async () => {
    let pause: Promise<void> | null = null;
    let release: () => void = () => {};
    let entered: () => void = () => {};
    const inSettle = new Promise<void>((resolve) => (entered = resolve));
    const { app } = setup({
      memory,
      wrapInventory: (store) => ({
        ...store,
        settleTrade: async (...args) => {
          if (pause) {
            entered();
            await pause;
          }
          return store.settleTrade(...args);
        },
      }),
    });
    await configure(app, { with: "anyone" });
    const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
    await grant(app, alice, "gold", 100);
    await grant(app, bob, "potion", 5);
    const id = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 100 }], want: [{ item: "potion", amount: 5 }] })).body.trade.id;
    pause = new Promise<void>((resolve) => (release = resolve));
    const accepting = accept(app, bob, id);
    await inSettle;
    assert.equal((await as(app, alice, "DELETE", "/api/player")).status, 200);
    pause = null;
    release();
    const answer = await accepting;
    assert.deepEqual([answer.status, answer.body.code], [404, "not_found"], JSON.stringify(answer.body));
    assert.deepEqual(await held(app, bob), { potion: 5 }, "nothing moved");
    const aliceBack = await signIn(app, "alice");
    assert.deepEqual([await held(app, aliceBack), await list(app, aliceBack)], [{}, { incoming: [], outgoing: [], settled: [] }]);
    assert.equal((await as(app, bob, "GET", "/api/player")).status, 200, "bob's own account is untouched");
  });
}

test("an accept by a player whose own account is deleted meanwhile writes nothing, and says so", async () => {
  let pause: Promise<void> | null = null;
  let release: () => void = () => {};
  let entered: () => void = () => {};
  const inSettle = new Promise<void>((resolve) => (entered = resolve));
  const { app } = setup({
    wrapInventory: (store) => ({
      ...store,
      settleTrade: async (...args) => {
        if (pause) {
          entered();
          await pause;
        }
        return store.settleTrade(...args);
      },
    }),
  });
  await configure(app, { with: "anyone" });
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  await grant(app, alice, "gold", 100);
  const id = (await offer(app, alice, { to: bob.id, give: [{ item: "gold", amount: 100 }] })).body.trade.id;
  pause = new Promise<void>((resolve) => (release = resolve));
  const accepting = accept(app, bob, id);
  await inSettle;
  assert.equal((await call(app, "DELETE", bob.server, { key: SECRET })).status, 200);
  pause = null;
  release();
  const answer = await accepting;
  assert.ok([409, 410].includes(answer.status), JSON.stringify(answer));
  assert.deepEqual(await held(app, alice), { gold: 100 }, "nothing left alice");
  assert.deepEqual(await held(app, await signIn(app, "bob")), {});
});
