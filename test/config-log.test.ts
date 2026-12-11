import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryConfigLog,
  createMemoryStatsStore,
  createSqliteConfigLog,
  type MemoryConfigLog,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
} from "../src/local/stores.ts";
import type { AdminActor, ConfigLog, IdentityService, KeyType, Resolved } from "../src/ports.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";
import { configLogContract } from "./contracts.ts";

// The configuration history: who changed the access policy or the shared
// (publisher) data, when, and which name. Never a value. Read with the admin
// key, like the configuration it describes.
//
// Two games of the studio "acme" (A, B) and one of "rival" (R). Each admin
// key is somebody: a person on the dashboard or a key used by CI.

configLogContract("sqlite configuration history", () => createSqliteConfigLog(openDatabase(":memory:")));
configLogContract("memory configuration history", () => createMemoryConfigLog());

const KEYS: Record<string, { projectId: string; publisherId: string; keyType: KeyType; actor?: AdminActor }> = {
  ak_a_ada: { projectId: "game-a", publisherId: "acme", keyType: "admin", actor: { kind: "dashboard", label: "Ada" } },
  ak_a_ci: { projectId: "game-a", publisherId: "acme", keyType: "admin", actor: { kind: "admin_key", label: "CI deploy (ak_3f9c…)" } },
  ak_a_mcp: { projectId: "game-a", publisherId: "acme", keyType: "admin", actor: { kind: "mcp", label: "Ada" } },
  ak_b: { projectId: "game-b", publisherId: "acme", keyType: "admin", actor: { kind: "dashboard", label: "Bea" } },
  ak_r: { projectId: "game-r", publisherId: "rival", keyType: "admin", actor: { kind: "dashboard", label: "Rob" } },
  ak_a_hostile: {
    projectId: "game-a",
    publisherId: "acme",
    keyType: "admin",
    actor: { kind: "dashboard", label: "Eve\n[backend] admin: forged line\u0007" + "x".repeat(300) },
  },
  ak_a_nameless: { projectId: "game-a", publisherId: "acme", keyType: "admin" },
  sk_a: { projectId: "game-a", publisherId: "acme", keyType: "secret", actor: { kind: "dashboard", label: "should not matter" } },
  pk_pub_a: { projectId: "game-a", publisherId: "acme", keyType: "public" },
};

const identity: IdentityService = {
  describe: () => "test",
  async resolve({ apiKey, scope }): Promise<Resolved> {
    const key = KEYS[apiKey];
    if (!key) return { project: { projectId: "none", scope, ownerId: "project:none" }, keyType: "public", player: null };
    return {
      project: { projectId: key.projectId, scope, ownerId: `project:${key.projectId}:scope:${scope}`, publisherId: key.publisherId },
      keyType: key.keyType,
      player: null,
      actor: key.actor ?? null,
    };
  },
};

function setup(configLog: ConfigLog = createMemoryConfigLog()): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    configLog,
    // The stats store records the stats it creates into the history it shares; a stand-in log gets one of its own.
    stats: createMemoryStatsStore("appendNow" in configLog ? (configLog as MemoryConfigLog) : undefined),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
  });
}

async function call(app: App, method: string, path: string, key: string, body?: unknown, scope?: string) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (scope) headers["x-purr-scope"] = scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    { address: "203.0.113.20" }
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

const STRICT = { version: 1, data: { default: "read", rules: [] }, files: { default: "read", rules: [] } };
const history = async (app: App, key: string, query = "", scope?: string) => (await call(app, "GET", `/api/admin/config-log${query}`, key, undefined, scope)).body;

