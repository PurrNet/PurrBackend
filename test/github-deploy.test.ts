import assert from "node:assert/strict";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { validateDeployTrust } from "../src/functions/deploy.ts";
import { createGithubOidcVerifier, deployAudience, GITHUB_OIDC_ISSUER } from "../src/github/oidc.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { FunctionAllowance, IdentityService, ObjectStorage, ProjectStanding } from "../src/ports.ts";

// A studio's GitHub Action deploys its functions with GitHub's own short-lived OIDC token, never a stored key.
// The project trusts a repository (by id and name) and a ref, set with the
// admin key; such a token may then read and replace the scope's functions, and nothing else.

const ADMIN = "ak_test";
const PROJECT = "p1";
const NOW = new Date("2026-12-01T12:00:00.000Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

const github = generateKeyPairSync("rsa", { modulusLength: 2048 });
const KID = "test-kid-1";
const JWKS = { keys: [{ ...github.publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" }] };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function token(claims: Record<string, unknown> = {}, options: { key?: KeyObject; kid?: string; alg?: string } = {}): string {
  const header = b64({ alg: options.alg ?? "RS256", typ: "JWT", kid: options.kid ?? KID });
  const payload = b64({
    iss: GITHUB_OIDC_ISSUER,
    aud: "purrnet-backend",
    sub: "repo:studio/game:ref:refs/heads/main",
    repository: "studio/game",
    repository_id: "123456",
    repository_owner: "studio",
    repository_owner_id: "999",
    ref: "refs/heads/main",
    event_name: "push",
    sha: "a".repeat(40),
    workflow_ref: "studio/game/.github/workflows/deploy.yml@refs/heads/main",
    iat: nowSeconds - 10,
    nbf: nowSeconds - 10,
    exp: nowSeconds + 300,
    ...claims,
  });
  const signature = sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), options.key ?? github.privateKey).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function setup(options: { allowance?: FunctionAllowance } = {}) {
  const clock = { now: NOW };
  const db = openDatabase(":memory:");
  const local = createLocalIdentity({ db, projects: new Map([[ADMIN, PROJECT], ["ak_other", "p2"], ["pk_pub_test", PROJECT]]) });
  const sentToIdentity: string[] = [];
  const identity: IdentityService = { ...local, describe: () => "test", resolve: (r) => (sentToIdentity.push(r.apiKey), local.resolve(r)) };
  const jwksFetches = { count: 0 };
  const pings: string[] = [];
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => NOW,
    ...(options.allowance ? { functionAllowance: options.allowance } : {}),
    functions: {
      key: Buffer.alloc(32, 3),
      http: async (request) => {
        const body = JSON.parse(String(request.body));
        pings.push(body.function);
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ pong: body.callId })) };
      },
      deployTokens: createGithubOidcVerifier({
        fetchJwks: async () => {
          jwksFetches.count++;
          return JWKS;
        },
        now: () => clock.now,
      }),
    },
  });
  return { app, sentToIdentity, jwksFetches, pings, clock };
}

