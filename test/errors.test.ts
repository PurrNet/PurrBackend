import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { ObjectStorage, PlayerDataStore } from "../src/ports.ts";

// Every refusal says exactly which rule refused it, as a `code` a game can
// switch on, and a 5xx says it was our fault without saying how. What a code
// may never do is tell a caller something the rule protects: whether a hidden
// value exists, whose a key is, what failed inside the service.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const CODE_RE = /^[a-z][a-z_]{1,39}$/;

function setup(data?: PlayerDataStore, support?: "purrnet" | "operator"): { app: App } {
  const db = openDatabase(":memory:");
  const storage: ObjectStorage = { describe: () => "memory", put: async () => {}, get: async () => null, del: async () => {} };
  const app = createApp({
    ...(support ? { support } : {}),
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"]]) }),
    data: data ?? createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { authPerMinute: 1000, maxJsonBodyBytes: 1024 },
  });
  return { app };
}

type Options = { key?: string | null; session?: string; scope?: string; raw?: string; body?: unknown };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = {};
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? PUBLIC}`;
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.7" });
  return { status: response.status, body: (await response.json()) as any };
}

async function signIn(app: App, deviceId = "alice"): Promise<string> {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId } } });
  return res.body.sessionToken;
}

test("every refusal carries a machine-readable code that names the rule", async () => {
  const { app } = setup();
  const session = await signIn(app);
  const cases: [string, string, string, Options, number, string][] = [
    ["no key", "GET", "/api/player/data", { key: null, session }, 401, "missing_api_key"],
    ["an unknown key", "GET", "/api/player/data", { key: "pk_pub_nobody", session }, 401, "invalid_api_key"],
    ["a bad scope", "GET", "/api/player/data", { scope: "not a scope!", session }, 400, "invalid_scope"],
    ["no session", "GET", "/api/player/data", {}, 401, "session_required"],
    ["a dead session", "GET", "/api/player/data", { session: "0".repeat(48) }, 401, "session_invalid"],
    ["an unknown route", "GET", "/api/nothing-here", { session }, 404, "no_such_route"],
    ["a wrong method", "PATCH", "/api/player/data", { session }, 405, "method_not_allowed"],
    ["a missing value", "GET", "/api/player/data/nothing", { session }, 404, "not_found"],
    ["a bad key name", "PUT", "/api/player/data/.x", { session, body: { value: 1 } }, 400, "invalid_key"],
    ["a bad file name", "GET", "/api/player/files/.x", { session }, 400, "invalid_file_name"],
    ["broken JSON", "PUT", "/api/player/data/k", { session, raw: "{nope" }, 400, "invalid_json"],
    ["a JSON array", "PUT", "/api/player/data/k", { session, raw: "[1]" }, 400, "invalid_body"],
    ["no value", "PUT", "/api/player/data/k", { session, body: {} }, 400, "invalid_body"],
    ["a bad ifVersion", "PUT", "/api/player/data/k", { session, body: { value: 1, ifVersion: "1" } }, 400, "invalid_if_version"],
    ["a body too large", "PUT", "/api/player/data/k", { session, raw: JSON.stringify({ value: "x".repeat(2000) }) }, 413, "body_too_large"],
    ["a bad display name", "PATCH", "/api/player", { session, body: { displayName: "" } }, 400, "invalid_display_name"],
    ["a bad player id", "GET", "/api/server/players/nobody/data", { key: SECRET }, 400, "invalid_player_id"],
    ["a malformed URL", "GET", "/api/player/data/%E0%A4%A", { session }, 400, "invalid_url"],
    ["an unknown provider", "POST", "/api/lobby/auth", { body: { provider: "nope", credentials: {} } }, 400, "unknown_provider"],
    ["a sign-in without provider", "POST", "/api/lobby/auth", { body: { credentials: {} } }, 400, "invalid_body"],
    ["a wrong password", "POST", "/api/lobby/auth", { body: { provider: "username-password", credentials: { mode: "login", username: "nobody", password: "wrong-password" } } }, 401, "unauthorized"],
  ];
  for (const [what, method, path, options, status, code] of cases) {
    const res = await call(app, method, path, options);
    assert.deepEqual([res.status, res.body.code], [status, code], what);
    assert.match(res.body.code, CODE_RE, what);
    assert.equal(typeof res.body.error, "string", what);
  }
});

test("a wrong method is answered with an Allow header and a message naming the methods the route takes", async () => {
  const { app } = setup();
  const session = await signIn(app);
  const ask = async (method: string, path: string, headers: Record<string, string> = {}) => {
    const response = await app.fetch(
      new Request(`http://backend.test${path}`, { method, headers: { authorization: `Bearer ${PUBLIC}`, "x-player-session": session, ...headers } }),
      { address: "203.0.113.7" },
    );
    return { status: response.status, allow: response.headers.get("allow"), body: (await response.json()) as any };
  };
  assert.deepEqual(await ask("PATCH", "/api/player/data"), {
    status: 405,
    allow: "GET, POST",
    body: { error: "This route takes GET and POST, not PATCH", code: "method_not_allowed" },
  });
  assert.deepEqual(await ask("PATCH", "/api/player/data/k"), {
    status: 405,
    allow: "GET, PUT, DELETE",
    body: { error: "This route takes GET, PUT and DELETE, not PATCH", code: "method_not_allowed" },
  });
});

