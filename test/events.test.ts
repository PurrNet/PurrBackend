import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { EVENT_TYPES, EVENTS_SCHEMA } from "../src/events/catalog.ts";
import { conditionHolds, PAUSE_RULE_AFTER_FAILURES, RULES_SCHEMA, validateRules } from "../src/events/rules.ts";
import { grantKey, mintGrant, readGrant } from "../src/functions/grant.ts";
import { SIGNATURE_HEADER, verifySignature } from "../src/functions/signing.ts";
import { createSqliteEventStore } from "../src/local/events.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFunctionSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
} from "../src/local/stores.ts";
import type { OutboundRequest, OutboundResponse } from "../src/outbound/http.ts";
import type { EventStore, FunctionSettingsStore, ObjectStorage } from "../src/ports.ts";

// Events and rules: the backend raises an event after a change it stored, a scope's rules pick
// which of its functions to call about it, and `runDueEvents` (a timer in main.ts) delivers them.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 11);
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

function answer(status: number, body: unknown): OutboundResponse {
  return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? ADMIN}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function setup(options: { settings?: (inner: FunctionSettingsStore) => FunctionSettingsStore } = {}) {
  const db = openDatabase(":memory:");
  const settings = createMemoryFunctionSettingsStore();
  const clock = { now: new Date("2026-12-02T12:00:00.000Z") };
  const sent: Record<string, any>[] = [];
  const keys: Record<string, string> = {};
  const state = { endpoint: (_body: Record<string, any>): OutboundResponse | Promise<OutboundResponse> => answer(200, { result: { ok: true } }) };
  const events: EventStore = createSqliteEventStore(db);
  const app: App = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => clock.now,
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    functions: {
      key: SEALING,
      events,
      settings: options.settings ? options.settings(settings) : settings,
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
    functions: [{ name: "onKills", callers: "servers" }, { name: "forPlayers" }, { name: "both", callers: "any", argsMaxBytes: 64 }],
  };
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/stats", { body: { version: 1, stats: [{ name: "kills", aggregation: "sum" }] } })).status, 200);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  return { app, clock, sent, state, events, alice, bob };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { key: PUBLIC, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const putRules = (app: App, rules: unknown[], scope?: string) => call(app, "PUT", "/api/admin/events/rules", { body: { version: 1, rules }, scope });
const serverStats = (app: App, playerId: string, updates: { name: string; value: number }[], key = SECRET) =>
  call(app, "POST", `/api/server/players/${encodeURIComponent(playerId)}/stats`, { key, body: { updates } });
const kills100 = {
  name: "slayer",
  event: "stat.changed",
  when: [
    { field: "stat", op: "eq", value: "kills" },
    { field: "value", op: "gte", value: 100 },
    { field: "previous", op: "lt", value: 100 },
  ],
  function: "onKills",
  args: { badge: "slayer" },
};

// ---- Definitions ----

test("the rules' schema and validator name the same fields, and every catalog type is published", () => {
  const items = RULES_SCHEMA.properties.rules.items;
  const full = {
    name: "r",
    event: "stat.changed",
    when: [{ field: "stat", op: "eq", value: "kills" }],
    function: "f",
    args: { a: 1 },
    perPlayerPerMinute: 3,
    enabled: false,
    description: "note",
  };
  assert.deepEqual(Object.keys(items.properties).sort(), Object.keys(full).sort());
  assert.deepEqual(Object.keys(items.properties.when.items.properties).sort(), ["field", "op", "value"]);
  assert.ok(validateRules({ version: 1, rules: [full] }).ok);
  assert.deepEqual(EVENTS_SCHEMA.types.map((t) => t.type), EVENT_TYPES.map((t) => t.type));
});

test("a rule is refused for a field its event does not have, a number operator on text, or an unknown field", () => {
  const bad = (rule: Record<string, unknown>) => {
    const checked = validateRules({ version: 1, rules: [{ name: "r", event: "stat.changed", function: "f", ...rule }] });
    return checked.ok ? [] : checked.problems.map((p) => p.path);
  };
  assert.deepEqual(bad({ when: [{ field: "item", op: "eq", value: "x" }] }), ["/rules/0/when/0/field"], "inventory's field on a stat event");
  for (const field of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(bad({ when: [{ field, op: "eq", value: 1 }] }), ["/rules/0/when/0/field"], `${field}: an object's own name is no field`);
  }
  assert.deepEqual(bad({ when: [{ field: "stat", op: "gt", value: 3 }] }), ["/rules/0/when/0/op"]);
  assert.deepEqual(bad({ when: [{ field: "value", op: "eq", value: "ten" }] }), ["/rules/0/when/0/value"]);
  assert.deepEqual(bad({ when: [{ field: "value", op: "eq", value: null }] }), ["/rules/0/when/0/value"], "value is never null");
  assert.deepEqual(bad({ when: [{ field: "previous", op: "eq", value: null }] }), [], "previous may be null");
  assert.deepEqual(bad({ when: [{ field: "entity.type", op: "eq", value: "characters" }] }), []);
  assert.deepEqual(bad({ event: "payment.paid", when: [{ field: "entity.type", op: "exists", value: true }] }), ["/rules/0/when/0/field"], "no entity on payments");
  assert.deepEqual(bad({ event: "custom.matchEnd", when: [{ field: "mode", op: "in", value: ["ranked", 2] }] }), [], "a custom event's own field");
  assert.deepEqual(bad({ event: "custom.bad-name" }), ["/rules/0/event"]);
  assert.deepEqual(bad({ event: "nope" }), ["/rules/0/event"]);
  assert.deepEqual(bad({ perPlayerPerMinute: 61 }), ["/rules/0/perPlayerPerMinute"]);
  assert.deepEqual(bad({ extra: 1 }), ["/rules/0/extra"]);
  const twice = validateRules({ version: 1, rules: [{ name: "r", event: "player.deleted", function: "f" }, { name: "r", event: "player.deleted", function: "f" }] });
  assert.equal(twice.ok, false);
});

test("a condition never matches a missing field or another type, except ne", () => {
  const event = { data: { stat: "kills", value: 5, previous: null }, entity: null };
  assert.equal(conditionHolds({ field: "value", op: "gt", value: 4 }, event), true);
  assert.equal(conditionHolds({ field: "stat", op: "gt", value: 4 }, event), false);
  assert.equal(conditionHolds({ field: "missing", op: "eq", value: 5 }, event), false);
  assert.equal(conditionHolds({ field: "missing", op: "ne", value: 5 }, event), true);
  assert.equal(conditionHolds({ field: "previous", op: "eq", value: null }, event), true);
  assert.equal(conditionHolds({ field: "previous", op: "exists", value: false }, event), true);
  assert.equal(conditionHolds({ field: "stat", op: "in", value: ["deaths", "kills"] }, event), true);
  assert.equal(conditionHolds({ field: "toString", op: "exists", value: true }, { data: {}, entity: null }), false, "never an inherited property");
});

// ---- Admin ----

test("the admin key sets the rules; each must call a server function with arguments it takes; other keys are refused", async () => {
  const { app } = await setup();
  for (const key of [PUBLIC, SECRET]) assert.equal((await call(app, "GET", "/api/admin/events/rules", { key })).status, 403);
  assert.deepEqual((await call(app, "GET", "/api/admin/events/rules")).body, { version: 1, revision: null, rules: [] });
  const players = await putRules(app, [{ ...kills100, function: "forPlayers" }]);
  assert.deepEqual([players.status, players.body.code, players.body.problems[0].path], [400, "invalid_rules", "/rules/0/function"]);
  const missing = await putRules(app, [{ ...kills100, function: "gone" }]);
  assert.equal(missing.body.problems[0].path, "/rules/0/function");
  const big = await putRules(app, [{ ...kills100, function: "both", args: { pad: "x".repeat(80) } }]);
  assert.equal(big.body.problems[0].path, "/rules/0/args");
  const check = await call(app, "POST", "/api/admin/events/rules/check", { body: { version: 1, rules: [kills100] } });
  assert.equal(check.body.valid, true);
  const saved = await putRules(app, [kills100]);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual([saved.body.revision, saved.body.rules[0].perPlayerPerMinute, saved.body.rules[0].counts.delivered], [1, 10, 0]);
  const history = await call(app, "GET", "/api/admin/config-log");
  assert.ok(history.body.records.some((r: any) => r.area === "functions" && r.key === "rules"), "recorded in the history");
  assert.equal((await call(app, "GET", "/api/admin/events/rules", { scope: "editor" })).body.rules.length, 0, "another scope's");
  assert.equal((await call(app, "DELETE", "/api/admin/events/rules")).body.deleted, true);
  assert.equal((await call(app, "GET", "/api/schema/events/rules", { key: PUBLIC })).status, 200);
  assert.equal((await call(app, "GET", "/api/schema/events", { key: PUBLIC })).body.types.length, EVENT_TYPES.length);
});

// ---- Delivery ----

test("a stat crossing a rule's line calls its function for that player, with the event and a grant marked as a rule's", async () => {
  const { app, sent, alice, clock } = await setup();
  await putRules(app, [kills100]);
  assert.equal((await serverStats(app, alice.playerId, [{ name: "kills", value: 60 }])).status, 200);
  assert.equal(await app.runDueEvents(), 0, "below the line: nothing queued");
  assert.equal((await serverStats(app, alice.playerId, [{ name: "kills", value: 50 }])).status, 200);
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(sent.length, 1);
  const body = sent[0];
  assert.deepEqual([body.function, body.caller, body.playerId, body.rule, body.args], ["onKills", "server", alice.playerId, "slayer", { badge: "slayer" }]);
  assert.deepEqual(
    { ...body.event, id: undefined, at: undefined },
    { id: undefined, at: undefined, type: "stat.changed", playerId: alice.playerId, entity: null, source: "server", data: { stat: "kills", previous: 60, value: 110, period: "all" } }
  );
  assert.match(body.event.id, /^evt_/);
  const grant = readGrant(grantKey(SEALING), body.grant, clock.now.getTime());
  assert.deepEqual([grant?.playerId, grant?.fromRule], [alice.playerId, true]);
  assert.equal((await serverStats(app, alice.playerId, [{ name: "kills", value: 5 }])).status, 200);
  assert.equal(await app.runDueEvents(), 0, "past the line already: previous is not below 100");
  const rules = await call(app, "GET", "/api/admin/events/rules");
  assert.equal(rules.body.rules[0].counts.delivered, 1);
  const runs = await call(app, "GET", "/api/admin/events/rules/slayer/runs");
  assert.deepEqual(Object.keys(runs.body.runs[0]).sort(), ["at", "attempt", "durationMs", "functionError", "name", "outcome", "trigger"], "no player, no event data");
});

test("what a rule's function writes with its grant sets off no rules, so a rule never calls itself", async () => {
  const { app, sent, state, alice } = await setup();
  await putRules(app, [{ name: "every", event: "stat.changed", function: "onKills" }]);
  state.endpoint = async (body) => {
    // The function adds a kill with the grant it was given: a write like any server's, but a rule's own.
    const res = await serverStats(app, body.playerId, [{ name: "kills", value: 1 }], body.grant);
    assert.equal(res.status, 200, res.text);
    return answer(200, { result: null });
  };
  await serverStats(app, alice.playerId, [{ name: "kills", value: 1 }]);
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(await app.runDueEvents(), 0, "the function's own write queued nothing");
  assert.equal(sent.length, 1);
});

test("a grant cannot be made into a rule's by changing its payload", () => {
  const key = grantKey(SEALING);
  const token = mintGrant(key, { projectId: "p1", scope: "production", playerId: "device:a", generation: "", callId: "call_x", expiresAt: 1000 });
  assert.equal(readGrant(key, token, 0)?.fromRule, undefined);
  const [payload, mac] = token.slice(3).split(".");
  const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), r: 1 })).toString("base64url");
  assert.equal(readGrant(key, `fg_${changed}.${mac}`, 0), null);
  const marked = mintGrant(key, { projectId: "p1", scope: "production", playerId: "device:a", generation: "", callId: "call_x", expiresAt: 1000, fromRule: true });
  assert.equal(readGrant(key, marked, 0)?.fromRule, true);
});