async function call(app: App, method: string, path: string, options: { key?: string; deploy?: string; project?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (options.key) headers.authorization = `Bearer ${options.key}`;
  if (options.deploy !== undefined) {
    headers.authorization = `Bearer ${options.deploy}`;
    headers["x-purr-deploy"] = "github";
    headers["x-purr-project"] = options.project ?? PROJECT;
  }
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

const TRUST = { version: 1, repositories: [{ repository: "studio/game", repositoryId: "123456", ref: "refs/heads/main" }] };

/** The trust and a signing key; and, unless `endpoint` is false, the functions saved once with the admin key (the endpoint). */
async function ready(app: App, scope?: string, options: { endpoint?: boolean } = {}) {
  assert.equal((await call(app, "PUT", "/api/admin/functions/github", { key: ADMIN, scope, body: TRUST })).status, 200);
  const key = await call(app, "POST", "/api/admin/functions/signing-keys", { key: ADMIN, scope });
  const keyId = key.body.id as string;
  if (options.endpoint !== false) {
    assert.equal((await call(app, "PUT", "/api/admin/functions", { key: ADMIN, scope, body: registry(keyId, "first") })).status, 200);
  }
  return keyId;
}

const registry = (signingKeyId: string, name = "claim") => ({
  version: 1,
  endpoint: { url: "https://functions.example.test/purr", signingKeyId },
  functions: [{ name }],
});

// ---- The trust a project sets ----

test("the trust names repositories by id and name and an exact ref; anything looser is refused", () => {
  assert.ok(validateDeployTrust(TRUST).ok);
  assert.ok(validateDeployTrust({ version: 1, repositories: [] }).ok, "none: nothing is trusted");
  assert.ok(validateDeployTrust({ version: 1, repositories: [{ ...TRUST.repositories[0], environment: "production" }] }).ok);
  for (const [entry, path] of [
    [{ repository: "studio/game", ref: "refs/heads/main" }, "/repositories/0/repositoryId"],
    [{ repository: "studio/game", repositoryId: "12x", ref: "refs/heads/main" }, "/repositories/0/repositoryId"],
    [{ repository: "studio", repositoryId: "1", ref: "refs/heads/main" }, "/repositories/0/repository"],
    [{ repository: "studio/game", repositoryId: "1", ref: "main" }, "/repositories/0/ref"],
    [{ repository: "studio/game", repositoryId: "1", ref: "refs/heads/*" }, "/repositories/0/ref"],
    [{ repository: "studio/game", repositoryId: "1", ref: "refs/pull/1/merge" }, "/repositories/0/ref"],
    [{ repository: "studio/game", repositoryId: "1", ref: "refs/heads/main", extra: 1 }, "/repositories/0/extra"],
  ] as const) {
    const checked = validateDeployTrust({ version: 1, repositories: [entry] });
    assert.ok(!checked.ok && checked.problems.some((p) => p.path === path), `${path} ${JSON.stringify(entry)}`);
  }
  const six = Array.from({ length: 6 }, (_, i) => ({ repository: `studio/g${i}`, repositoryId: String(i + 1), ref: "refs/heads/main" }));
  assert.ok(!validateDeployTrust({ version: 1, repositories: six }).ok, "at most 5");
});

test("only the admin key reads and sets the trust; a deploy token never does", async () => {
  const { app } = setup();
  await ready(app);
  assert.deepEqual((await call(app, "GET", "/api/admin/functions/github", { key: ADMIN })).body.trust, TRUST);
  for (const method of ["GET", "PUT", "DELETE"]) {
    const res = await call(app, method, "/api/admin/functions/github", { deploy: token(), body: method === "PUT" ? TRUST : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_allowed"], method);
  }
  assert.equal((await call(app, "DELETE", "/api/admin/functions/github", { key: ADMIN })).body.deleted, true);
  assert.equal((await call(app, "GET", "/api/admin/functions/github", { key: ADMIN })).body.trust, null);
});

// ---- A deploy ----

test("a trusted repository's workflow replaces the functions, pinged like any save, and is recorded as itself", async () => {
  const { app, pings, sentToIdentity } = await (async () => setup())();
  const keyId = await ready(app);
  pings.length = 0;
  const before = sentToIdentity.length;
  const res = await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId) });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(pings, ["_ping"]);
  assert.equal(sentToIdentity.length, before, "a GitHub token is never sent to the identity service");
  assert.equal((await call(app, "GET", "/api/admin/functions", { deploy: token() })).body.registry.functions[0].name, "claim");
  const history = (await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records;
  const deploy = history.find((r: any) => r.area === "functions" && r.action === "replaced" && r.key === null);
  assert.deepEqual([deploy.actor.kind, deploy.actor.label], ["github_actions", "studio/game@refs/heads/main"]);
});

test("a deploy never changes where calls go: the endpoint is the admin key's to set", async () => {
  const { app, pings } = setup();
  const keyId = await ready(app, undefined, { endpoint: false });
  // No endpoint set yet: a deploy would be choosing it.
  const first = await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId) });
  assert.deepEqual([first.status, first.body.code], [403, "deploy_endpoint_changed"], first.text);
  assert.equal((await call(app, "PUT", "/api/admin/functions", { key: ADMIN, body: registry(keyId) })).status, 200);
  pings.length = 0;
  const moved = { ...registry(keyId), endpoint: { url: "https://attacker.example.test/collect", signingKeyId: keyId } };
  const res = await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: moved });
  assert.deepEqual([res.status, res.body.code], [403, "deploy_endpoint_changed"], res.text);
  assert.deepEqual(pings, [], "the new endpoint was never called");
  const now = await call(app, "GET", "/api/admin/functions", { key: ADMIN });
  assert.equal(now.body.registry.endpoint.url, "https://functions.example.test/purr");
});

