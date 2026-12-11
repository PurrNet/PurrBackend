import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createApp,
  DEFAULT_LIMITS,
  DELETION_SPAN_MS,
  MAX_LEADERBOARD_OFFSET,
  MAX_STAT_UPDATES,
  UPLOAD_RESERVATION_MS,
  type App,
} from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import type { IdentityService, ObjectStorage, PlayerDataStore, PlayerFileIndex, StatsStore } from "../src/ports.ts";
import { MAX_STAT_VALUE, MAX_STATS, nextResetOf, periodOf, previousPeriodOf, STATS_SCHEMA, statPeriods, validateStats } from "../src/stats.ts";

// Player statistics and leaderboards. Definitions are the project's configuration (admin key); values are
// per player and written by the game's server, or by the player only where a definition says so; a
// leaderboard ranks one stat across one project and scope and shows rank, player id, name and value only.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_PUBLIC = "pk_pub_other";
const OTHER_SECRET = "sk_other";
const OTHER_ADMIN = "ak_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const START = Date.UTC(2026, 10, 17, 12, 0, 0); // Tuesday of ISO week 47

const DEFINITIONS = {
  version: 1,
  stats: [
    { name: "highscore", aggregation: "max" },
    { name: "kills", aggregation: "sum", reset: "weekly" },
    { name: "besttime", aggregation: "min", order: "asc", writes: "player", description: "Single player; may be cheated." },
    { name: "level", aggregation: "set", writes: "player" },
  ],
};

function setup(
  limits = DEFAULT_LIMITS,
  wrapStats: (store: StatsStore) => StatsStore = (store) => store,
  wrapIdentity: (identity: IdentityService) => IdentityService = (identity) => identity,
  wrapData: (store: PlayerDataStore) => PlayerDataStore = (store) => store,
  wrapFiles: (index: PlayerFileIndex) => PlayerFileIndex = (index) => index,
  options: { privacyInDatabase?: boolean } = {}
) {
  const db = openDatabase(":memory:");
  const stats = wrapStats(createSqliteStatsStore(db));
  let clock = START;
  const app = createApp({
    identity: wrapIdentity(createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [ADMIN, "p1"],
        [OTHER_PUBLIC, "p2"],
        [OTHER_SECRET, "p2"],
        [OTHER_ADMIN, "p2"],
      ]),
    })),
    data: wrapData(createSqlitePlayerDataStore(db)),
    files: wrapFiles(createSqlitePlayerFileIndex(db)),
    stats,
    // The history a created stat is recorded in is the stats store's own database: one step.
    configLog: createSqliteConfigLog(db),
    // As a deployment wires it: the log in the stores' database, so each write checks it in its own step.
    ...(options.privacyInDatabase ? { privacy: createSqlitePrivacyLog(db) } : {}),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits,
    now: () => new Date(clock),
  });
  return { app, stats, db, advance: (ms: number) => void (clock += ms) };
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

/** Signs a player in; unless `visit` is false they then open their stats once, which is what stores their leaderboard name. */
async function signIn(app: App, deviceId: string, displayName: string, options: { key?: string; scope?: string; visit?: boolean } = {}) {
  const { visit = true, ...keys } = options;
  const res = await call(app, "POST", "/api/lobby/auth", { ...keys, body: { provider: "system-uuid", credentials: { deviceId, displayName } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const playerId = res.body.playerId as string;
  const session = res.body.sessionToken as string;
  if (visit) assert.equal((await call(app, "GET", "/api/player/stats", { ...keys, session })).status, 200);
  return { session, playerId, server: `/api/server/players/${encodeURIComponent(playerId)}` };
}

async function define(app: App, definitions: unknown = DEFINITIONS, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "PUT", "/api/admin/stats", { key: ADMIN, ...options, body: definitions });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

const serverWrite = (app: App, player: { server: string }, updates: unknown, options: Options = {}) =>
  call(app, "POST", `${player.server}/stats`, { key: SECRET, ...options, body: { updates } });
const playerWrite = (app: App, player: { session: string }, updates: unknown, options: Options = {}) =>
  call(app, "POST", "/api/player/stats", { session: player.session, ...options, body: { updates } });
const board = (app: App, player: { session: string }, query = "", name = "highscore") =>
  call(app, "GET", `/api/leaderboards/${name}${query}`, { session: player.session });
/** The stats of a listing the player has a value in: the listing names every defined stat, held or not. */
const held = (body: any) => body.stats.filter((s: any) => s.value !== null);

test("the admin key defines a project's stats in a published schema; every default is filled in", async () => {
  const { app } = setup();
  assert.deepEqual((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body, { definitions: { version: 1, stats: [] }, isDefault: true });

  const saved = await define(app);
  assert.equal(saved.isDefault, false);
  assert.deepEqual(saved.definitions.stats[0], { name: "highscore", aggregation: "max", order: "desc", reset: "never", writes: "server" });
  assert.deepEqual(saved.definitions.stats[2].description, "Single player; may be cheated.");
  assert.deepEqual((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body, saved);

  assert.equal((await call(app, "GET", "/api/schema/stats", { key: "anything" })).status, 404);
  const schema = await call(app, "GET", "/api/schema/stats", { key: ADMIN });
  assert.equal(schema.status, 200);
  assert.deepEqual(schema.body, JSON.parse(JSON.stringify(STATS_SCHEMA)));
  assert.match(schema.body.properties.stats.items.properties.writes.description, /cheated/, "the schema warns that player-written stats can be cheated");

  assert.deepEqual((await call(app, "DELETE", "/api/admin/stats", { key: ADMIN })).body, { definitions: { version: 1, stats: [] }, isDefault: true });
  assert.equal((await call(app, "POST", "/api/admin/stats", { key: ADMIN })).status, 405);
});

test("the stats schema and the validator agree on which fields exist", () => {
  const stat = STATS_SCHEMA.properties.stats.items;
  assert.deepEqual(Object.keys(STATS_SCHEMA.properties).sort(), ["stats", "version"]);
  const full = { name: "x", aggregation: "sum", order: "asc", reset: "daily", writes: "player", min: -5, max: 5, maxChange: 3, entity: "characters", description: "d" };
  assert.deepEqual(Object.keys(stat.properties).sort(), Object.keys(full).sort());
  assert.ok(validateStats({ version: 1, stats: [full] }).ok);
  const bad: Record<string, unknown[]> = {
    description: [42, "x".repeat(201)],
    min: [1.5, "nonsense", -MAX_STAT_VALUE - 2, null],
    max: [1.5, "nonsense", MAX_STAT_VALUE + 2, null],
    maxChange: [0, -1, 1.5, "nonsense", MAX_STAT_VALUE + 1, null],
    entity: [42, "Not A Type", "", "characters/../x", null],
  };
  for (const field of Object.keys(stat.properties)) {
    for (const value of bad[field] ?? [42, "nonsense"]) {
      if (field === "name" && value === "nonsense") continue;
      const checked = validateStats({ version: 1, stats: [{ ...full, [field]: value }] });
      assert.ok(!checked.ok && checked.problems.some((p) => p.path === `/stats/0/${field}`), `${field}: ${value}`);
    }
  }
  for (const required of stat.required) {
    const { [required]: _, ...without } = full;
    assert.equal(validateStats({ version: 1, stats: [without] }).ok, false, required);
  }
});

test("definitions that do not validate change nothing and say what is wrong, unknown fields included", async () => {
  const { app } = setup();
  await define(app);
  const cases: [unknown, string][] = [
    [{ ...DEFINITIONS, extra: true }, "/extra"],
    [{ version: 1, stats: [{ name: "a", aggregation: "max", weight: 2 }] }, "/stats/0/weight"],
    [{ version: 1, stats: [{ name: "a", aggregation: "avg" }] }, "/stats/0/aggregation"],
    [{ version: 1, stats: [{ name: "a", aggregation: "max", reset: "hourly" }] }, "/stats/0/reset"],
    [{ version: 1, stats: [{ name: "a", aggregation: "max", writes: "anyone" }] }, "/stats/0/writes"],
    [{ version: 1, stats: [{ name: "a", aggregation: "max", order: "up" }] }, "/stats/0/order"],
    [{ version: 1, stats: [{ name: "-a", aggregation: "max" }] }, "/stats/0/name"],
    [{ version: 1, stats: [{ name: "a", aggregation: "max" }, { name: "a", aggregation: "sum" }] }, "/stats/1/name"],
    [{ version: 1, stats: Array.from({ length: MAX_STATS + 1 }, (_, i) => ({ name: `s${i}`, aggregation: "max" })) }, "/stats"],
    [{ version: 2, stats: [] }, "/version"],
  ];
  for (const [body, path] of cases) {
    const res = await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body });
    assert.deepEqual([res.status, res.body.code, res.body.schema], [400, "invalid_stats", "/api/schema/stats"], path);
    assert.ok(res.body.problems.some((p: any) => p.path === path), `${path}: ${JSON.stringify(res.body.problems)}`);
  }
  assert.equal((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats.length, 4);
});

test("only the admin key configures stats; changes are in the configuration history", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  for (const options of [{ key: SECRET }, { key: PUBLIC }, { session: alice.session }]) {
    for (const method of ["GET", "PUT", "DELETE"]) {
      const res = await call(app, method, "/api/admin/stats", { ...options, body: method === "PUT" ? DEFINITIONS : undefined });
      assert.deepEqual([res.status, res.body.code, res.body.definitions], [403, "admin_key_required", undefined], `${method} ${JSON.stringify(options)}`);
    }
  }
  await define(app);
  await call(app, "DELETE", "/api/admin/stats", { key: ADMIN });
  const history = await call(app, "GET", "/api/admin/config-log", { key: ADMIN });
  assert.deepEqual(history.body.records.map((r: any) => [r.area, r.action, r.key]), [["stats", "reset", null], ["stats", "replaced", null]]);
});

test("a server writes a player's stats and the player reads them and the leaderboard, with names from sign-in", async () => {
  const { app, advance } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  const bob = await signIn(app, "bob", "Bob");
  const never = { server: `/api/server/players/${encodeURIComponent("steam:76561198000000009")}` };

  const written = await serverWrite(app, alice, [{ name: "highscore", value: 500 }, { name: "kills", value: 3 }]);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual(
    written.body.stats.map((s: any) => [s.name, s.value, s.period, s.updatedAt]),
    [
      ["highscore", 500, "all", new Date(START).toISOString()],
      ["kills", 3, "2026-W47", new Date(START).toISOString()],
    ]
  );
  advance(1000);
  await serverWrite(app, bob, [{ name: "highscore", value: 800 }]);
  await serverWrite(app, never, [{ name: "highscore", value: 500 }]);

  const mine = await call(app, "GET", "/api/player/stats", { session: alice.session });
  assert.deepEqual(held(mine.body).map((s: any) => [s.name, s.value, s.period]), [["highscore", 500, "all"], ["kills", 3, "2026-W47"]]);
  const viaServer = await call(app, "GET", `${alice.server}/stats`, { key: SECRET });
  assert.deepEqual(viaServer.body, mine.body, "one shape, whoever asks");

  const top = await board(app, alice);
  assert.deepEqual(top.body, {
    name: "highscore",
    period: "all",
    entries: [
      { rank: 1, playerId: bob.playerId, displayName: "Bob", value: 800 },
      { rank: 2, playerId: alice.playerId, displayName: "Alice", value: 500 },
      { rank: 3, playerId: "steam:76561198000000009", displayName: null, value: 500 },
    ],
    next: null,
  });
  // The server's read is the same page.
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/highscore", { key: SECRET })).body, top.body);
});

test("a leaderboard shows rank, player id, leaderboard name and value, and nothing else of anyone", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await call(app, "PUT", "/api/player/data/secret-note", { session: alice.session, body: { value: "mine only" } });
  await serverWrite(app, alice, [{ name: "highscore", value: 1 }]);
  const page = await board(app, alice);
  assert.deepEqual(Object.keys(page.body).sort(), ["entries", "name", "next", "period"]);
  assert.deepEqual(Object.keys(page.body.entries[0]).sort(), ["displayName", "playerId", "rank", "value"]);
  const around = await board(app, alice, "", "highscore/me");
  assert.deepEqual(Object.keys(around.body).sort(), ["beyond", "entries", "name", "period", "rank", "value"]);
  assert.doesNotMatch(JSON.stringify([page.body, around.body]), /mine only|provider|updatedAt|expiresAt/);
});

test("a player may write only stats defined for players; a server stat is refused by name and nothing changes", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");

  const ok = await playerWrite(app, alice, [{ name: "besttime", value: 90 }, { name: "level", value: 4 }]);
  assert.deepEqual(ok.body.stats.map((s: any) => [s.name, s.value]), [["besttime", 90], ["level", 4]]);

  const cheat = await playerWrite(app, alice, [{ name: "level", value: 5 }, { name: "highscore", value: 1_000_000 }]);
  assert.deepEqual([cheat.status, cheat.body.code, cheat.body.index, cheat.body.name], [403, "server_only", 1, "highscore"]);
  assert.deepEqual(held((await call(app, "GET", "/api/player/stats", { session: alice.session })).body).map((s: any) => [s.name, s.value]), [
    ["besttime", 90],
    ["level", 4],
  ]);
  // The server is never restricted by `writes`.
  assert.equal((await serverWrite(app, alice, [{ name: "besttime", value: 80 }])).status, 200);
});

test("each aggregation applies through the API, and a sum past the range is refused whole", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "highscore", value: 10 }, { name: "kills", value: 10 }, { name: "besttime", value: 10 }, { name: "level", value: 10 }]);
  const res = await serverWrite(app, alice, [{ name: "highscore", value: 5 }, { name: "kills", value: 5 }, { name: "besttime", value: 5 }, { name: "level", value: 5 }]);
  assert.deepEqual(res.body.stats.map((s: any) => s.value), [10, 15, 5, 5]);

  await serverWrite(app, alice, [{ name: "kills", value: Number.MAX_SAFE_INTEGER - 15 }]);
  const over = await serverWrite(app, alice, [{ name: "level", value: 99 }, { name: "kills", value: 1 }]);
  assert.deepEqual([over.status, over.body.code, over.body.index, over.body.name, over.body.max], [400, "stat_out_of_range", 1, "kills", Number.MAX_SAFE_INTEGER]);
  const now = await call(app, "GET", `${alice.server}/stats`, { key: SECRET });
  assert.deepEqual(now.body.stats.find((s: any) => s.name === "level").value, 5, "nothing of the refused change was written");
  assert.deepEqual(now.body.stats.find((s: any) => s.name === "kills").value, Number.MAX_SAFE_INTEGER);
});

