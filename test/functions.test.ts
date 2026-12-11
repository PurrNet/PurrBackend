import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { FUNCTION_BOUNDS, FUNCTIONS_SCHEMA, MAX_FUNCTIONS, validateFunctions } from "../src/functions/registry.ts";
import { newSigningKey, SIGNATURE_HEADER, signatureHeader, verifySignature } from "../src/functions/signing.ts";
import { hostedFunctionName } from "../src/hosting/versions.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createMemoryFunctionSettingsStore, createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import { OutboundError, type OutboundRequest, type OutboundResponse } from "../src/outbound/http.ts";
import type { FunctionSettingsStore, ObjectStorage } from "../src/ports.ts";

// Cloud code's configuration: the function registry and its signing keys, under the admin
// key. The endpoint is a fake here; `test/outbound.test.ts` covers how a real one is reached.

const ADMIN = "ak_test";
const OTHER_ADMIN = "ak_other";
const KEY = Buffer.alloc(32, 7);
const URL_OK = "https://functions.example.test/purr";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const NOW = new Date("2026-12-01T12:00:00.000Z");

type Endpoint = (request: OutboundRequest) => Promise<OutboundResponse> | OutboundResponse;

/** An endpoint that checks the signature with the secrets it was given and answers the ping as the C# package will. */
function honestEndpoint(secrets: Record<string, string>, seen: OutboundRequest[] = []): Endpoint {
  return (request) => {
    seen.push(request);
    const body = String(request.body ?? "");
    if (!verifySignature(request.headers?.[SIGNATURE_HEADER] ?? null, body, secrets, Math.floor(NOW.getTime() / 1000))) {
      return answer(401, { error: "bad signature" });
    }
    return answer(200, { pong: JSON.parse(body).callId });
  };
}

function answer(status: number, body: unknown): OutboundResponse {
  return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(body)) };
}

function setup(options: { key?: Buffer | null; limits?: Partial<Limits>; settings?: FunctionSettingsStore } = {}) {
  const db = openDatabase(":memory:");
  const state = { endpoint: (() => answer(500, {})) as Endpoint };
  const settings = options.settings ?? createMemoryFunctionSettingsStore();
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[ADMIN, "p1"], [OTHER_ADMIN, "p2"], ["sk_test", "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => NOW,
    functions: {
      key: options.key === undefined ? KEY : options.key,
      settings,
      http: async (request) => state.endpoint(request),
    },
  });
  return { app, state, settings };
}