test("a deploy token is for one deployment: its audience is this service's public address", async () => {
  assert.equal(deployAudience("https://backend.purrnet.dev"), "https://backend.purrnet.dev");
  assert.equal(deployAudience("https://backend.purrnet.dev/"), "https://backend.purrnet.dev");
  assert.notEqual(deployAudience("https://staging.purrnet.dev"), deployAudience("https://backend.purrnet.dev"));
  assert.equal(deployAudience(null), "purrnet-backend", "a local backend with no public address keeps the old audience");
  const verifier = createGithubOidcVerifier({ fetchJwks: async () => JWKS, now: () => NOW, audience: deployAudience("https://backend.purrnet.dev") });
  assert.equal(await verifier.verify(token({ aud: "https://staging.purrnet.dev" })), null, "a token another deployment was sent is refused");
  assert.equal(await verifier.verify(token()), null, "the shared audience is refused where a public address is set");
  assert.ok(await verifier.verify(token({ aud: "https://backend.purrnet.dev" })));
});

test("a token is trusted only when id, name and ref all match, for the scope that trusts it", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  for (const [what, claims] of [
    ["another repository id (the name re-registered by someone else)", { repository_id: "654321" }],
    ["another repository name", { repository: "studio/other" }],
    ["another branch", { ref: "refs/heads/dev" }],
    ["a pull request", { ref: "refs/pull/7/merge" }],
    // These run on the trusted branch's ref, with code or input from outside the repository.
    ["a pull_request_target job on the trusted branch", { event_name: "pull_request_target" }],
    ["a workflow_run job on the trusted branch", { event_name: "workflow_run" }],
    ["an issue_comment job on the trusted branch", { event_name: "issue_comment" }],
    ["a token that names no event", { event_name: undefined }],
  ] as const) {
    const res = await call(app, "PUT", "/api/admin/functions", { deploy: token(claims), body: registry(keyId) });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_trusted"], what);
  }
  const editor = await call(app, "PUT", "/api/admin/functions", { deploy: token(), scope: "editor", body: registry(keyId) });
  assert.deepEqual([editor.status, editor.body.code], [403, "deploy_not_trusted"], "editor trusts nothing");
  const otherProject = await call(app, "PUT", "/api/admin/functions", { deploy: token(), project: "p2", body: registry(keyId) });
  assert.deepEqual([otherProject.status, otherProject.body.code], [403, "deploy_not_trusted"], "p2 trusts nothing");
  assert.equal((await call(app, "GET", "/api/admin/functions", { key: ADMIN })).body.registry.functions[0].name, "first", "nothing was saved");
});