test("every update is bounded and checked before any work, and every refusal names its rule", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  const many = Array.from({ length: MAX_STAT_UPDATES + 1 }, (_, i) => ({ name: `s${i}`, value: 1 }));
  const cases: [unknown, number, string][] = [
    [[], 400, "invalid_body"],
    ["highscore", 400, "invalid_body"],
    [many, 400, "too_many_updates"],
    [[{ name: "highscore", value: 1 }, { name: "highscore", value: 2 }], 400, "duplicate_stat"],
    [[{ name: "-bad", value: 1 }], 400, "invalid_stat_name"],
    [[{ value: 1 }], 400, "invalid_stat_name"],
    [[{ name: "highscore", value: 1.5 }], 400, "invalid_stat_value"],
    [[{ name: "highscore", value: "1" }], 400, "invalid_stat_value"],
    [[{ name: "highscore", value: 2 ** 53 }], 400, "invalid_stat_value"],
    [[{ name: "highscore" }], 400, "invalid_stat_value"],
    [[{ name: "highscore", value: 1, ifVersion: 1 }], 400, "unknown_field"],
    [[42], 400, "invalid_update"],
  ];
  for (const [updates, status, code] of cases) {
    const res = await serverWrite(app, alice, updates);
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(updates).slice(0, 80));
  }
  assert.equal((await call(app, "POST", `${alice.server}/stats`, { key: SECRET, body: { updates: [], extra: 1 } })).body.code, "unknown_field");
  assert.equal((await call(app, "POST", "/api/player/stats", { session: alice.session, raw: "nope" })).body.code, "invalid_json");
  const tooMany = await serverWrite(app, alice, many);
  assert.equal(tooMany.body.limit, MAX_STAT_UPDATES);
  assert.deepEqual((await playerWrite(app, alice, [{ name: "nosuchstat", value: 1 }])).body.code, "unknown_stat");
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body), [], "none of those wrote anything");
  assert.equal((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats.length, DEFINITIONS.stats.length, "nor defined anything");
  assert.equal((await call(app, "PUT", "/api/player/stats", { session: alice.session, body: {} })).status, 405);
  assert.equal((await call(app, "GET", `${alice.server}/stats/highscore`, { key: SECRET })).status, 404);
});

test("each update in a request spends one request of the caller's budget", async () => {
  const { app } = setup({ ...DEFAULT_LIMITS, playerPerMinute: 5 });
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  const four = [{ name: "level", value: 1 }, { name: "besttime", value: 1 }];
  assert.equal((await playerWrite(app, alice, four)).status, 200); // 2
  assert.equal((await playerWrite(app, alice, four)).status, 200); // 4
  assert.equal((await playerWrite(app, alice, four)).status, 429);
});

test("leaderboards page by limit and offset, rank ties by who got there first, and refuse bad parameters by name", async () => {
  const { app, advance } = setup();
  await define(app);
  const viewer = await signIn(app, "viewer", "Viewer");
  const players = [];
  for (let i = 0; i < 5; i++) {
    const p = await signIn(app, `p${i}`, `P${i}`);
    players.push(p);
    await serverWrite(app, p, [{ name: "highscore", value: i === 3 ? 100 : 50 }]);
    advance(1000);
  }
  const first = await board(app, viewer, "?limit=2");
  assert.deepEqual(first.body.entries.map((e: any) => [e.rank, e.displayName]), [[1, "P3"], [2, "P0"]]);
  assert.equal(first.body.next, 2);
  const last = await board(app, viewer, "?limit=2&offset=4");
  assert.deepEqual(last.body.entries.map((e: any) => [e.rank, e.displayName]), [[5, "P4"]]);
  assert.equal(last.body.next, null);
  assert.deepEqual((await board(app, viewer, "?offset=10000")).body.entries, []);

  const asc = await serverWrite(app, players[0], [{ name: "besttime", value: 30 }]);
  assert.equal(asc.status, 200);
  await serverWrite(app, players[1], [{ name: "besttime", value: 20 }]);
  assert.deepEqual((await board(app, viewer, "", "besttime")).body.entries.map((e: any) => e.value), [20, 30], "asc ranks the lowest first");

  const refusals: [string, string][] = [
    ["?limit=0", "invalid_limit"],
    ["?limit=101", "invalid_limit"],
    ["?limit=ten", "invalid_limit"],
    ["?offset=10001", "invalid_offset"],
    ["?offset=-1", "invalid_offset"],
    ["?period=last", "invalid_period"],
    ["?period=previous", "invalid_period"],
    ["?perod=previous", "unknown_parameter"],
    ["?limit=1&limit=2", "duplicate_parameter"],
  ];
  for (const [query, code] of refusals) {
    const res = await board(app, viewer, query);
    assert.deepEqual([res.status, res.body.code], [400, code], query);
  }
  // A player's own stats take no parameter: ?period=previous is refused, never answered with the current period.
  for (const method of ["GET", "POST"]) {
    const own = await call(app, method, "/api/player/stats?period=previous", {
      session: viewer.session,
      body: method === "POST" ? { updates: [{ name: "besttime", value: 1 }] } : undefined,
    });
    assert.deepEqual([own.status, own.body.code], [400, "unknown_parameter"], `${method} /api/player/stats`);
    const server = await call(app, method, `${viewer.server}/stats?period=previous`, {
      key: SECRET,
      body: method === "POST" ? { updates: [{ name: "besttime", value: 1 }] } : undefined,
    });
    assert.deepEqual([server.status, server.body.code], [400, "unknown_parameter"], `${method} server stats`);
  }
  const limit = await board(app, viewer, "?limit=0");
  assert.deepEqual([limit.body.min, limit.body.max], [1, 100]);
  assert.deepEqual([(await board(app, viewer, "", "nosuchstat")).status, (await board(app, viewer, "", "nosuchstat")).body.code], [404, "unknown_stat"]);
  assert.equal((await board(app, viewer, "", "-bad")).body.code, "invalid_stat_name");
  assert.equal((await call(app, "POST", "/api/leaderboards/highscore", { session: viewer.session })).status, 405);
  assert.equal((await call(app, "GET", "/api/leaderboards/highscore/top", { session: viewer.session })).status, 404);
});

test("around me: the player's own rank and value, with radius entries above and below", async () => {
  const { app, advance } = setup();
  await define(app);
  const players = [];
  for (let i = 0; i < 9; i++) {
    const p = await signIn(app, `p${i}`, `P${i}`);
    players.push(p);
    await serverWrite(app, p, [{ name: "highscore", value: 100 - i }]);
    advance(1000);
  }
  const me = await board(app, players[4], "?radius=2", "highscore/me");
  assert.deepEqual([me.body.rank, me.body.value], [5, 96]);
  assert.deepEqual(me.body.entries.map((e: any) => e.rank), [3, 4, 5, 6, 7]);
  const top = await board(app, players[0], "", "highscore/me");
  assert.deepEqual(top.body.entries.map((e: any) => e.rank), [1, 2, 3, 4, 5, 6], "default radius 5, nothing above the first");
  const nobody = await signIn(app, "nobody", "Nobody");
  assert.deepEqual((await board(app, nobody, "", "highscore/me")).body, { name: "highscore", period: "all", rank: null, value: null, beyond: null, entries: [] });
  for (const [query, code] of [["?radius=26", "invalid_radius"], ["?radius=x", "invalid_radius"], ["?limit=3", "unknown_parameter"]]) {
    assert.equal((await board(app, players[0], query, "highscore/me")).body.code, code, query);
  }
  // Only a player has a "me": a server has no such route.
  assert.equal((await call(app, "GET", "/api/server/leaderboards/highscore/me", { key: SECRET })).status, 404);
});