test("a server's custom event reaches the rules that wait for it; players cannot send one; the answer is the same without rules", async () => {
  const { app, sent, alice } = await setup();
  const event = (body: unknown, key = SECRET) => call(app, "POST", "/api/server/events", { key, body });
  const before = await event({ name: "matchEnd", playerId: alice.playerId, data: { mode: "ranked" } });
  assert.equal(before.status, 202);
  assert.deepEqual(Object.keys(before.body).sort(), ["id", "type"]);
  await putRules(app, [{ name: "ranked", event: "custom.matchEnd", when: [{ field: "mode", op: "eq", value: "ranked" }], function: "both" }]);
  assert.equal((await event({ name: "matchEnd", playerId: alice.playerId, data: { mode: "casual" } })).status, 202);
  const sentEvent = await event({ name: "matchEnd", playerId: alice.playerId, data: { mode: "ranked" } });
  assert.equal(await app.runDueEvents(), 1);
  assert.deepEqual([sent[0].event.id, sent[0].event.type, sent[0].event.data, sent[0].event.source], [sentEvent.body.id, "custom.matchEnd", { mode: "ranked" }, "server"]);
  assert.equal((await event({ name: "matchEnd" }, PUBLIC)).status, 403);
  assert.equal((await event({ name: "matchEnd" }, ADMIN)).status, 403);
  assert.equal((await event({ name: "bad.name" })).body.code, "invalid_event");
  assert.equal((await event({ name: "x", data: [1] })).body.code, "invalid_event");
  assert.equal((await event({ name: "x", data: { pad: "x".repeat(5000) } })).body.code, "event_too_large");
  assert.equal((await event({ name: "x", extra: 1 })).body.code, "unknown_field");
  assert.equal((await event({ name: "x", playerId: "nobody" })).body.code, "invalid_player_id");
  // About nobody: the function gets no player and no grant.
  await putRules(app, [{ name: "any", event: "custom.tick", function: "both" }]);
  await event({ name: "tick" });
  assert.equal(await app.runDueEvents(), 1);
  assert.deepEqual([sent[1].playerId, sent[1].grant], [null, null]);
});

