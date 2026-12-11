import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { ALL_CUSTOM, ANALYTICS_SCHEMA, telemetryEventOf, validateAnalytics } from "../src/events/analytics.ts";
import { EVENT_TYPES, type EventEnvelope } from "../src/events/catalog.ts";
import { verifySignature, SIGNATURE_HEADER } from "../src/functions/signing.ts";
import { createSqliteEventStore } from "../src/local/events.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqliteConfigLog, createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore, createSqlitePrivacyLog, createSqliteStatsStore } from "../src/local/stores.ts";
import type { OutboundRequest, OutboundResponse } from "../src/outbound/http.ts";
import type { AnalyticsSink, EventStore, ObjectStorage } from "../src/ports.ts";
import { createWebsiteAnalyticsSink, MAX_AGE_MS } from "../src/website/analytics.ts";

// Analytics: a scope picks which of its events also go to the project's Telemetry on the
// website, where the studio charts them. The backend keeps none of them; the sink sends them within a short while.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 12);
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

type Sent = { projectId: string; playerId: string | null; events: { event_name: string; properties: Record<string, unknown>; occurred_at: string }[] };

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

async function setup(options: { sink?: boolean; wrapEvents?: (s: EventStore) => EventStore } = {}) {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-02T12:00:00.000Z") };
  const sent: Sent[] = [];
  const forgotten: string[] = [];
  const calls: Record<string, any>[] = [];
  const keys: Record<string, string> = {};
  const sink: AnalyticsSink = {
    send: (projectId, playerId, events) => void sent.push({ projectId, playerId, events: structuredClone(events) }),
    forget: (projectId, playerId) => void forgotten.push(`${projectId} ${playerId}`),
  };
  const configLog = createSqliteConfigLog(db);
  const app: App = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    privacy: createSqlitePrivacyLog(db),
    stats: createSqliteStatsStore(db),
    configLog,
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => clock.now,
    ...(options.sink === false ? {} : { analytics: sink }),
    functions: {
      key: SEALING,
      events: (options.wrapEvents ?? ((s) => s))(createSqliteEventStore(db)),
      http: async (request: OutboundRequest) => {
        const body = JSON.parse(String(request.body));
        assert.ok(verifySignature(request.headers?.[SIGNATURE_HEADER] ?? null, String(request.body), keys, Math.floor(clock.now.getTime() / 1000)));
        if (body.function === "_ping") return answer(200, { pong: body.callId });
        calls.push(body);
        // The function adds a kill with the grant it was given: what a rule's own function writes.
        const res = await call(app, "POST", `/api/server/players/${encodeURIComponent(body.playerId)}/stats`, { key: body.grant, body: { updates: [{ name: "kills", value: 1 }] } });
        assert.equal(res.status, 200, res.text);
        return answer(200, { result: null });
      },
    },
  });
  const made = await call(app, "POST", "/api/admin/functions/signing-keys");
  keys[made.body.id] = made.body.secret;
  const registry = { version: 1, endpoint: { url: "https://functions.example.test/purr", signingKeyId: made.body.id }, functions: [{ name: "onEvent", callers: "servers" }] };
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/stats", { body: { version: 1, stats: [{ name: "kills", aggregation: "sum" }, { name: "wins", aggregation: "sum" }] } })).status, 200);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  return { app, db, clock, sent, forgotten, calls, alice, bob };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { key: PUBLIC, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const putAnalytics = (app: App, track: unknown[], key = ADMIN) => call(app, "PUT", "/api/admin/events/analytics", { key, body: { version: 1, track } });
const serverStats = (app: App, playerId: string, updates: { name: string; value: number }[]) =>
  call(app, "POST", `/api/server/players/${encodeURIComponent(playerId)}/stats`, { key: SECRET, body: { updates } });
const customEvent = (app: App, body: unknown) => call(app, "POST", "/api/server/events", { key: SECRET, body });
const names = (sent: Sent[]) => sent.flatMap((s) => s.events.map((e) => e.event_name));

// ---- Definitions ----