test("every policy and shared data change is recorded: what, which name, who, when, newest first", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", "ak_a_ada", STRICT);
  await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a_ci", { value: { title: "Winter sale" } });
  await call(app, "DELETE", "/api/admin/publisher/data/news", "ak_a_ada");
  await call(app, "DELETE", "/api/admin/policy", "ak_a_ci");

  const { records, next } = await history(app, "ak_a_ada");
  assert.equal(next, null);
  assert.deepEqual(
    records.map((r: any) => [r.area, r.action, r.key, r.actor.kind, r.actor.label, r.fromThisProject]),
    [
      ["policy", "reset", null, "admin_key", "CI deploy (ak_3f9c…)", true],
      ["publisher_data", "deleted", "news", "dashboard", "Ada", true],
      ["publisher_data", "written", "news", "admin_key", "CI deploy (ak_3f9c…)", true],
      ["policy", "replaced", null, "dashboard", "Ada", true],
    ]
  );
  for (const r of records) assert.match(r.at, /^\d{4}-\d\d-\d\dT/);
});

test("the history never holds a value or a policy, only names", async () => {
  const configLog = createMemoryConfigLog();
  const app = setup(configLog);
  await call(app, "PUT", "/api/admin/publisher/data/private.partners", "ak_a_ada", { value: { secretDeal: "s3cr3t-value" } });
  await call(app, "PUT", "/api/admin/policy", "ak_a_ada", { ...STRICT, data: { default: "read", rules: [{ match: "hidden-rule.*", access: "none" }] } });
  const stored = JSON.stringify(await configLog.list(["project:game-a:scope:production", "publisher:acme:scope:production"], { limit: 10 }));
  const answered = JSON.stringify(await history(app, "ak_a_ada"));
  for (const text of [stored, answered]) {
    assert.doesNotMatch(text, /s3cr3t-value|secretDeal|hidden-rule/);
    assert.match(text, /private\.partners/);
  }
});

test("changes that did not happen are not recorded: refused writes, version conflicts, deleting nothing", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a_ada", { value: 1 });
  assert.equal((await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a_ada", { value: 2, ifVersion: 7 })).status, 409);
  assert.equal((await call(app, "PUT", "/api/admin/policy", "ak_a_ada", { version: 1, data: { default: "everything" } })).status, 400);
  assert.equal((await call(app, "DELETE", "/api/admin/publisher/data/never-there", "ak_a_ada")).body.deleted, false);
  assert.equal((await call(app, "PUT", "/api/server/publisher/data/news", "sk_a", { value: 3 })).status, 405);
  assert.equal((await history(app, "ak_a_ada")).records.length, 1);
});

test("shared data history is the studio's: every game of the studio sees it, another studio sees none", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a_ada", { value: 1 });
  await call(app, "PUT", "/api/admin/policy", "ak_a_ada", STRICT);
  await call(app, "PUT", "/api/admin/publisher/data/motd", "ak_b", { value: 2 });

  // Game B sees both shared data changes (one made from A, named only as "another project") but not A's policy.
  const fromB = (await history(app, "ak_b")).records;
  assert.deepEqual(fromB.map((r: any) => [r.key, r.fromThisProject]), [["motd", true], ["news", false]]);
  assert.equal(JSON.stringify(fromB).includes("game-a"), false, "another project's id is not shown");
  // Game A sees its policy change and both shared data changes.
  assert.deepEqual((await history(app, "ak_a_ada")).records.map((r: any) => r.area), ["publisher_data", "policy", "publisher_data"]);
  // Rival sees nothing of acme's.
  assert.deepEqual((await history(app, "ak_r")).records, []);
});

test("each scope has its own history", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", "ak_a_ada", STRICT, "editor");
  assert.equal((await history(app, "ak_a_ada", "", "editor")).records.length, 1);
  assert.equal((await history(app, "ak_a_ada")).records.length, 0);
});

test("a change made through the website's hosted MCP server is recorded as such, under the owner's name", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", "ak_a_mcp", { version: 1, data: { default: "read", rules: [] }, files: { default: "none", rules: [] } });
  const [record] = (await history(app, "ak_a_ada")).records;
  assert.deepEqual([record.area, record.actor], ["policy", { kind: "mcp", label: "Ada" }]);
});