test("a delivery that could not be made is tried again later; the studio's own error is not; failures in a row pause the rule", async () => {
  const { app, sent, state, alice, clock } = await setup();
  await putRules(app, [{ name: "every", event: "custom.ping", function: "both", perPlayerPerMinute: 60 }]);
  const ping = () => call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  state.endpoint = () => answer(500, { nope: true });
  await ping();
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(await app.runDueEvents(), 0, "waits for its retry");
  clock.now = new Date(clock.now.getTime() + 61_000);
  state.endpoint = () => answer(200, { error: "not_today" });
  assert.equal(await app.runDueEvents(), 1, "tried again after a minute");
  assert.equal(sent.length, 2);
  clock.now = new Date(clock.now.getTime() + 3 * 3600_000);
  assert.equal(await app.runDueEvents(), 0, "a function_error is the studio's answer: not tried again");
  const runs = (await call(app, "GET", "/api/admin/events/rules/every/runs")).body;
  assert.deepEqual(runs.runs.map((r: any) => [r.outcome, r.attempt]), [["function_error", 2], ["function_failed", 1]]);
  assert.equal(runs.counts.delivered, 1);

  // A rule whose function is gone fails each time; after enough in a row it is paused and its deliveries wait.
  state.endpoint = () => answer(200, { result: null });
  await call(app, "PUT", "/api/admin/functions", {
    body: { ...(await call(app, "GET", "/api/admin/functions")).body.registry, functions: [{ name: "onKills", callers: "servers" }] },
  });
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) await ping();
  await app.runDueEvents();
  const paused = (await call(app, "GET", "/api/admin/events/rules")).body.rules[0];
  assert.ok(paused.pausedAt, "paused");
  assert.equal(paused.failures, PAUSE_RULE_AFTER_FAILURES);
  await ping();
  assert.equal(await app.runDueEvents(), 0, "a paused rule queues and delivers nothing");
});