test("the analytics schema and validator name the same fields, and every example is valid", () => {
  const items = ANALYTICS_SCHEMA.properties.track.items;
  const full = { event: "stat.changed", when: [{ field: "stat", op: "eq", value: "kills" }], enabled: false, description: "note" };
  assert.deepEqual(Object.keys(items.properties).sort(), Object.keys(full).sort());
  assert.ok(validateAnalytics({ version: 1, track: [full] }).ok);
  for (const example of ANALYTICS_SCHEMA.examples) assert.ok(validateAnalytics(example).ok, JSON.stringify(example));
  const offered = (items.properties.event.anyOf[0] as { enum: string[] }).enum;
  assert.deepEqual(offered, [...EVENT_TYPES.map((t) => t.type), ALL_CUSTOM], "every catalog type can be sent");
});

test("analytics settings are refused for an unknown event, a field the event does not have, or a field of no format", () => {
  const problems = (track: unknown[], extra: Record<string, unknown> = {}) => {
    const checked = validateAnalytics({ version: 1, track, ...extra });
    return checked.ok ? [] : checked.problems.map((p) => p.path);
  };
  assert.deepEqual(problems([{ event: "nope" }]), ["/track/0/event"]);
  assert.deepEqual(problems([{ event: "custom.bad-name" }]), ["/track/0/event"]);
  assert.deepEqual(problems([{ event: "payment.paid", when: [{ field: "price", op: "gt", value: 1 }] }]), ["/track/0/when/0/field"]);
  assert.deepEqual(problems([{ event: "payment.paid", when: [{ field: "sandbox", op: "gt", value: 1 }] }]), ["/track/0/when/0/op"]);
  assert.deepEqual(problems([{ event: "payment.paid", when: [{ field: "sandbox", op: "eq", value: "no" }] }]), ["/track/0/when/0/value"]);
  assert.deepEqual(problems([{ event: "payment.paid", when: [{ field: "sandbox", op: "eq", value: false }, { field: "amount", op: "gt", value: 0 }] }]), []);
  assert.deepEqual(problems([{ event: "stat.changed", when: [{ field: "stat", op: "gt", value: 1 }] }]), ["/track/0/when/0/op"]);
  assert.deepEqual(problems([{ event: "player.active", extra: 1 }]), ["/track/0/extra"]);
  assert.deepEqual(problems([], { more: 1 }), ["/more"]);
  assert.deepEqual(problems(Array.from({ length: 31 }, () => ({ event: "player.active" }))), ["/track"]);
  assert.deepEqual(problems([{ event: ALL_CUSTOM, when: [{ field: "mode", op: "eq", value: "ranked" }] }]), [], "custom.* reads any top-level field");
});

// ---- Settings ----

test("only the admin key reads and changes the analytics settings; each change is in the configuration history", async () => {
  const { app } = await setup();
  for (const key of [PUBLIC, SECRET]) {
    assert.equal((await call(app, "GET", "/api/admin/events/analytics", { key })).status, 403);
    assert.equal((await putAnalytics(app, [{ event: "player.active" }], key)).status, 403);
  }
  const empty = await call(app, "GET", "/api/admin/events/analytics");
  assert.deepEqual(empty.body, { version: 1, track: [], revision: null, updatedAt: null, delivery: "telemetry" });
  const saved = await putAnalytics(app, [{ event: "player.active" }]);
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual([saved.body.revision, saved.body.track], [1, [{ event: "player.active", when: [], enabled: true }]]);
  const bad = await putAnalytics(app, [{ event: "nope" }]);
  assert.deepEqual([bad.status, bad.body.code, bad.body.schema], [400, "invalid_analytics", "/api/schema/events/analytics"]);
  assert.equal((await call(app, "GET", "/api/admin/events/analytics", { scope: "staging" })).body.revision, null, "per scope");
  const removed = await call(app, "DELETE", "/api/admin/events/analytics");
  assert.deepEqual([removed.body.deleted, removed.body.track], [true, []]);
  const history = await call(app, "GET", "/api/admin/config-log");
  assert.deepEqual(
    history.body.records.filter((r: any) => r.area === "analytics").map((r: any) => r.action),
    ["deleted", "created"]
  );
  // The schema: any credential of the project reads it; an outsider finds no such path (security.test.ts).
  assert.equal((await call(app, "GET", "/api/schema/events/analytics", { key: PUBLIC })).body.title, "Analytics");
  assert.equal((await call(app, "GET", "/api/schema/events/analytics", { key: "nothing" })).status, 404);
});

