import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteInventoryStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";
import { MAX_SEASONS, SEASONS_SCHEMA, startedChanges, validateSeasons } from "../src/seasons.ts";

// The season calendar (src/seasons.ts): one per project and scope, configured with the admin key, read by players.
// A season that started is never removed or renamed and keeps its start; a running one's end moves only ahead.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_ADMIN = "ak_other";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const DAY = 86_400_000;

const CALENDAR = {
  version: 1,
  seasons: [
    { name: "s2", startsAt: "2027-02-01T00:00:00Z", endsAt: "2027-03-01T00:00:00Z" },
    { name: "s1", startsAt: "2026-12-01T00:00:00Z", endsAt: "2027-01-01T00:00:00Z", description: "Winter" },
  ],
};
const S1 = { name: "s1", startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-01-01T00:00:00.000Z", description: "Winter" };
const S2 = { name: "s2", startsAt: "2027-02-01T00:00:00.000Z", endsAt: "2027-03-01T00:00:00.000Z" };

function setup() {
  const db = openDatabase(":memory:");
  let clock = Date.parse("2026-11-20T00:00:00Z");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_ADMIN, "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    inventory: createSqliteInventoryStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => new Date(clock),
  });
  return { app, db, setClock: (iso: string) => void (clock = Date.parse(iso)) };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.8" });
  return { status: response.status, body: (await response.json()) as any };
}

const put = (app: App, body: unknown) => call(app, "PUT", "/api/admin/seasons", { key: ADMIN, body });
const withSeasons = (...seasons: unknown[]) => ({ version: 1, seasons });

test("the schema and the validator agree on which fields a season has; the calendar is kept in order of start", () => {
  assert.deepEqual(Object.keys(SEASONS_SCHEMA.properties).sort(), ["seasons", "version"]);
  assert.deepEqual(Object.keys(SEASONS_SCHEMA.properties.seasons.items.properties).sort(), ["description", "endsAt", "name", "startsAt"]);
  const checked = validateSeasons(CALENDAR);
  assert.ok(checked.ok);
  assert.deepEqual(checked.calendar.seasons, [S1, S2]);
  const base = CALENDAR.seasons[1];
  const cases: [string, unknown, string][] = [
    ["not an object", 42, ""],
    ["an unknown field", { ...CALENDAR, color: 1 }, "/color"],
    ["another version", { ...CALENDAR, version: 2 }, "/version"],
    ["no list", { version: 1, seasons: {} }, "/seasons"],
    ["too many", withSeasons(...Array.from({ length: MAX_SEASONS + 1 }, (_, i) => ({ name: `s${i}`, startsAt: new Date(Date.UTC(2030, 0, 1 + 2 * i)).toISOString(), endsAt: new Date(Date.UTC(2030, 0, 2 + 2 * i)).toISOString() }))), "/seasons"],
    ["a season that is no object", withSeasons(7), "/seasons/0"],
    ["a season's unknown field", withSeasons({ ...base, theme: "x" }), "/seasons/0/theme"],
    ["a name off the rule", withSeasons({ ...base, name: "season one!" }), "/seasons/0/name"],
    ["a name twice", withSeasons(base, { ...base, name: "s1", startsAt: "2027-02-01T00:00:00Z", endsAt: "2027-03-01T00:00:00Z" }), "/seasons/1/name"],
    ["a date without a time", withSeasons({ ...base, startsAt: "2026-12-01" }), "/seasons/0/startsAt"],
    ["a day that does not exist", withSeasons({ ...base, startsAt: "2026-02-30T00:00:00Z" }), "/seasons/0/startsAt"],
    ["a time not in UTC", withSeasons({ ...base, endsAt: "2027-01-01T00:00:00+01:00" }), "/seasons/0/endsAt"],
    ["a time that is no text", withSeasons({ ...base, endsAt: 1798761600000 }), "/seasons/0/endsAt"],
    ["an end before the start", withSeasons({ ...base, endsAt: "2026-11-01T00:00:00Z" }), "/seasons/0/endsAt"],
    ["longer than a year", withSeasons({ ...base, endsAt: "2027-12-03T00:00:00Z" }), "/seasons/0/endsAt"],
    ["a description too long", withSeasons({ ...base, description: "x".repeat(201) }), "/seasons/0/description"],
    ["overlapping seasons", withSeasons(base, { name: "s9", startsAt: "2026-12-31T00:00:00Z", endsAt: "2027-02-01T00:00:00Z" }), "/seasons/1/startsAt"],
  ];
  for (const [what, input, path] of cases) {
    const result = validateSeasons(input);
    assert.ok(!result.ok && result.problems.some((p) => p.path === path), `${what}: ${JSON.stringify(result)}`);
  }
  // A season may start the moment the one before ends.
  assert.ok(validateSeasons(withSeasons(base, { name: "s9", startsAt: "2027-01-01T00:00:00Z", endsAt: "2027-02-01T00:00:00Z" })).ok);
});

