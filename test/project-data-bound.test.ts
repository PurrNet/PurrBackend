import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";

// What one project may keep in the shared database, all scopes together:
// a secret key takes any well-formed player id and any scope name, so the per-player and per-scope limits alone
// bound nothing. Pinned here through the routes; the stores' own step is pinned in test/contracts.ts.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const OTHER_SECRET = "sk_other";

function setup(limits: Partial<Limits> = {}) {
  const db = openDatabase(":memory:");
  const storage: ObjectStorage = {
    describe: () => "memory",
    put: async () => {},
    get: async () => null,
    del: async () => {},
  };
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([
        [PUBLIC, "p1"],
        [SECRET, "p1"],
        [OTHER_SECRET, "p2"],
      ]),
    }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits,
  });
  return { app };
}

async function call(app: App, method: string, path: string, options: { key?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? SECRET}` };
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, headers: response.headers, body: (await response.json()) as any };
}

/** A JSON string value whose stored row ("k" + the JSON text) is `bytes` long. */
const sized = (bytes: number) => "x".repeat(bytes - 3);

test("default limits bound a project's stored data, its scopes and its server requests across scopes", () => {
  assert.equal(DEFAULT_LIMITS.maxDataBytesPerProject, 2 * 1024 * 1024 * 1024);
  assert.equal(DEFAULT_LIMITS.maxDataScopesPerProject, 10);
  assert.ok(DEFAULT_LIMITS.serverPerProjectPerMinute > DEFAULT_LIMITS.serverPerMinute);
});

test("a secret key looping over new player ids and scopes is stopped at the project's data cap: 403 project_data_full", async () => {
  const { app } = setup({ maxDataBytesPerProject: 300 });
  const write = (player: string, scope: string, bytes: number, key = SECRET) =>
    call(app, "PUT", `/api/server/players/steam:${player}/data/k`, { key, scope, body: { value: sized(bytes) } });
  assert.equal((await write("1", "production", 100)).status, 200);
  assert.equal((await write("2", "editor", 100)).status, 200);
  assert.equal((await write("3", "production", 100)).status, 200, "exactly at the cap fits");
  const full = await write("4", "staging", 3);
  assert.deepEqual([full.status, full.body.code, full.body.limit], [403, "project_data_full", 300]);
  assert.match(full.body.error, /300 bytes/);
  assert.match(full.body.error, /[Dd]elete/);
  assert.equal((await call(app, "GET", "/api/server/players/steam:4/data/k", { scope: "staging" })).status, 404, "nothing was written");
  // A batch is held to the same total, and project data counts too.
  const batch = await call(app, "POST", "/api/server/players/steam:5/data", { body: { operations: [{ op: "set", key: "k", value: 1 }] } });
  assert.deepEqual([batch.status, batch.body.code], [403, "project_data_full"]);
  const shared = await call(app, "PUT", "/api/server/project/data/k", { body: { value: 1 } });
  assert.deepEqual([shared.status, shared.body.code], [403, "project_data_full"]);
  // Deleting frees room; another project has its own cap.
  assert.equal((await call(app, "DELETE", "/api/server/players/steam:1/data/k")).status, 200);
  assert.equal((await write("4", "staging", 100)).status, 200);
  assert.equal((await write("1", "production", 300, OTHER_SECRET)).status, 200);
});

test("a project keeps data in at most its scope limit: a new scope past it is refused, 403 project_scope_limit", async () => {
  const { app } = setup({ maxDataScopesPerProject: 2 });
  const write = (scope: string) => call(app, "PUT", "/api/server/players/steam:1/data/k", { scope, body: { value: 1 } });
  assert.equal((await write("production")).status, 200);
  assert.equal((await write("editor")).status, 200);
  const third = await write("scope3");
  assert.deepEqual([third.status, third.body.code, third.body.limit], [403, "project_scope_limit", 2]);
  assert.match(third.body.error, /2 scopes/);
  assert.equal((await write("editor")).status, 200, "a scope that holds data still writes");
});

test("a secret key's requests are counted per project across scopes too: a new scope never brings a new budget", async () => {
  const { app } = setup({ serverPerMinute: 3, serverPerProjectPerMinute: 4 });
  const read = (scope: string, key = SECRET) => call(app, "GET", "/api/server/players/steam:1/data", { key, scope });
  for (let i = 0; i < 3; i++) assert.equal((await read("production")).status, 200);
  assert.equal((await read("editor")).status, 200);
  const limited = await read("scope3");
  assert.deepEqual([limited.status, limited.body.code], [429, "rate_limited"]);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.match(limited.body.error, /all its scopes/);
  assert.equal((await read("production", OTHER_SECRET)).status, 200, "another project's budget is its own");
});

test("a project's stored data is logged once as it passes 80% and once at its cap, for the operators' alerts", async () => {
  const { app } = setup({ maxDataBytesPerProject: 1000 });
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => void logged.push(args.join(" "));
  try {
    const write = (player: string, bytes: number) => call(app, "PUT", `/api/server/players/steam:${player}/data/k`, { body: { value: sized(bytes) } });
    assert.equal((await write("1", 700)).status, 200);
    assert.equal((await write("2", 150)).status, 200);
    assert.equal((await write("3", 10)).status, 200);
    assert.equal((await write("4", 500)).status, 403);
    assert.equal((await write("5", 500)).status, 403);
  } finally {
    console.warn = warn;
  }
  const lines = logged.filter((line) => line.includes("project data"));
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /p1.*80%/);
  assert.match(lines[1], /p1.*100%/);
});