test("without a website to send to, the settings say so and nothing is sent", async () => {
  const { app, sent, alice } = await setup({ sink: false });
  assert.equal((await putAnalytics(app, [{ event: "stat.changed" }])).body.delivery, "off");
  await serverStats(app, alice.playerId, [{ name: "kills", value: 1 }]);
  assert.equal(sent.length, 0);
});

// ---- What is sent ----

test("a picked event is sent flat, with its player, scope, id and cause; one not picked, or failing a condition, is not", async () => {
  const { app, sent, alice } = await setup();
  await serverStats(app, alice.playerId, [{ name: "kills", value: 1 }]);
  assert.equal(sent.length, 0, "nothing until an entry is added");
  await putAnalytics(app, [{ event: "stat.changed", when: [{ field: "stat", op: "eq", value: "kills" }] }]);
  await serverStats(app, alice.playerId, [{ name: "kills", value: 2 }, { name: "wins", value: 1 }]);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].projectId, sent[0].playerId], ["p1", alice.playerId]);
  const [event] = sent[0].events;
  assert.equal(event.event_name, "stat.changed");
  assert.equal(event.occurred_at, "2026-12-02T12:00:00.000Z");
  assert.match(String(event.properties.event_id), /^evt_/);
  const { event_id: _, ...rest } = event.properties;
  assert.deepEqual(rest, { stat: "kills", previous: 1, value: 3, period: rest.period, player_id: alice.playerId, scope: "production", caused_by: "server" });
});

test("custom.* sends every custom event; a data field named like an envelope field never says whose event it is", async () => {
  const { app, sent, alice, bob } = await setup();
  await putAnalytics(app, [{ event: ALL_CUSTOM }]);
  await customEvent(app, {
    name: "matchEnd",
    playerId: alice.playerId,
    data: { mode: "ranked", player_id: bob.playerId, scope: "x", user_id: bob.playerId, session_id: "bobs-session", steamId: "7656" },
  });
  await customEvent(app, { name: "serverStarted" });
  assert.deepEqual(names(sent), ["custom.matchEnd", "custom.serverStarted"]);
  const props = sent[0].events[0].properties;
  assert.deepEqual([props.player_id, props.data_player_id, props.scope, props.data_scope, props.mode], [alice.playerId, bob.playerId, "production", "x", "ranked"]);
  for (const key of ["user_id", "session_id", "steamId"]) {
    assert.equal(key in props, false, `${key} would tie the event to another player or session`);
    assert.ok(`data_${key}` in props);
  }
  assert.equal(sent[1].playerId, null);
  assert.equal("player_id" in sent[1].events[0].properties, false, "about nobody");
});

test("another player's id is never sent, and player.deleted is counted without naming the player", async () => {
  const { app, sent, alice, bob } = await setup();
  await putAnalytics(app, [{ event: "friend.added" }, { event: "player.deleted" }]);
  await call(app, "PUT", `/api/player/friends/${encodeURIComponent(bob.playerId)}`, { key: PUBLIC, session: alice.session });
  await call(app, "POST", `/api/player/friends/${encodeURIComponent(alice.playerId)}/accept`, { key: PUBLIC, session: bob.session });
  assert.deepEqual(names(sent), ["friend.added", "friend.added"]);
  for (const s of sent) assert.equal("with" in s.events[0].properties, false);
  assert.deepEqual(sent.map((s) => s.events[0].properties.player_id).sort(), [alice.playerId, bob.playerId].sort());

  const trade: EventEnvelope = { id: "evt_t", type: "trade.done", at: "", playerId: alice.playerId, entity: null, source: "player", data: { tradeId: "trd_1", with: bob.playerId } };
  assert.deepEqual(Object.keys(telemetryEventOf(trade, "production").properties).sort(), ["caused_by", "event_id", "player_id", "scope", "tradeId"]);
  const entity: EventEnvelope = { ...trade, type: "stat.changed", entity: { type: "characters", id: "ent_1" }, data: { stat: "xp", value: 3 } };
  assert.deepEqual([telemetryEventOf(entity, "s").properties.entity_type, telemetryEventOf(entity, "s").properties.entity_id], ["characters", "ent_1"]);

  sent.length = 0;
  const gone = await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session });
  assert.equal(gone.status, 200, gone.text);
  assert.deepEqual(names(sent), ["player.deleted"]);
  assert.equal(sent[0].playerId, null);
  assert.equal("player_id" in sent[0].events[0].properties, false);
});