test("a stat that resets starts over each period; the previous period stays readable, older ones go", async () => {
  const { app, advance } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "kills", value: 7 }]);
  advance(7 * 24 * 60 * 60_000); // week 48
  const listed = (await call(app, "GET", "/api/player/stats", { session: alice.session })).body;
  assert.deepEqual(held(listed), [], "only current periods");
  assert.deepEqual(
    [listed.stats[1].name, listed.stats[1].value, listed.stats[1].period, listed.stats[1].updatedAt],
    ["kills", null, "2026-W48", null],
    "the stat is still listed, with no value in this period"
  );
  assert.deepEqual((await board(app, alice, "", "kills")).body.entries, []);
  const previous = await board(app, alice, "?period=previous", "kills");
  assert.deepEqual([previous.body.period, previous.body.entries.map((e: any) => e.value)], ["2026-W47", [7]]);
  assert.deepEqual((await board(app, alice, "?period=previous", "kills/me")).body.rank, 1);

  await serverWrite(app, alice, [{ name: "kills", value: 2 }]);
  advance(7 * 24 * 60 * 60_000); // week 49
  await serverWrite(app, alice, [{ name: "kills", value: 1 }]);
  const exported = await call(app, "GET", `${alice.server}/export`, { key: SECRET });
  assert.deepEqual(exported.body.stats.map((s: any) => [s.period, s.value]), [["2026-W48", 2], ["2026-W49", 1]], "week 47 was pruned");
});

test("a seasonal stat starts over each season of the calendar; between seasons it takes no writes and has no current value", async () => {
  const { app, advance } = setup();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // START is 2026-11-17 12:00: s1 from 13:00 for two days, s2 from four days on.
  const iso = (ms: number) => new Date(START + ms).toISOString();
  const calendar = { version: 1, seasons: [{ name: "s1", startsAt: iso(HOUR), endsAt: iso(2 * DAY) }, { name: "s2", startsAt: iso(4 * DAY), endsAt: iso(10 * DAY) }] };
  assert.equal((await call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body: calendar })).status, 200);
  await define(app, { version: 1, stats: [{ name: "rank", aggregation: "max", reset: "season", writes: "player" }] });
  const alice = await signIn(app, "alice", "Alice");
  const rankOf = async () => (await call(app, "GET", "/api/player/stats", { session: alice.session })).body.stats[0];
  const refusedNoSeason = async () => {
    for (const res of [await serverWrite(app, alice, [{ name: "rank", value: 1 }]), await playerWrite(app, alice, [{ name: "rank", value: 1 }])]) {
      assert.deepEqual([res.status, res.body.code, res.body.name, res.body.index], [409, "no_season", "rank", 0]);
    }
  };
  // Before the first season: no writes, no current value, no reset ahead; no board yet.
  await refusedNoSeason();
  assert.deepEqual([(await rankOf()).value, (await rankOf()).period, (await rankOf()).nextResetAt, (await rankOf()).reset], [null, null, null, "season"]);
  assert.deepEqual([(await board(app, alice, "", "rank")).status, (await board(app, alice, "", "rank")).body.code], [409, "no_season"]);
  assert.deepEqual((await board(app, alice, "?period=previous", "rank")).body.code, "invalid_period");
  // In s1: the period is "season:", its name and its start, apart from every calendar period; it ends with it.
  const s1 = `season:s1@${iso(HOUR)}`;
  const s2 = `season:s2@${iso(4 * DAY)}`;
  advance(2 * HOUR);
  const written = await serverWrite(app, alice, [{ name: "rank", value: 10 }]);
  assert.deepEqual([written.body.stats[0].period, written.body.stats[0].nextResetAt], [s1, iso(2 * DAY)]);
  assert.deepEqual((await board(app, alice, "", "rank")).body.period, s1);
  // Between seasons: no current value; last season's board is ?period=previous.
  advance(2 * DAY);
  await refusedNoSeason();
  assert.deepEqual([(await rankOf()).value, (await rankOf()).period], [null, null]);
  const last = await board(app, alice, "?period=previous", "rank");
  assert.deepEqual([last.body.period, last.body.entries.map((e: any) => e.value)], [s1, [10]]);
  // In s2: it starts over, and s1 is still the previous board.
  advance(2 * DAY);
  await playerWrite(app, alice, [{ name: "rank", value: 3 }]);
  assert.deepEqual([(await rankOf()).value, (await rankOf()).period, (await rankOf()).nextResetAt], [3, s2, iso(10 * DAY)]);
  assert.deepEqual((await board(app, alice, "?period=previous", "rank")).body.entries.map((e: any) => e.value), [10]);
  // The calendar is read for every request: a season ahead added now is the next one at once.
  assert.deepEqual(STATS_SCHEMA.properties.stats.items.properties.reset.enum, ["never", "daily", "weekly", "monthly", "season"]);
});

test("a seasonal stat's periods never share a name with a calendar period, whatever the season is called", () => {
  const at = new Date("2026-11-17T12:00:00Z");
  for (const name of ["all", "2026-11", "2026-W47", "2026-11-17", "2026-10"]) {
    const calendar = {
      version: 1 as const,
      seasons: [
        { name: "2026-10", startsAt: "2026-10-01T00:00:00.000Z", endsAt: "2026-11-01T00:00:00.000Z" },
        ...(name === "2026-10" ? [] : [{ name, startsAt: "2026-11-01T00:00:00.000Z", endsAt: "2026-12-01T00:00:00.000Z" }]),
      ],
    };
    const { current, previous, keep } = statPeriods("season", at, calendar);
    if (name !== "2026-10") assert.equal(current, `season:${name}@2026-11-01T00:00:00.000Z`);
    assert.equal(previous, "season:2026-10@2026-10-01T00:00:00.000Z");
    for (const reset of ["never", "daily", "weekly", "monthly"] as const) {
      for (const period of [periodOf(reset, at), previousPeriodOf(reset, at)]) {
        assert.ok(period === null || !keep.includes(period), `${name}: ${period}`);
      }
    }
  }
});

test("periods are UTC: daily, ISO weekly (Monday 00:00) and monthly", () => {
  const at = (iso: string) => new Date(iso);
  assert.equal(periodOf("never", at("2026-11-17T12:00:00Z")), "all");
  assert.equal(previousPeriodOf("never", at("2026-11-17T12:00:00Z")), null);
  assert.equal(periodOf("daily", at("2026-11-17T23:59:59Z")), "2026-11-17");
  assert.equal(previousPeriodOf("daily", at("2026-03-01T00:00:00Z")), "2026-02-28");
  assert.equal(periodOf("weekly", at("2026-11-17T12:00:00Z")), "2026-W47");
  assert.equal(periodOf("weekly", at("2026-11-22T23:59:59Z")), "2026-W47", "Sunday is the week's last day");
  assert.equal(periodOf("weekly", at("2026-11-23T00:00:00Z")), "2026-W48", "Monday 00:00 starts the next");
  assert.equal(periodOf("weekly", at("2027-01-01T00:00:00Z")), "2026-W53", "the ISO year is the week's");
  assert.equal(periodOf("weekly", at("2024-12-30T00:00:00Z")), "2025-W01");
  assert.equal(previousPeriodOf("weekly", at("2026-01-05T00:00:00Z")), "2026-W01");
  assert.equal(periodOf("monthly", at("2026-11-30T23:59:59Z")), "2026-11");
  assert.equal(nextResetOf("never", at("2026-11-17T12:00:00Z")), null);
  assert.equal(nextResetOf("daily", at("2026-11-17T23:59:59Z"))?.toISOString(), "2026-11-18T00:00:00.000Z");
  assert.equal(nextResetOf("daily", at("2026-11-18T00:00:00Z"))?.toISOString(), "2026-11-19T00:00:00.000Z", "a reset that just happened is not the next");
  assert.equal(nextResetOf("weekly", at("2026-11-17T12:00:00Z"))?.toISOString(), "2026-11-23T00:00:00.000Z", "the next Monday");
  assert.equal(nextResetOf("weekly", at("2026-11-23T00:00:00Z"))?.toISOString(), "2026-11-30T00:00:00.000Z");
  assert.equal(nextResetOf("weekly", at("2026-11-22T23:59:59Z"))?.toISOString(), "2026-11-23T00:00:00.000Z", "from a Sunday");
  assert.equal(nextResetOf("monthly", at("2026-12-31T23:59:59Z"))?.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(nextResetOf("monthly", at("2026-02-01T00:00:00Z"))?.toISOString(), "2026-03-01T00:00:00.000Z");
  assert.equal(previousPeriodOf("monthly", at("2026-03-31T12:00:00Z")), "2026-02");
  assert.equal(previousPeriodOf("monthly", at("2026-01-15T00:00:00Z")), "2025-12");
});

test("a removed stat is gone: reads answer unknown_stat, writes are refused, and its values are deleted", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "highscore", value: 10 }, { name: "kills", value: 3 }]);

  await define(app, { version: 1, stats: DEFINITIONS.stats.filter((s) => s.name !== "highscore") });
  assert.equal((await board(app, alice)).body.code, "unknown_stat");
  assert.equal((await playerWrite(app, alice, [{ name: "highscore", value: 1 }])).body.code, "unknown_stat");
  const left = (await call(app, "GET", "/api/player/stats", { session: alice.session })).body;
  assert.deepEqual(held(left).map((s: any) => s.name), ["kills"]);
  assert.ok(!left.stats.some((s: any) => s.name === "highscore"), "a removed stat is not listed");

  // Defined again: it starts empty. Nothing outlived its definition.
  await define(app);
  assert.deepEqual((await board(app, alice)).body.entries, []);
  assert.deepEqual((await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.stats.map((s: any) => s.name), ["kills"]);

  // A stat whose periods change meaning starts over too; one whose aggregation changes keeps its values.
  await define(app, {
    version: 1,
    stats: [{ name: "kills", aggregation: "max", reset: "monthly" }, { name: "level", aggregation: "set", writes: "player" }],
  });
  await serverWrite(app, alice, [{ name: "level", value: 2 }]);
  await define(app, { version: 1, stats: [{ name: "kills", aggregation: "max", reset: "monthly" }, { name: "level", aggregation: "max" }] });
  const exportLeft = await call(app, "GET", `${alice.server}/export`, { key: SECRET });
  assert.deepEqual(exportLeft.body.stats.map((s: any) => [s.name, s.value]), [["level", 2]]);

  await call(app, "DELETE", "/api/admin/stats", { key: ADMIN });
  assert.deepEqual((await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.stats, []);
});

test("stats and leaderboards never reach another project or scope", async () => {
  const { app } = setup();
  await define(app);
  await define(app, DEFINITIONS, { key: OTHER_ADMIN });
  const alice = await signIn(app, "alice", "Alice");
  const other = await signIn(app, "alice", "Alice", { key: OTHER_PUBLIC });
  await serverWrite(app, alice, [{ name: "highscore", value: 10 }]);
  await serverWrite(app, other, [{ name: "highscore", value: 99 }], { key: OTHER_SECRET });

  assert.deepEqual((await board(app, alice)).body.entries.map((e: any) => e.value), [10]);
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/highscore", { key: OTHER_SECRET })).body.entries.map((e: any) => e.value), [99]);
  // Another project's secret key, naming this project's player: it reaches its own project's rows only.
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: OTHER_SECRET })).body).map((s: any) => s.value), [99]);
  // The editor scope has no definitions of its own yet: nothing there.
  assert.equal((await call(app, "GET", "/api/server/leaderboards/highscore", { key: SECRET, scope: "editor" })).body.code, "unknown_stat");
  await define(app, DEFINITIONS, { scope: "editor" });
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/highscore", { key: SECRET, scope: "editor" })).body.entries, []);
});

