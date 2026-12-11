import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import { createMemoryUsageMeter } from "../src/local/usage.ts";
import type { ObjectStorage } from "../src/ports.ts";
import { createWebsiteUsageMeter } from "../src/website/usage.ts";

const KEY = "pk_pub_test";
const SECRET = "s".repeat(40);

function setup() {
  const db = openDatabase(":memory:");
  const objects = new Map<string, Buffer>();
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async (key, data) => void objects.set(key, data),
    get: async (key) => objects.get(key) ?? null,
    del: async (keys) => keys.forEach((key) => objects.delete(key)),
  };
  const usage = createMemoryUsageMeter();
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    usage,
  });
  return { app, usage };
}

async function call(app: App, method: string, path: string, options: { key?: string | null; session?: string; body?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? KEY}`;
  if (options.session) headers["x-player-session"] = options.session;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body: options.body }), {
    address: "203.0.113.7",
  });
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

test("each request of a project is metered once: answered 2xx is accepted, 4xx rejected, and the body bytes it sent", async () => {
  const { app, usage } = setup();
  const signIn = JSON.stringify({ provider: "system-uuid", credentials: { deviceId: "device-1" } });
  const signedIn = await call(app, "POST", "/api/lobby/auth", { body: signIn });
  assert.equal(signedIn.status, 200);
  const session = signedIn.body.sessionToken as string;
  const value = JSON.stringify({ value: { level: 3 } });
  assert.equal((await call(app, "PUT", "/api/player/data/progress", { session, body: value })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/data/missing", { session })).status, 404);
  assert.deepEqual(usage.totals(), {
    p1: { requests: 3, accepted: 2, rejected: 1, bytes: Buffer.byteLength(signIn) + Buffer.byteLength(value) },
  });
});

test("a request that names no project of ours is metered to no one", async () => {
  const { app, usage } = setup();
  assert.equal((await call(app, "GET", "/health", { key: null })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/data/x", { key: null })).status, 401);
  assert.equal((await call(app, "GET", "/api/player/data/x", { key: "pk_pub_someone_else" })).status, 401);
  assert.deepEqual(usage.totals(), {});
});

function fakeWebsite(answers: number[] = []) {
  const calls: { url: string; headers: Headers; body: any }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: answers.shift() ?? 204 });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

test("the website meter sends each project's counts in one batch, with the shared secret, and only the counts", async () => {
  const website = fakeWebsite();
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 10 });
  meter.record("p1", { status: 404, bytes: 0 });
  meter.record("p1", { status: 500, bytes: 5 });
  meter.record("p2", { status: 304, bytes: 0 });
  await meter.flush();
  assert.equal(website.calls.length, 1);
  const [sent] = website.calls;
  assert.equal(sent.url, "https://purrnet.test/api/internal/backend/usage");
  assert.equal(sent.headers.get("authorization"), `Bearer ${SECRET}`);
  assert.match(String(sent.body.batchId), /^[0-9a-f-]{36}$/);
  assert.deepEqual(sent.body, {
    batchId: sent.body.batchId,
    entries: [
      { projectId: "p1", requests: 3, accepted: 1, rejected: 1, bytes: 15 },
      { projectId: "p2", requests: 1, accepted: 1, rejected: 0, bytes: 0 },
    ],
  });
  await meter.flush();
  assert.equal(website.calls.length, 1, "nothing new: nothing sent");
});

// A batch whose answer was lost (a timeout after the website took it) used to be merged with new
// counts and sent again under no name, so the website could not tell it had them already and counted them twice. Each
// batch now has a name, and a batch not known taken is sent again unchanged, under that name, before anything new.
const BATCH_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("a batch the website may have taken is sent again under the same batchId, unchanged; new counts go in a batch of their own", async () => {
  const website = fakeWebsite([503]);
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 1 });
  await meter.flush();
  meter.record("p1", { status: 200, bytes: 2 });
  await meter.flush();
  assert.equal(website.calls.length, 3);
  const [first, again, next] = website.calls.map((c) => c.body);
  assert.match(String(first.batchId), BATCH_ID_RE);
  assert.deepEqual(again, first, "the same batch, the same name");
  assert.deepEqual(first.entries, [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 1 }]);
  assert.match(String(next.batchId), BATCH_ID_RE);
  assert.notEqual(next.batchId, first.batchId);
  assert.deepEqual(next.entries, [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 2 }]);
  await meter.flush();
  assert.equal(website.calls.length, 3, "nothing left: nothing sent");
});

test("while a batch is not taken, nothing newer goes before it: the website sees batches in order, each once", async () => {
  const website = fakeWebsite([503, 503]);
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 1 });
  await meter.flush();
  meter.record("p1", { status: 200, bytes: 2 });
  await meter.flush();
  // Still not taken: the new counts wait, merged, for their own batch.
  assert.equal(website.calls.length, 2);
  assert.deepEqual(meter.pending(), { p1: { requests: 2, accepted: 2, rejected: 0, bytes: 3 } });
  await meter.flush();
  assert.deepEqual(
    website.calls.map((c) => [c.body.batchId === website.calls[0].body.batchId, c.body.entries[0].bytes]),
    [[true, 1], [true, 1], [true, 1], [false, 2]]
  );
});

test("counts the website did not take are kept and sent again with the next flush, never merged into new ones", async () => {
  const website = fakeWebsite([503]);
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 1 });
  await meter.flush();
  meter.record("p1", { status: 200, bytes: 2 });
  await meter.flush();
  assert.deepEqual(
    website.calls.map((c) => c.body.entries),
    [
      [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 1 }],
      [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 1 }],
      [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 2 }],
    ]
  );
  const unreachable = createWebsiteUsageMeter({
    websiteUrl: "https://purrnet.test",
    sharedSecret: SECRET,
    fetch: (async () => {
      throw new Error("down");
    }) as typeof globalThis.fetch,
    warn: () => {},
  });
  unreachable.record("p1", { status: 200, bytes: 1 });
  await unreachable.flush();
  assert.deepEqual(unreachable.pending(), { p1: { requests: 1, accepted: 1, rejected: 0, bytes: 1 } });
});

test("function calls go as service functions in a batch of their own: answered calls, results, refusals and argument bytes", async () => {
  const website = fakeWebsite();
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 10 });
  meter.recordFunctionCall("p1", { refused: false, bytes: 7 });
  meter.recordFunctionCall("p1", { refused: true, bytes: 3 });
  await meter.flush();
  assert.deepEqual(
    website.calls.map((c) => c.body.entries),
    [
      [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 10 }],
      [{ projectId: "p1", service: "functions", requests: 2, accepted: 1, rejected: 1, bytes: 10 }],
    ]
  );
  // Each batch has a name of its own.
  assert.notEqual(website.calls[0].body.batchId, website.calls[1].body.batchId);
});

test("hosted attempts go with how long they ran (hostedMs); a project with none sends no such field", async () => {
  const website = fakeWebsite([503]);
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.recordFunctionCall("p1", { refused: false, bytes: 4, hostedMs: 1200 });
  meter.recordFunctionCall("p1", { refused: false, bytes: 0, answered: false, hostedMs: 300 });
  meter.recordFunctionCall("p2", { refused: false, bytes: 1 });
  await meter.flush();
  // Not taken (the website was down): kept whole, durations too, and sent again.
  assert.deepEqual(meter.pendingFunctionCalls().p1, { requests: 2, accepted: 1, rejected: 0, bytes: 4, hostedMs: 1500 });
  meter.recordFunctionCall("p1", { refused: true, bytes: 2, hostedMs: 15_000 });
  await meter.flush();
  // The batch not taken again, unchanged and under its name, then the new call in a batch of its own.
  assert.deepEqual(website.calls[1].body, {
    batchId: website.calls[0].body.batchId,
    entries: [
      { projectId: "p1", service: "functions", requests: 2, accepted: 1, rejected: 0, bytes: 4, hostedMs: 1500 },
      { projectId: "p2", service: "functions", requests: 1, accepted: 1, rejected: 0, bytes: 1 },
    ],
  });
  assert.deepEqual(website.calls[2].body.entries, [
    { projectId: "p1", service: "functions", requests: 1, accepted: 0, rejected: 1, bytes: 2, hostedMs: 15_000 },
  ]);
});

test("a website that cannot take the function calls batch now never holds back the request counts, and keeps the calls", async () => {
  // The website takes the request counts and fails the function calls' batch alone.
  const website = fakeWebsite([204, 503]);
  const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
  meter.record("p1", { status: 200, bytes: 1 });
  meter.recordFunctionCall("p1", { refused: false, bytes: 2 });
  await meter.flush();
  assert.deepEqual(meter.pending(), {});
  assert.deepEqual(meter.pendingFunctionCalls(), { p1: { requests: 1, accepted: 1, rejected: 0, bytes: 2 } });
});

test("waiting counts are bounded: a project past the bound is dropped, never the memory, and a batch is split", async () => {
  const website = fakeWebsite();
  const warnings: string[] = [];
  const meter = createWebsiteUsageMeter({
    websiteUrl: "https://purrnet.test",
    sharedSecret: SECRET,
    fetch: website.fetch,
    maxProjects: 3,
    maxEntriesPerPost: 2,
    warn: (message) => warnings.push(message),
  });
  for (const project of ["p1", "p2", "p3", "p4"]) meter.record(project, { status: 200, bytes: 0 });
  meter.record("p1", { status: 200, bytes: 0 });
  assert.deepEqual(Object.keys(meter.pending()), ["p1", "p2", "p3"]);
  assert.equal(warnings.length, 1);
  await meter.flush();
  assert.deepEqual(website.calls.map((c) => c.body.entries.length), [2, 1]);
});

// A batch is sent again until taken and nothing newer goes before it, so a batch the website
// refuses for good (a 4xx: a contract mismatch, a website without batchId) blocked that service's usage for as long as
// the process ran. A permanent refusal now drops that batch with a warning; a temporary one (408, 429, 5xx, no answer)
// keeps it and sends it again.
test("a batch the website refuses for good (4xx but 408 and 429) is dropped with a warning, and later batches flow", async () => {
  for (const status of [400, 401, 403, 404, 409, 413, 422]) {
    const website = fakeWebsite([status]);
    const warnings: string[] = [];
    const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: (m) => warnings.push(m) });
    meter.record("p1", { status: 200, bytes: 1 });
    await meter.flush();
    assert.deepEqual(meter.pending(), {}, `${status}: the refused batch is not kept`);
    assert.equal(warnings.length, 1, `${status}: said once`);
    assert.match(warnings[0], new RegExp(`HTTP ${status}`));
    assert.match(warnings[0], /dropped/);
    assert.ok(!warnings[0].includes(SECRET) && !warnings[0].includes("p1"), "no secret and no project in the log");
    meter.record("p1", { status: 200, bytes: 2 });
    await meter.flush();
    assert.equal(website.calls.length, 2, `${status}: the next batch is sent, not the dropped one again`);
    assert.notEqual(website.calls[1].body.batchId, website.calls[0].body.batchId);
    assert.deepEqual(website.calls[1].body.entries, [{ projectId: "p1", requests: 1, accepted: 1, rejected: 0, bytes: 2 }]);
  }
});

test("a batch refused for now (408, 429, 5xx) or not answered is kept and sent again under its name", async () => {
  for (const status of [408, 429, 500, 502, 503]) {
    const website = fakeWebsite([status]);
    const meter = createWebsiteUsageMeter({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch: website.fetch, warn: () => {} });
    meter.record("p1", { status: 200, bytes: 1 });
    await meter.flush();
    assert.deepEqual(meter.pending(), { p1: { requests: 1, accepted: 1, rejected: 0, bytes: 1 } }, `${status}: kept`);
    await meter.flush();
    assert.deepEqual(website.calls[1].body, website.calls[0].body, `${status}: sent again unchanged`);
    assert.deepEqual(meter.pending(), {});
  }
});