test("a deletion drops the player's events not sent yet, and nothing more of theirs is sent while it runs", async () => {
  const { app, db, sent, forgotten, alice, bob } = await setup();
  await putAnalytics(app, [{ event: ALL_CUSTOM }]);
  const gone = await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session });
  assert.equal(gone.status, 200, gone.text);
  assert.ok(forgotten.includes(`p1 ${alice.playerId}`));

  // Bob's deletion has begun and not finished: what every request sees while one runs.
  const owner = "project:p1:scope:production";
  const subject = createHmac("sha256", "purr-backend-privacy-log:tests").update(`${owner}\n${bob.playerId}`).digest("hex");
  await createSqlitePrivacyLog(db).append(owner, { action: "account_deleted", actor: "server", subject, at: "2026-12-02T12:00:00.000Z", retained: {} });
  assert.equal((await customEvent(app, { name: "late", playerId: bob.playerId })).status, 202, "the answer says nothing about the account");
  await customEvent(app, { name: "late" });
  assert.deepEqual(names(sent), ["custom.late"], "only the one about nobody");
});

test("after an id's deletion, only the player's own requests name it; a server's late event about it names nobody", async () => {
  const { app, sent, clock, alice } = await setup();
  await putAnalytics(app, [{ event: ALL_CUSTOM }, { event: "player.active" }]);
  assert.equal((await call(app, "DELETE", "/api/player", { key: PUBLIC, session: alice.session })).status, 200);
  clock.now = new Date("2026-12-02T12:30:00.000Z");
  sent.length = 0;
  // A game server finishes a match half an hour later and reports it about the deleted id.
  await customEvent(app, { name: "matchEnd", playerId: alice.playerId, data: { won: true } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].playerId, null);
  assert.equal("player_id" in sent[0].events[0].properties, false, "after the website's one-pass erasure, nothing would erase it");
  // The same device signs in again: a new account under the same id, whose own requests are theirs.
  const again = await signIn(app, "alice");
  clock.now = new Date("2026-12-03T09:00:00.000Z");
  await call(app, "GET", "/api/player/data", { key: PUBLIC, session: again.session });
  assert.deepEqual([sent[1].events[0].event_name, sent[1].events[0].properties.player_id], ["player.active", alice.playerId]);
});

test("a settings store that fails is asked once every few seconds, and analytics failing never costs a rule its delivery", async () => {
  let reads = 0;
  let failing = false;
  const { app, calls, alice, clock } = await setup({
    wrapEvents: (s) => ({
      ...s,
      getAnalytics: async (owner: string) => {
        reads++;
        if (failing) throw new Error("store down");
        return s.getAnalytics(owner);
      },
    }),
  });
  await putAnalytics(app, [{ event: "player.active" }]);
  assert.equal((await call(app, "PUT", "/api/admin/events/rules", { body: { version: 1, rules: [{ name: "every", event: "stat.changed", function: "onEvent" }] } })).status, 200);
  failing = true;
  clock.now = new Date(clock.now.getTime() + 60_000);
  reads = 0;
  await Promise.all(Array.from({ length: 20 }, () => call(app, "GET", "/api/player/data", { key: PUBLIC, session: alice.session })));
  assert.equal(reads, 1, "twenty requests at once share one read, and its failure is remembered");
  await serverStats(app, alice.playerId, [{ name: "kills", value: 1 }]);
  assert.equal(await app.runDueEvents(), 1, "the rule was still queued and delivered");
  assert.equal(calls.length, 1);
});