test("the admin key sets the calendar in a published schema, recorded in the configuration history; players read where it is", async () => {
  const { app, setClock } = setup();
  assert.deepEqual((await call(app, "GET", "/api/admin/seasons", { key: ADMIN })).body, { definitions: { version: 1, seasons: [] }, isDefault: true });
  assert.deepEqual((await call(app, "GET", "/api/schema/seasons")).body, JSON.parse(JSON.stringify(SEASONS_SCHEMA)));
  const saved = await put(app, CALENDAR);
  assert.deepEqual(saved.body, { definitions: { version: 1, seasons: [S1, S2] }, isDefault: false });
  assert.deepEqual((await call(app, "GET", "/api/admin/seasons", { key: ADMIN })).body, saved.body);
  const history = (await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records;
  assert.deepEqual([history[0].area, history[0].action], ["seasons", "replaced"]);
  const invalid = await put(app, withSeasons({ name: "x" }));
  assert.deepEqual([invalid.status, invalid.body.code, invalid.body.schema], [400, "invalid_seasons", "/api/schema/seasons"]);
  // Only the admin key; another project's admin key sees its own (none).
  for (const key of [PUBLIC, SECRET]) assert.equal((await call(app, "PUT", "/api/admin/seasons", { key, body: CALENDAR })).status, 403);
  assert.equal((await call(app, "GET", "/api/admin/seasons", { key: OTHER_ADMIN })).body.isDefault, true);
  // Players: the season running, the next one, and the last one ended, with a session.
  const auth = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId: "alice", displayName: "alice" } } });
  const session = auth.body.sessionToken;
  const read = async () => (await call(app, "GET", "/api/seasons", { session })).body;
  assert.deepEqual(await read(), { at: "2026-11-20T00:00:00.000Z", current: null, upcoming: { ...S1 }, previous: null });
  setClock("2026-12-15T00:00:00Z");
  assert.deepEqual([(await read()).current.name, (await read()).upcoming.name, (await read()).previous], ["s1", "s2", null]);
  setClock("2027-01-15T00:00:00Z");
  assert.deepEqual([(await read()).current, (await read()).upcoming.name, (await read()).previous.name], [null, "s2", "s1"]);
  assert.equal((await read()).previous.description, "Winter");
  assert.equal((await call(app, "GET", "/api/seasons", { key: SECRET })).status, 403);
  assert.equal((await call(app, "GET", "/api/seasons")).status, 401);
});

test("a season that started keeps its name and start and is never removed; its end moves only ahead, and once ended never", async () => {
  const { app, setClock } = setup();
  assert.equal((await put(app, CALENDAR)).status, 200);
  setClock("2026-12-15T00:00:00Z");
  const refused = async (calendar: unknown, season: string) => {
    const res = await put(app, calendar);
    assert.deepEqual([res.status, res.body.code, res.body.season], [409, "season_started", season], JSON.stringify(calendar));
    const check = await call(app, "POST", "/api/admin/seasons/check", { key: ADMIN, body: calendar });
    assert.equal(check.body.valid, false);
    assert.equal(check.body.problems[0].code, "season_started");
  };
  await refused(withSeasons(S2), "s1");
  await refused(withSeasons({ ...S1, name: "winter" }, S2), "s1");
  await refused(withSeasons({ ...S1, startsAt: "2026-12-02T00:00:00Z" }, S2), "s1");
  await refused(withSeasons({ ...S1, endsAt: "2026-12-14T00:00:00Z" }, S2), "s1");
  await refused(withSeasons(S1, S2, { name: "s0", startsAt: "2026-11-01T00:00:00Z", endsAt: "2026-11-30T00:00:00Z" }), "s0");
  assert.equal((await call(app, "DELETE", "/api/admin/seasons", { key: ADMIN })).body.code, "season_started");
  // Moving a running season's end ahead, its description, and anything of seasons ahead: allowed; check says which started ones change.
  const moved = withSeasons({ ...S1, endsAt: "2027-01-10T00:00:00Z", description: "Long winter" }, { ...S2, startsAt: "2027-02-02T00:00:00Z" });
  const check = await call(app, "POST", "/api/admin/seasons/check", { key: ADMIN, body: moved });
  assert.deepEqual([check.body.valid, check.body.startedChanged], [true, ["s1"]]);
  assert.equal((await put(app, moved)).status, 200);
  assert.equal((await put(app, withSeasons({ ...S1, endsAt: "2027-01-10T00:00:00Z", description: "Long winter" }))).status, 200, "a season ahead is removed");
  // Ended: nothing of it moves.
  setClock("2027-01-20T00:00:00Z");
  await refused(withSeasons({ ...S1, endsAt: "2027-01-25T00:00:00Z" }), "s1");
  assert.equal((await put(app, withSeasons({ ...S1, endsAt: "2027-01-10T00:00:00Z", description: "Long winter" }, S2))).status, 200);
});