async function call(app: App, method: string, path: string, options: { key?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? ADMIN}` };
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function makeKey(app: App, options: { key?: string; scope?: string } = {}) {
  const res = await call(app, "POST", "/api/admin/functions/signing-keys", options);
  assert.equal(res.status, 201, res.text);
  return res.body as { id: string; secret: string; createdAt: string };
}

const registry = (signingKeyId: string, functions: unknown[] = [{ name: "claimDailyReward" }]) => ({
  version: 1,
  endpoint: { url: URL_OK, signingKeyId },
  functions,
});

// ---- The registry's format ----

test("the schema and the validator agree about which fields exist", () => {
  const top = Object.keys(FUNCTIONS_SCHEMA.properties).sort();
  const endpoint = Object.keys(FUNCTIONS_SCHEMA.properties.endpoint.properties).sort();
  const fn = Object.keys(FUNCTIONS_SCHEMA.properties.functions.items.properties).sort();
  assert.deepEqual(top, ["endpoint", "functions", "version"]);
  const full = { name: "a", callers: "any", timeoutMs: 1000, argsMaxBytes: 100, resultMaxBytes: 100, callsPerPlayerPerMinute: 5 };
  assert.deepEqual(Object.keys(full).sort(), fn);
  const checked = validateFunctions({ version: 1, endpoint: { url: URL_OK, signingKeyId: "fk_AAAAAAAAAAAAAAAA" }, functions: [full] });
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(endpoint, ["functionName", "kind", "signingKeyId", "url", "version"]);
  for (const example of FUNCTIONS_SCHEMA.examples) assert.ok(validateFunctions(example).ok, "the schema's own example is valid");
  // A field the schema does not declare is refused at every level.
  for (const [input, path] of [
    [{ ...registry("fk_AAAAAAAAAAAAAAAA"), extra: 1 }, "/extra"],
    [{ ...registry("fk_AAAAAAAAAAAAAAAA"), endpoint: { url: URL_OK, signingKeyId: "fk_AAAAAAAAAAAAAAAA", secret: "x" } }, "/endpoint/secret"],
    [registry("fk_AAAAAAAAAAAAAAAA", [{ name: "a", runtime: "node" }]), "/functions/0/runtime"],
  ] as const) {
    const result = validateFunctions(input);
    assert.ok(!result.ok && result.problems.some((p) => p.path === path), path);
  }
});

test("a hosted endpoint comes only from the backend's own hosting, for its own owner's function and a numbered version", () => {
  const OWNER = "project:p1:scope:production";
  const hosted = (endpoint: Record<string, unknown>) => ({ version: 1, endpoint: { kind: "hosted", functionName: hostedFunctionName(OWNER), version: "3", signingKeyId: "fk_AAAAAAAAAAAAAAAA", ...endpoint }, functions: [{ name: "a" }] });
  // From a request (the Admin API, a GitHub deploy): never.
  const sent = validateFunctions(hosted({}));
  assert.ok(!sent.ok && sent.problems.some((p) => p.path === "/endpoint/kind"), JSON.stringify(sent));
  // From the backend's own hosting state: for that owner.
  const own = validateFunctions(hosted({}), { hosted: { ownerId: OWNER } });
  assert.ok(own.ok, JSON.stringify(own));
  assert.deepEqual(own.registry.endpoint, { kind: "hosted", functionName: hostedFunctionName(OWNER), version: "3", signingKeyId: "fk_AAAAAAAAAAAAAAAA" });
  for (const [endpoint, path] of [
    [{ functionName: hostedFunctionName("project:p2:scope:production") }, "/endpoint/functionName"],
    [{ functionName: hostedFunctionName("project:p1:scope:editor") }, "/endpoint/functionName"],
    [{ version: "$LATEST" }, "/endpoint/version"],
    [{ version: "live" }, "/endpoint/version"],
    [{ version: 3 }, "/endpoint/version"],
    [{ url: URL_OK }, "/endpoint/url"],
    [{ kind: "lambda" }, "/endpoint/kind"],
  ] as const) {
    const result = validateFunctions(hosted(endpoint), { hosted: { ownerId: OWNER } });
    assert.ok(!result.ok && result.problems.some((p) => p.path === path), `${JSON.stringify(endpoint)}: ${JSON.stringify(result)}`);
  }
  // A URL endpoint may say its kind; it is kept as before, without one.
  const url = validateFunctions({ version: 1, endpoint: { kind: "url", url: URL_OK, signingKeyId: "fk_AAAAAAAAAAAAAAAA" }, functions: [] });
  assert.ok(url.ok);
  assert.deepEqual(url.registry.endpoint, { url: URL_OK, signingKeyId: "fk_AAAAAAAAAAAAAAAA" });
  const mixed = validateFunctions({ version: 1, endpoint: { url: URL_OK, functionName: "x", signingKeyId: "fk_AAAAAAAAAAAAAAAA" }, functions: [] });
  assert.ok(!mixed.ok && mixed.problems.some((p) => p.path === "/endpoint/functionName"));
});

test("a function left without bounds gets the defaults, and the list is kept in name order", () => {
  const checked = validateFunctions(registry("fk_AAAAAAAAAAAAAAAA", [{ name: "openChest", timeoutMs: 3000 }, { name: "claim" }]));
  assert.ok(checked.ok);
  assert.deepEqual(checked.registry.functions, [
    { name: "claim", callers: "players", timeoutMs: 5000, argsMaxBytes: 16384, resultMaxBytes: 65536, callsPerPlayerPerMinute: 60 },
    { name: "openChest", callers: "players", timeoutMs: 3000, argsMaxBytes: 16384, resultMaxBytes: 65536, callsPerPlayerPerMinute: 60 },
  ]);
});

test("who may call a function is players (the default), servers or any, and nothing else", () => {
  const checked = validateFunctions(registry("fk_AAAAAAAAAAAAAAAA", [{ name: "grantAll", callers: "servers" }, { name: "both", callers: "any" }, { name: "mine" }]));
  assert.ok(checked.ok);
  assert.deepEqual(checked.registry.functions.map((f) => [f.name, f.callers]), [["both", "any"], ["grantAll", "servers"], ["mine", "players"]]);
  for (const callers of ["server", "Players", "", null, ["servers"], 1]) {
    const refused = validateFunctions(registry("fk_AAAAAAAAAAAAAAAA", [{ name: "a", callers }]));
    assert.ok(!refused.ok && refused.problems.some((p) => p.path === "/functions/0/callers"), JSON.stringify(callers));
  }
});

test("endpoint URLs the backend would never call are refused when saved, not only when called", () => {
  for (const url of [
    "http://functions.example.test/purr",
    "https://user:pass@functions.example.test/purr",
    "https://functions.example.test:22/purr",
    "https://functions.example.test/purr#frag",
    "not a url",
    "",
    `https://functions.example.test/${"a".repeat(2048)}`,
  ]) {
    const checked = validateFunctions({ ...registry("fk_AAAAAAAAAAAAAAAA"), endpoint: { url, signingKeyId: "fk_AAAAAAAAAAAAAAAA" } });
    assert.ok(!checked.ok && checked.problems.some((p) => p.path === "/endpoint/url"), url);
  }
});