test("player.active is sent on the player's first signed-in request of each day, once", async () => {
  const { app, sent, clock, alice, bob } = await setup();
  const visit = (session: string) => call(app, "GET", "/api/player/data", { key: PUBLIC, session });
  await visit(alice.session);
  assert.equal(sent.length, 0, "nobody wants it yet: not even remembered");
  await putAnalytics(app, [{ event: "player.active" }]);
  await visit(alice.session);
  await visit(alice.session);
  await visit(bob.session);
  assert.deepEqual(sent.map((s) => [s.events[0].event_name, s.playerId, s.events[0].properties.day]), [
    ["player.active", alice.playerId, "2026-12-02"],
    ["player.active", bob.playerId, "2026-12-02"],
  ]);
  clock.now = new Date("2026-12-03T00:00:01.000Z");
  await visit(alice.session);
  assert.deepEqual(sent.map((s) => s.events[0].properties.day), ["2026-12-02", "2026-12-02", "2026-12-03"]);
  assert.equal((await customEvent(app, { name: "x", playerId: alice.playerId })).status, 202);
  assert.equal(sent.length, 3, "a server's request is not the player being active");
});

test("what a rule's function writes is sent as caused by the rule, and still sets off no rules", async () => {
  const { app, sent, calls, alice } = await setup();
  await putAnalytics(app, [{ event: "stat.changed" }]);
  assert.equal((await call(app, "PUT", "/api/admin/events/rules", { body: { version: 1, rules: [{ name: "every", event: "stat.changed", function: "onEvent" }] } })).status, 200);
  await serverStats(app, alice.playerId, [{ name: "kills", value: 1 }]);
  assert.equal(await app.runDueEvents(), 1);
  assert.equal(await app.runDueEvents(), 0, "the function's own write queued nothing");
  assert.equal(calls.length, 1);
  assert.deepEqual(sent.map((s) => s.events[0].properties.caused_by), ["server", "rule"]);
});

test("an admin's rule Test is never sent to analytics", async () => {
  const { app, sent } = await setup();
  await putAnalytics(app, [{ event: "stat.changed" }]);
  await call(app, "PUT", "/api/admin/events/rules", { body: { version: 1, rules: [{ name: "every", event: "stat.changed", function: "onEvent" }] } });
  const tested = await call(app, "POST", "/api/admin/events/rules/every/test", { body: { data: { stat: "kills", value: 1 } } });
  assert.equal(tested.status, 200, tested.text);
  assert.equal(sent.length, 0);
});

// ---- The website sink ----

function website(answerWith: (body: any) => Response | Promise<Response>) {
  const posts: { url: string; auth: string | null; body: any }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    posts.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body });
    return answerWith(body);
  }) as typeof globalThis.fetch;
  return { posts, fetch };
}

const ev = (name: string) => ({ event_name: name, properties: { scope: "production" }, occurred_at: "2026-12-02T12:00:00.000Z" });
const results = (body: any, outcome: string) => Response.json({ results: body.batches.map((b: any) => ({ projectId: b.projectId, outcome })) });

test("the sink sends batches of at most 50 per project to the website with the shared secret, and keeps nothing it sent", async () => {
  const site = website((body) => results(body, "stored"));
  const sink = createWebsiteAnalyticsSink({ websiteUrl: "https://purrnet.test", sharedSecret: "s".repeat(40), fetch: site.fetch, warn: () => {} });
  sink.send("p1", "device:a", Array.from({ length: 60 }, (_, i) => ev(`e${i}`)));
  sink.send("p2", null, [ev("x")]);
  await sink.flush();
  assert.equal(site.posts.length, 1);
  assert.equal(site.posts[0].url, "https://purrnet.test/api/internal/backend/telemetry");
  assert.equal(site.posts[0].auth, `Bearer ${"s".repeat(40)}`);
  assert.deepEqual(site.posts[0].body.batches.map((b: any) => [b.projectId, b.events.length]), [["p1", 50], ["p1", 10], ["p2", 1]]);
  assert.deepEqual(Object.keys(site.posts[0].body.batches[0].events[0]).sort(), ["event_name", "occurred_at", "properties"], "no player id beside the event");
  assert.deepEqual(sink.pending(), {});
});