test("saving the rules keeps an unchanged rule's counts and pause; a changed rule starts fresh", async () => {
  const { app, alice } = await setup();
  const kept ={ name: "kept", event: "custom.ping", function: "both", perPlayerPerMinute: 60 };
  const changed = { name: "changed", event: "custom.ping", function: "both", perPlayerPerMinute: 60 };
  const gone = { name: "gone", event: "custom.ping", function: "both", perPlayerPerMinute: 60 };
  assert.equal((await putRules(app, [kept, changed, gone])).status, 200);
  // Their function goes away: each delivery fails, and enough in a row pause both rules.
  const registry = (await call(app, "GET", "/api/admin/functions")).body.registry;
  await call(app, "PUT", "/api/admin/functions", { body: { ...registry, functions: [{ name: "onKills", callers: "servers" }] } });
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  }
  await app.runDueEvents();
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry })).status, 200, "the function is back");
  const before = new Map((await call(app, "GET", "/api/admin/events/rules")).body.rules.map((r: any) => [r.name, r]));
  for (const name of ["kept", "changed"]) assert.ok((before.get(name) as any).pausedAt, `${name} paused`);

  // The same definition written out in full (its defaults named, its keys in another order) is unchanged.
  const same = { enabled: true, args: null, when: [], perPlayerPerMinute: 60, function: "both", event: "custom.ping", name: "kept" };
  const saved = await putRules(app, [same, { ...changed, perPlayerPerMinute: 30 }, { ...gone, name: "added" }]);
  assert.equal(saved.status, 200, saved.text);
  const shown = new Map(saved.body.rules.map((r: any) => [r.name, r]));
  const listed = new Map((await call(app, "GET", "/api/admin/events/rules")).body.rules.map((r: any) => [r.name, r]));
  for (const rules of [shown, listed]) {
    const k = rules.get("kept") as any;
    const b = before.get("kept") as any;
    assert.deepEqual([k.pausedAt, k.failures, k.counts], [b.pausedAt, PAUSE_RULE_AFTER_FAILURES, b.counts], "an unchanged rule keeps its state");
    for (const name of ["changed", "added"]) {
      const r = rules.get(name) as any;
      assert.deepEqual([r.pausedAt, r.failures, r.counts], [null, 0, { delivered: 0, failed: 0, droppedCap: 0, droppedFull: 0 }], `${name} starts fresh`);
    }
    assert.equal(rules.has("gone"), false);
  }
});