test("an http endpoint on this machine is accepted only for local development", () => {
  const local = { ...registry("fk_AAAAAAAAAAAAAAAA"), endpoint: { url: "http://127.0.0.1:47692/purr", signingKeyId: "fk_AAAAAAAAAAAAAAAA" } };
  const refused = validateFunctions(local);
  assert.ok(!refused.ok && refused.problems.some((p) => p.path === "/endpoint/url"));
  assert.ok(validateFunctions(local, { localEndpoints: true }).ok);
  const elsewhere = { ...local, endpoint: { ...local.endpoint, url: "http://functions.example.test/purr" } };
  assert.ok(!validateFunctions(elsewhere, { localEndpoints: true }).ok, "only this machine");
});

test("names, bounds and counts outside the format are refused, each with its place", () => {
  const cases: [unknown[], string][] = [
    [[{ name: "_ping" }], "/functions/0/name"],
    [[{ name: "1st" }], "/functions/0/name"],
    [[{ name: "has-dash" }], "/functions/0/name"],
    [[{ name: "a".repeat(65) }], "/functions/0/name"],
    [[{ name: "a" }, { name: "a" }], "/functions/1/name"],
    [[{ name: "a", timeoutMs: FUNCTION_BOUNDS.timeoutMs.max + 1 }], "/functions/0/timeoutMs"],
    [[{ name: "a", timeoutMs: 99 }], "/functions/0/timeoutMs"],
    [[{ name: "a", argsMaxBytes: 1.5 }], "/functions/0/argsMaxBytes"],
    [[{ name: "a", resultMaxBytes: "big" }], "/functions/0/resultMaxBytes"],
    [[{ name: "a", callsPerPlayerPerMinute: 0 }], "/functions/0/callsPerPlayerPerMinute"],
    [Array.from({ length: MAX_FUNCTIONS + 1 }, (_, i) => ({ name: `f${i}` })), "/functions"],
  ];
  for (const [functions, path] of cases) {
    const checked = validateFunctions(registry("fk_AAAAAAAAAAAAAAAA", functions));
    assert.ok(!checked.ok && checked.problems.some((p) => p.path === path), `${path} ${JSON.stringify(functions).slice(0, 60)}`);
  }
  for (const id of ["", "fk_short", "ak_AAAAAAAAAAAAAAAA", "fk_AAAAAAAAAAAAAAAA!"]) {
    const checked = validateFunctions(registry(id));
    assert.ok(!checked.ok && checked.problems.some((p) => p.path === "/endpoint/signingKeyId"), id);
  }
});