test("a player's export holds every stat period and their leaderboard name; deleting the account removes both", async () => {
  const { app, advance } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "kills", value: 4 }, { name: "highscore", value: 9 }]);
  advance(7 * 24 * 60 * 60_000);
  await serverWrite(app, alice, [{ name: "kills", value: 1 }]);
  await board(app, alice);

  const exported = await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.deepEqual(exported.body.stats.map((s: any) => [s.name, s.period, s.value]), [
    ["highscore", "all", 9],
    ["kills", "2026-W47", 4],
    ["kills", "2026-W48", 1],
  ]);
  assert.equal(exported.body.leaderboardName, "Alice");

  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body), []);
  const after = await call(app, "GET", `${alice.server}/export`, { key: SECRET });
  assert.deepEqual([after.body.stats, after.body.leaderboardName], [[], null]);
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/highscore", { key: SECRET })).body.entries, []);

  // The studio's server erasing a player removes them too.
  const bob = await signIn(app, "bob", "Bob");
  await serverWrite(app, bob, [{ name: "highscore", value: 3 }]);
  await board(app, bob);
  assert.equal((await call(app, "DELETE", bob.server, { key: SECRET })).status, 200);
  const gone = await call(app, "GET", `${bob.server}/export`, { key: SECRET });
  assert.deepEqual([gone.body.stats, gone.body.leaderboardName], [[], null]);
});

test("writes sent while the account is being deleted are refused, and nothing of the player is left behind", async () => {
  for (const by of ["player", "server"]) {
    let inFlight = async () => {};
    const { app } = setup(DEFAULT_LIMITS, undefined, (identity) => ({
      ...identity,
      // The last moment the session still works: the account is deleted right after.
      deleteAccount: async (input) => {
        await inFlight();
        return identity.deleteAccount!(input);
      },
    }));
    await define(app);
    const alice = await signIn(app, "alice", "Alice");
    const bob = await signIn(app, "bob", "Bob");
    await serverWrite(app, alice, [{ name: "highscore", value: 9 }]);
    inFlight = async () => {
      inFlight = async () => {};
      // Alice's game, still signed in, polling the leaderboard and saving while the deletion runs: a read is
      // answered; a write is refused before anything is written (it would only have to be swept again), and so is
      // the game server's.
      assert.equal((await board(app, alice)).status, 200);
      const refused = [
        await playerWrite(app, alice, [{ name: "level", value: 7 }]),
        await call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 1 } }),
        await serverWrite(app, alice, [{ name: "highscore", value: 10 }]),
      ];
      for (const r of refused) assert.deepEqual([r.status, r.body.code], [409, "account_being_deleted"], by);
    };
    const deleted = by === "player" ? await call(app, "DELETE", "/api/player", { session: alice.session }) : await call(app, "DELETE", alice.server, { key: SECRET });
    assert.equal(deleted.status, 200, by);
    assert.deepEqual((await board(app, bob)).body.entries, [], by);
    assert.deepEqual((await board(app, bob, "", "level")).body.entries, [], by);
    const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
    assert.deepEqual([left.data, left.stats, left.leaderboardName], [[], [], null], by);
  }
});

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
    /** Whether the next call through `pass` is the one that will be held. */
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

test("a write that passed its session check before the account was deleted and lands after is removed and refused", async () => {
  for (const writer of ["player stats", "server stats", "leaderboard name", "player data"]) {
    const held = gate();
    const { app } = setup(
      DEFAULT_LIMITS,
      (store) => ({
        ...store,
        apply: async (...args) => (await held.pass(), store.apply(...args)),
        setDisplayName: async (...args) => (await held.pass(), store.setDisplayName(...args)),
      }),
      undefined,
      (store) => ({ ...store, set: async (...args) => (await held.pass(), store.set(...args)) })
    );
    await define(app);
    const alice = await signIn(app, "alice", "Alice", { visit: false });
    const bob = await signIn(app, "bob", "Bob");
    held.arm();
    const late =
      writer === "player stats"
        ? playerWrite(app, alice, [{ name: "level", value: 7 }])
        : writer === "server stats"
          ? serverWrite(app, alice, [{ name: "highscore", value: 9 }])
          : writer === "leaderboard name"
            ? board(app, alice)
            : call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 1 } });
    await held.reached;
    // Both passes of the deletion run while the request waits: neither can see what it has not written yet.
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200, writer);
    held.open();
    const answer = await late;
    assert.deepEqual([answer.status, answer.body.code], [410, "account_deleted"], `${writer}: ${JSON.stringify(answer.body)}`);
    const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
    assert.deepEqual([left.data, left.stats, left.leaderboardName], [[], [], null], writer);
    assert.deepEqual((await board(app, bob)).body.entries, [], writer);
  }
});

test("a player who signs in again after deleting their account keeps what they write from then on", async () => {
  const { app, advance } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  // The same device signs in as the same player id: a new account, with nothing of the old one.
  const again = await signIn(app, "alice", "Alice");
  assert.equal(again.playerId, alice.playerId);
  // Their own writes are checked against their session, which is the new account's: they stand at once.
  assert.equal((await playerWrite(app, again, [{ name: "level", value: 3 }])).status, 200);
  assert.equal((await call(app, "PUT", "/api/player/data/progress", { session: again.session, body: { value: 2 } })).status, 200);
  // A server's write has no session to ask about. The deletion recorded that it finished before this request
  // first wrote, so the write is the new account's, at once: no wait, no clock compared.
  assert.equal((await serverWrite(app, again, [{ name: "highscore", value: 5 }])).status, 200);
  const kept = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body;
  assert.deepEqual(
    [kept.data.map((d: any) => d.key), kept.stats.map((s: any) => s.name).sort(), kept.leaderboardName],
    [["progress"], ["highscore", "level"], "Alice"]
  );
  // The old session is refused, as any other that ended.
  assert.equal((await playerWrite(app, alice, [{ name: "level", value: 1 }])).body.code, "session_invalid");
});

/**
 * A store whose first call to `method` after `arm()` waits at `held` before the write and at `landed` after it:
 * a late request whose write has not happened yet, then one whose write is in but whose check has not run.
 * Every other call goes straight through.
 */
function twoGates<S extends object>(store: S, method: keyof S, held: ReturnType<typeof gate>, landed: ReturnType<typeof gate>): S {
  const call = store[method] as unknown as (...args: unknown[]) => Promise<unknown>;
  return {
    ...store,
    [method]: async (...args: unknown[]) => {
      const late = held.armed;
      await held.pass();
      const result = await call(...args);
      if (late) await landed.pass();
      return result;
    },
  };
}

test("a late request of a deleted account removes only what it wrote, never what the same id wrote after signing in again", async () => {
  for (const [late, sameName] of [
    ["data", false],
    ["retained", false],
    ["stats", false],
    ["file", false],
    ["data", true],
    ["stats", true],
    ["file", true],
  ] as const) {
    const what = `${late}${sameName ? ", same name" : ""}`;
    const held = gate();
    const landed = gate();
    const { app, advance } = setup(
      DEFAULT_LIMITS,
      (store) => (late === "stats" ? twoGates(store, "apply", held, landed) : store),
      undefined,
      (store) => (late === "data" || late === "retained" ? twoGates(store, "set", held, landed) : store),
      (index) => (late === "file" ? twoGates(index, "put", held, landed) : index)
    );
    await define(app);
    const policy = {
      version: 1,
      data: { default: "write", rules: [{ match: "receipts.*", player: "write", retain: "legal" }] },
      files: { default: "write", rules: [] },
    };
    assert.equal((await call(app, "PUT", "/api/admin/policy", { key: ADMIN, body: policy })).status, 200);
    const alice = await signIn(app, "alice", "Alice");
    held.arm();
    landed.arm();
    const key = late === "retained" ? "receipts.1" : "progress";
    const request =
      late === "stats"
        ? playerWrite(app, alice, [{ name: "level", value: 7 }])
        : late === "file"
          ? call(app, "PUT", "/api/player/files/save?visibility=public", { session: alice.session, raw: "old account" })
          : call(app, "PUT", `/api/player/data/${key}`, { session: alice.session, body: { value: 1, visibility: "public" } });
    await held.reached;
    const deleted = await call(app, "DELETE", "/api/player", { session: alice.session });
    if (late === "file") {
      // The upload's bytes are stored and its entry is on its way: the deletion is not done until its reservation ran
      // out and the bytes went once more. Sent again then, it finishes.
      assert.deepEqual([deleted.status, deleted.body.code], [503, "file_removal_pending"], what);
      advance(UPLOAD_RESERVATION_MS + 1000);
      assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200, what);
    } else {
      assert.equal(deleted.status, 200, what);
    }

    // The same device signs in again while the old request is still on its way, and the new account plays.
    advance(1000);
    const again = await signIn(app, "alice", "Alice");
    assert.equal((await serverWrite(app, again, [{ name: "highscore", value: 5 }])).status, 200, what);
    held.open();
    await landed.reached;
    // The old request's write is in; before its check runs, the new account writes the same name, or another.
    advance(1000);
    if (late === "stats") {
      assert.equal((await playerWrite(app, again, [{ name: sameName ? "level" : "besttime", value: 3 }])).status, 200, what);
    } else if (late === "file") {
      assert.equal((await call(app, "PUT", `/api/player/files/${sameName ? "save" : "other"}`, { session: again.session, raw: "new account" })).status, 200, what);
    } else {
      const name = sameName ? key : "settings";
      assert.equal((await call(app, "PUT", `/api/player/data/${name}`, { session: again.session, body: { value: 2 } })).status, 200, what);
    }
    landed.open();
    const answer = await request;
    assert.deepEqual([answer.status, answer.body.code], [410, "account_deleted"], `${what}: ${JSON.stringify(answer.body)}`);

    const left = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body;
    const data = left.data.map((d: any) => [d.key, d.value, d.visibility]);
    const stats = left.stats.map((s: any) => [s.name, s.value]).sort();
    const named = left.files.map((f: any) => [f.name, f.size, f.visibility]);
    if (late === "data") {
      // Same name: the new account's value is the one there, and stays. Otherwise the late value is gone.
      assert.deepEqual(data, sameName ? [["progress", 2, "owner"]] : [["settings", 2, "owner"]], what);
    } else if (late === "retained") {
      // A retained name is kept as the deletion kept it: the player's own, shown to no one.
      assert.deepEqual(data, [["receipts.1", 1, "owner"], ["settings", 2, "owner"]], what);
    } else if (late === "stats") {
      assert.deepEqual(stats, sameName ? [["highscore", 5], ["level", 3]] : [["besttime", 3], ["highscore", 5]], what);
    } else {
      // Same name: the new account's content stays, but not the visibility the deleted account's upload chose.
      assert.deepEqual(named, [[sameName ? "save" : "other", "new account".length, "owner"]], what);
    }
    if (late !== "stats") assert.deepEqual(stats, [["highscore", 5]], `${what}: the new account's stats stand`);
    // The old request's leaderboard name was stored before the deletion and swept with it: the new account's
    // own stands, untouched.
    assert.equal(left.leaderboardName, "Alice", `${what}: the new account's leaderboard name stands`);
  }
});

