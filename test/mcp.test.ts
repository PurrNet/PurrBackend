import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import { createMemoryInventoryStore } from "../src/local/stores.ts";
import type { InventoryStore, ObjectStorage } from "../src/ports.ts";
import { testProvider } from "../src/payments/test.ts";
import type { PaymentProvider } from "../src/payments/types.ts";
import { createBackendClient, loadMcpConfig, type FetchLike } from "../mcp/backend-client.ts";
import { createMcpHandler } from "../mcp/protocol.ts";
import { createAdminTools, MCP_INSTRUCTIONS, MCP_VERSION } from "../mcp/tools.ts";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MCP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "mcp");

// The MCP server: an assistant in a studio's editor changes the project's configuration through the Admin API.
// It holds the admin key and nothing else, and a change to production is shown before it is made.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

const STRICT_POLICY = {
  version: 1,
  data: { default: "read", rules: [] },
  files: { default: "none", rules: [] },
};

function backend(inventory?: InventoryStore): App {
  const db = openDatabase(":memory:");
  return createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    ...(inventory ? { inventory } : {}),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    payments: {
      key: Buffer.alloc(32, 3),
      http: async () => {
        throw new Error("no network in tests");
      },
      providers: [testProvider, keyedStore],
      publicUrl: "https://backend.test",
    },
    // An endpoint that answers every ping: the signature itself is checked in test/functions.test.ts.
    functions: {
      key: Buffer.alloc(32, 4),
      http: async (request) => ({
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ pong: JSON.parse(String(request.body)).callId })),
      }),
    },
  });
}

/** A checkout store with a secret setting, for the payment tools. */
const STORE_SECRET = "sk_store_TOP_SECRET_0123456789";
const keyedStore: PaymentProvider = {
  ...testProvider,
  id: "keyed",
  title: "Keyed store",
  sandboxOnly: undefined,
  settings: [
    { name: "accountId", title: "Account", description: "The account.", secret: false, required: true },
    { name: "apiKey", title: "API key", description: "The key.", secret: true, required: true },
  ],
  async testSettings(ctx) {
    return { ok: ctx.settings.apiKey === STORE_SECRET, message: "Checked the key." };
  },
};

interface Rig {
  app: App;
  sent: Request[];
  rpc(method: string, params?: unknown): Promise<any>;
  tool(name: string, args?: Record<string, unknown>): Promise<{ isError: boolean; body: any; text: string }>;
}

function rig(fetchOverride?: FetchLike, inventory?: InventoryStore): Rig {
  const app = backend(inventory);
  const sent: Request[] = [];
  const fetchImpl: FetchLike = fetchOverride ?? (async (request) => {
    sent.push(request.clone());
    return app.fetch(request, { address: "203.0.113.9" });
  });
  const client = createBackendClient({ baseUrl: "http://backend.test", adminKey: ADMIN }, fetchImpl);
  const handle = createMcpHandler({ name: "purrnet-backend", version: "0.0.1", instructions: MCP_INSTRUCTIONS }, createAdminTools(client));
  let nextId = 1;
  async function rpc(method: string, params?: unknown): Promise<any> {
    return handle({ jsonrpc: "2.0", id: nextId++, method, params });
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const answer = await rpc("tools/call", { name, arguments: args });
    assert.ok(answer.result, `tools/call ${name} answered a protocol error: ${JSON.stringify(answer.error)}`);
    const text = answer.result.content[0].text as string;
    return { isError: answer.result.isError === true, body: JSON.parse(text), text };
  }
  return { app, sent, rpc, tool };
}

async function policyAsGame(app: App, scope: string) {
  const res = await app.fetch(
    new Request("http://backend.test/api/admin/policy", { headers: { authorization: `Bearer ${ADMIN}`, "x-purr-scope": scope } }),
    { address: "203.0.113.9" },
  );
  return res.json();
}

// --- configuration ------------------------------------------------------------

test("the MCP server refuses to start with a secret key, so a game server's key never sits in an editor config", () => {
  assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: "sk_live_abc" }), /secret key/);
});

test("the MCP server refuses to start with a public key or an unknown key", () => {
  assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: "pk_pub_abc" }), /public key/);
  assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: "abc" }), /admin key/);
  assert.throws(() => loadMcpConfig({}), /PURR_ADMIN_KEY/);
});

test("the MCP server's start errors never repeat the key", () => {
  for (const key of ["sk_live_s3cr3t", "pk_pub_s3cr3t", "x_s3cr3t", "ak_s3 cr3t"]) {
    assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: key }), (error: Error) => !error.message.includes("s3"));
  }
});

test("the MCP server sends the admin key over plain http only to this machine", () => {
  assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: ADMIN, PURR_BACKEND_URL: "http://backend.example.com" }), /https/);
  assert.equal(loadMcpConfig({ PURR_ADMIN_KEY: ADMIN, PURR_BACKEND_URL: "http://127.0.0.1:47613" }).baseUrl, "http://127.0.0.1:47613");
  assert.equal(loadMcpConfig({ PURR_ADMIN_KEY: ADMIN }).baseUrl, "https://backend.purrnet.dev");
});

