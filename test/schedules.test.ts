import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { SIGNATURE_HEADER, verifySignature } from "../src/functions/signing.ts";
import { cronNext, MIN_INTERVAL_MINUTES, nextRunAfter, parseCron, PAUSE_AFTER_FAILURES, SCHEDULES_SCHEMA, validateSchedules } from "../src/functions/schedules.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { createMemoryScheduleStore, createSqliteScheduleStore } from "../src/local/schedules.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import type { OutboundRequest, OutboundResponse } from "../src/outbound/http.ts";
import type { ObjectStorage, ScheduleStore } from "../src/ports.ts";

// Scheduled functions (src/functions/schedules.ts): the admin key sets when the backend calls one of the scope's
// functions by itself, as the scope's server for no player; `runDueSchedules` (a timer in main.ts) runs what is due.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 11);
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function answer(status: number, body: unknown): OutboundResponse {
  return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
}

async function setup(options: { store?: ScheduleStore } = {}) {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-02T12:00:00.000Z") }; // a Wednesday
  const sent: Record<string, any>[] = [];
  const keys: Record<string, string> = {};
  const state = { endpoint: (_body: Record<string, any>): OutboundResponse => answer(200, { result: { rewarded: 3 } }) };
  const schedules = options.store ?? createSqliteScheduleStore(db);
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => clock.now,
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    functions: {
      key: SEALING,
      schedules,
      http: async (request: OutboundRequest) => {
        const body = JSON.parse(String(request.body));
        assert.ok(verifySignature(request.headers?.[SIGNATURE_HEADER] ?? null, String(request.body), keys, Math.floor(clock.now.getTime() / 1000)), "signed");
        if (body.function === "_ping") return answer(200, { pong: body.callId });
        sent.push(body);
        return state.endpoint(body);
      },
    },
  });
  const made = await call(app, "POST", "/api/admin/functions/signing-keys");
  keys[made.body.id] = made.body.secret;
  const registry = {
    version: 1,
    endpoint: { url: "https://functions.example.test/purr", signingKeyId: made.body.id },
    functions: [{ name: "weeklyRewards", callers: "servers", argsMaxBytes: 64 }, { name: "claimDailyReward" }, { name: "both", callers: "any" }],
  };
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry })).status, 200);
  return { app, clock, sent, state, schedules };
}