test("the sink keeps what the website could not take, drops what it refused, and gives up after two minutes", async () => {
  let clock = 0;
  let mode: "down" | "refused" | "retry" = "down";
  const site = website((body) => (mode === "down" ? new Response("no", { status: 503 }) : results(body, mode)));
  const warnings: string[] = [];
  const sink = createWebsiteAnalyticsSink({ websiteUrl: "https://purrnet.test", sharedSecret: "secret-value-that-is-long-enough!!", fetch: site.fetch, now: () => clock, warn: (m) => warnings.push(m) });
  sink.send("p1", "device:a", [ev("a")]);
  await sink.flush();
  assert.deepEqual(sink.pending(), { p1: 1 }, "kept after a 503");
  mode = "retry";
  await sink.flush();
  assert.deepEqual(sink.pending(), { p1: 1 }, "kept when the website asks again later");
  mode = "refused";
  await sink.flush();
  assert.deepEqual(sink.pending(), {}, "refused: dropped");
  mode = "down";
  sink.send("p1", "device:a", [ev("b")]);
  clock += MAX_AGE_MS + 1;
  const before = site.posts.length;
  await sink.flush();
  assert.equal(site.posts.length, before, "too old: not sent at all");
  assert.deepEqual(sink.pending(), {});
  assert.ok(warnings.every((w) => !w.includes("secret-value")), "the secret is never logged");
});

test("a deletion during a flush stops the player's events in parts not posted yet, and an answer about another project counts for nothing", async () => {
  let release: () => void = () => {};
  let first = true;
  const site = website(
    (body) =>
      new Promise<Response>((resolve) => {
        if (first) {
          first = false;
          release = () => resolve(results(body, "stored"));
        } else resolve(Response.json({ results: body.batches.map(() => ({ projectId: "someone-else", outcome: "stored" })) }));
      })
  );
  const sink = createWebsiteAnalyticsSink({ websiteUrl: "https://purrnet.test", sharedSecret: "s".repeat(40), fetch: site.fetch, warn: () => {} });
  // 21 projects: one POST carries 20 batches, the 21st waits for the next part.
  for (let p = 0; p < 20; p++) sink.send(`p${p}`, null, [ev("x")]);
  sink.send("p20", "device:a", [ev("a")]);
  sink.send("p20", "device:b", [ev("b")]);
  const flushing = sink.flush();
  await new Promise((r) => setImmediate(r));
  sink.forget("p20", "device:a");
  release();
  await flushing;
  const second = site.posts[1].body.batches;
  assert.deepEqual(second.map((b: any) => [b.projectId, b.events.length]), [["p20", 1]], "device:a's event never left");
  assert.deepEqual(sink.pending(), { p20: 1 }, "an answer naming another project is a retry");
});

test("the sink forgets a deleted player's events, also those out on a POST that comes back unsent", async () => {
  let release: () => void = () => {};
  const site = website(() => new Promise<Response>((resolve) => (release = () => resolve(new Response("busy", { status: 503 })))));
  const sink = createWebsiteAnalyticsSink({ websiteUrl: "https://purrnet.test", sharedSecret: "s".repeat(40), fetch: site.fetch, warn: () => {} });
  sink.send("p1", "device:a", [ev("a")]);
  sink.send("p1", "device:b", [ev("b")]);
  const flushing = sink.flush();
  await new Promise((r) => setImmediate(r));
  sink.send("p1", "device:a", [ev("a2")]);
  sink.forget("p1", "device:a");
  release();
  await flushing;
  assert.deepEqual(sink.pending(), { p1: 1 }, "only device:b's event is kept");
});