test("a paused rule is resumed by its own route: counts kept, events reach it again; nothing else changes", async () => {
  const { app, sent, alice } = await setup();
  const rule = { name: "pinger", event: "custom.ping", function: "both", perPlayerPerMinute: 60 };
  const other = { name: "other", event: "custom.ping", function: "both", perPlayerPerMinute: 60 };
  assert.equal((await putRules(app, [rule, other])).status, 200);
  const registry = (await call(app, "GET", "/api/admin/functions")).body.registry;
  await call(app, "PUT", "/api/admin/functions", { body: { ...registry, functions: [{ name: "onKills", callers: "servers" }] } });
  for (let i = 0; i < PAUSE_RULE_AFTER_FAILURES; i++) {
    await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  }
  await app.runDueEvents();
  await call(app, "PUT", "/api/admin/functions", { body: registry });
  const before = (await call(app, "GET", "/api/admin/events/rules")).body;
  const pinger = before.rules.find((r: any) => r.name === "pinger");
  assert.ok(pinger.pausedAt, "paused");
  const sentBefore = sent.length;

  const resumed = await call(app, "POST", "/api/admin/events/rules/pinger/resume");
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual([resumed.body.rule.name, resumed.body.rule.pausedAt, resumed.body.rule.failures], ["pinger", null, 0]);
  assert.deepEqual(resumed.body.rule.counts, pinger.counts, "its counts are kept");
  const after = (await call(app, "GET", "/api/admin/events/rules")).body;
  assert.equal(after.revision, before.revision, "the rules themselves were not saved again");
  assert.deepEqual(after.rules.find((r: any) => r.name === "other"), before.rules.find((r: any) => r.name === "other"), "another rule is untouched");
  // Events from now on reach it at once (no cached "paused" in the way).
  await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  await app.runDueEvents();
  assert.ok(sent.length > sentBefore, "it is delivered to again");

  for (const [path, code] of [["/api/admin/events/rules/missing/resume", 404], ["/api/admin/events/rules/pinger/resume", 200]] as const) {
    assert.equal((await call(app, "POST", path)).status, code, path);
  }
  assert.equal((await call(app, "GET", "/api/admin/events/rules/pinger/resume")).status, 405);
  assert.equal((await call(app, "POST", "/api/admin/events/rules/pinger/resume", { key: SECRET })).status, 403, "the admin key only");
});