// ---- Signatures ----

test("a signature checks out only for its body, its key and within five minutes", () => {
  const key = newSigningKey(NOW.toISOString());
  const secrets = { [key.id]: key.secret };
  const t = 1_800_000_000;
  const header = signatureHeader(key, t, '{"a":1}');
  assert.equal(verifySignature(header, '{"a":1}', secrets, t), true);
  assert.equal(verifySignature(header, '{"a":1}', secrets, t + 300), true);
  assert.equal(verifySignature(header, '{"a":1}', secrets, t + 301), false, "too old");
  assert.equal(verifySignature(header, '{"a":1}', secrets, t - 301), false, "from the future");
  assert.equal(verifySignature(header, '{"a":2}', secrets, t), false, "another body");
  assert.equal(verifySignature(header, '{"a":1}', { [key.id]: "fks_other" }, t), false, "another secret");
  assert.equal(verifySignature(header, '{"a":1}', { fk_other: key.secret }, t), false, "a key id the endpoint does not hold");
  assert.equal(verifySignature(`${header},t=${t}`, '{"a":1}', secrets, t), false, "a field given twice");
  assert.equal(verifySignature(null, '{"a":1}', secrets, t), false);
  assert.equal(verifySignature(header.replace(/v1=[0-9a-f]+/, "v1=00"), '{"a":1}', secrets, t), false);
  assert.equal(verifySignature(header.replace(`k=${key.id}`, "k=__proto__"), '{"a":1}', secrets, t), false);
});

test("signing keys are fk_ ids with fks_ secrets of 32 random bytes, never the same twice", () => {
  const a = newSigningKey(NOW.toISOString());
  const b = newSigningKey(NOW.toISOString());
  assert.match(a.id, /^fk_[A-Za-z0-9_-]{16}$/);
  assert.match(a.secret, /^fks_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.secret, b.secret);
});

// ---- The Admin API ----

test("the schema is read with a credential, never by an outsider; a scope starts with no functions and no signing keys", async () => {
  const { app } = setup();
  assert.equal((await app.fetch(new Request("http://backend.test/api/schema/functions"))).status, 404);
  const schema = await app.fetch(new Request("http://backend.test/api/schema/functions", { headers: { authorization: `Bearer ${ADMIN}` } }));
  assert.equal(schema.status, 200);
  assert.equal((await schema.json() as any).title, "Functions");
  const res = await call(app, "GET", "/api/admin/functions");
  assert.deepEqual([res.status, res.body], [200, { registry: null, signingKeys: [], schema: "/api/schema/functions" }]);
});

test("a signing key's secret is answered once, when it is made, and never again", async () => {
  const { app, settings } = setup();
  const key = await makeKey(app);
  assert.match(key.id, /^fk_/);
  assert.match(key.secret, /^fks_/);
  assert.equal((await call(app, "POST", "/api/admin/functions/signing-keys")).status, 201);
  const listed = await call(app, "GET", "/api/admin/functions");
  assert.equal(listed.body.signingKeys.length, 2);
  assert.deepEqual(listed.body.signingKeys[0], { id: key.id, createdAt: NOW.toISOString(), inUse: false });
  assert.ok(!listed.text.includes(key.secret), "never in a later answer");
  const stored = await settings.get("project:p1:scope:production");
  assert.ok(stored && !stored.signingKeys.includes(key.secret) && !stored.signingKeys.includes(key.id), "sealed at rest, ids included");
});