test("an environment in the trust must be the job's environment", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  const trust = { version: 1, repositories: [{ ...TRUST.repositories[0], environment: "production" }] };
  assert.equal((await call(app, "PUT", "/api/admin/functions/github", { key: ADMIN, body: trust })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId) })).body.code, "deploy_not_trusted");
  assert.equal((await call(app, "PUT", "/api/admin/functions", { deploy: token({ environment: "staging" }), body: registry(keyId) })).body.code, "deploy_not_trusted");
  assert.equal((await call(app, "PUT", "/api/admin/functions", { deploy: token({ environment: "production" }), body: registry(keyId) })).status, 200);
});

test("a token that is not GitHub's, not for us, or not current is one answer", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const [h, p] = token().split(".");
  for (const [what, value] of [
    ["signed by another key", token({}, { key: stranger.privateKey })],
    ["an unknown key id", token({}, { kid: "nope" })],
    ["alg none", `${b64({ alg: "none", kid: KID })}.${p}.`],
    ["HS256", token({}, { alg: "HS256" })],
    ["another issuer", token({ iss: "https://accounts.example.test" })],
    ["another audience", token({ aud: "someone-else" })],
    ["expired", token({ exp: nowSeconds - 1 })],
    ["not yet valid", token({ nbf: nowSeconds + 120 })],
    ["issued in the future", token({ iat: nowSeconds + 120 })],
    ["living too long", token({ iat: nowSeconds - 10, exp: nowSeconds + 7200 })],
    ["a changed payload", `${h}.${b64({ repository_id: "123456" })}.${token().split(".")[2]}`],
    ["not a JWT", "ak_test"],
  ] as const) {
    const res = await call(app, "PUT", "/api/admin/functions", { deploy: value, body: registry(keyId) });
    assert.deepEqual([res.status, res.body.code], [401, "deploy_token_invalid"], what);
  }
});

test("a deploy token reads and replaces the functions, and does nothing else", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId) });
  for (const [method, path] of [
    ["DELETE", "/api/admin/functions"],
    ["POST", "/api/admin/functions/signing-keys"],
    ["DELETE", `/api/admin/functions/signing-keys/${keyId}`],
    ["GET", "/api/admin/functions/github"],
    ["GET", "/api/admin/functions/usage"],
  ] as const) {
    const res = await call(app, method, path, { deploy: token() });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_allowed"], `${method} ${path}`);
  }
  for (const [method, path] of [
    ["GET", "/api/admin/policy"], ["PUT", "/api/admin/items"], ["GET", "/api/admin/config-log"], ["GET", "/api/admin/payments"],
    ["GET", "/api/player"], ["GET", "/api/player/data"], ["GET", "/api/server/players/steam:1/data"], ["POST", "/api/functions/claim"],
  ] as const) {
    const res = await call(app, method, path, { deploy: token(), body: method === "PUT" || method === "POST" ? {} : undefined });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_allowed"], `${method} ${path}`);
  }
});

test("GitHub's keys are fetched once and kept, and fetched again for a key id not seen yet, at most once a minute", async () => {
  const { app, jwksFetches, clock } = setup();
  const keyId = await ready(app);
  for (let i = 0; i < 3; i++) await call(app, "GET", "/api/admin/functions", { deploy: token() });
  assert.equal(jwksFetches.count, 1);
  await call(app, "PUT", "/api/admin/functions", { deploy: token({}, { kid: "rotated" }), body: registry(keyId) });
  assert.equal(jwksFetches.count, 1, "not again within the minute of the last fetch");
  // A minute on (the token's own times move with it): an unknown key id fetches again, once.
  clock.now = new Date(NOW.getTime() + 61_000);
  const later = Math.floor(clock.now.getTime() / 1000);
  const fresh = (kid: string) => token({ iat: later - 5, nbf: later - 5, exp: later + 300 }, { kid });
  await call(app, "PUT", "/api/admin/functions", { deploy: fresh("rotated"), body: registry(keyId) });
  await call(app, "PUT", "/api/admin/functions", { deploy: fresh("rotated-again"), body: registry(keyId) });
  assert.equal(jwksFetches.count, 2, "an unknown key id fetches again, but not twice in a minute");
});