test("each rule's calls per player per minute are capped; past it the event is dropped for that rule and counted", async () => {
  const { app, sent, alice, bob } = await setup();
  await putRules(app, [{ name: "every", event: "custom.ping", function: "both", perPlayerPerMinute: 2 }]);
  for (let i = 0; i < 4; i++) await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: bob.playerId } });
  assert.equal(await app.runDueEvents(), 3);
  assert.equal(sent.filter((s) => s.playerId === alice.playerId).length, 2);
  assert.equal((await call(app, "GET", "/api/admin/events/rules")).body.rules[0].counts.droppedCap, 2);
});

test("a player's waiting events are in their export, go with their account, and player.deleted reaches the studio with no grant", async () => {
  const { app, sent, alice } = await setup();
  await putRules(app, [
    { name: "pinged", event: "custom.ping", function: "both" },
    { name: "forget", event: "player.deleted", function: "both" },
  ]);
  await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  const exported = await call(app, "GET", "/api/player/export", { key: PUBLIC, session: alice.session });
  assert.deepEqual(exported.body.events.pending.map((p: any) => [p.rule, p.type]), [["pinged", "custom.ping"]]);
  const gone = await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session });
  assert.equal(gone.status, 200, gone.text);
  assert.equal(await app.runDueEvents(), 1, "only player.deleted is left");
  assert.deepEqual([sent[0].rule, sent[0].event.type, sent[0].playerId, sent[0].grant, sent[0].event.playerId], ["forget", "player.deleted", null, null, alice.playerId]);
});

test("a delivery queued for an account that was deleted since is dropped, not called", async () => {
  const { app, sent, alice, events, clock } = await setup();
  await putRules(app, [{ name: "pinged", event: "custom.ping", function: "both" }]);
  // Queued under an older generation, as a late write would leave it. On the test's clock: the real one runs ahead of
  // it, and an entry queued in its future is not due yet.
  await events.enqueue("project:p1:scope:production", alice.playerId, [{ rule: "pinged", event: JSON.stringify({ id: "evt_x", type: "custom.ping", at: "", playerId: alice.playerId, entity: null, source: "server", data: {} }) }], {
    at: clock.now.toISOString(),
    max: 100,
    generation: "999",
  });
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(sent.length, 0, "never called");
});