test("a full calendar never stays full: a season whose claims have closed may be removed, never one before", async () => {
  const { app, setClock } = setup();
  const WEEK = 7 * DAY;
  const first = Date.UTC(2026, 11, 1);
  const week = (i: number) => ({ name: `w${i}`, startsAt: new Date(first + i * WEEK).toISOString(), endsAt: new Date(first + (i + 1) * WEEK).toISOString() });
  const weekly = Array.from({ length: MAX_SEASONS }, (_, i) => week(i));
  assert.equal((await put(app, withSeasons(...weekly))).status, 200);
  // A year on, every season but the last ended. w0's claims closed a week after its end; w1's are still open.
  setClock(new Date(first + 2 * WEEK).toISOString());
  const next = withSeasons(...weekly.slice(1), week(MAX_SEASONS));
  const check = await call(app, "POST", "/api/admin/seasons/check", { key: ADMIN, body: next });
  assert.deepEqual([check.body.valid, check.body.prunedSeasons], [true, ["w0"]], JSON.stringify(check.body));
  assert.equal((await put(app, next)).status, 200, "w0 makes room for the next week");
  const early = await put(app, withSeasons(...weekly.slice(2), week(MAX_SEASONS), week(MAX_SEASONS + 1)));
  assert.deepEqual([early.status, early.body.code, early.body.season], [409, "season_started", "w1"], "w1's claims are still open");
  assert.match(early.body.error, /claims/);
  // Once they closed, it goes too.
  setClock(new Date(first + 3 * WEEK).toISOString());
  assert.equal((await put(app, withSeasons(...weekly.slice(2), week(MAX_SEASONS), week(MAX_SEASONS + 1)))).status, 200);
});

test("a stored calendar that cannot be read is never replaced or removed without confirm=true: what started in it is unknown", async () => {
  const { app, db, setClock } = setup();
  assert.equal((await put(app, CALENDAR)).status, 200);
  setClock("2026-12-15T00:00:00Z");
  // Whatever made it unreadable, s1 has started in it: read as no seasons, a redefinition of s1 would pass every rule.
  db.prepare("UPDATE season_calendars SET calendar = ?").run('{"version":1,"seasons":[{"name":"broken!"}]}');
  const redefined = withSeasons({ ...S1, startsAt: "2026-12-20T00:00:00Z" });
  for (const [method, body] of [["PUT", redefined], ["DELETE", undefined]] as const) {
    const res = await call(app, method, "/api/admin/seasons", { key: ADMIN, body });
    assert.deepEqual([res.status, res.body.code], [409, "seasons_unreadable"], method);
  }
  const check = await call(app, "POST", "/api/admin/seasons/check", { key: ADMIN, body: redefined });
  assert.deepEqual([check.body.valid, check.body.storedUnreadable], [true, true]);
  // With confirm=true the admin replaces it, knowingly; then it reads again, and check says so.
  const confirmed = await call(app, "PUT", "/api/admin/seasons?confirm=true", { key: ADMIN, body: withSeasons(S1, S2) });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await call(app, "POST", "/api/admin/seasons/check", { key: ADMIN, body: withSeasons(S1, S2) })).body.storedUnreadable, false);
  // Any other value, or another parameter, is refused.
  assert.equal((await call(app, "PUT", "/api/admin/seasons?confirm=yes", { key: ADMIN, body: withSeasons(S1, S2) })).body.code, "invalid_confirm");
  assert.equal((await call(app, "PUT", "/api/admin/seasons?force=true", { key: ADMIN, body: withSeasons(S1, S2) })).body.code, "unknown_parameter");
});

test("startedChanges names the passes' moves: only a running season's end", () => {
  const before = { version: 1 as const, seasons: [S1, S2] };
  const after = { version: 1 as const, seasons: [{ ...S1, endsAt: "2027-01-10T00:00:00.000Z" }, { ...S2, endsAt: "2027-03-05T00:00:00.000Z" }] };
  const { refused, moves } = startedChanges(before, after, new Date("2026-12-15T00:00:00Z"));
  assert.deepEqual(refused, []);
  assert.deepEqual(moves, [{ season: "s1", from: S1.endsAt, to: "2027-01-10T00:00:00.000Z" }]);
  void DAY;
});
