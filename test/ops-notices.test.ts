import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS } from "../src/app.ts";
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
import { createDatabaseWatch } from "../src/ops-watch.ts";
import type { ObjectStorage, OpsNotice } from "../src/ports.ts";
import { createWebsiteOpsNotices } from "../src/website/ops-notice.ts";

// Operators are told when a project's stored data reaches 80% and 100% of its bound, and when the database reaches 80%
// and 100% of its capacity: the backend sends the website a notice (project id and numbers, nothing it stored), and
// the website posts its ops alert. Best effort: a notice that does not arrive never fails a write.

const SECRET = "s".repeat(40);
const ENDPOINT = "https://purrnet.test/api/internal/backend/ops-notice";
const SERVER_KEY = "sk_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

test("a notice goes to the website's ops route with the shared secret, and a website that cannot take it is warned about, never thrown", async () => {
  const calls: { url: string; auth: string | null; redirect: string | undefined; body: unknown }[] = [];
  const answers = [() => Response.json({ noticed: true }), () => new Response("down", { status: 503 }), () => {
    throw new TypeError("fetch failed");
  }];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect, body: JSON.parse(String(init?.body)) });
    return answers.shift()!();
  }) as typeof globalThis.fetch;
  const warnings: string[] = [];
  const notices = createWebsiteOpsNotices({ websiteUrl: "https://purrnet.test", sharedSecret: SECRET, fetch, warn: (m) => warnings.push(m) });
  const notice: OpsNotice = { kind: "payments", projectId: "p1", provider: "stripe", problem: "store_failing" };
  assert.equal(await notices.send(notice), true);
  assert.deepEqual(calls[0], { url: ENDPOINT, auth: `Bearer ${SECRET}`, redirect: "error", body: notice });
  assert.equal(await notices.send(notice), false);
  assert.equal(await notices.send(notice), false);
  assert.equal(warnings.length, 2);
  for (const warning of warnings) {
    assert.ok(!warning.includes(SECRET), "the secret is never logged");
    assert.match(warning, /payments stripe store_failing/);
  }
});

test("a project's stored data at 80% and at 100% of its bound sends one notice each, with its numbers and nothing it stored", async () => {
  const sent: OpsNotice[] = [];
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[SERVER_KEY, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    inventory: createSqliteInventoryStore(db),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, maxDataBytesPerProject: 1_000 },
    opsNotices: { send: async (notice) => (sent.push(notice), true) },
  });
  const put = async (key: string, length: number) => {
    const response = await app.fetch(
      new Request(`http://backend.test/api/server/players/steam%3A1/data/${key}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${SERVER_KEY}` },
        body: JSON.stringify({ value: "x".repeat(length) }),
      }),
      { address: "203.0.113.9" }
    );
    return response.status;
  };
  assert.equal(await put("a", 300), 200);
  assert.equal(sent.length, 0, "under 80%: nothing");
  assert.equal(await put("b", 520), 200);
  assert.equal(sent.length, 1);
  assert.deepEqual({ ...sent[0], bytes: 0 }, { kind: "project_data", projectId: "p1", bytes: 0, maxBytes: 1_000, level: 80 });
  assert.ok(sent[0].kind === "project_data" && sent[0].bytes >= 800 && sent[0].bytes < 1_000);
  assert.equal(await put("c", 10), 200);
  assert.equal(sent.length, 1, "80% is sent once, not on every write");
  assert.equal(await put("d", 300), 403);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].kind === "project_data" && sent[1].level === 100);
  assert.ok(!JSON.stringify(sent).includes("xxx"), "nothing stored is sent");
});

test("the database at 80% and at 100% of its capacity sends one notice each, and a size that cannot be read sends nothing", async () => {
  const sent: OpsNotice[] = [];
  let bytes = 700;
  let fails = false;
  const watch = createDatabaseWatch({
    capacityBytes: 1_000,
    bytes: async () => {
      if (fails) throw new Error("connection refused");
      return bytes;
    },
    notices: { send: async (notice) => (sent.push(notice), true) },
    warn: () => {},
  });
  await watch.check();
  assert.equal(sent.length, 0);
  bytes = 850;
  await watch.check();
  await watch.check();
  assert.deepEqual(sent, [{ kind: "database_size", bytes: 850, capacityBytes: 1_000, level: 80 }]);
  fails = true;
  await watch.check();
  assert.equal(sent.length, 1);
  fails = false;
  bytes = 1_200;
  await watch.check();
  assert.deepEqual(sent[1], { kind: "database_size", bytes: 1_200, capacityBytes: 1_000, level: 100 });
  // Back under 80% (a cleanup, a larger disk): the next rise is told again.
  bytes = 100;
  await watch.check();
  bytes = 900;
  await watch.check();
  assert.equal(sent.length, 3);
});

test("a notice the website did not take is sent again on the next check, so an outage never swallows the alert", async () => {
  let deliver = false;
  const tries: OpsNotice[] = [];
  const watch = createDatabaseWatch({
    capacityBytes: 1_000,
    bytes: async () => 900,
    notices: { send: async (notice) => (tries.push(notice), deliver) },
    warn: () => {},
  });
  await watch.check();
  deliver = true;
  await watch.check();
  await watch.check();
  assert.equal(tries.length, 2);
});