test("saving the functions pings the endpoint, signed with the named key, and saves only when it answers", async () => {
  const { app, state } = setup();
  const key = await makeKey(app);
  const seen: OutboundRequest[] = [];
  state.endpoint = honestEndpoint({ [key.id]: key.secret }, seen);
  const put = await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.body.registry.functions[0].name, "claimDailyReward");
  assert.deepEqual(put.body.signingKeys, [{ id: key.id, createdAt: NOW.toISOString(), inUse: true }]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, URL_OK);
  assert.equal(seen[0].method, "POST");
  const ping = JSON.parse(String(seen[0].body));
  assert.deepEqual(Object.keys(ping).sort(), ["callId", "function", "projectId", "scope"]);
  assert.deepEqual([ping.function, ping.projectId, ping.scope], ["_ping", "p1", "production"]);
  assert.match(ping.callId, /^call_[A-Za-z0-9_-]{22}$/);
  assert.ok(!String(seen[0].body).includes(key.secret) && !JSON.stringify(seen[0].headers).includes(key.secret), "the secret never travels");
  assert.deepEqual((await call(app, "GET", "/api/admin/functions")).body.registry, put.body.registry);
});

test("an endpoint that does not answer the ping as it should fails the save, and nothing changes", async () => {
  const { app, state } = setup();
  const key = await makeKey(app);
  const wrongSecret = honestEndpoint({ [key.id]: "fks_not_the_secret" });
  const cases: [string, Endpoint, string][] = [
    ["unreachable", () => Promise.reject(new OutboundError("connect_failed")), "connect_failed"],
    ["private address", () => Promise.reject(new OutboundError("blocked_address")), "blocked_address"],
    ["slow", () => Promise.reject(new OutboundError("timeout")), "timeout"],
    ["any other failure", () => Promise.reject(new Error("boom: internal detail")), "connect_failed"],
    ["without the secret", wrongSecret, "status"],
    ["a 500", () => answer(500, { stack: "at Secret.cs:42" }), "status"],
    ["a pong of another call", () => answer(200, { pong: "call_other" }), "answer"],
    ["not JSON", () => ({ status: 200, headers: {}, body: Buffer.from("pong") }), "answer"],
  ];
  for (const [what, endpoint, reason] of cases) {
    state.endpoint = endpoint;
    const res = await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
    assert.deepEqual([res.status, res.body.code, res.body.reason], [400, "endpoint_check_failed", reason], what);
    assert.ok(!res.text.includes("Secret.cs") && !res.text.includes("internal detail"), `${what}: nothing the endpoint said is passed on`);
    assert.equal((await call(app, "GET", "/api/admin/functions")).body.registry, null, what);
  }
});

test("the functions must name a signing key of their own scope", async () => {
  const { app, state } = setup();
  const other = await makeKey(app, { scope: "editor" });
  state.endpoint = honestEndpoint({ [other.id]: other.secret });
  for (const id of [other.id, "fk_AAAAAAAAAAAAAAAA"]) {
    const res = await call(app, "PUT", "/api/admin/functions", { body: registry(id) });
    assert.deepEqual([res.status, res.body.code, res.body.problems?.[0]?.path], [400, "invalid_functions", "/endpoint/signingKeyId"], id);
  }
  const editor = await call(app, "PUT", "/api/admin/functions", { scope: "editor", body: registry(other.id) });
  assert.equal(editor.status, 200, "in its own scope it works");
  assert.equal((await call(app, "GET", "/api/admin/functions")).body.registry, null, "production is untouched");
});