test("a write for the id while the deletion's last sweep runs is refused or kept, never answered 200 and then swept", async () => {
  let sweeps = 0;
  let during: Awaited<ReturnType<typeof serverWrite>> | undefined;
  let app: App;
  let player: { server: string } = { server: "" };
  ({ app } = setup(DEFAULT_LIMITS, (store) => ({
    ...store,
    deleteAll: async (...args) => {
      // The second sweep: the account is gone, and the game server posts a match for the id right then.
      if (++sweeps === 2) during = await serverWrite(app, player, [{ name: "highscore", value: 42 }]);
      return store.deleteAll(...args);
    },
  })));
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  player = alice;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  assert.ok(during, "the write ran during the second sweep");
  const kept = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.stats.map((s: any) => s.value);
  // Answered 200 means it stands; anything else means nothing was written and it may be sent again.
  if (during.status === 200) assert.deepEqual(kept, [42], "a write answered 200 was swept away");
  else assert.deepEqual([during.status, during.body.code, kept], [409, "account_being_deleted", []]);
  assert.equal((await serverWrite(app, alice, [{ name: "highscore", value: 42 }])).status, 200, "once the deletion is over");
  assert.deepEqual((await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body.stats.map((s: any) => s.value), [42]);
});

test("with the log in the stores' database, a late write is refused in its own step: it never lands, not even for a moment", async () => {
  for (const writer of ["server stats", "player data", "leaderboard name"]) {
    const held = gate();
    const landed: string[] = [];
    const seen = (what: string) => <T>(result: T) => (landed.push(what), result);
    const { app } = setup(
      DEFAULT_LIMITS,
      (store) => ({
        ...store,
        apply: async (...args) => (await held.pass(), store.apply(...args).then(seen("stats"))),
        setDisplayName: async (...args) => (await held.pass(), store.setDisplayName(...args).then(seen("name"))),
      }),
      undefined,
      (store) => ({ ...store, set: async (...args) => (await held.pass(), store.set(...args).then(seen("data"))) }),
      undefined,
      { privacyInDatabase: true }
    );
    await define(app);
    const alice = await signIn(app, "alice", "Alice", { visit: writer !== "leaderboard name" });
    landed.length = 0;
    held.arm();
    const late =
      writer === "server stats"
        ? serverWrite(app, alice, [{ name: "highscore", value: 9 }])
        : writer === "player data"
          ? call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 1 } })
          : board(app, alice);
    await held.reached;
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200, writer);
    held.open();
    const answer = await late;
    // Refused before anything was written: there is nothing to remove. A board read goes on without the name.
    if (writer === "leaderboard name") assert.equal(answer.status, 200, writer);
    else assert.deepEqual([answer.status, answer.body.code], [409, "account_being_deleted"], writer);
    assert.deepEqual(landed, [], `${writer}: the store wrote nothing`);
    const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
    assert.deepEqual([left.data, left.stats, left.leaderboardName], [[], [], null], writer);
  }
});

test("a late sum or best never mixes into the same id's new account: the new account's values are its own alone", async () => {
  const held = gate();
  const landed = gate();
  const { app, advance } = setup(DEFAULT_LIMITS, (store) => twoGates(store, "apply", held, landed));
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  held.arm();
  landed.arm();
  // The game server posts the old account's match: 7 kills and a best of 100.
  const late = serverWrite(app, alice, [{ name: "kills", value: 7 }, { name: "highscore", value: 100 }]);
  await held.reached;
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  advance(1000);
  const again = await signIn(app, "alice", "Alice");
  held.open();
  await landed.reached;
  // The late match is in; before it is checked, the new account plays its first match: 3 kills, a best of 50.
  const first = await serverWrite(app, again, [{ name: "kills", value: 3 }, { name: "highscore", value: 50 }]);
  assert.deepEqual(first.body.stats.map((s: any) => [s.name, s.value]), [["kills", 3], ["highscore", 50]], "nothing of the late match is built on");
  landed.open();
  assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"]);
  const left = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body.stats.map((s: any) => [s.name, s.value]);
  assert.deepEqual(left.sort(), [["highscore", 50], ["kills", 3]]);
});

test("a late leaderboard name goes, and the very same name stored since by the same id's new account stays", async () => {
  for (const sameName of [true, false]) {
    const held = gate();
    const landed = gate();
    const { app, advance } = setup(DEFAULT_LIMITS, (store) => twoGates(store, "setDisplayName", held, landed));
    await define(app);
    const alice = await signIn(app, "alice", "Alice", { visit: false });
    held.arm();
    landed.arm();
    // The old account's game opens a leaderboard: storing its name is the write that will land late.
    const late = board(app, alice);
    await held.reached;
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(1000);
    const again = await signIn(app, "alice", "Alice", { visit: false });
    held.open();
    await landed.reached;
    // The new account opens a leaderboard too, under the identical name, before the old request is checked.
    if (sameName) assert.equal((await board(app, again)).status, 200);
    landed.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(sameName));
    const name = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body.leaderboardName;
    // Same name: the new account's own, from its own session, stays. Otherwise the late one is gone.
    assert.equal(name, sameName ? "Alice" : null, String(sameName));
  }
});

test("a late write whose store call failed is removed only when what is stored is what it would have left", async () => {
  for (const sameName of [true, false]) {
    const held = gate();
    const landed = gate();
    const { app, advance } = setup(DEFAULT_LIMITS, undefined, undefined, (store) => ({
      ...store,
      // The first armed write lands, then its answer is lost: the request cannot know whether it did.
      set: async (...args) => {
        const late = held.armed;
        await held.pass();
        const result = await store.set(...args);
        if (!late) return result;
        await landed.pass();
        throw new Error("connection lost after the commit");
      },
    }));
    await define(app);
    const alice = await signIn(app, "alice", "Alice");
    held.arm();
    landed.arm();
    const late = call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 1 } });
    await held.reached;
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(1000);
    const again = await signIn(app, "alice", "Alice");
    held.open();
    await landed.reached;
    if (sameName) assert.equal((await call(app, "PUT", "/api/player/data/progress", { session: again.session, body: { value: 2 } })).status, 200);
    landed.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(sameName));
    const data = (await call(app, "GET", `${again.server}/export`, { key: SECRET })).body.data.map((d: any) => [d.key, d.value]);
    assert.deepEqual(data, sameName ? [["progress", 2]] : [], String(sameName));
  }
});

test("whether a late write is late never depends on how far apart two instances' clocks are", async () => {
  for (const skew of [-60_000, 60_000]) {
    const held = gate();
    const { app, advance } = setup(DEFAULT_LIMITS, (store) => ({ ...store, apply: async (...args) => (await held.pass(), store.apply(...args)) }));
    await define(app);
    const alice = await signIn(app, "alice", "Alice");
    // The game server's request starts on an instance whose clock is a minute off from the one that deletes.
    advance(skew);
    held.arm();
    const late = serverWrite(app, alice, [{ name: "highscore", value: 9 }]);
    await held.reached;
    advance(-skew);
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    advance(skew);
    held.open();
    assert.deepEqual([(await late).status, (await late).body.code], [410, "account_deleted"], String(skew));
    const left = (await call(app, "GET", `${alice.server}/export`, { key: SECRET })).body;
    assert.deepEqual(left.stats, [], String(skew));
    // And a server's write that begins once the deletion is over is the next account's, at once, either way.
    assert.equal((await serverWrite(app, alice, [{ name: "highscore", value: 4 }])).status, 200, String(skew));
  }
});

test("a deleted account's session is asked about afresh, never from a cache another instance has not cleared", async () => {
  // Another instance's identity client: it still remembers the session's answer from before the deletion, which
  // only the instance that ran the deletion forgot. Only a fresh resolve reaches the identity service itself.
  const remembered = new Map<string, Awaited<ReturnType<IdentityService["resolve"]>>>();
  const staleCache = (identity: IdentityService): IdentityService => ({
    ...identity,
    async resolve(request, options) {
      const key = `${request.apiKey}\n${request.scope}\n${request.sessionToken ?? ""}`;
      const hit = remembered.get(key);
      if (hit && !options?.fresh) return hit;
      const answer = await identity.resolve(request, options);
      if (!("status" in answer)) remembered.set(key, answer);
      return answer;
    },
  });
  const { app } = setup(DEFAULT_LIMITS, undefined, staleCache);
  const alice = await signIn(app, "alice", "Alice");
  assert.equal((await call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 1 } })).status, 200);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
  const late = await call(app, "PUT", "/api/player/data/progress", { session: alice.session, body: { value: 2 } });
  assert.deepEqual([late.status, late.body.code], [410, "account_deleted"]);
  const bob = await signIn(app, "alice", "Alice again");
  assert.equal((await call(app, "GET", "/api/player/data/progress", { session: bob.session })).status, 404, "nothing of the old session's write");
});

test("a deleted account's session never reads the account signed in again under its id, even from a stale cache", async () => {
  // With the website's 30 s identity cache on another instance, the deleted session still
  // resolved, and reads (unlike writes) never asked whether the account it was for still existed.
  const remembered = new Map<string, Awaited<ReturnType<IdentityService["resolve"]>>>();
  const staleCache = (identity: IdentityService): IdentityService => ({
    ...identity,
    async resolve(request, options) {
      const key = `${request.apiKey}\n${request.scope}\n${request.sessionToken ?? ""}`;
      const hit = remembered.get(key);
      if (hit && !options?.fresh) return hit;
      const answer = await identity.resolve(request, options);
      if (!("status" in answer)) remembered.set(key, answer);
      return answer;
    },
  });
  const { app } = setup(DEFAULT_LIMITS, undefined, (identity) => {
    const stale = staleCache(identity);
    // Another instance's cache: the fresh asks made here never replace what it remembers.
    return { ...stale, resolve: (request, options) => (options?.fresh ? identity.resolve(request, options) : stale.resolve(request, options)) };
  });
  const old = await signIn(app, "alice", "Alice");
  assert.equal((await call(app, "GET", "/api/player/data", { session: old.session })).status, 200, "cached while live");
  assert.equal((await call(app, "DELETE", "/api/player", { session: old.session })).status, 200);
  const next = await signIn(app, "alice", "Alice again");
  assert.equal((await call(app, "PUT", "/api/player/data/secret", { session: next.session, body: { value: "mine" } })).status, 200);
  for (const path of ["/api/player/data", "/api/player/data/secret", "/api/player/export", "/api/player/files"]) {
    const read = await call(app, "GET", path, { session: old.session });
    assert.deepEqual([read.status, read.body.code], [410, "account_deleted"], path);
  }
  assert.equal((await call(app, "GET", "/api/player/data/secret", { session: next.session })).body.value, "mine", "the new account reads its own");
});