test("every 405 in the source goes through methodNotAllowed, so none is answered without an Allow header", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = (await readdir("src", { recursive: true })).filter((f) => f.endsWith(".ts"));
  for (const file of files) {
    const source = await readFile(`src/${file}`, "utf8");
    const raw = [...source.matchAll(/HttpError\(405,/g)].length;
    assert.equal(raw, file === "app.ts" ? 1 : 0, `${file}: a 405 built by hand instead of methodNotAllowed(...)`);
  }
});

test("a rate limit says so with a code and when to come back, in the body as well as the header", async () => {
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: { describe: () => "memory", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
    limits: { networkPerMinute: 1 },
  });
  await call(app, "GET", "/api/player");
  const res = await call(app, "GET", "/api/player");
  assert.deepEqual([res.status, res.body.code], [429, "rate_limited"]);
  assert.ok(Number.isInteger(res.body.retry_after_seconds) && res.body.retry_after_seconds >= 1);
});

test("a failure inside the service is a 500 with a code and nothing about what failed", async () => {
  const db = openDatabase(":memory:");
  const broken = createSqlitePlayerDataStore(db);
  broken.list = async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2");
  };
  const original = console.error;
  console.error = () => {};
  try {
    // Whom to tell: PurrNet support on PurrNet's deployment; on anyone else's (and when not said), its operator.
    for (const [support, whom] of [["purrnet", "tell PurrNet support"], ["operator", "tell the operator of this backend"], [undefined, "tell the operator of this backend"]] as const) {
      const { app } = setup(broken, support);
      const session = await signIn(app);
      const res = await call(app, "GET", "/api/player/data", { session });
      assert.deepEqual(res, {
        status: 500,
        body: {
          error: `Something went wrong on our side, not in your request. Send it again; if it keeps failing, ${whom}`,
          code: "internal_error",
        },
      }, String(support));
    }
  } finally {
    console.error = original;
  }
});

test("no message names PurrNet support by itself: whom to tell comes from supportLine, so a self-hosted backend names its operator", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = (await readdir("src", { recursive: true })).filter((f) => f.endsWith(".ts"));
  const found: string[] = [];
  for (const file of files) {
    const source = await readFile(`src/${file}`, "utf8");
    for (const m of source.matchAll(/PurrNet support/g)) found.push(`${file}:${source.slice(0, m.index).split("\n").length}`);
  }
  assert.equal(found.length, 1, `only supportLine says it: ${found.join(", ")}`);
});

test("every code the service can answer with has a row in the README's error table", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = (await readdir("src", { recursive: true })).filter((f) => f.endsWith(".ts"));
  const source = (await Promise.all(files.map((f) => readFile(`src/${f}`, "utf8")))).join("\n");
  const codes = new Set([...source.matchAll(/code: "([a-z_]+)"/g)].map((m) => m[1]));
  const fallbacks = /FALLBACK_CODES[^{]*\{([^}]*)\}/.exec(source)?.[1] ?? "";
  for (const m of fallbacks.matchAll(/"([a-z_]+)"/g)) codes.add(m[1]);
  assert.ok(codes.size > 20, "the scan found the codes");
  const table = (await readFile("README.md", "utf8")).split("## Error codes")[1].split("\n## ")[0];
  assert.deepEqual([...codes].filter((code) => !table.includes(`\`${code}\``)), []);
});