async function call(app: App, method: string, path: string, options: { key?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? ADMIN}` };
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

const weekly = { name: "weekly", function: "weeklyRewards", cron: "10 0 * * 1", args: { boards: ["kills_week"] } };
const put = (app: App, schedules: unknown[], scope?: string) => call(app, "PUT", "/api/admin/functions/schedules", { body: { version: 1, schedules }, scope });

// ---- Definitions ----

test("cron: Mondays at 00:10 UTC is next Monday from a Wednesday, and the same minute is not 'after' itself", () => {
  const cron = parseCron("10 0 * * 1");
  assert.ok(!("problem" in cron));
  assert.equal(cronNext(cron, new Date("2026-12-02T12:00:00Z"))?.toISOString(), "2026-12-07T00:10:00.000Z");
  assert.equal(cronNext(cron, new Date("2026-12-07T00:10:00Z"))?.toISOString(), "2026-12-14T00:10:00.000Z");
});

test("cron: lists, ranges and steps, and day-of-month or day-of-week when both are set", () => {
  const every6h = parseCron("0 */6 * * *");
  assert.ok(!("problem" in every6h));
  assert.equal(cronNext(every6h, new Date("2026-12-02T12:00:00Z"))?.toISOString(), "2026-12-02T18:00:00.000Z");
  const either = parseCron("0 9 1 * 5"); // the 1st, or any Friday
  assert.ok(!("problem" in either));
  assert.equal(cronNext(either, new Date("2026-12-02T12:00:00Z"))?.toISOString(), "2026-12-04T09:00:00.000Z");
  const sunday = parseCron("0 0 * * 7");
  assert.ok(!("problem" in sunday));
  assert.equal(cronNext(sunday, new Date("2026-12-02T12:00:00Z"))?.toISOString(), "2026-12-06T00:00:00.000Z");
});

test("cron: anything that would run more often than every few minutes, or never, is refused", () => {
  for (const expression of ["* * * * *", "0-3 * * * *", "0,58 * * * *", "*/2 * * * *"]) {
    const parsed = parseCron(expression);
    assert.ok("problem" in parsed && /too often/.test(parsed.problem), expression);
  }
  assert.ok(!("problem" in parseCron(`*/${MIN_INTERVAL_MINUTES} * * * *`)));
  for (const expression of ["0 0 31 2 *", "0 0 * *", "60 * * * *", "a b c d e", "0 0 * * 8"]) assert.ok("problem" in parseCron(expression), expression);
});

test("schedules: exactly one of cron, everyMinutes and at; bounds; unknown fields refused", () => {
  const now = new Date("2026-12-02T12:00:00Z");
  const bad = (schedule: unknown) => {
    const checked = validateSchedules({ version: 1, schedules: [schedule] }, now);
    assert.equal(checked.ok, false, JSON.stringify(schedule));
  };
  bad({ name: "a", function: "f" });
  bad({ name: "a", function: "f", cron: "0 0 * * *", everyMinutes: 60 });
  bad({ name: "a", function: "f", everyMinutes: MIN_INTERVAL_MINUTES - 1 });
  bad({ name: "a", function: "f", at: "2028-01-01T00:00:00Z" }); // more than a year ahead
  bad({ name: "a", function: "f", at: "tomorrow" });
  bad({ name: "a", function: "f", everyMinutes: 60, extra: 1 });
  bad({ name: "_hidden", function: "f", everyMinutes: 60 });
  bad({ name: "a", function: "f", everyMinutes: 60, args: "x".repeat(20_000) });
  const twice = validateSchedules({ version: 1, schedules: [{ name: "a", function: "f", everyMinutes: 60 }, { name: "a", function: "f", everyMinutes: 90 }] }, now);
  assert.equal(twice.ok, false);
  const ok = validateSchedules({ version: 1, schedules: [{ name: "b", function: "f", everyMinutes: 60 }, { name: "a", function: "f", at: "2026-12-24T18:00:00+01:00" }] }, now);
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(ok.schedules.schedules.map((s) => s.name), ["a", "b"]);
    assert.equal(ok.schedules.schedules[0].at, "2026-12-24T17:00:00.000Z");
    assert.equal(ok.schedules.schedules[0].enabled, true);
  }
});

test("schedules: the published schema and the validator know the same fields", () => {
  const item = SCHEDULES_SCHEMA.properties.schedules.items;
  const all = { name: "a", function: "f", args: 1, cron: "0 0 * * *", everyMinutes: 60, at: "2026-12-24T18:00:00Z", enabled: true, description: "d" };
  assert.deepEqual(Object.keys(item.properties).sort(), Object.keys(all).sort());
  for (const field of Object.keys(item.properties)) {
    const { [field]: _, ...rest } = all as Record<string, unknown>;
    const one = { ...rest, [`${field}X`]: 1 };
    assert.equal(validateSchedules({ version: 1, schedules: [one] }, new Date("2026-12-02T12:00:00Z")).ok, false, `${field}X is not a field`);
  }
});

test("schedules: off or a past one-time run has no next run", () => {
  const after = new Date("2026-12-02T12:00:00Z");
  assert.equal(nextRunAfter({ name: "a", function: "f", args: null, everyMinutes: 60, enabled: false }, after), null);
  assert.equal(nextRunAfter({ name: "a", function: "f", args: null, at: "2026-12-01T00:00:00.000Z", enabled: true }, after), null);
  assert.equal(nextRunAfter({ name: "a", function: "f", args: null, everyMinutes: 60, enabled: true }, after)?.toISOString(), "2026-12-02T13:00:00.000Z");
});

// ---- Admin routes ----

test("admin: a schedule must name a function of the scope that a server may call", async () => {
  const { app } = await setup();
  const missing = await put(app, [{ name: "a", function: "nope", everyMinutes: 60 }]);
  assert.deepEqual([missing.status, missing.body.code, missing.body.problems[0].path], [400, "invalid_schedules", "/schedules/0/function"]);
  const forPlayers = await put(app, [{ name: "a", function: "claimDailyReward", everyMinutes: 60 }]);
  assert.deepEqual([forPlayers.status, forPlayers.body.code], [400, "invalid_schedules"]);
  assert.match(forPlayers.body.problems[0].message, /players only/);
  const tooBig = await put(app, [{ name: "a", function: "weeklyRewards", everyMinutes: 60, args: { long: "x".repeat(100) } }]);
  assert.deepEqual([tooBig.status, tooBig.body.problems[0].path], [400, "/schedules/0/args"]);
  const ok = await put(app, [weekly, { name: "b", function: "both", everyMinutes: 30 }]);
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.body.schedules.map((s: any) => [s.name, s.nextRunAt]), [["b", "2026-12-02T12:30:00.000Z"], ["weekly", "2026-12-07T00:10:00.000Z"]]);
});

test("admin: schedules are kept per scope, and only the admin key reaches them", async () => {
  const { app } = await setup();
  assert.equal((await put(app, [weekly])).status, 200);
  const other = await call(app, "GET", "/api/admin/functions/schedules", { scope: "staging" });
  assert.deepEqual(other.body.schedules, []);
  for (const key of [SECRET, PUBLIC]) {
    const res = await call(app, "GET", "/api/admin/functions/schedules", { key });
    assert.deepEqual([res.status, res.body.code, res.body.schedules], [403, "admin_key_required", undefined]);
  }
  assert.equal((await call(app, "GET", "/api/schema/functions/schedules", { key: "none" })).status, 404);
  const schema = await call(app, "GET", "/api/schema/functions/schedules", { key: SECRET });
  assert.equal(schema.body.title, "Scheduled functions");
});

test("admin: saving again keeps a schedule's next run while its timing is the same, and starts over when it changed", async () => {
  const { app, clock } = await setup();
  await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  clock.now = new Date("2026-12-02T12:10:00.000Z");
  const same = await put(app, [{ name: "b", function: "both", everyMinutes: 30, description: "only the note changed" }]);
  assert.equal(same.body.schedules[0].nextRunAt, "2026-12-02T12:30:00.000Z");
  const changed = await put(app, [{ name: "b", function: "both", everyMinutes: 60 }]);
  assert.equal(changed.body.schedules[0].nextRunAt, "2026-12-02T13:10:00.000Z");
  const off = await put(app, [{ name: "b", function: "both", everyMinutes: 60, enabled: false }]);
  assert.equal(off.body.schedules[0].nextRunAt, null);
});

// ---- Running ----

test("a due schedule runs once as the scope's server, for no player and with no grant, and is recorded", async () => {
  const { app, clock, sent } = await setup();
  await put(app, [weekly]);
  assert.equal(await app.runDueSchedules(), 0, "not due yet");
  clock.now = new Date("2026-12-07T00:10:30.000Z");
  assert.equal(await app.runDueSchedules(), 1);
  assert.equal(await app.runDueSchedules(), 0, "not twice");
  assert.equal(sent.length, 1);
  assert.deepEqual(
    [sent[0].function, sent[0].caller, sent[0].playerId, sent[0].grant, sent[0].schedule, sent[0].projectId, sent[0].scope, sent[0].args],
    ["weeklyRewards", "server", null, null, "weekly", "p1", "production", { boards: ["kills_week"] }]
  );
  const runs = await call(app, "GET", "/api/admin/functions/schedules/weekly/runs");
  assert.deepEqual(runs.body.runs.map((r: any) => [r.trigger, r.outcome, r.at]), [["schedule", "ok", "2026-12-07T00:10:30.000Z"]]);
  assert.equal(runs.body.runs[0].result, undefined, "a run keeps no result");
  const listed = await call(app, "GET", "/api/admin/functions/schedules");
  assert.equal(listed.body.schedules[0].nextRunAt, "2026-12-14T00:10:00.000Z");
});

test("a run missed while the backend was down runs once when it is back, never a burst", async () => {
  const { app, clock, sent } = await setup();
  await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  clock.now = new Date("2026-12-02T15:00:00.000Z"); // six runs late
  assert.equal(await app.runDueSchedules(), 1);
  assert.equal(await app.runDueSchedules(), 0);
  assert.equal(sent.length, 1);
  const listed = await call(app, "GET", "/api/admin/functions/schedules");
  assert.equal(listed.body.schedules[0].nextRunAt, "2026-12-02T15:30:00.000Z");
});

test("two instances looking at once run a due schedule once (the lease)", async () => {
  const store = createMemoryScheduleStore();
  const { app, clock, sent } = await setup({ store });
  await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  clock.now = new Date("2026-12-02T12:30:00.000Z");
  const ran = await Promise.all([app.runDueSchedules(), app.runDueSchedules(), app.runDueSchedules()]);
  assert.equal(ran.reduce((a, b) => a + b, 0), 1);
  assert.equal(sent.length, 1);
});

test("a one-time run runs once and is then done", async () => {
  const { app, clock, sent } = await setup();
  await put(app, [{ name: "launch", function: "both", at: "2026-12-24T18:00:00Z" }]);
  clock.now = new Date("2026-12-24T18:00:10.000Z");
  assert.equal(await app.runDueSchedules(), 1);
  clock.now = new Date("2026-12-31T00:00:00.000Z");
  assert.equal(await app.runDueSchedules(), 0);
  assert.equal(sent.length, 1);
  assert.equal((await call(app, "GET", "/api/admin/functions/schedules")).body.schedules[0].nextRunAt, null);
});

test("the studio's own refusal is a finished run; failures in a row pause the schedule until it is saved again", async () => {
  const { app, clock, state } = await setup();
  await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  state.endpoint = () => answer(200, { error: "nothing_to_do" });
  clock.now = new Date("2026-12-02T12:30:00.000Z");
  await app.runDueSchedules();
  let listed = (await call(app, "GET", "/api/admin/functions/schedules")).body.schedules[0];
  assert.deepEqual([listed.failures, listed.pausedAt], [0, null]);
  const runs = (await call(app, "GET", "/api/admin/functions/schedules/b/runs")).body.runs;
  assert.deepEqual([runs[0].outcome, runs[0].functionError], ["function_error", "nothing_to_do"]);

  state.endpoint = () => answer(500, "boom");
  for (let i = 0; i < PAUSE_AFTER_FAILURES; i++) {
    clock.now = new Date(clock.now.getTime() + 30 * 60_000);
    assert.equal(await app.runDueSchedules(), 1, `run ${i}`);
  }
  listed = (await call(app, "GET", "/api/admin/functions/schedules")).body.schedules[0];
  assert.equal(listed.failures, PAUSE_AFTER_FAILURES);
  assert.ok(listed.pausedAt);
  assert.equal(listed.nextRunAt, null);
  clock.now = new Date(clock.now.getTime() + 60 * 60_000);
  assert.equal(await app.runDueSchedules(), 0, "paused");
  const failed = (await call(app, "GET", "/api/admin/functions/schedules/b/runs")).body.runs[0];
  assert.equal(failed.outcome, "function_failed");
  assert.equal(JSON.stringify(failed).includes("boom"), false, "nothing the endpoint said");

  const resumed = await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  assert.deepEqual([resumed.body.schedules[0].failures, resumed.body.schedules[0].pausedAt], [0, null]);
  assert.ok(resumed.body.schedules[0].nextRunAt);
});

test("a schedule whose function went away records that and does not reach the endpoint", async () => {
  const { app, clock, sent } = await setup();
  await put(app, [{ name: "b", function: "both", everyMinutes: 30 }]);
  const { registry } = (await call(app, "GET", "/api/admin/functions")).body;
  const saved = await call(app, "PUT", "/api/admin/functions", {
    body: { version: 1, endpoint: { url: registry.endpoint.url, signingKeyId: registry.endpoint.signingKeyId }, functions: [{ name: "claimDailyReward" }] },
  });
  assert.equal(saved.status, 200, saved.text);
  clock.now = new Date("2026-12-02T12:30:00.000Z");
  await app.runDueSchedules();
  assert.equal(sent.length, 0);
  assert.equal((await call(app, "GET", "/api/admin/functions/schedules/b/runs")).body.runs[0].outcome, "function_not_found");
});

test("Run now runs a schedule by hand, off ones too, without moving its next run", async () => {
  const { app, sent } = await setup();
  await put(app, [{ ...weekly, enabled: false }]);
  const run = await call(app, "POST", "/api/admin/functions/schedules/weekly/run");
  assert.equal(run.status, 200, run.text);
  assert.deepEqual([run.body.run.trigger, run.body.run.outcome], ["manual", "ok"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].schedule, "weekly");
  const missing = await call(app, "POST", "/api/admin/functions/schedules/nope/run");
  assert.deepEqual([missing.status, missing.body.code], [404, "not_found"]);
  const withBody = await call(app, "POST", "/api/admin/functions/schedules/weekly/run", { body: { args: 1 } });
  assert.equal(withBody.status, 400);
});

test("deleting the schedules removes their history, and a scope with none deletes nothing", async () => {
  const { app } = await setup();
  await put(app, [weekly]);
  await call(app, "POST", "/api/admin/functions/schedules/weekly/run");
  const deleted = await call(app, "DELETE", "/api/admin/functions/schedules");
  assert.deepEqual([deleted.status, deleted.body.deleted, deleted.body.schedules], [200, true, []]);
  const again = await call(app, "DELETE", "/api/admin/functions/schedules");
  assert.equal(again.body.deleted, false);
});