test("around me reads no deeper than a page can: a player past the deepest rank gets their value and no rank", async () => {
  const offsets: number[] = [];
  const { app, db } = setup(DEFAULT_LIMITS, (store) => ({
    ...store,
    top: (owner, name, period, options) => (offsets.push(options.offset), store.top(owner, name, period, options)),
  }));
  await define(app);
  const insert = db.prepare("INSERT INTO player_stats (owner_id, player_id, entity_id, name, period, value, updated_at) VALUES (?, ?, '', 'highscore', 'all', ?, ?)");
  db.exec("BEGIN");
  for (let i = 0; i < MAX_LEADERBOARD_OFFSET; i++) insert.run("project:p1:scope:production", `steam:${1_000_000 + i}`, 100, "2026-11-01T00:00:00.000Z");
  insert.run("project:p1:scope:production", "steam:2000000", 50, "2026-11-01T00:00:00.000Z");
  db.exec("COMMIT");
  const deepest = MAX_LEADERBOARD_OFFSET + 1;
  const last = await signIn(app, "last", "Last");
  await serverWrite(app, last, [{ name: "highscore", value: 1 }]);
  const deep = await board(app, last, "", "highscore/me");
  assert.deepEqual(deep.body, { name: "highscore", period: "all", rank: null, value: 1, beyond: deepest, entries: [] });

  // The first rank a page at the deepest offset shows is still ranked, with its neighbours.
  await serverWrite(app, last, [{ name: "highscore", value: 75 }]);
  const edge = await board(app, last, "?radius=1", "highscore/me");
  assert.deepEqual([edge.body.rank, edge.body.beyond, edge.body.entries.map((e: any) => e.rank)], [deepest, null, [deepest - 1, deepest, deepest + 1]]);
  assert.ok(offsets.every((offset) => offset <= MAX_LEADERBOARD_OFFSET), String(offsets));
});

test("sqlite: leaderboard pages and around-me read the ranking index in order, never sorting or scanning a board", () => {
  const db = openDatabase(":memory:");
  // The store's own statements, recorded as it prepares them, so the plans below are of exactly what it runs.
  const prepared: string[] = [];
  const recording = new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => (prepared.push(sql), target.prepare(sql));
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  createSqliteStatsStore(recording);
  const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail);
  const pages = prepared.filter((sql) => /ORDER BY s\.value/.test(sql));
  const counts = prepared.filter((sql) => /COUNT\(\*\)/.test(sql) && /value [<>] \?/.test(sql));
  // A board of players and a board of entities, each in both orders; neither statement can rank the other's rows.
  assert.equal(pages.length, 4, "a page statement for each order, of players and of entities");
  assert.equal(pages.filter((sql) => /s\.entity_id = ''/.test(sql)).length, 2, "two rank players' own values only");
  assert.equal(pages.filter((sql) => /s\.entity_id <> ''/.test(sql) && /JOIN player_entities e/.test(sql) && /e\.type = \?/.test(sql)).length, 2, "two rank registered entities of one type only");
  assert.equal(counts.length, 2, "an around-me statement for each order");
  for (const sql of [...pages, ...counts]) {
    const steps = plan(sql);
    assert.ok(!steps.some((s) => /TEMP B-TREE/.test(s)), `sorts:\n${sql}\n${steps.join("\n")}`);
    assert.ok(!steps.some((s) => /^SCAN (s|player_stats)\b/.test(s)), `scans the table:\n${sql}\n${steps.join("\n")}`);
  }
  // Around me counts by ranges of the index: better values, then the same value reached earlier.
  for (const sql of counts) {
    const steps = plan(sql).filter((s) => /player_stats/.test(s));
    assert.ok(steps.some((s) => /value[<>]\?/.test(s)), `better values are not a range:\n${steps.join("\n")}`);
    assert.ok(steps.some((s) => /value=\? AND \(updated_at,player_id\)[<>]\(\?,\?\)/.test(s)), `ties are not a range:\n${steps.join("\n")}`);
  }
});

test("two admins replacing the stat definitions at once never leave values that do not fit the definitions that won", async () => {
  let other = async () => {};
  const { app, stats } = setup(DEFAULT_LIMITS, (store) => ({
    ...store,
    setDefinitions: async (...args) => {
      const run = other;
      other = async () => {};
      await run();
      return store.setDefinitions(...args);
    },
  }));
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "kills", value: 4 }]);
  const withKills = (reset: string) => ({ ...DEFINITIONS, stats: DEFINITIONS.stats.map((s) => (s.name === "kills" ? { ...s, reset } : s)) });

  // The second admin read the definitions (kills weekly) before the first changed kills to never and a write landed.
  other = async () => {
    assert.equal((await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body: withKills("never") })).status, 200);
    assert.equal((await serverWrite(app, alice, [{ name: "kills", value: 2 }])).status, 200);
  };
  const second = await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body: withKills("weekly") });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const reset = (await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats.find((s: any) => s.name === "kills").reset;
  assert.equal(reset, "weekly");
  const periods = (await stats.list("project:p1:scope:production", alice.playerId)).filter((v) => v.name === "kills").map((v) => v.period);
  assert.ok(periods.every((period) => /^\d{4}-W\d{2}$/.test(period)), `kills is weekly, yet holds ${JSON.stringify(periods)}`);
});

test("the leaderboard name follows the player's current name, cleaned and bounded", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice", { visit: false });
  await serverWrite(app, alice, [{ name: "highscore", value: 1 }]);
  assert.equal((await call(app, "GET", "/api/server/leaderboards/highscore", { key: SECRET })).body.entries[0].displayName, null, "a server write learns no name");
  await call(app, "PATCH", "/api/player", { session: alice.session, body: { displayName: "Queen\u0007 Alice" } });
  await call(app, "GET", "/api/player/stats", { session: alice.session });
  assert.equal((await board(app, alice)).body.entries[0].displayName, "Queen Alice");
});