test("the MCP server takes only the backend's origin, never a path, query or user", () => {
  for (const url of ["https://backend.purrnet.dev/api", "https://backend.purrnet.dev/?x=1", "https://u:p@backend.purrnet.dev"]) {
    assert.throws(() => loadMcpConfig({ PURR_ADMIN_KEY: ADMIN, PURR_BACKEND_URL: url }), /origin/);
  }
});

// --- the package ----------------------------------------------------------------

test("the server reports the version its package has", () => {
  const pkg = JSON.parse(readFileSync(path.join(MCP_DIR, "package.json"), "utf8"));
  assert.equal(MCP_VERSION, pkg.version);
});

test("the package is not published by accident: publishing waits on the maintainer (npm org, license)", () => {
  const pkg = JSON.parse(readFileSync(path.join(MCP_DIR, "package.json"), "utf8"));
  assert.equal(pkg.private, true);
});

test("the package builds to JavaScript that starts and answers initialize, as npx would run it", () => {
  const out = mkdtempSync(path.join(tmpdir(), "purr-mcp-build-"));
  try {
    const tsc = path.join(MCP_DIR, "..", "node_modules", "typescript", "bin", "tsc");
    const build = spawnSync(process.execPath, [tsc, "-p", path.join(MCP_DIR, "tsconfig.build.json"), "--outDir", out], { encoding: "utf8" });
    assert.equal(build.status, 0, build.stdout + build.stderr);
    const pkg = JSON.parse(readFileSync(path.join(MCP_DIR, "package.json"), "utf8"));
    const bin = path.join(out, path.relative("dist", pkg.bin["purrnet-backend-mcp"]));
    const run = spawnSync(process.execPath, [bin], {
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n",
      env: { PATH: process.env.PATH, PURR_ADMIN_KEY: "ak_build_test", PURR_BACKEND_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const answer = JSON.parse(run.stdout.trim().split("\n")[0]);
    assert.equal(answer.result.serverInfo.version, MCP_VERSION);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

// --- protocol -----------------------------------------------------------------

test("initialize answers the client's protocol version when it is one this server speaks", async () => {
  const { rpc } = rig();
  const answer = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  assert.equal(answer.result.protocolVersion, "2025-06-18");
  assert.equal(answer.result.serverInfo.name, "purrnet-backend");
  assert.ok(answer.result.capabilities.tools);
  assert.match(answer.result.instructions, /confirm/);
});

test("a notification gets no answer, and an unknown method a method-not-found error", async () => {
  const handle = createMcpHandler({ name: "x", version: "1", instructions: "" }, []);
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const answer = await handle({ jsonrpc: "2.0", id: 7, method: "resources/list" });
  assert.equal(answer!.error!.code, -32601);
  assert.equal(answer!.id, 7);
});

test("tools/list names every admin tool, and marks which ones only read", async () => {
  const { rpc } = rig();
  const { result } = await rpc("tools/list");
  const byName = new Map<string, any>(result.tools.map((t: any) => [t.name, t]));
  for (const name of ["get_policy", "set_policy", "reset_policy", "get_policy_schema", "check_policy", "get_stats", "set_stats",
    "reset_stats", "get_stats_schema", "check_stats", "list_publisher_data", "get_publisher_data", "set_publisher_data", "delete_publisher_data",
    "list_project_data", "get_project_data", "set_project_data", "delete_project_data",
    "get_config_log", "get_privacy_log", "list_scopes", "get_items", "set_items", "reset_items", "get_items_schema", "check_items",
    "get_items_player_view", "get_seasons", "set_seasons", "reset_seasons", "get_seasons_schema", "check_seasons",
    "get_payments_schema", "list_payment_providers", "get_payment_provider", "set_payment_provider", "delete_payment_provider",
    "test_payment_provider", "get_functions_schema", "get_functions", "get_functions_usage", "set_functions", "delete_functions", "delete_signing_key",
    "list_function_secrets", "delete_function_secret", "get_deploy_trust", "set_deploy_trust", "delete_deploy_trust",
    "get_hosting", "set_hosting", "set_rollback_floor", "get_allowed_hosts", "set_allowed_hosts", "delete_hosting",
    "get_schedules", "set_schedules", "delete_schedules", "run_schedule", "get_schedule_runs",
    "get_events_schema", "get_rules", "check_rules", "set_rules", "delete_rules", "test_rule", "resume_rule", "get_rule_runs",
    "get_analytics", "set_analytics", "delete_analytics"]) {
    assert.ok(byName.has(name), `missing tool ${name}`);
  }
  assert.equal(byName.get("get_analytics").annotations.readOnlyHint, true);
  assert.equal(byName.get("get_rules").annotations.readOnlyHint, true);
  assert.equal(byName.get("check_rules").annotations.readOnlyHint, true);
  assert.equal(byName.get("delete_rules").annotations.destructiveHint, true);
  assert.equal(byName.has("send_event"), false, "a custom event is a server route: never the MCP's");
  assert.equal(byName.get("get_schedules").annotations.readOnlyHint, true);
  assert.equal(byName.get("get_schedule_runs").annotations.readOnlyHint, true);
  assert.equal(byName.get("delete_schedules").annotations.destructiveHint, true);
  assert.equal(byName.has("create_signing_key"), false, "a signing key's secret never passes through the MCP");
  assert.equal(byName.has("set_function_secret"), false, "a function secret's value never passes through the MCP");
  assert.equal(byName.get("list_function_secrets").annotations.readOnlyHint, true);
  assert.equal(byName.get("delete_function_secret").annotations.destructiveHint, true);
  assert.equal(byName.get("get_functions").annotations.readOnlyHint, true);
  assert.equal(byName.get("get_functions_usage").annotations.readOnlyHint, true);
  assert.equal(byName.get("set_functions").annotations.readOnlyHint, false);
  assert.equal(byName.get("delete_functions").annotations.destructiveHint, true);
  assert.equal(byName.get("delete_signing_key").annotations.destructiveHint, true);
  assert.equal(byName.get("get_deploy_trust").annotations.readOnlyHint, true);
  assert.equal(byName.get("delete_deploy_trust").annotations.destructiveHint, true);
  assert.equal(byName.get("get_policy").annotations.readOnlyHint, true);
  assert.equal(byName.get("set_policy").annotations.readOnlyHint, false);
  assert.equal(byName.get("reset_stats").annotations.destructiveHint, true);
  assert.equal(byName.get("get_items").annotations.readOnlyHint, true);
  assert.equal(byName.get("check_items").annotations.readOnlyHint, true);
  assert.equal(byName.get("get_items_player_view").annotations.readOnlyHint, true);
  assert.equal(byName.get("set_items").annotations.destructiveHint, true);
  assert.equal(byName.get("reset_items").annotations.destructiveHint, true);
  assert.equal(byName.get("check_seasons").annotations.readOnlyHint, true);
  assert.equal(byName.get("set_seasons").annotations.destructiveHint, true);
  assert.equal(byName.get("list_payment_providers").annotations.readOnlyHint, true);
  assert.equal(byName.get("set_payment_provider").annotations.readOnlyHint, false);
  assert.equal(byName.get("delete_payment_provider").annotations.destructiveHint, true);
});

test("the payment tools set a provider's secrets and never answer one back, in a preview, a result or an error", async () => {
  const { tool } = rig();
  const texts: string[] = [];
  const run = async (name: string, args: Record<string, unknown>) => {
    const answer = await tool(name, args);
    texts.push(answer.text);
    return answer;
  };
  const settings = { accountId: "acct_1", apiKey: STORE_SECRET };
  // Production previews first: the secret is named as set, its value not shown.
  const preview = await run("set_payment_provider", { scope: "production", provider: "keyed", enabled: true, settings });
  assert.deepEqual([preview.body.changed, preview.body.needsConfirm], [false, true]);
  assert.deepEqual(preview.body.changes, [{ setting: "accountId", change: "set", value: "acct_1" }, { setting: "apiKey", change: "set (secret, not shown)" }]);
  assert.equal((await run("get_payment_provider", { scope: "production", provider: "keyed" })).body.configured, false, "a preview changes nothing");
  const done = await run("set_payment_provider", { scope: "production", provider: "keyed", enabled: true, settings, confirm: true });
  assert.deepEqual([done.body.changed, done.body.enabled, done.body.secretsSet], [true, true, ["apiKey"]]);
  // Elsewhere it is set at once.
  assert.equal((await run("set_payment_provider", { scope: "editor", provider: "test", enabled: true })).body.changed, true);
  await run("list_payment_providers", { scope: "production" });
  assert.deepEqual((await run("test_payment_provider", { scope: "production", provider: "keyed" })).body, { ok: true, message: "Checked the key." });
  const refused = await run("set_payment_provider", { scope: "editor", provider: "keyed", settings: { apiKey: `bad\n${STORE_SECRET}` } });
  assert.equal(refused.isError, true);
  const removal = await run("delete_payment_provider", { scope: "production", provider: "keyed" });
  assert.deepEqual([removal.body.changed, removal.body.needsConfirm], [false, true]);
  assert.equal((await run("delete_payment_provider", { scope: "production", provider: "keyed", confirm: true })).body.deleted, true);
  assert.equal((await run("get_payments_schema", {})).isError, false);
  for (const text of texts) assert.ok(!text.includes(STORE_SECRET), text);
});

test("the functions tools preview production, save elsewhere at once, and never show a signing key's secret", async () => {
  const { app, tool } = rig();
  const made = async (scope: string) => {
    const res = await app.fetch(
      new Request("http://backend.test/api/admin/functions/signing-keys", { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "x-purr-scope": scope } }),
      { address: "203.0.113.9" },
    );
    return (await res.json()) as { id: string; secret: string };
  };
  const prod = await made("production");
  const spare = await made("production");
  const editor = await made("editor");
  const texts: string[] = [];
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await tool(name, args);
    texts.push(result.text);
    return result;
  };
  const registry = (id: string) => ({ version: 1, endpoint: { url: "https://functions.example.test/purr", signingKeyId: id }, functions: [{ name: "claim" }] });

  const previewed = await run("set_functions", { scope: "production", registry: registry(prod.id) });
  assert.deepEqual([previewed.body.changed, previewed.body.needsConfirm], [false, true]);
  assert.equal((await run("get_functions", { scope: "production" })).body.registry, null, "a preview changes nothing");
  const saved = await run("set_functions", { scope: "production", registry: registry(prod.id), confirm: true });
  assert.equal(saved.body.registry.endpoint.signingKeyId, prod.id);
  assert.equal((await run("set_functions", { scope: "editor", registry: registry(editor.id) })).body.registry.functions[0].name, "claim", "elsewhere at once");

  const keyPreview = await run("delete_signing_key", { scope: "production", id: spare.id });
  assert.deepEqual([keyPreview.body.changed, keyPreview.body.key.id], [false, spare.id]);
  assert.equal((await run("delete_signing_key", { scope: "production", id: spare.id, confirm: true })).body.deleted, true);
  assert.equal((await run("delete_signing_key", { scope: "production", id: prod.id, confirm: true })).isError, true, "the key in use stays");

  const trust = { version: 1, repositories: [{ repository: "studio/game", repositoryId: "123", ref: "refs/heads/main" }] };
  const trustPreview = await run("set_deploy_trust", { scope: "editor", trust });
  assert.deepEqual([trustPreview.body.changed, trustPreview.body.needsConfirm], [false, true], "previewed in every scope");
  assert.equal((await run("get_deploy_trust", { scope: "editor" })).body.trust, null);
  assert.deepEqual((await run("set_deploy_trust", { scope: "editor", trust, confirm: true })).body.trust, trust);
  assert.equal((await run("delete_deploy_trust", { scope: "editor", confirm: true })).body.deleted, true);

  const hostingPreview = await run("set_hosting", { scope: "editor", deployFrom: "both" });
  assert.deepEqual([hostingPreview.body.changed, hostingPreview.body.needsConfirm], [false, true], "previewed in every scope");
  assert.equal((await run("get_hosting", { scope: "editor" })).body.hosting, null);
  assert.deepEqual((await run("set_hosting", { scope: "editor", deployFrom: "editor", confirm: true })).body.hosting, { deployFrom: "editor" });
  // The rollback floor: previewed, only a kept version (none here), and null clears it without touching who may deploy.
  const floorPreview = await run("set_rollback_floor", { scope: "editor", version: "3" });
  assert.deepEqual([floorPreview.body.changed, floorPreview.body.needsConfirm, floorPreview.body.current], [false, true, null]);
  assert.equal((await run("set_rollback_floor", { scope: "editor", version: "3", confirm: true })).isError, true, "not a kept version");
  const cleared = await run("set_rollback_floor", { scope: "editor", version: null, confirm: true });
  assert.deepEqual([cleared.isError, cleared.body.rollbackFloor, cleared.body.hosting], [false, null, { deployFrom: "editor" }]);
  // The allowed hosts: previewed in every scope, then replaced whole.
  const hostsPreview = await run("set_allowed_hosts", { scope: "editor", hosts: ["api.provider.example"] });
  assert.deepEqual([hostsPreview.body.changed, hostsPreview.body.needsConfirm, hostsPreview.body.current], [false, true, []]);
  assert.deepEqual((await run("get_allowed_hosts", { scope: "editor" })).body.hosts, []);
  assert.deepEqual((await run("set_allowed_hosts", { scope: "editor", hosts: ["api.provider.example"], confirm: true })).body.hosts, ["api.provider.example"]);
  assert.equal((await run("set_allowed_hosts", { scope: "editor", hosts: ["https://api.provider.example"], confirm: true })).isError, true);
  assert.equal((await run("set_allowed_hosts", { scope: "editor", hosts: "api.provider.example", confirm: true })).isError, true, "a list, not text");
  assert.deepEqual((await run("get_allowed_hosts", { scope: "editor" })).body.hosts, ["api.provider.example"]);
  assert.deepEqual((await run("delete_hosting", { scope: "editor" })).body.needsConfirm, true);
  assert.equal((await run("delete_hosting", { scope: "editor", confirm: true })).body.deleted, true);

  const removal = await run("delete_functions", { scope: "editor" });
  assert.deepEqual([removal.body.changed, removal.body.needsConfirm], [false, true]);
  assert.equal((await run("delete_functions", { scope: "editor", confirm: true })).body.deleted, true);
  assert.equal((await run("get_functions_schema", {})).isError, false);
  for (const text of texts) {
    for (const secret of [prod.secret, spare.secret, editor.secret]) assert.ok(!text.includes(secret), text);
  }
});

test("the function secret tools list names only and remove one after a preview; no tool sets or shows a value", async () => {
  const { app, tool } = rig();
  const value = "tok-mcp-7d1e0b33c4a9";
  const res = await app.fetch(
    new Request("http://backend.test/api/admin/functions/secrets/API_TOKEN", {
      method: "PUT",
      headers: { authorization: `Bearer ${ADMIN}`, "x-purr-scope": "editor", "content-type": "application/json" },
      body: JSON.stringify({ value }),
    }),
    { address: "203.0.113.9" },
  );
  assert.equal(res.status, 200, await res.text());
  const texts: string[] = [];
  const run = async (name: string, args: Record<string, unknown>) => {
    const result = await tool(name, args);
    texts.push(result.text);
    return result;
  };
  assert.deepEqual((await run("list_function_secrets", { scope: "editor" })).body.secrets.map((s: any) => s.name), ["API_TOKEN"]);
  const previewed = await run("delete_function_secret", { scope: "editor", name: "API_TOKEN" });
  assert.deepEqual([previewed.body.changed, previewed.body.needsConfirm, previewed.body.secret.name], [false, true, "API_TOKEN"]);
  assert.equal((await run("delete_function_secret", { scope: "editor", name: "API_TOKEN", confirm: true })).body.deleted, true);
  assert.deepEqual((await run("list_function_secrets", { scope: "editor" })).body.secrets, []);
  for (const text of texts) assert.ok(!text.includes(value), text);
});

test("set_seasons changes seasons ahead at once, previews a change of a season that started, and production always", async () => {
  const inventory = createMemoryInventoryStore();
  const { tool } = rig(undefined, inventory);
  const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const ahead = { version: 1, seasons: [{ name: "s1", startsAt: at(10), endsAt: at(40) }] };
  const set = await tool("set_seasons", { scope: "editor", definitions: ahead });
  assert.deepEqual([set.isError, set.body.changed], [false, true], set.text);
  // A season running now (stored as it would have been before it started).
  const running = { version: 1, seasons: [{ name: "s0", startsAt: at(-1), endsAt: at(30) }] };
  await inventory.setSeasons("project:p1:scope:qa", JSON.stringify(running), { expected: null, definitions: null, moves: [], pruned: [] });
  const longer = { version: 1, seasons: [{ ...running.seasons[0], endsAt: at(40) }] };
  const preview = await tool("set_seasons", { scope: "qa", definitions: longer });
  assert.deepEqual([preview.body.changed, preview.body.needsConfirm, preview.body.startedChanged], [false, true, ["s0"]], preview.text);
  assert.equal((await tool("set_seasons", { scope: "qa", definitions: longer, confirm: true })).body.changed, true);
  const removed = await tool("check_seasons", { scope: "qa", definitions: { version: 1, seasons: [] } });
  assert.deepEqual([removed.isError, removed.body.valid, removed.body.problems[0].code], [false, false, "season_started"]);
  const production = await tool("set_seasons", { scope: "production", definitions: ahead });
  assert.deepEqual([production.body.changed, production.body.needsConfirm], [false, true]);
  const reset = await tool("reset_seasons", { scope: "editor" });
  assert.equal(reset.body.changed, false);
  assert.equal((await tool("reset_seasons", { scope: "editor", confirm: true })).body.isDefault, true);
  assert.equal((await tool("get_seasons_schema")).isError, false);
});

test("no tool takes a player's data, a key or a project id: the admin key's reach stays the admin key's", async () => {
  const { rpc } = rig();
  const { result } = await rpc("tools/list");
  for (const tool of result.tools) {
    const props = Object.keys(tool.inputSchema.properties ?? {});
    for (const forbidden of ["key_", "apiKey", "adminKey", "secretKey", "projectId", "ownerId", "publisherId"]) {
      assert.ok(!props.includes(forbidden), `${tool.name} takes ${forbidden}`);
    }
    assert.ok(!/\/api\/(player|server|support)\//.test(JSON.stringify(tool)), `${tool.name} mentions a non-admin route`);
  }
});

test("an unknown tool is a protocol error, invalid arguments a tool error", async () => {
  const { rpc, tool } = rig();
  const unknown = await rpc("tools/call", { name: "delete_player", arguments: {} });
  assert.equal(unknown.error.code, -32602);
  const missingScope = await tool("get_policy", {});
  assert.equal(missingScope.isError, true);
  assert.match(missingScope.body.message, /scope/);
  const extra = await tool("get_policy", { scope: "editor", playerId: "x" });
  assert.equal(extra.isError, true);
  assert.match(extra.body.message, /playerId/);
});

// --- reading and changing the configuration -------------------------------------

test("get_policy reads the policy of the scope it is given", async () => {
  const { tool, sent } = rig();
  const answer = await tool("get_policy", { scope: "editor" });
  assert.equal(answer.isError, false);
  assert.equal(answer.body.isDefault, true);
  assert.equal(sent[0].headers.get("x-purr-scope"), "editor");
  assert.equal(sent[0].headers.get("authorization"), `Bearer ${ADMIN}`);
});

test("set_policy outside production changes it at once", async () => {
  const { tool, app } = rig();
  const answer = await tool("set_policy", { scope: "editor", policy: STRICT_POLICY });
  assert.equal(answer.isError, false);
  assert.equal(answer.body.isDefault, false);
  assert.equal((await policyAsGame(app, "editor")).policy.data.default, "read");
});

test("set_policy in production without confirm changes nothing and shows what would change", async () => {
  const { tool, app } = rig();
  const preview = await tool("set_policy", { scope: "production", policy: STRICT_POLICY });
  assert.equal(preview.isError, false);
  assert.equal(preview.body.changed, false);
  assert.equal(preview.body.needsConfirm, true);
  assert.ok(preview.body.changes.some((c: any) => c.path === "/data/default" && c.after === "read"));
  assert.equal((await policyAsGame(app, "production")).isDefault, true);

  const done = await tool("set_policy", { scope: "production", policy: STRICT_POLICY, confirm: true });
  assert.equal(done.isError, false);
  assert.equal((await policyAsGame(app, "production")).policy.data.default, "read");
});

test("production is recognised however the scope is written", async () => {
  const { tool, app } = rig();
  const preview = await tool("set_policy", { scope: " Production ", policy: STRICT_POLICY });
  assert.equal(preview.body.needsConfirm, true);
  assert.equal((await policyAsGame(app, "production")).isDefault, true);
});

test("an invalid policy comes back as a tool error naming each problem", async () => {
  const { tool } = rig();
  const answer = await tool("set_policy", { scope: "editor", policy: { version: 1, data: { default: "everything" } } });
  assert.equal(answer.isError, true);
  assert.equal(answer.body.status, 400);
  assert.equal(answer.body.code, "invalid_policy");
  assert.ok(Array.isArray(answer.body.problems) && answer.body.problems.length > 0);
});

test("reset_stats asks for confirm in every scope: it deletes every leaderboard value", async () => {
  const { tool } = rig();
  await tool("set_stats", { scope: "editor", definitions: { version: 1, stats: [{ name: "coins", aggregation: "sum", order: "desc" }] } });
  const preview = await tool("reset_stats", { scope: "editor" });
  assert.equal(preview.body.changed, false);
  assert.deepEqual(preview.body.valuesDeleted, ["coins"]);
  assert.equal((await tool("get_stats", { scope: "editor" })).body.definitions.stats.length, 1);
  const done = await tool("reset_stats", { scope: "editor", confirm: true });
  assert.equal(done.body.isDefault, true);
});

test("set_stats in production names the stats whose values the change would delete", async () => {
  const { tool } = rig();
  const two = { version: 1, stats: [
    { name: "coins", aggregation: "sum", order: "desc" },
    { name: "kills", aggregation: "sum", order: "desc", reset: "weekly" },
  ] };
  await tool("set_stats", { scope: "production", definitions: two, confirm: true });
  const preview = await tool("set_stats", { scope: "production", definitions: { version: 1, stats: [
    { name: "coins", aggregation: "sum", order: "desc" },
    { name: "kills", aggregation: "sum", order: "desc", reset: "daily" },
  ] } });
  assert.equal(preview.body.needsConfirm, true);
  assert.deepEqual(preview.body.valuesDeleted, ["kills"]);
});

test("set_items outside production changes it at once, unless it would delete stacks: then it previews first", async () => {
  const { tool } = rig();
  const two = { version: 1, items: [{ name: "gold", kind: "currency" }, { name: "potion", price: { gold: 5 } }] };
  const set = await tool("set_items", { scope: "editor", definitions: two });
  assert.deepEqual([set.isError, set.body.changed, set.body.definitions.items.length], [false, true, 2]);
  const preview = await tool("set_items", { scope: "editor", definitions: { version: 1, items: [{ name: "gold", kind: "currency" }] } });
  assert.deepEqual([preview.body.changed, preview.body.needsConfirm, preview.body.stacksDeleted], [false, true, ["potion"]]);
  assert.equal((await tool("get_items", { scope: "editor" })).body.definitions.items.length, 2, "nothing changed");
  const done = await tool("set_items", { scope: "editor", definitions: { version: 1, items: [{ name: "gold", kind: "currency" }] }, confirm: true });
  assert.equal(done.body.changed, true);
  const check = await tool("check_items", { scope: "editor", definitions: { version: 1, items: [{ name: "x", price: { gold: 1 } }] } });
  assert.deepEqual([check.isError, check.body.valid], [false, false], "an invalid catalog is an answer, not a failed call");
});

test("get_items_player_view reads what players see of the catalog, and what is left out", async () => {
  const { tool } = rig();
  await tool("set_items", { scope: "editor", definitions: { version: 1, items: [{ name: "gold", kind: "currency" }, { name: "old.sword", listed: false }] } });
  const view = await tool("get_items_player_view", { scope: "editor" });
  assert.deepEqual([view.isError, view.body.items.map((i: any) => i.name), view.body.leftOut], [false, ["gold"], [{ name: "old.sword", reason: "unlisted" }]], view.text);
});

test("set_items always previews when the stored catalog cannot be read, and says so", async () => {
  // Which items the stored catalog held is unknown, so which stacks a replacement deletes is too: never at once.
  const inventory = createMemoryInventoryStore();
  const { tool } = rig(undefined, inventory);
  await inventory.setDefinitions("project:p1:scope:editor", '{"version":1,"items":"broken"}', { remove: [] });
  const definitions = { version: 1, items: [{ name: "gold", kind: "currency" }] };
  const preview = await tool("set_items", { scope: "editor", definitions });
  assert.deepEqual([preview.body.changed, preview.body.needsConfirm, preview.body.storedUnreadable], [false, true, true], preview.text);
  assert.match(preview.body.message, /cannot be read/);
  assert.equal(await inventory.getDefinitions("project:p1:scope:editor"), '{"version":1,"items":"broken"}', "nothing changed");
  assert.equal((await tool("set_items", { scope: "editor", definitions, confirm: true })).body.changed, true);
  // Readable again: a change that deletes nothing goes through at once.
  assert.equal((await tool("set_items", { scope: "editor", definitions: { version: 1, items: [{ name: "gold", kind: "currency", maxStack: 9 }] } })).body.changed, true);
});

test("reset_items asks for confirm in every scope, and set_items previews in production", async () => {
  const { tool } = rig();
  await tool("set_items", { scope: "editor", definitions: { version: 1, items: [{ name: "gold", kind: "currency" }] } });
  const preview = await tool("reset_items", { scope: "editor" });
  assert.deepEqual([preview.body.changed, preview.body.stacksDeleted], [false, ["gold"]]);
  assert.equal((await tool("reset_items", { scope: "editor", confirm: true })).body.isDefault, true);
  const production = await tool("set_items", { scope: "production", definitions: { version: 1, items: [] } });
  assert.deepEqual([production.body.changed, production.body.needsConfirm], [false, true]);
  assert.equal((await tool("get_items", { scope: "production" })).body.isDefault, true);
  assert.equal((await tool("get_items_schema")).isError, false);
});

test("delete_publisher_data asks for confirm in every scope: it deletes the value for good", async () => {
  const { tool } = rig();
  await tool("set_publisher_data", { scope: "editor", key: "news", value: 1 });
  const preview = await tool("delete_publisher_data", { scope: "editor", key: "news" });
  assert.equal(preview.body.needsConfirm, true);
  assert.equal((await tool("get_publisher_data", { scope: "editor", key: "news" })).body.value, 1, "nothing was deleted");
  assert.equal((await tool("delete_publisher_data", { scope: "editor", key: "news", confirm: true })).isError, false);
  assert.equal((await tool("get_publisher_data", { scope: "editor", key: "news" })).isError, true);
});

test("publisher data: set, read, a production change shown first, then deleted with its version", async () => {
  const { tool } = rig();
  const set = await tool("set_publisher_data", { scope: "editor", key: "news", value: { title: "Winter sale" } });
  assert.equal(set.isError, false);
  assert.equal((await tool("get_publisher_data", { scope: "editor", key: "news" })).body.value.title, "Winter sale");
  assert.equal((await tool("list_publisher_data", { scope: "editor" })).body.entries.length, 1);

  const preview = await tool("set_publisher_data", { scope: "production", key: "news", value: 1 });
  assert.equal(preview.body.needsConfirm, true);
  assert.equal(preview.body.current, null);
  assert.equal((await tool("get_publisher_data", { scope: "production", key: "news" })).isError, true);

  const version = set.body.version;
  const stale = await tool("delete_publisher_data", { scope: "editor", key: "news", ifVersion: version + 5, confirm: true });
  assert.equal(stale.isError, true);
  assert.equal(stale.body.code, "version_conflict");
  const removed = await tool("delete_publisher_data", { scope: "editor", key: "news", ifVersion: version, confirm: true });
  assert.equal(removed.isError, false);
});

test("project data: set, read, a production change shown first, a guarded delete that previews in every scope", async () => {
  const { tool } = rig();
  const set = await tool("set_project_data", { scope: "editor", key: "xpBoost", value: { multiplier: 2 } });
  assert.equal(set.isError, false, JSON.stringify(set.body));
  assert.equal((await tool("get_project_data", { scope: "editor", key: "xpBoost" })).body.value.multiplier, 2);
  assert.equal((await tool("list_project_data", { scope: "editor" })).body.entries.length, 1);
  assert.equal((await tool("list_publisher_data", { scope: "editor" })).body.entries.length, 0, "project data is not publisher data");

  const preview = await tool("set_project_data", { scope: "production", key: "xpBoost", value: 3 });
  assert.equal(preview.body.needsConfirm, true);
  assert.equal(preview.body.current, null);
  assert.equal((await tool("get_project_data", { scope: "production", key: "xpBoost" })).isError, true);

  const deletePreview = await tool("delete_project_data", { scope: "editor", key: "xpBoost" });
  assert.equal(deletePreview.body.needsConfirm, true);
  assert.equal(deletePreview.body.version, set.body.version);
  const stale = await tool("delete_project_data", { scope: "editor", key: "xpBoost", ifVersion: set.body.version + 5, confirm: true });
  assert.equal(stale.body.code, "version_conflict");
  assert.equal((await tool("delete_project_data", { scope: "editor", key: "xpBoost", ifVersion: set.body.version, confirm: true })).isError, false);
  assert.equal((await tool("get_project_data", { scope: "editor", key: "xpBoost" })).isError, true);
});

test("a production preview of publisher data says whether the value exists, and gives its version to confirm against", async () => {
  const { tool } = rig();
  const absent = await tool("set_publisher_data", { scope: "production", key: "motd", value: 1 });
  assert.equal(absent.body.exists, false);
  await tool("set_publisher_data", { scope: "production", key: "motd", value: 1, confirm: true });
  const present = await tool("delete_publisher_data", { scope: "production", key: "motd" });
  assert.equal(present.body.exists, true);
  assert.equal(present.body.version, 1);
});

test("a write that happened says so, the same way a preview says it did not", async () => {
  const { tool } = rig();
  assert.equal((await tool("set_policy", { scope: "editor", policy: STRICT_POLICY })).body.changed, true);
  assert.equal((await tool("reset_policy", { scope: "editor" })).body.changed, true);
  assert.equal((await tool("set_publisher_data", { scope: "editor", key: "motd", value: 1 })).body.changed, true);
  const removed = await tool("delete_publisher_data", { scope: "editor", key: "motd", confirm: true });
  assert.equal(removed.body.changed, true);
  assert.equal(removed.body.key, "motd");
});

test("the read tools say how to go back to the default, since writing the default back is not the same", async () => {
  const { rpc } = rig();
  const { result } = await rpc("tools/list");
  const byName = new Map<string, any>(result.tools.map((t: any) => [t.name, t]));
  assert.match(byName.get("get_policy").description, /reset_policy/);
  assert.match(byName.get("get_stats").description, /reset_stats/);
  assert.match(byName.get("get_config_log").description, /fromThisProject/);
});

test("check_policy and check_stats judge a document without storing it", async () => {
  const { tool, app } = rig();
  const good = await tool("check_policy", { scope: "production", policy: STRICT_POLICY });
  assert.deepEqual([good.isError, good.body.valid], [false, true]);
  const bad = await tool("check_policy", { scope: "production", policy: { version: 1, data: { default: "everything" } } });
  assert.deepEqual([bad.isError, bad.body.valid], [false, false], "an invalid document is an answer, not a failed call");
  assert.ok(bad.body.problems.length > 0);
  assert.equal((await policyAsGame(app, "production")).isDefault, true);
  const stats = await tool("check_stats", { scope: "editor", definitions: { version: 1, stats: [] } });
  assert.deepEqual([stats.body.valid, stats.body.valuesDeleted], [true, []]);
});

test("a production preview says whether the backend would accept the change", async () => {
  const { tool } = rig();
  const preview = await tool("set_policy", { scope: "production", policy: { version: 1, data: { default: "everything" } } });
  assert.equal(preview.body.needsConfirm, false, "nothing to confirm until it is fixed");
  assert.equal(preview.body.valid, false);
  assert.ok(preview.body.problems.length > 0);
  assert.match(preview.body.message, /would refuse/);
});

test("list_scopes offers production and every scope the project configured", async () => {
  const { tool } = rig();
  assert.deepEqual((await tool("list_scopes")).body.scopes, ["production"]);
  await tool("set_policy", { scope: "editor", policy: STRICT_POLICY });
  assert.deepEqual((await tool("list_scopes")).body.scopes, ["editor", "production"]);
});

test("a publisher data name cannot climb out of its route", async () => {
  const { tool, sent } = rig();
  for (const key of ["..", ".", "a/../../policy"]) {
    const answer = await tool("get_publisher_data", { scope: "editor", key });
    assert.equal(answer.isError, true);
  }
  assert.ok(sent.every((r) => new URL(r.url).pathname.startsWith("/api/admin/publisher/data")));
});

test("the logs: config-log records the MCP's change, the privacy log reads", async () => {
  const { tool } = rig();
  await tool("set_policy", { scope: "editor", policy: STRICT_POLICY });
  const log = await tool("get_config_log", { scope: "editor" });
  assert.equal(log.body.records[0].area, "policy");
  const privacy = await tool("get_privacy_log", { scope: "editor", limit: 10 });
  assert.equal(privacy.isError, false);
  assert.deepEqual(privacy.body.records, []);
});

test("the schemas are read with the admin key: the backend answers them to no outsider", async () => {
  const { tool, sent } = rig();
  assert.equal((await tool("get_policy_schema")).isError, false);
  assert.equal((await tool("get_stats_schema")).isError, false);
  assert.ok(sent.length > 0 && sent.every((r) => r.headers.get("authorization") === `Bearer ${ADMIN}`));
});

test("a backend that cannot be reached is a tool error that names the URL, never the key", async () => {
  const { tool } = rig(async () => {
    throw new TypeError(`fetch failed for Bearer ${ADMIN}`);
  });
  const answer = await tool("get_policy", { scope: "editor" });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /backend\.test/);
  assert.ok(!answer.text.includes(ADMIN));
});

test("a redirect is not followed: the admin key goes to the configured backend only", async () => {
  const { tool } = rig(async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } }));
  const answer = await tool("get_policy", { scope: "editor" });
  assert.equal(answer.isError, true);
  assert.ok(!answer.text.includes(ADMIN));
});