test("a delivery whose account is deleted and signed in again while it is sent never gets a grant for the new account", async () => {
  // The worker used to check the event's generation, then minted the grant for whatever
  // generation the id had by then, so a rule's function could act on the id's next account.
  const hook = { run: null as null | (() => Promise<void>) };
  const { app, sent, alice } = await setup({
    settings: (inner) => ({
      ...inner,
      async get(ownerId) {
        const run = hook.run;
        hook.run = null;
        if (run) await run();
        return inner.get(ownerId);
      },
    }),
  });
  await putRules(app, [{ name: "pinged", event: "custom.ping", function: "both" }]);
  await call(app, "POST", "/api/server/events", { key: SECRET, body: { name: "ping", playerId: alice.playerId } });
  hook.run = async () => {
    // Between the worker's check and its call: the account goes, and the id signs in again as a new account.
    const gone = await call(app, "DELETE", `/api/server/players/${encodeURIComponent(alice.playerId)}`, { key: SECRET });
    assert.equal(gone.status, 200, gone.text);
    assert.equal((await signIn(app, "alice")).playerId, alice.playerId);
  };
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(hook.run, null, "the deletion ran during the delivery");
  assert.ok(sent.every((s) => s.grant === null), "no grant reached the function");
});

test("friends, trades and inventory raise their events; a player's own write is marked as theirs", async () => {
  const { app, sent, alice, bob } = await setup();
  await call(app, "PUT", "/api/admin/items", { body: { version: 1, items: [{ name: "gold", kind: "currency" }, { name: "potion", maxStack: 10, price: { gold: 5 } }] } });
  await putRules(app, [
    { name: "friends", event: "friend.added", function: "both" },
    { name: "bought", event: "inventory.changed", when: [{ field: "op", op: "eq", value: "purchase" }], function: "both" },
  ]);
  await call(app, "PUT", `/api/player/friends/${encodeURIComponent(bob.playerId)}`, { key: PUBLIC, session: alice.session });
  assert.equal(await app.runDueEvents(), 0, "a request is not a friendship");
  await call(app, "POST", `/api/player/friends/${encodeURIComponent(alice.playerId)}/accept`, { key: PUBLIC, session: bob.session });
  assert.equal(await app.runDueEvents(), 2, "one for each");
  assert.deepEqual(sent.map((s) => [s.playerId, s.event.data.with]).sort(), [[alice.playerId, bob.playerId], [bob.playerId, alice.playerId]].sort());
  await call(app, "PUT", `/api/player/friends/${encodeURIComponent(bob.playerId)}`, { key: PUBLIC, session: alice.session });
  assert.equal(await app.runDueEvents(), 0, "friends already: nothing new");

  await call(app, "POST", `/api/server/players/${encodeURIComponent(alice.playerId)}/inventory`, { key: SECRET, body: { operations: [{ op: "grant", item: "gold", amount: 20 }] } });
  const bought = await call(app, "POST", "/api/player/inventory", { key: PUBLIC, session: alice.session, body: { operations: [{ op: "purchase", item: "potion", amount: 2 }] } });
  assert.equal(bought.status, 200, bought.text);
  assert.equal(await app.runDueEvents(), 1, "the grant waits for no rule");
  const last = sent[sent.length - 1].event;
  assert.deepEqual([last.source, last.data], ["player", { op: "purchase", item: "potion", delta: 2, count: 2 }]);
});

test("Test delivers a made-up event now, with no grant, and is recorded as a test", async () => {
  const { app, sent, alice } = await setup();
  await putRules(app, [kills100]);
  const res = await call(app, "POST", "/api/admin/events/rules/slayer/test", { body: { playerId: alice.playerId, data: { stat: "kills", value: 100 } } });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual([res.body.run.outcome, res.body.run.trigger, res.body.event.source], ["ok", "test", "test"]);
  assert.deepEqual([sent[0].grant, sent[0].event.playerId], [null, alice.playerId]);
  assert.equal((await call(app, "POST", "/api/admin/events/rules/nope/test", { body: {} })).status, 404);
  assert.equal((await call(app, "POST", "/api/admin/events/rules/slayer/test", { body: { playerId: "x" } })).body.code, "invalid_player_id");
});