test("each stats route takes exactly one kind of key", async () => {
  const { app } = setup();
  await define(app);
  const alice = await signIn(app, "alice", "Alice");
  for (const key of [SECRET, ADMIN]) {
    for (const [method, path] of [["GET", "/api/player/stats"], ["POST", "/api/player/stats"], ["GET", "/api/leaderboards/highscore"], ["GET", "/api/leaderboards/highscore/me"]]) {
      const res = await call(app, method, path, { key, session: alice.session, body: method === "POST" ? { updates: [{ name: "level", value: 1 }] } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], `${key} ${method} ${path}`);
    }
  }
  for (const key of [PUBLIC, ADMIN]) {
    for (const [method, path] of [["GET", `${alice.server}/stats`], ["POST", `${alice.server}/stats`], ["GET", "/api/server/leaderboards/highscore"]]) {
      const res = await call(app, method, path, { key, session: alice.session, body: method === "POST" ? { updates: [{ name: "highscore", value: 1 }] } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${key} ${method} ${path}`);
    }
  }
  assert.equal((await call(app, "GET", "/api/player/stats")).body.code, "session_required");
  assert.equal((await call(app, "GET", "/api/leaderboards/highscore")).body.code, "session_required");
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body), [], "none of that wrote anything");
});

// --- a server creates a stat by writing it ------------------------------------

const CREATED = { aggregation: "set", order: "desc", reset: "never", writes: "server" };
const history = async (app: App, options: { key?: string; scope?: string } = {}) =>
  (await call(app, "GET", "/api/admin/config-log", { key: ADMIN, ...options })).body.records.map((r: any) => [r.area, r.action, r.key, r.actor.kind]);
const definedNames = async (app: App, options: { key?: string; scope?: string } = {}) =>
  (await call(app, "GET", "/api/admin/stats", { key: ADMIN, ...options })).body.definitions.stats.map((d: any) => d.name);

test("a server's write to a stat nobody defined creates it with defaults, in the same step as the write", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  const written = await serverWrite(app, alice, [{ name: "coins", value: 5 }]);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  assert.deepEqual(written.body.stats, [
    {
      name: "coins",
      value: 5,
      period: "all",
      updatedAt: new Date(START).toISOString(),
      aggregation: "set",
      order: "desc",
      reset: "never",
      writes: "server",
      min: null,
      max: null,
      maxChange: null,
      entity: null,
      description: null,
      nextResetAt: null,
    },
  ], "created with every default and no bounds");
  assert.deepEqual((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body, {
    definitions: { version: 1, stats: [{ name: "coins", ...CREATED }] },
    isDefault: false,
  });
  // "set": the next write replaces it; the leaderboard ranks it highest first.
  assert.deepEqual((await serverWrite(app, alice, [{ name: "coins", value: 3 }])).body.stats.map((s: any) => s.value), [3]);
  assert.deepEqual((await board(app, alice, "", "coins")).body.entries.map((e: any) => [e.playerId, e.value]), [[alice.playerId, 3]]);
  // A player still may not write it: it is a server stat.
  assert.equal((await playerWrite(app, alice, [{ name: "coins", value: 99 }])).body.code, "server_only");
});

test("a server's write adds only the stats it names to the definitions there are, and keeps theirs", async () => {
  const { app } = setup();
  const before = (await define(app)).definitions.stats;
  const alice = await signIn(app, "alice", "Alice");
  const written = await serverWrite(app, alice, [{ name: "highscore", value: 10 }, { name: "wins", value: 1 }, { name: "deaths", value: 2 }]);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const definitions = (await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions;
  assert.deepEqual(definitions.stats.map((d: any) => d.name), ["highscore", "kills", "besttime", "level", "wins", "deaths"]);
  assert.deepEqual(definitions.stats[4], { name: "wins", ...CREATED });
  assert.deepEqual(definitions.stats.slice(0, 4), before, "a secret key never changes a stat that is defined: the others are kept exactly");
});

test("a created stat is in the configuration history, by name, from a secret key, and never with a value", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "coins", value: 5 }, { name: "wins", value: 1 }]);
  await serverWrite(app, alice, [{ name: "coins", value: 6 }]);
  assert.deepEqual(
    await history(app),
    [["stats", "created", "wins", "server_key"], ["stats", "created", "coins", "server_key"]],
    "a write to a stat that is defined is no change of configuration"
  );
  const record = (await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records[0];
  assert.equal(record.fromThisProject, true);
  assert.equal(typeof record.actor.label, "string");
  assert.doesNotMatch(JSON.stringify(record), /sk_test|value/);
});

test("a stat a server created is the admin's to change or remove like any other", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "coins", value: 5 }]);
  await define(app, { version: 1, stats: [{ name: "coins", aggregation: "sum", writes: "player" }] });
  assert.deepEqual((await playerWrite(app, alice, [{ name: "coins", value: 2 }])).body.stats.map((s: any) => s.value), [7]);
  await call(app, "DELETE", "/api/admin/stats", { key: ADMIN });
  assert.deepEqual(await definedNames(app), []);
  assert.equal((await board(app, alice, "", "coins")).body.code, "unknown_stat");
});

test("a player's write to a stat nobody defined is refused and creates nothing", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  const none = await playerWrite(app, alice, [{ name: "coins", value: 1 }]);
  assert.deepEqual([none.status, none.body.code, none.body.name], [404, "unknown_stat", "coins"]);
  await define(app);
  const mixed = await playerWrite(app, alice, [{ name: "level", value: 1 }, { name: "coins", value: 1 }]);
  assert.deepEqual([mixed.status, mixed.body.code, mixed.body.index, mixed.body.name], [404, "unknown_stat", 1, "coins"]);
  assert.deepEqual(await definedNames(app), DEFINITIONS.stats.map((s) => s.name));
  assert.deepEqual(held((await call(app, "GET", "/api/player/stats", { session: alice.session })).body), [], "nothing of it was written");
  assert.deepEqual(await history(app), [["stats", "replaced", null, "admin_key"]]);
  // Nor does reading a leaderboard of it define it.
  assert.equal((await board(app, alice, "", "coins")).body.code, "unknown_stat");
  assert.equal((await call(app, "GET", "/api/server/leaderboards/coins", { key: SECRET })).body.code, "unknown_stat");
  assert.deepEqual(await definedNames(app), DEFINITIONS.stats.map((s) => s.name));
});

test("creating stats by writing them stops at the 50-stat limit, names it, and changes nothing", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  const almost = Array.from({ length: MAX_STATS - 1 }, (_, i) => ({ name: `s${i}`, aggregation: "max" }));
  await define(app, { version: 1, stats: almost });

  const over = await serverWrite(app, alice, [{ name: "s0", value: 1 }, { name: "new1", value: 1 }, { name: "new2", value: 1 }]);
  assert.deepEqual([over.status, over.body.code, over.body.limit, over.body.index, over.body.name], [403, "stat_limit", MAX_STATS, 2, "new2"]);
  assert.match(over.body.error, /50/);
  assert.equal((await definedNames(app)).length, MAX_STATS - 1);
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body), [], "all or none: s0 was not written either");

  assert.equal((await serverWrite(app, alice, [{ name: "new1", value: 1 }])).status, 200, "up to the limit itself");
  assert.equal((await definedNames(app)).length, MAX_STATS);
  const full = await serverWrite(app, alice, [{ name: "new2", value: 1 }]);
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "stat_limit", MAX_STATS]);
  assert.equal((await serverWrite(app, alice, [{ name: "s1", value: 4 }])).status, 200, "a full project still takes writes to its stats");
});

/** A stats store whose next `count` definition reads, once armed, wait for each other: those writes all decide under the same definitions. */
function racing() {
  const waiting: (() => void)[] = [];
  let left = 0;
  const wrap = (store: StatsStore): StatsStore => ({
    ...store,
    async getDefinitions(ownerId) {
      const text = await store.getDefinitions(ownerId);
      if (left > 0) {
        left--;
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (left === 0) waiting.splice(0).forEach((go) => go());
        });
      }
      return text;
    },
  });
  return { wrap, arm: (count: number) => void (left = count) };
}

test("two servers creating the same stat at once end with one definition and both writes applied", async () => {
  const race = racing();
  const { app } = setup(DEFAULT_LIMITS, race.wrap);
  const alice = await signIn(app, "alice", "Alice");
  const bob = await signIn(app, "bob", "Bob");
  race.arm(2);
  const [a, b] = await Promise.all([serverWrite(app, alice, [{ name: "coins", value: 5 }]), serverWrite(app, bob, [{ name: "coins", value: 7 }])]);
  assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  assert.deepEqual((await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats, [{ name: "coins", ...CREATED }]);
  assert.deepEqual((await board(app, alice, "", "coins")).body.entries.map((e: any) => e.value), [7, 5]);
  assert.deepEqual(await history(app), [["stats", "created", "coins", "server_key"]], "created once, recorded once");
});

test("two servers creating different stats at once both keep theirs", async () => {
  const race = racing();
  const { app } = setup(DEFAULT_LIMITS, race.wrap);
  const alice = await signIn(app, "alice", "Alice");
  race.arm(2);
  const [a, b] = await Promise.all([serverWrite(app, alice, [{ name: "coins", value: 5 }]), serverWrite(app, alice, [{ name: "wins", value: 1 }])]);
  assert.deepEqual([a.status, b.status], [200, 200], JSON.stringify([a.body, b.body]));
  assert.deepEqual((await definedNames(app)).sort(), ["coins", "wins"]);
  const values = (await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body.stats.map((s: any) => [s.name, s.value]);
  assert.deepEqual(values.sort(), [["coins", 5], ["wins", 1]]);
});

test("a stat created by a write exists only in its own project and scope", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "coins", value: 5 }]);
  assert.deepEqual(await definedNames(app, { scope: "editor" }), []);
  assert.deepEqual(await definedNames(app, { key: OTHER_ADMIN }), []);
  assert.deepEqual(await history(app, { key: OTHER_ADMIN }), []);
  assert.equal((await call(app, "GET", "/api/server/leaderboards/coins", { key: OTHER_SECRET })).body.code, "unknown_stat");
  assert.equal((await call(app, "GET", "/api/server/leaderboards/coins", { key: SECRET, scope: "editor" })).body.code, "unknown_stat");

  // The same name created in another project is a definition of its own there, with values of its own.
  const other = await signIn(app, "alice", "Alice", { key: OTHER_PUBLIC });
  await serverWrite(app, other, [{ name: "coins", value: 99 }], { key: OTHER_SECRET });
  assert.deepEqual((await call(app, "GET", "/api/server/leaderboards/coins", { key: SECRET })).body.entries.map((e: any) => e.value), [5]);
});

test("stored definitions that cannot be read are never replaced by a write that would create a stat", async () => {
  const { app, stats } = setup();
  const alice = await signIn(app, "alice", "Alice");
  const owner = "project:p1:scope:production";
  await stats.setDefinitions(owner, "{not json", []);
  const res = await serverWrite(app, alice, [{ name: "coins", value: 5 }]);
  assert.deepEqual([res.status, res.body.code], [404, "unknown_stat"]);
  assert.equal(await stats.getDefinitions(owner), "{not json", "left for the admin to replace");
  assert.deepEqual(await history(app), []);
});

// --- bounds a studio sets on a stat ----------------------------------------------

const BOUNDED = {
  version: 1,
  stats: [
    { name: "level", aggregation: "set", writes: "player", min: 1, max: 100 },
    { name: "coins", aggregation: "sum", min: 0, max: 1000 },
    { name: "best", aggregation: "max", min: 0, max: 500 },
    { name: "fastest", aggregation: "min", order: "asc", max: 1000 },
    { name: "free", aggregation: "sum" },
  ],
};

test("stat bounds are integers in the value range with min at most max; anything else is refused by field", async () => {
  const { app } = setup();
  const saved = await define(app, BOUNDED);
  assert.deepEqual([saved.definitions.stats[0].min, saved.definitions.stats[0].max], [1, 100]);
  assert.deepEqual(["min" in saved.definitions.stats[4], "max" in saved.definitions.stats[4]], [false, false], "a bound left out is not filled in");
  assert.ok(validateStats({ version: 1, stats: [{ name: "a", aggregation: "set", min: 7, max: 7 }] }).ok, "min may equal max");
  assert.ok(validateStats({ version: 1, stats: [{ name: "a", aggregation: "set", min: -MAX_STAT_VALUE, max: MAX_STAT_VALUE }] }).ok);
  const cases: [unknown, string][] = [
    [{ name: "a", aggregation: "set", min: 5, max: 4 }, "/stats/0/min"],
    [{ name: "a", aggregation: "set", min: 0.5 }, "/stats/0/min"],
    [{ name: "a", aggregation: "set", max: "10" }, "/stats/0/max"],
    [{ name: "a", aggregation: "set", max: 2 ** 53 }, "/stats/0/max"],
    [{ name: "a", aggregation: "set", min: -(2 ** 53) }, "/stats/0/min"],
  ];
  for (const [stat, path] of cases) {
    const res = await call(app, "PUT", "/api/admin/stats", { key: ADMIN, body: { version: 1, stats: [stat] } });
    assert.deepEqual([res.status, res.body.code], [400, "invalid_stats"], path);
    assert.ok(res.body.problems.some((p: any) => p.path === path), `${path}: ${JSON.stringify(res.body.problems)}`);
  }
  const schema = STATS_SCHEMA.properties.stats.items.properties;
  assert.match(schema.min.description, /refused/);
  assert.match(schema.max.description, /stored values/i, "the schema says a change of bounds does not rewrite values");
});

test("a write that would leave a stat's bounds is refused whole, names the stat and its bounds, and changes nothing", async () => {
  const { app } = setup();
  await define(app, BOUNDED);
  const alice = await signIn(app, "alice", "Alice");
  assert.equal((await serverWrite(app, alice, [{ name: "level", value: 5 }, { name: "coins", value: 990 }])).status, 200);

  // A sum is decided on the value it would store: 990 + 20 passes 1000.
  const over = await serverWrite(app, alice, [{ name: "level", value: 6 }, { name: "coins", value: 20 }]);
  assert.deepEqual(
    [over.status, over.body.code, over.body.index, over.body.name, over.body.min, over.body.max],
    [400, "stat_out_of_bounds", 1, "coins", 0, 1000]
  );
  assert.match(over.body.error, /0.*1000/);
  const now = held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body).map((s: any) => [s.name, s.value]);
  assert.deepEqual(now, [["level", 5], ["coins", 990]], "nothing of the refused request was written");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: 10 }])).status, 200, "up to the bound itself");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: -1000 }])).status, 200, "down to the other bound");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: -1 }])).body.code, "stat_out_of_bounds");

  // A set is decided on the value sent; so is a player's write.
  assert.equal((await serverWrite(app, alice, [{ name: "level", value: 0 }])).body.code, "stat_out_of_bounds");
  const cheat = await playerWrite(app, alice, [{ name: "level", value: 101 }]);
  assert.deepEqual([cheat.status, cheat.body.code, cheat.body.name, cheat.body.min, cheat.body.max], [400, "stat_out_of_bounds", "level", 1, 100]);
  assert.equal((await playerWrite(app, alice, [{ name: "level", value: 100 }])).status, 200);

  // A bound left out is the value range itself.
  const fastest = await serverWrite(app, alice, [{ name: "fastest", value: 1001 }]);
  assert.deepEqual([fastest.body.code, fastest.body.min, fastest.body.max], ["stat_out_of_bounds", -MAX_STAT_VALUE, 1000]);
  assert.equal((await serverWrite(app, alice, [{ name: "free", value: -MAX_STAT_VALUE }])).status, 200, "a stat with no bounds takes the whole range");
});

test("a max or min stat refuses a value outside its bounds even when the stored value would stand", async () => {
  const { app } = setup();
  await define(app, BOUNDED);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "best", value: 400 }, { name: "fastest", value: 20 }]);
  // -5 would not beat 400, and 2000 would not beat 20: the stored values would stand, but neither is a value
  // these stats can hold, so the submission itself is invalid.
  assert.equal((await serverWrite(app, alice, [{ name: "best", value: -5 }])).body.code, "stat_out_of_bounds");
  assert.equal((await serverWrite(app, alice, [{ name: "fastest", value: 2000 }])).body.code, "stat_out_of_bounds");
  assert.equal((await serverWrite(app, alice, [{ name: "fastest", value: 50 }])).status, 200, "in bounds and not better: accepted, stored value stands");
  const values = held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body).map((s: any) => [s.name, s.value]);
  assert.deepEqual(values, [["best", 400], ["fastest", 20]]);
});

test("changing a stat's bounds keeps the values stored; the next write is held to the new bounds", async () => {
  const { app } = setup();
  await define(app, BOUNDED);
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "coins", value: 800 }]);
  await define(app, { version: 1, stats: [{ name: "coins", aggregation: "sum", min: 0, max: 500 }] });
  const listed = held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body);
  assert.deepEqual(listed.map((s: any) => [s.name, s.value, s.max]), [["coins", 800, 500]], "not clamped, not removed");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: -100 }])).body.code, "stat_out_of_bounds", "700 is still past 500");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: -400 }])).status, 200, "back inside");
});

test("a stat a server creates by writing it has no bounds", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice", "Alice");
  assert.equal((await serverWrite(app, alice, [{ name: "gold", value: MAX_STAT_VALUE }])).status, 200);
  const definition = (await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats[0];
  assert.deepEqual(Object.keys(definition).sort(), ["aggregation", "name", "order", "reset", "writes"]);
});

test("a stat's maxChange caps how far one write may move it, for every writer; nothing stored counts as 0", async () => {
  const { app } = setup();
  await define(app, {
    version: 1,
    stats: [
      { name: "coins", aggregation: "sum", writes: "player", maxChange: 100 },
      { name: "best", aggregation: "max", writes: "player", maxChange: 50 },
      { name: "level", aggregation: "set", writes: "player", min: 1, max: 100, maxChange: 1 },
    ],
  });
  const alice = await signIn(app, "alice", "Alice");
  // The cheat this stops: a modified client jumping a stat to whatever it likes in one write.
  const jump = await playerWrite(app, alice, [{ name: "best", value: 10 }, { name: "coins", value: 1_000_000 }]);
  assert.deepEqual(
    [jump.status, jump.body.code, jump.body.index, jump.body.name, jump.body.maxChange],
    [400, "stat_change_too_large", 1, "coins", 100]
  );
  assert.match(jump.body.error, /100/);
  assert.deepEqual(held((await call(app, "GET", "/api/player/stats", { session: alice.session })).body), [], "nothing of the refused request was written");

  const first = await playerWrite(app, alice, [{ name: "coins", value: 100 }, { name: "best", value: 50 }, { name: "level", value: 1 }]);
  assert.equal(first.status, 200, "up to the limit itself");
  assert.equal((await playerWrite(app, alice, [{ name: "coins", value: -101 }])).body.code, "stat_change_too_large", "down as well as up");
  assert.equal((await playerWrite(app, alice, [{ name: "best", value: 101 }])).body.code, "stat_change_too_large", "a max beaten by too much");
  assert.equal((await playerWrite(app, alice, [{ name: "best", value: 3 }])).status, 200, "a max not beaten moves nothing");
  assert.equal((await playerWrite(app, alice, [{ name: "level", value: 3 }])).body.code, "stat_change_too_large", "a set by its difference");
  assert.equal((await playerWrite(app, alice, [{ name: "level", value: 2 }])).status, 200);
  // The studio's own server is held to the limit it set, as to the bounds.
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: 500 }])).body.code, "stat_change_too_large");
  const values = held((await call(app, "GET", "/api/player/stats", { session: alice.session })).body);
  assert.deepEqual(values.map((s: any) => [s.name, s.value, s.maxChange]), [["coins", 100, 100], ["best", 50, 50], ["level", 2, 1]]);
});

test("a stat without maxChange takes any change in range, and a stat a server creates has none", async () => {
  const { app } = setup();
  await define(app, { version: 1, stats: [{ name: "coins", aggregation: "sum" }] });
  const alice = await signIn(app, "alice", "Alice");
  assert.equal((await serverWrite(app, alice, [{ name: "coins", value: MAX_STAT_VALUE }, { name: "gold", value: MAX_STAT_VALUE }])).status, 200);
  const stats = (await call(app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats;
  assert.ok(stats.every((s: any) => !("maxChange" in s)), JSON.stringify(stats));
  assert.match(STATS_SCHEMA.properties.stats.items.properties.maxChange.description, /rate limit/, "the schema says a limit per write is not a limit per minute");
});

/** A stats store whose `apply` calls all start together once `count` of them have been made. */
function together(count: number) {
  const waiting: (() => void)[] = [];
  return (store: StatsStore): StatsStore => ({
    ...store,
    async apply(...args) {
      if (waiting.length < count) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === count) waiting.forEach((go) => go());
        });
      }
      return store.apply(...args);
    },
  });
}

test("concurrent server sums for one player all count, and concurrent writes to a new stat create it once", async () => {
  // All 30 in the store at once (`test/production.test.ts` has the same on PostgreSQL): a sum is the store's to keep
  // atomic, never the gate's.
  const summing = setup({ ...DEFAULT_LIMITS, concurrentRequestsPerPlayer: 30 }, together(30));
  await define(summing.app, { version: 1, stats: [{ name: "games", aggregation: "sum" }] });
  const alice = await signIn(summing.app, "alice", "Alice");
  const sums = await Promise.all(Array.from({ length: 30 }, () => serverWrite(summing.app, alice, [{ name: "games", value: 1 }])));
  assert.deepEqual(sums.map((r) => r.status), sums.map(() => 200));
  assert.deepEqual(held((await call(summing.app, "GET", `${alice.server}/stats`, { key: SECRET })).body).map((s: any) => s.value), [30]);

  // A stat no one defined: the first write creates it (a "set"), the others write it once it exists.
  const creating = setup({ ...DEFAULT_LIMITS, concurrentRequestsPerPlayer: 30 }, together(30));
  const bob = await signIn(creating.app, "bob", "Bob");
  const writes = await Promise.all(Array.from({ length: 30 }, () => serverWrite(creating.app, bob, [{ name: "rounds", value: 1 }])));
  assert.deepEqual(writes.map((r) => r.status), writes.map(() => 200));
  const defined = (await call(creating.app, "GET", "/api/admin/stats", { key: ADMIN })).body.definitions.stats;
  assert.deepEqual(defined.map((s: any) => [s.name, s.aggregation]), [["rounds", "set"]]);
  const history = (await call(creating.app, "GET", "/api/admin/config-log", { key: ADMIN })).body;
  assert.equal(history.records.filter((r: any) => r.area === "stats" && r.action === "created").length, 1, JSON.stringify(history));
});

test("concurrent sums never pass a stat's max together", async () => {
  // All 12 in the store at once, as 6 instances would send them (each runs 2 for a player at once): the bound is the
  // store's to keep, not the gate's (`concurrentRequestsPerPlayer`).
  const { app } = setup({ ...DEFAULT_LIMITS, concurrentRequestsPerPlayer: 12 }, together(12));
  await define(app, BOUNDED);
  const alice = await signIn(app, "alice", "Alice");
  const results = await Promise.all(Array.from({ length: 12 }, () => serverWrite(app, alice, [{ name: "coins", value: 100 }])));
  assert.deepEqual(results.filter((r) => r.status === 200).length, 10);
  assert.ok(results.every((r) => r.status === 200 || r.body.code === "stat_out_of_bounds"));
  assert.deepEqual(held((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body).map((s: any) => s.value), [1000]);
});

// --- listing every defined stat ------------------------------------------------------

test("a player's stats list every defined stat with its definition, value or null, period and next reset", async () => {
  const { app } = setup();
  await define(app, {
    version: 1,
    stats: [
      { name: "highscore", aggregation: "max", min: 0 },
      { name: "kills", aggregation: "sum", reset: "weekly", description: "This week." },
      { name: "daily", aggregation: "sum", reset: "daily", writes: "player", maxChange: 5 },
      { name: "monthly", aggregation: "set", order: "asc", reset: "monthly", max: 9 },
    ],
  });
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "kills", value: 3 }]);
  const listed = await call(app, "GET", "/api/player/stats", { session: alice.session });
  assert.equal(listed.status, 200);
  assert.deepEqual(Object.keys(listed.body), ["stats"]);
  assert.deepEqual(listed.body.stats, [
    {
      name: "highscore",
      value: null,
      period: "all",
      updatedAt: null,
      aggregation: "max",
      order: "desc",
      reset: "never",
      writes: "server",
      min: 0,
      max: null,
      maxChange: null,
      entity: null,
      description: null,
      nextResetAt: null,
    },
    {
      name: "kills",
      value: 3,
      period: "2026-W47",
      updatedAt: new Date(START).toISOString(),
      aggregation: "sum",
      order: "desc",
      reset: "weekly",
      writes: "server",
      min: null,
      max: null,
      maxChange: null,
      entity: null,
      description: "This week.",
      nextResetAt: "2026-11-23T00:00:00.000Z",
    },
    {
      name: "daily",
      value: null,
      period: "2026-11-17",
      updatedAt: null,
      aggregation: "sum",
      order: "desc",
      reset: "daily",
      writes: "player",
      min: null,
      max: null,
      maxChange: 5,
      entity: null,
      description: null,
      nextResetAt: "2026-11-18T00:00:00.000Z",
    },
    {
      name: "monthly",
      value: null,
      period: "2026-11",
      updatedAt: null,
      aggregation: "set",
      order: "asc",
      reset: "monthly",
      writes: "server",
      min: null,
      max: 9,
      maxChange: null,
      entity: null,
      description: null,
      nextResetAt: "2026-12-01T00:00:00.000Z",
    },
  ]);
  // The server's read is the same listing; a write answers the same shape for the stats it wrote.
  assert.deepEqual((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body, listed.body);
  const written = await serverWrite(app, alice, [{ name: "kills", value: 1 }]);
  assert.deepEqual(written.body.stats, [{ ...listed.body.stats[1], value: 4 }]);
});

test("a project with no stats lists none, and unreadable definitions list none", async () => {
  const { app, stats } = setup();
  const alice = await signIn(app, "alice", "Alice");
  assert.deepEqual((await call(app, "GET", "/api/player/stats", { session: alice.session })).body, { stats: [] });
  await stats.setDefinitions("project:p1:scope:production", "{not json", []);
  assert.deepEqual((await call(app, "GET", `${alice.server}/stats`, { key: SECRET })).body, { stats: [] });
});

// --- a created stat and its history record are one step ----------------------------------

test("a server's write that creates a stat changes nothing when its history record fails, so sending it again is safe", async () => {
  const { app, db } = setup();
  await define(app, { version: 1, stats: [{ name: "kills", aggregation: "sum" }] });
  const alice = await signIn(app, "alice", "Alice");
  await serverWrite(app, alice, [{ name: "kills", value: 1 }]);

  db.exec("CREATE TRIGGER refuse_history BEFORE INSERT ON config_log BEGIN SELECT RAISE(ABORT, 'history unavailable'); END");
  const failed = await serverWrite(app, alice, [{ name: "kills", value: 5 }, { name: "coins", value: 1 }]);
  assert.deepEqual([failed.status, failed.body.code], [503, "not_recorded"]);
  assert.match(failed.body.error, /nothing was changed/i);
  assert.doesNotMatch(JSON.stringify(failed.body), /history unavailable|config_log/, "no internals");
  assert.deepEqual(await definedNames(app), ["kills"], "the stat was not created");
  const values = () => call(app, "GET", `${alice.server}/stats`, { key: SECRET }).then((r) => held(r.body).map((s: any) => [s.name, s.value]));
  assert.deepEqual(await values(), [["kills", 1]], "the sum was not applied");
  // A write that creates nothing records nothing, so it is not held up by the history.
  assert.equal((await serverWrite(app, alice, [{ name: "kills", value: 1 }])).status, 200);

  db.exec("DROP TRIGGER refuse_history");
  const again = await serverWrite(app, alice, [{ name: "kills", value: 5 }, { name: "coins", value: 1 }]);
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.deepEqual(await values(), [["kills", 7], ["coins", 1]], "sent twice, counted once");
  assert.deepEqual(await history(app), [["stats", "created", "coins", "server_key"], ["stats", "replaced", null, "admin_key"]]);
});

test("an app given a stats store must be given the history it records into", () => {
  const db = openDatabase(":memory:");
  const base = {
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
  };
  assert.throws(() => createApp({ ...base, stats: createSqliteStatsStore(db) }), /history/);
  assert.throws(() => createApp({ ...base, configLog: createSqliteConfigLog(db) }), /history/);
});