test("a key the functions are signed with cannot be removed; another can, and an unknown one is not found", async () => {
  const { app, state } = setup();
  const used = await makeKey(app);
  const spare = await makeKey(app);
  state.endpoint = honestEndpoint({ [used.id]: used.secret });
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry(used.id) })).status, 200);
  const refused = await call(app, "DELETE", `/api/admin/functions/signing-keys/${used.id}`);
  assert.deepEqual([refused.status, refused.body.code], [409, "signing_key_in_use"]);
  const removed = await call(app, "DELETE", `/api/admin/functions/signing-keys/${spare.id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.signingKeys.map((k: any) => k.id), [used.id]);
  for (const id of [spare.id, "fk_AAAAAAAAAAAAAAAA", "not-an-id"]) {
    const res = await call(app, "DELETE", `/api/admin/functions/signing-keys/${id}`);
    assert.deepEqual([res.status, res.body.code], [404, "not_found"], id);
  }
});

test("rotating: a new key is added, the functions move to it, then the old one goes", async () => {
  const { app, state } = setup();
  const first = await makeKey(app);
  state.endpoint = honestEndpoint({ [first.id]: first.secret });
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry(first.id) })).status, 200);
  const second = await makeKey(app);
  state.endpoint = honestEndpoint({ [first.id]: first.secret, [second.id]: second.secret });
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry(second.id) })).status, 200);
  assert.equal((await call(app, "DELETE", `/api/admin/functions/signing-keys/${first.id}`)).status, 200);
  const now = (await call(app, "GET", "/api/admin/functions")).body;
  assert.equal(now.registry.endpoint.signingKeyId, second.id);
  assert.deepEqual(now.signingKeys.map((k: any) => [k.id, k.inUse]), [[second.id, true]]);
});

test("a scope holds at most five signing keys", async () => {
  const { app } = setup();
  for (let i = 0; i < 5; i++) await makeKey(app);
  const res = await call(app, "POST", "/api/admin/functions/signing-keys");
  assert.deepEqual([res.status, res.body.code, res.body.limit, res.body.secret], [409, "too_many_signing_keys", 5, undefined]);
});

test("removing the functions keeps the signing keys; removing nothing says so", async () => {
  const { app, state } = setup();
  const key = await makeKey(app);
  state.endpoint = honestEndpoint({ [key.id]: key.secret });
  await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
  const removed = await call(app, "DELETE", "/api/admin/functions");
  assert.deepEqual([removed.status, removed.body.deleted, removed.body.registry], [200, true, null]);
  assert.deepEqual(removed.body.signingKeys.map((k: any) => [k.id, k.inUse]), [[key.id, false]]);
  assert.equal((await call(app, "DELETE", "/api/admin/functions")).body.deleted, false);
  assert.equal((await call(app, "DELETE", `/api/admin/functions/signing-keys/${key.id}`)).status, 200, "no longer in use");
});

test("each change is in the configuration history by name, never with a secret", async () => {
  const { app, state } = setup();
  const key = await makeKey(app);
  state.endpoint = honestEndpoint({ [key.id]: key.secret });
  await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
  await call(app, "PUT", "/api/admin/functions", { body: registry(key.id, [{ name: "other" }]) });
  await call(app, "DELETE", "/api/admin/functions");
  await call(app, "DELETE", `/api/admin/functions/signing-keys/${key.id}`);
  const history = await call(app, "GET", "/api/admin/config-log");
  assert.equal(history.status, 200, history.text);
  const records = history.body.records.filter((r: any) => r.area === "functions").map((r: any) => [r.action, r.key]).reverse();
  assert.deepEqual(records, [
    ["created", `signing-keys/${key.id}`],
    ["created", null],
    ["replaced", null],
    ["deleted", null],
    ["deleted", `signing-keys/${key.id}`],
  ]);
  assert.ok(!history.text.includes(key.secret));
});

test("one project's functions and keys are never another's", async () => {
  const { app, state } = setup();
  const key = await makeKey(app);
  state.endpoint = honestEndpoint({ [key.id]: key.secret });
  await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
  const theirs = await call(app, "GET", "/api/admin/functions", { key: OTHER_ADMIN });
  assert.deepEqual([theirs.body.registry, theirs.body.signingKeys], [null, []]);
  const remove = await call(app, "DELETE", `/api/admin/functions/signing-keys/${key.id}`, { key: OTHER_ADMIN });
  assert.equal(remove.status, 404);
  const use = await call(app, "PUT", "/api/admin/functions", { key: OTHER_ADMIN, body: registry(key.id) });
  assert.deepEqual([use.status, use.body.code], [400, "invalid_functions"], "another project cannot sign with this key");
});

test("sealed keys copied into another project's row do not open there", async () => {
  const settings = createMemoryFunctionSettingsStore();
  const { app } = setup({ settings });
  await makeKey(app);
  const mine = await settings.get("project:p1:scope:production");
  await settings.put("project:p2:scope:production", { registry: null, signingKeys: mine!.signingKeys, deployTrust: null, hostedVersions: null, secrets: null, hosting: null }, { at: NOW.toISOString(), expected: null });
  const res = await call(app, "GET", "/api/admin/functions", { key: OTHER_ADMIN });
  assert.deepEqual([res.status, res.body.code], [503, "function_settings_unreadable"]);
  const { app: otherKey } = setup({ settings, key: Buffer.alloc(32, 9) });
  const res2 = await call(otherKey, "GET", "/api/admin/functions");
  assert.deepEqual([res2.status, res2.body.code], [503, "function_settings_unreadable"], "nor under another sealing key");
});

test("without the sealing key every functions route is unavailable, never half on", async () => {
  const { app } = setup({ key: null });
  for (const [method, path] of [
    ["GET", "/api/admin/functions"], ["PUT", "/api/admin/functions"], ["DELETE", "/api/admin/functions"],
    ["POST", "/api/admin/functions/signing-keys"], ["DELETE", "/api/admin/functions/signing-keys/fk_AAAAAAAAAAAAAAAA"],
  ] as const) {
    const res = await call(app, method, path, { body: method === "PUT" ? registry("fk_AAAAAAAAAAAAAAAA") : undefined });
    assert.deepEqual([res.status, res.body.code], [503, "functions_unavailable"], `${method} ${path}`);
  }
});

test("saves that ping the endpoint have a budget of their own per scope", async () => {
  const { app, state } = setup({ limits: { functionChecksPerMinute: 2 } });
  const key = await makeKey(app);
  state.endpoint = honestEndpoint({ [key.id]: key.secret });
  for (let i = 0; i < 2; i++) assert.equal((await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) })).status, 200);
  const res = await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
  assert.deepEqual([res.status, res.body.code], [429, "rate_limited"]);
});

test("unknown fields, parameters, methods and paths are refused", async () => {
  const { app } = setup();
  assert.equal((await call(app, "GET", "/api/admin/functions?x=1")).body.code, "unknown_parameter");
  assert.equal((await call(app, "POST", "/api/admin/functions")).status, 405);
  assert.equal((await call(app, "GET", "/api/admin/functions/signing-keys")).status, 405);
  assert.equal((await call(app, "POST", "/api/admin/functions/signing-keys", { body: { name: "x" } })).status, 400);
  assert.equal((await call(app, "GET", "/api/admin/functions/other")).status, 404);
  assert.equal((await call(app, "PUT", "/api/admin/functions", { body: { version: 1 } })).body.code, "invalid_functions");
});

test("a secret never reaches the logs", async () => {
  const lines: string[] = [];
  const original = { log: console.log, error: console.error };
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  try {
    const { app, state } = setup();
    const key = await makeKey(app);
    state.endpoint = honestEndpoint({ [key.id]: key.secret });
    await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
    state.endpoint = () => answer(500, {});
    await call(app, "PUT", "/api/admin/functions", { body: registry(key.id) });
    await call(app, "DELETE", "/api/admin/functions");
    assert.ok(lines.length > 0);
    assert.ok(lines.every((line) => !line.includes(key.secret)));
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
});