test("only the admin key reads the history", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", "ak_a_ada", STRICT);
  for (const key of ["sk_a", "pk_pub_a"]) {
    const res = await call(app, "GET", "/api/admin/config-log", key);
    assert.deepEqual([res.status, res.body.code, res.body.records], [403, "admin_key_required", undefined], key);
  }
  assert.equal((await call(app, "POST", "/api/admin/config-log", "ak_a_ada")).status, 405);
});

test("who made a change is one bounded line: no control characters, no forged log lines, no endless names", async () => {
  const app = setup();
  await call(app, "PUT", "/api/admin/policy", "ak_a_hostile", STRICT);
  await call(app, "PUT", "/api/admin/policy", "ak_a_nameless", STRICT);
  const [nameless, hostile] = (await history(app, "ak_a_ada")).records;
  assert.equal(nameless.actor.label, "an admin key");
  assert.equal(nameless.actor.kind, "admin_key");
  assert.doesNotMatch(hostile.actor.label, /[\u0000-\u001f\u007f]/);
  assert.ok(hostile.actor.label.length <= 80);
  assert.match(hostile.actor.label, /^Eve\[backend\]/);
});

test("paging and bounds: limit 1-200, a cursor of ours or nothing", async () => {
  const app = setup();
  for (let i = 0; i < 5; i++) await call(app, "PUT", `/api/admin/publisher/data/k${i}`, "ak_a_ada", { value: i });
  const first = await history(app, "ak_a_ada", "?limit=2");
  const second = await history(app, "ak_a_ada", `?limit=2&before=${first.next}`);
  const third = await history(app, "ak_a_ada", `?limit=2&before=${second.next}`);
  assert.deepEqual([...first.records, ...second.records, ...third.records].map((r: any) => r.key), ["k4", "k3", "k2", "k1", "k0"]);
  assert.equal(third.next, null);
  for (const query of ["?limit=0", "?limit=201", "?limit=abc", "?before=1%20OR%201=1", "?before=-1"]) {
    assert.equal((await call(app, "GET", `/api/admin/config-log${query}`, "ak_a_ada")).status, 400, query);
  }
});

test("with website identity, who is behind a key is taken only for an admin key and only in its known shape", async () => {
  const cases: [unknown, unknown, AdminActor | null][] = [
    ["admin", { kind: "dashboard", label: "Ada" }, { kind: "dashboard", label: "Ada" }],
    ["admin", { kind: "admin_key", label: "CI (ak_3f…)" }, { kind: "admin_key", label: "CI (ak_3f…)" }],
    ["admin", { kind: "mcp", label: "Ada" }, { kind: "mcp", label: "Ada" }],
    ["secret", { kind: "mcp", label: "Ada" }, null],
    ["admin", { kind: "root", label: "Ada" }, null],
    ["admin", { kind: "dashboard", label: 42 }, null],
    ["admin", "Ada", null],
    ["admin", undefined, null],
    ["secret", { kind: "dashboard", label: "Ada" }, null],
    ["public", { kind: "dashboard", label: "Ada" }, null],
  ];
  for (const [keyType, actor, expected] of cases) {
    const website = createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: (async () =>
        Response.json({ projectId: "p", scope: "production", ownerId: "project:p:scope:production", keyType, actor, player: null })) as typeof fetch,
    });
    const resolved = await website.resolve({ apiKey: "ak_" + "a".repeat(64), scope: "production", sessionToken: null });
    assert.ok(!("error" in resolved));
    assert.deepEqual(resolved.actor ?? null, expected, JSON.stringify([keyType, actor]));
  }
});

test("a change whose record cannot be written is reported, never silently unrecorded", async () => {
  const failing: ConfigLog = {
    append: async () => {
      throw new Error("disk full");
    },
    list: async () => [],
    ownersWithPrefix: async () => [],
  };
  const app = setup(failing);
  const res = await call(app, "PUT", "/api/admin/publisher/data/news", "ak_a_ada", { value: 1 });
  assert.deepEqual([res.status, res.body.code], [503, "not_recorded"]);
  assert.doesNotMatch(JSON.stringify(res.body), /disk full/);
});