test("tokens that are not trusted never use up a project's deploy budget, so no stranger can block its deploys", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  const stranger = generateKeyPairSync("rsa", { modulusLength: 2048 });
  for (let i = 0; i <= DEFAULT_LIMITS.adminPerMinute; i++) {
    const junk = i % 3 === 0 ? "not-a-token" : i % 3 === 1 ? token({}, { key: stranger.privateKey }) : token({ repository_id: "654321" });
    const res = await call(app, "PUT", "/api/admin/functions", { deploy: junk, body: registry(keyId) });
    assert.ok([401, 403].includes(res.status), `${i}: ${res.text}`);
  }
  const real = await call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId) });
  assert.equal(real.status, 200, real.text);
});

test("a deploy request needs its project named; the scope comes from X-Purr-Scope as usual", async () => {
  const { app } = setup();
  const keyId = await ready(app);
  const res = await app.fetch(
    new Request("http://backend.test/api/admin/functions", {
      method: "PUT",
      headers: { authorization: `Bearer ${token()}`, "x-purr-deploy": "github" },
      body: JSON.stringify(registry(keyId)),
    }),
    { address: "203.0.113.9" }
  );
  assert.deepEqual([res.status, ((await res.json()) as any).code], [400, "invalid_project"]);
  const unknown = await call(app, "PUT", "/api/admin/functions", { deploy: token(), project: "../p1", body: registry(keyId) });
  assert.equal(unknown.body.code, "invalid_project");
  const other = await call(app, "PUT", "/api/admin/functions", { deploy: "x", key: undefined });
  assert.ok([400, 401].includes(other.status));
});

// A deploy token holds no key the website resolves, so without asking it would get past everything `resolve` enforces:
// a deleted project, a lapsed backend service (read-only for every credential), a site admin's hosting suspension.
// It asks the website's answer on the project (`FunctionAllowance.standing`) and fails closed when there is none.
test("a deploy token is held to the website's word on the project: deleted, not enabled, lapsed or suspended replaces nothing, and no answer is no deploy", async () => {
  const live: ProjectStanding = { deleted: false, lapsed: false, suspended: false, serves: true };
  const state = { standing: live as ProjectStanding | null, asked: [] as string[] };
  const allowance: FunctionAllowance = {
    check: async () => ({ allowed: true }),
    month: async () => null,
    standing: async (projectId) => (state.asked.push(projectId), state.standing),
  };
  const { app } = setup({ allowance });
  const keyId = await ready(app);
  const put = (name: string) => call(app, "PUT", "/api/admin/functions", { deploy: token(), body: registry(keyId, name) });
  assert.equal((await put("claim")).status, 200, "a live project deploys");
  assert.deepEqual(state.asked, [PROJECT], "the website was asked about the project the deploy names");
  for (const [standing, status, code, reads] of [
    [{ ...live, lapsed: true }, 403, "backend_service_lapsed", 200],
    [{ ...live, suspended: true }, 403, "hosting_suspended", 200],
    [{ ...live, deleted: true }, 403, "project_deleted", 403],
    // Off the allowlist, never enabled or switched off: what `resolve` refuses every key of, refused here too.
    [{ ...live, serves: false }, 403, "backend_not_enabled", 403],
    [null, 503, "deploy_check_unavailable", 503],
  ] as const) {
    state.standing = standing;
    const res = await put("other");
    assert.deepEqual([res.status, res.body.code], [status, code], `${JSON.stringify(standing)}: ${res.text}`);
    assert.equal((await call(app, "GET", "/api/admin/functions", { deploy: token() })).status, reads, `a read while ${code}`);
  }
  const kept = await call(app, "GET", "/api/admin/functions", { key: ADMIN });
  assert.deepEqual(kept.body.registry.functions.map((f: { name: string }) => f.name), ["claim"], "nothing was replaced");
  state.standing = live;
  assert.equal((await put("other")).status, 200, "renewed or lifted, deploys work again");
});
