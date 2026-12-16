import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { verifySignature } from "../src/functions/signing.ts";
import { egressKeysFromSeed } from "../src/hosting/egress.ts";
import { hostedFunctionName } from "../src/hosting/versions.ts";
import { createLocalHostedRuntime } from "../src/local/hosting.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFunctionLogStore,
  createMemoryFunctionSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
} from "../src/local/stores.ts";
import { createWebsiteIdentity } from "../src/website/identity.ts";
import {
  HostedRuntimeError,
  HostingPlatformError,
  type FunctionAllowance,
  type HostedRuntime,
  type HostedSourceFile,
  type HostingAdmission,
  type HostingOperation,
  type HostingPlatform,
  type IdentityService,
  type ObjectStorage,
  type ProjectStanding,
} from "../src/ports.ts";

// The hosting grant, the eighth credential: the
// website mints it for one signed-in member, one request and one operation, and it deploys, rolls back, lists versions
// or reads logs of one scope's hosted functions, and does nothing else. The admin key turns hosting on and says who
// may deploy; a GitHub deploy may deploy hosted source through the same route when the scope allows it.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OWNER = "project:p1:scope:production";
const WEBSITE_SECRET = "w".repeat(48);
const SEALING = Buffer.alloc(32, 21);
const EGRESS = egressKeysFromSeed(Buffer.alloc(32, 22));
const OPERATIONS: HostingOperation[] = ["deploy", "rollback", "versions", "logs"];
/** A grant per operation, as the website would mint them, for project p1 (and one for p2). */
const GRANTS: Record<string, { projectId: string; operation: HostingOperation }> = {
  akh_deploy: { projectId: "p1", operation: "deploy" },
  akh_rollback: { projectId: "p1", operation: "rollback" },
  akh_versions: { projectId: "p1", operation: "versions" },
  akh_logs: { projectId: "p1", operation: "logs" },
  akh_other_deploy: { projectId: "p2", operation: "deploy" },
};
const GRANT_OF: Record<HostingOperation, string> = { deploy: "akh_deploy", rollback: "akh_rollback", versions: "akh_versions", logs: "akh_logs" };
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const SOURCE = [{ path: "Rewards.cs", text: "public static class Rewards { [PurrFunction] public static int Claim(int day) => day; }" }];
const CLAIMS = { repository: "studio/game", repositoryId: "42", ref: "refs/heads/main", environment: null, eventName: "push", sha: "a".repeat(40) };

/** The hosting platform, faked: it "builds" by installing a handler on the local runtime, signed with the key it got. */
function fakePlatform(nowMs: () => number = () => Date.parse("2026-12-03T12:00:00.000Z")) {
  const runtime = createLocalHostedRuntime();
  const state = {
    next: 1,
    baseline: 1,
    published: [] as { functionName: string; files: HostedSourceFile[]; sourceSha256: string; signingKeyId: string }[],
    deleted: [] as string[],
    /** Whole functions a teardown asked to delete. */
    deletedFunctions: [] as string[],
    problems: null as null | { file: string | null; line: number | null; code: string; message: string }[],
    functions: [{ name: "claim", timeoutMs: 1000, callers: "any" }] as unknown[],
    failing: false,
    /** Deleting and pruning versions fail (the deployer could not be reached). */
    failDeletes: false,
    /** The function is still being made (its network interface): the deployer answers "preparing". */
    preparing: false,
    /** How many invocations Lambda refuses as not ready yet before the version answers. */
    notReady: 0,
    /** What the published code answers to a ping; a function that does not load answers nothing. */
    pong: true,
    /** What a call answers, given the call's body. */
    reply: (body: any): unknown => ({ result: { day: body.args?.day ?? null }, logs: [`claimed ${body.playerId}`] }),
  };
  const platform: HostingPlatform = {
    async publish(request) {
      if (state.failing) throw new HostingPlatformError();
      if (state.preparing) return { ok: false, preparing: true };
      if (state.problems) return { ok: false, problems: state.problems };
      const version = String(state.next++);
      state.published.push({ functionName: request.functionName, files: request.files, sourceSha256: request.sourceSha256, signingKeyId: request.signingKey.id });
      const keys = { [request.signingKey.id]: request.signingKey.secret };
      runtime.install(request.functionName, version, async (payload) => {
        const envelope = JSON.parse(payload);
        if (!verifySignature(envelope.signature, envelope.body, keys, Math.floor(nowMs() / 1000))) {
          return { body: JSON.stringify({ refused: "signature" }) };
        }
        const body = JSON.parse(envelope.body);
        if (body.function === "_ping") {
          if (!state.pong) throw new Error("a static constructor threw");
          return { body: JSON.stringify({ pong: body.callId }) };
        }
        return { body: JSON.stringify(state.reply(body)) };
      });
      return { ok: true, version, functions: state.functions, baseline: state.baseline };
    },
    async deleteVersions(functionName, versions) {
      if (state.failing || state.failDeletes) throw new HostingPlatformError();
      for (const version of versions) {
        runtime.remove(functionName, version);
        state.deleted.push(version);
      }
    },
    // A purged project's teardown: the whole function, one already gone is done.
    async deleteFunction(functionName: string) {
      state.deletedFunctions.push(functionName);
    },
    // As the deployer prunes: every version below the newest kept one that is not kept, and nothing newer.
    async prune(functionName: string, keep: string[]) {
      if (state.failing || state.failDeletes) throw new HostingPlatformError();
      const newest = Math.max(...keep.map(Number));
      for (let v = 1; v < state.next; v++) {
        const version = String(v);
        if (v < newest && !keep.includes(version) && !state.deleted.includes(version)) {
          runtime.remove(functionName, version);
          state.deleted.push(version);
        }
      }
    },
    baseline: () => state.baseline,
  };
  // Lambda in front of the installed versions: it refuses a version that is not Active yet, before the code runs.
  const hosted: HostedRuntime = {
    async invoke(call) {
      if (state.notReady > 0) {
        state.notReady--;
        throw new HostedRuntimeError("not_ready", "no");
      }
      return runtime.invoke(call);
    },
  };
  return { platform, runtime, hosted, state };
}

/** Standalone hosting keys, as an operator lists them in PURR_BACKEND_LOCAL_PROJECTS: one for p1, one for p2. */
const STANDALONE = "akh_standalone_p1";
const STANDALONE_P2 = "akh_standalone_p2";

async function setup(
  options: { platform?: boolean; limits?: Partial<typeof DEFAULT_LIMITS>; admission?: HostingAdmission; allowance?: FunctionAllowance } = {}
) {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-03T12:00:00.000Z") };
  const local = createLocalIdentity({
    db,
    projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [STANDALONE, "p1"], [STANDALONE_P2, "p2"]]),
  });
  // The website's answers for hosting grants; every other key as the local identity answers it.
  const identity: IdentityService = {
    ...local,
    describe: () => "test",
    async resolve(request, asked) {
      const grant = GRANTS[request.apiKey];
      if (!grant) return local.resolve(request, asked);
      return {
        project: { projectId: grant.projectId, scope: request.scope, ownerId: `project:${grant.projectId}:scope:${request.scope}`, publisherId: null },
        keyType: "hosting",
        player: null,
        grantOperation: grant.operation,
        actor: { kind: "editor", label: "Dev One" },
      };
    },
  };
  const fake = fakePlatform(() => clock.now.getTime());
  const settings = createMemoryFunctionSettingsStore();
  const logs = createMemoryFunctionLogStore();
  const github = { token: "gh-ok" };
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(() => clock.now.getTime()),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    now: () => clock.now,
    ...(options.admission ? { hostingAdmission: options.admission } : {}),
    ...(options.allowance ? { functionAllowance: options.allowance } : {}),
    // The website's teardown of a purged project, with a purge that finds no rows (the settings live in memory here).
    websiteSecret: WEBSITE_SECRET,
    projectPurge: { purge: async () => ({ removed: 0, remaining: 0 }), purgePublisher: async () => ({ removed: 0, remaining: 0 }) },
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    functions: {
      key: SEALING,
      settings,
      logs,
      http: async () => {
        throw new Error("a hosted scope never calls a URL");
      },
      hosted: fake.hosted,
      pingRetryMs: [1, 1, 1],
      egressKey: EGRESS.privateKey,
      deployTokens: { verify: async (token: string) => (token === github.token ? CLAIMS : null) },
      ...(options.platform === false ? {} : { platform: fake.platform }),
    },
  });
  return { app, fake, settings, logs, clock };
}

async function call(
  app: App,
  method: string,
  path: string,
  options: { key?: string; session?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const enable = (app: App, deployFrom = "both") => call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom } });
const deploy = (app: App, replaces: string | null, files: unknown = SOURCE, key = GRANT_OF.deploy) =>
  call(app, "POST", "/api/hosting/deploy", { key, body: { files, replaces } });

test("a hosting grant works on the hosting routes only for the one operation it was minted for", async () => {
  const h = await setup();
  assert.equal((await enable(h.app)).status, 200);
  assert.equal((await deploy(h.app, null)).status, 200);
  const routes: Record<HostingOperation, [string, string, unknown]> = {
    deploy: ["POST", "/api/hosting/deploy", { files: SOURCE, replaces: "1" }],
    rollback: ["POST", "/api/hosting/rollback", { version: "1", replaces: "1" }],
    versions: ["GET", "/api/hosting/versions", undefined],
    logs: ["GET", "/api/hosting/logs", undefined],
  };
  for (const operation of OPERATIONS) {
    for (const minted of OPERATIONS) {
      if (minted === operation) continue;
      const [method, path, body] = routes[operation];
      const res = await call(h.app, method, path, { key: GRANT_OF[minted], body });
      assert.deepEqual([res.status, res.body.code], [403, "hosting_grant_other_operation"], `${minted} grant on ${operation}`);
    }
  }
  // Every other credential is refused on them, the admin key too: logs are players' data, deploys a member's act.
  const alice = await signIn(h.app, "alice");
  for (const [method, path, body] of Object.values(routes)) {
    for (const options of [{ key: ADMIN }, { key: SECRET }, { key: PUBLIC, session: alice.session }]) {
      const res = await call(h.app, method, path, { ...options, body });
      assert.deepEqual([res.status, res.body.code], [403, "hosting_grant_required"], `${options.key} ${path}`);
    }
  }
});

test("with local identity, a standalone hosting key (akh_ in the project keys) does all four operations of its own project", async () => {
  const h = await setup();
  assert.equal((await enable(h.app)).status, 200);
  const first = await deploy(h.app, null, SOURCE, STANDALONE);
  assert.equal(first.status, 200, first.text);
  const changed = [{ path: "Rewards.cs", text: SOURCE[0].text + " // 2" }];
  assert.equal((await deploy(h.app, "1", changed, STANDALONE)).body.version, "2");
  const versions = await call(h.app, "GET", "/api/hosting/versions", { key: STANDALONE });
  assert.equal(versions.status, 200, versions.text);
  assert.equal(versions.body.live, "2");
  const rollback = await call(h.app, "POST", "/api/hosting/rollback", { key: STANDALONE, body: { version: "1", replaces: "2" } });
  assert.equal(rollback.status, 200, rollback.text);
  assert.equal((await call(h.app, "GET", "/api/hosting/logs", { key: STANDALONE })).status, 200);
  // Recorded as the standalone key, never as a member.
  const history = await call(h.app, "GET", "/api/admin/config-log", { key: ADMIN });
  assert.ok(JSON.stringify(history.body).includes("local hosting key"), history.text);
});

test("a standalone hosting key never reaches another project's hosting", async () => {
  const h = await setup();
  assert.equal((await enable(h.app)).status, 200);
  assert.equal((await deploy(h.app, null, SOURCE, STANDALONE)).status, 200);
  // p2's key acts on p2 (where hosting is off): it sees none of p1's versions and cannot deploy.
  const res = await call(h.app, "GET", "/api/hosting/versions", { key: STANDALONE_P2 });
  assert.deepEqual([res.status, res.body.live, res.body.versions], [200, null, []], res.text);
  const deployed = await deploy(h.app, "1", SOURCE, STANDALONE_P2);
  assert.deepEqual([deployed.status, deployed.body.code], [409, "hosting_not_enabled"]);
});

test("a website answer cannot make a grant standalone: it still needs its one operation", async () => {
  const identity = createWebsiteIdentity({
    websiteUrl: "https://website.test",
    sharedSecret: "s".repeat(32),
    fetch: async () =>
      new Response(JSON.stringify({ projectId: "p1", scope: "production", ownerId: OWNER, keyType: "hosting", player: null, grantOperation: "logs", standaloneHosting: true }), {
        status: 200,
      }),
  });
  const resolved = await identity.resolve({ apiKey: "akh_x", scope: "production", sessionToken: null });
  assert.equal((resolved as { standaloneHosting?: unknown }).standaloneHosting, undefined);
  assert.equal((resolved as { grantOperation?: unknown }).grantOperation, "logs");
});

test("a hosting grant reaches no admin, server, player, support or erasure route", async () => {
  const h = await setup();
  const alice = await signIn(h.app, "alice");
  const server = `/api/server/players/${alice.playerId}`;
  for (const key of [...Object.keys(GRANTS), STANDALONE]) {
    for (const [method, path] of [
      ["GET", "/api/admin/policy"], ["GET", "/api/admin/functions"], ["PUT", "/api/admin/functions"], ["GET", "/api/admin/functions/hosting"],
      ["PUT", "/api/admin/functions/hosting"], ["DELETE", "/api/admin/functions/hosting"], ["GET", "/api/admin/functions/secrets"],
      ["GET", "/api/admin/functions/hosts"], ["PUT", "/api/admin/functions/hosts"],
      ["PUT", "/api/admin/functions/secrets/API_TOKEN"], ["PUT", "/api/admin/functions/github"], ["PUT", "/api/admin/functions/schedules"],
      ["GET", "/api/admin/config-log"],
    ] as const) {
      const res = await call(h.app, method, path, { key, body: method === "PUT" ? { value: "x" } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], `${key} ${method} ${path}`);
    }
    for (const [method, path] of [["GET", `${server}/data`], ["PUT", `${server}/data/a`], ["POST", "/api/server/functions/claim"], ["GET", `${server}/export`]] as const) {
      const res = await call(h.app, method, path, { key, body: method === "PUT" ? { value: 1 } : undefined });
      assert.deepEqual([res.status, res.body.code], [403, "secret_key_required"], `${key} ${method} ${path}`);
    }
    for (const [method, path] of [["GET", "/api/player/data"], ["POST", "/api/functions/claim"], ["DELETE", "/api/player"]] as const) {
      const res = await call(h.app, method, path, { key, session: alice.session });
      assert.deepEqual([res.status, res.body.code], [403, "public_key_required"], `${key} ${method} ${path}`);
    }
    assert.equal((await call(h.app, "GET", `/api/support/players/${alice.playerId}/data`, { key })).body.code, "support_grant_required");
    assert.equal((await call(h.app, "DELETE", `/api/erasure/players/${alice.playerId}`, { key })).body.code, "erasure_grant_required");
  }
});

test("hosting is the admin key's to turn on, and a deploy before it is refused", async () => {
  const h = await setup();
  const before = await deploy(h.app, null);
  assert.deepEqual([before.status, before.body.code], [409, "hosting_not_enabled"]);
  assert.equal(h.fake.state.published.length, 0);
  for (const deployFrom of ["anyone", "", 1]) {
    const bad = await call(h.app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom } });
    assert.deepEqual([bad.status, bad.body.code, bad.body.field], [400, "invalid_hosting", "deployFrom"], String(deployFrom));
  }
  const unknown = await call(h.app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "both", endpoint: "x" } });
  assert.equal(unknown.body.code, "unknown_field");
  const on = await enable(h.app, "editor");
  assert.equal(on.status, 200, on.text);
  assert.deepEqual([on.body.hosting.deployFrom, on.body.live, on.body.versions], ["editor", null, []]);
  // Its signing key is the backend's: never answered by any route.
  assert.equal(JSON.stringify(on.body).includes("secret"), false);
  const listed = await call(h.app, "GET", "/api/admin/functions", { key: ADMIN });
  assert.equal(JSON.stringify(listed.body).includes("\"secret\""), false);
  // Turned off, deploys stop.
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  assert.equal((await deploy(h.app, null)).body.code, "hosting_not_enabled");
});

test("a deploy compiles, checks and makes the new version live in one step, signed with the scope's hidden key", async () => {
  const h = await setup();
  await enable(h.app);
  const res = await deploy(h.app, null);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.version, "1");
  assert.match(res.body.sourceSha256, /^[0-9a-f]{64}$/);
  const [published] = h.fake.state.published;
  assert.equal(published.functionName, hostedFunctionName(OWNER));
  assert.deepEqual(published.files, SOURCE);
  // Calls go to that version now.
  const alice = await signIn(h.app, "alice");
  const played = await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: { day: 3 } } });
  assert.deepEqual([played.status, played.body], [200, { result: { day: 3 } }], played.text);
  // The registry names it, with the functions our compile found.
  const view = await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions });
  assert.equal(view.status, 200, view.text);
  assert.equal(view.body.live, "1");
  assert.deepEqual(view.body.versions.map((v: any) => [v.version, v.functions.map((f: any) => f.name)]), [["1", ["claim"]]]);
  // Who deployed, what and from where is in the history, as the member the website named.
  const history = await call(h.app, "GET", "/api/admin/config-log", { key: ADMIN });
  const record = history.body.records.find((r: any) => r.area === "hosting" && r.action === "created");
  assert.ok(record, JSON.stringify(history.body.records));
  assert.deepEqual([record.actor.kind, record.actor.label, record.key], ["editor", "Dev One", `versions/1/${res.body.sourceSha256}`]);
});

test("a deploy names the live version it replaces: a stale or replayed one changes nothing", async () => {
  const h = await setup();
  await enable(h.app);
  assert.equal((await deploy(h.app, null)).status, 200);
  const changed = [{ path: "Rewards.cs", text: SOURCE[0].text + " // 2" }];
  for (const replaces of [null, "7"]) {
    const res = await deploy(h.app, replaces, changed);
    assert.deepEqual([res.status, res.body.code, res.body.live], [409, "deploy_replaced", "1"], String(replaces));
  }
  assert.equal(h.fake.state.published.length, 1, "nothing was built for a stale deploy");
  assert.equal((await deploy(h.app, "1", changed)).body.version, "2");
  // The same source as the live version is the same version: nothing is built.
  const again = await deploy(h.app, "2", changed);
  assert.deepEqual([again.status, again.body.version, again.body.unchanged], [200, "2", true]);
  assert.equal(h.fake.state.published.length, 2);
});

test("source is bounded and checked before anything is built", async () => {
  const h = await setup();
  await enable(h.app);
  const cases: [unknown, string][] = [
    [[], "files"],
    [[{ path: "../escape.cs", text: "x" }], "files/0/path"],
    [[{ path: "Notes.txt", text: "x" }], "files/0/path"],
    [[{ path: "/abs.cs", text: "x" }], "files/0/path"],
    [[{ path: "A.cs", text: "x" }, { path: "A.cs", text: "y" }], "files/1/path"],
    [[{ path: "A.cs", text: 3 }], "files/0/text"],
    [[{ path: "A.cs", text: "x", extra: 1 }], "files/0"],
    [Array.from({ length: 201 }, (_, i) => ({ path: `F${i}.cs`, text: "x" })), "files"],
  ];
  for (const [files, field] of cases) {
    const res = await deploy(h.app, null, files);
    assert.deepEqual([res.status, res.body.code, res.body.field], [400, "invalid_source", field], JSON.stringify(files).slice(0, 80));
  }
  // 1 MB of text together; a body far past what that can take as JSON is refused before it is read whole.
  const big = await deploy(h.app, null, [{ path: "Big.cs", text: "x".repeat(1024 * 1024 + 1) }]);
  assert.deepEqual([big.status, big.body.code, big.body.field], [400, "invalid_source", "files"], big.text.slice(0, 200));
  const huge = await deploy(h.app, null, [{ path: "Big.cs", text: "\"".repeat(2 * 1024 * 1024) }]);
  assert.equal(huge.status, 413, huge.text.slice(0, 200));
  assert.equal(h.fake.state.published.length, 0);
});

test("a build that fails says why, bounded, and changes nothing", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.problems = Array.from({ length: 80 }, (_, i) => ({ file: "Rewards.cs", line: i + 1, code: "PURR003", message: "m".repeat(900) }));
  const res = await deploy(h.app, null);
  assert.deepEqual([res.status, res.body.code], [400, "build_failed"]);
  assert.equal(res.body.problems.length, 50);
  assert.ok(res.body.problems.every((p: any) => p.message.length <= 500));
  assert.equal((await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions })).body.live, null);
});

test("a version that does not answer its ping never goes live, and is deleted from the platform", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.pong = false;
  const res = await deploy(h.app, null);
  assert.deepEqual([res.status, res.body.code], [400, "hosted_check_failed"]);
  assert.deepEqual(h.fake.state.deleted, ["1"]);
  assert.equal((await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions })).body.live, null);
});

// Live 2026-12-04: a new scope's function took 3 min 52 s to be made, past what the editor and website wait for.
test("a function still being prepared answers 503 hosting_preparing with a retry-after, and changes nothing", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.preparing = true;
  const res = await deploy(h.app, null);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_preparing"], res.text);
  assert.ok(Number(res.headers.get("retry-after")) > 0, "says when to deploy again");
  assert.equal((await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions })).body.live, null);
  // Once it is ready, the same deploy goes live.
  h.fake.state.preparing = false;
  assert.equal((await deploy(h.app, null)).status, 200);
});

async function websiteTeardown(app: App, projectId: string) {
  const response = await app.fetch(
    new Request("http://backend.test/api/internal/projects/teardown", {
      method: "POST",
      headers: { authorization: `Bearer ${WEBSITE_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ projectId }),
    }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as any, text };
}

// The deployer makes a scope's function and answers "preparing" before
// any version is saved, so the scope kept no hosted versions and a teardown never asked for that function: a purged
// project's first deploy left its function hosted. A deploy now notes the pending deploy on the row before it asks.
test("a first deploy cut off at 'preparing' still has its function deleted by the project's teardown", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.preparing = true;
  assert.equal((await deploy(h.app, null)).body.code, "hosting_preparing");
  const res = await websiteTeardown(h.app, "p1");
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(h.fake.state.deletedFunctions, [hostedFunctionName(OWNER)]);
  assert.equal(await h.settings.get(OWNER), null);
});

test("a pending deploy's note goes once its versions are saved, and a failed build that made nothing leaves none", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.problems = [{ file: "Rewards.cs", line: 1, code: "CS1002", message: "; expected" }];
  assert.equal((await deploy(h.app, null)).body.code, "build_failed");
  assert.deepEqual(await h.settings.hostedOwners(), [], "a build that failed before anything was made leaves nothing to delete");
  h.fake.state.problems = null;
  h.fake.state.preparing = true;
  await deploy(h.app, null);
  // A failed build after a "preparing" may follow a function the first deploy made: it stays listed.
  h.fake.state.preparing = false;
  h.fake.state.problems = [{ file: "Rewards.cs", line: 1, code: "CS1002", message: "; expected" }];
  assert.equal((await deploy(h.app, null)).body.code, "build_failed");
  assert.deepEqual(await h.settings.hostedOwners(), [OWNER]);
  h.fake.state.problems = null;
  assert.equal((await deploy(h.app, null)).status, 200);
  assert.deepEqual(await h.settings.hostedOwners(), [OWNER]);
  assert.equal(await h.settings.hostedPending(OWNER), null, "saved versions name the function now; the note is gone");
});

// Live 2026-12-04: the first version of a new function was deleted 240 ms after its publish, its code never run.
test("a new version Lambda refuses as not ready yet is pinged again, and goes live once it answers", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.notReady = 2;
  const res = await deploy(h.app, null);
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(h.fake.state.deleted, []);
});

test("a version that stays not ready is not made live, is deleted, and the deploy is ours to retry (503)", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.notReady = 1_000;
  const res = await deploy(h.app, null);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_unavailable"]);
  assert.deepEqual(h.fake.state.deleted, ["1"]);
});

test("the platform being down is ours: 503, nothing saved", async () => {
  const h = await setup();
  await enable(h.app);
  h.fake.state.failing = true;
  const res = await deploy(h.app, null);
  assert.deepEqual([res.status, res.body.code], [503, "hosting_unavailable"]);
  const none = await setup({ platform: false });
  await enable(none.app);
  assert.deepEqual((await deploy(none.app, null)).body.code, "hosting_unavailable");
});

test("five versions are kept: an older one is deleted from the platform once the newer is live", async () => {
  const h = await setup();
  await enable(h.app);
  let live: string | null = null;
  for (let i = 1; i <= 6; i++) {
    const res = await deploy(h.app, live, [{ path: "A.cs", text: `// ${i}` }]);
    assert.equal(res.status, 200, res.text);
    live = res.body.version;
  }
  assert.deepEqual(h.fake.state.deleted, ["1"]);
  const view = await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions });
  assert.deepEqual(view.body.versions.map((v: any) => v.version), ["6", "5", "4", "3", "2"]);
});

// A version whose deletion failed used to stay on the platform for good.
test("each deploy reconciles the platform's versions with the kept ones: one whose deletion failed goes with the next deploy", async () => {
  const h = await setup();
  await enable(h.app);
  let live: string | null = null;
  const next = async (i: number) => {
    const res = await deploy(h.app, live, [{ path: "A.cs", text: `// ${i}` }]);
    assert.equal(res.status, 200, res.text);
    live = res.body.version;
  };
  for (let i = 1; i <= 5; i++) await next(i);
  // The sixth deploy drops version 1, and its deletion fails: only logged, the deploy stands.
  h.fake.state.failDeletes = true;
  await next(6);
  assert.deepEqual(h.fake.state.deleted, []);
  h.fake.state.failDeletes = false;
  await next(7);
  assert.deepEqual([...h.fake.state.deleted].sort(), ["1", "2"]);
});

test("ten deploys per scope per hour", async () => {
  const h = await setup();
  await enable(h.app);
  let live: string | null = null;
  for (let i = 1; i <= 10; i++) live = (await deploy(h.app, live, [{ path: "A.cs", text: `// ${i}` }])).body.version;
  const res = await deploy(h.app, live, [{ path: "A.cs", text: "// 11" }]);
  assert.deepEqual([res.status, res.body.code], [429, "rate_limited"]);
});

// Builds and deploys used to be bounded per hour only, so a scope could build 240 times a
// day, every day. Each scope now has a day's and a month's deploys too, with their own code.
test("fifty deploys per scope per UTC day: the next is hosting_deploy_limit, naming the limit and when it resets", async () => {
  const h = await setup();
  await enable(h.app);
  let live: string | null = null;
  let n = 0;
  for (let hour = 12; hour < 17; hour++) {
    h.clock.now = new Date(Date.UTC(2026, 11, 3, hour, 1));
    for (let i = 0; i < 10; i++) {
      const res = await deploy(h.app, live, [{ path: "A.cs", text: `// ${++n}` }]);
      assert.equal(res.status, 200, res.text);
      live = res.body.version;
    }
  }
  h.clock.now = new Date(Date.UTC(2026, 11, 3, 17, 1));
  const refused = await deploy(h.app, live, [{ path: "A.cs", text: "// one more" }]);
  assert.deepEqual([refused.status, refused.body.code, refused.body.limit, refused.body.period, refused.body.resetsAt], [429, "hosting_deploy_limit", 50, "day", "2026-12-04T00:00:00.000Z"], refused.text);
  assert.match(refused.body.error, /50 deploys a day/);
  assert.match(refused.body.error, /2026-12-04T00:00:00\.000Z/);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  // Another scope's deploys are its own.
  h.clock.now = new Date(Date.UTC(2026, 11, 4, 0, 1));
  const nextDay = await deploy(h.app, live, [{ path: "A.cs", text: "// next day" }]);
  assert.equal(nextDay.status, 200, nextDay.text);
});

test("five hundred deploys per scope per UTC month: past them hosting_deploy_limit until the month turns", async () => {
  const h = await setup();
  await enable(h.app);
  let live: string | null = null;
  let n = 0;
  for (let day = 1; day <= 10; day++) {
    for (let hour = 0; hour < 5; hour++) {
      h.clock.now = new Date(Date.UTC(2026, 11, day, hour, 1));
      for (let i = 0; i < 10; i++) {
        const res = await deploy(h.app, live, [{ path: "A.cs", text: `// ${++n}` }]);
        assert.equal(res.status, 200, res.text);
        live = res.body.version;
      }
    }
  }
  h.clock.now = new Date(Date.UTC(2026, 11, 11, 0, 1));
  const refused = await deploy(h.app, live, [{ path: "A.cs", text: "// one more" }]);
  assert.deepEqual([refused.status, refused.body.code, refused.body.limit, refused.body.period, refused.body.resetsAt], [429, "hosting_deploy_limit", 500, "month", "2027-01-01T00:00:00.000Z"], refused.text);
});

test("who may deploy is the scope's setting: the editor, GitHub or both", async () => {
  const h = await setup();
  await call(h.app, "PUT", "/api/admin/functions/github", {
    key: ADMIN,
    body: { version: 1, repositories: [{ repository: CLAIMS.repository, repositoryId: CLAIMS.repositoryId, ref: CLAIMS.ref }] },
  });
  const fromGithub = (replaces: string | null, text: string) =>
    call(h.app, "POST", "/api/hosting/deploy", {
      key: "gh-ok",
      headers: { "x-purr-deploy": "github", "x-purr-project": "p1", "x-purr-scope": "production" },
      body: { files: [{ path: "A.cs", text }], replaces },
    });
  await enable(h.app, "github");
  assert.deepEqual((await deploy(h.app, null)).body.code, "deploy_source_not_allowed");
  const gh = await fromGithub(null, "// gh");
  assert.equal(gh.status, 200, gh.text);
  await enable(h.app, "editor");
  assert.deepEqual((await fromGithub("1", "// gh 2")).body.code, "deploy_source_not_allowed");
  assert.equal((await deploy(h.app, "1")).status, 200);
  // A GitHub token deploys and does nothing else here.
  for (const path of ["/api/hosting/versions", "/api/hosting/logs"]) {
    const res = await call(h.app, "GET", path, { key: "gh-ok", headers: { "x-purr-deploy": "github", "x-purr-project": "p1", "x-purr-scope": "production" } });
    assert.deepEqual([res.status, res.body.code], [403, "deploy_not_allowed"], path);
  }
});

// The website mints no hosting grant for a lapsed, suspended or deleted project; a GitHub deploy holds no grant, so it
// asks the website itself (`requireDeployToken`), and builds, publishes and pings nothing unless the answer is live.
test("a GitHub deploy of hosted code is refused while the project is deleted, not enabled, lapsed or suspended, and when the website cannot say", async () => {
  const live: ProjectStanding = { deleted: false, lapsed: false, suspended: false, serves: true };
  const state = { standing: live as ProjectStanding | null };
  const h = await setup({ allowance: { check: async () => ({ allowed: true }), month: async () => null, standing: async () => state.standing } });
  await call(h.app, "PUT", "/api/admin/functions/github", {
    key: ADMIN,
    body: { version: 1, repositories: [{ repository: CLAIMS.repository, repositoryId: CLAIMS.repositoryId, ref: CLAIMS.ref }] },
  });
  await enable(h.app, "github");
  const fromGithub = (replaces: string | null, text: string) =>
    call(h.app, "POST", "/api/hosting/deploy", {
      key: "gh-ok",
      headers: { "x-purr-deploy": "github", "x-purr-project": "p1", "x-purr-scope": "production" },
      body: { files: [{ path: "A.cs", text }], replaces },
    });
  assert.equal((await fromGithub(null, "// 1")).status, 200);
  const published = h.fake.state.published.length;
  for (const [standing, status, code] of [
    [{ ...live, lapsed: true }, 403, "backend_service_lapsed"],
    [{ ...live, suspended: true }, 403, "hosting_suspended"],
    [{ ...live, deleted: true }, 403, "project_deleted"],
    [{ ...live, serves: false }, 403, "backend_not_enabled"],
    [null, 503, "deploy_check_unavailable"],
  ] as const) {
    state.standing = standing;
    const res = await fromGithub("1", "// 2");
    assert.deepEqual([res.status, res.body.code], [status, code], res.text);
  }
  assert.equal(h.fake.state.published.length, published, "nothing was built, published or pinged");
  state.standing = live;
  assert.equal((await fromGithub("1", "// 2")).status, 200, "live again, it deploys");
});

test("a grant for another project deploys there, never here", async () => {
  const h = await setup();
  await enable(h.app);
  const res = await deploy(h.app, null, SOURCE, "akh_other_deploy");
  assert.deepEqual([res.status, res.body.code], [409, "hosting_not_enabled"]);
  assert.equal(h.fake.state.published.length, 0);
});

test("a rollback points the scope back at a kept version, never one below the baseline, never a stale one", async () => {
  const h = await setup();
  await enable(h.app);
  await deploy(h.app, null, [{ path: "A.cs", text: "// 1" }]);
  await deploy(h.app, "1", [{ path: "A.cs", text: "// 2" }]);
  const rollback = (version: string, replaces: string | null) => call(h.app, "POST", "/api/hosting/rollback", { key: GRANT_OF.rollback, body: { version, replaces } });
  assert.deepEqual((await rollback("1", "1")).body.code, "deploy_replaced");
  assert.deepEqual((await rollback("9", "2")).body.code, "version_not_kept");
  h.fake.state.baseline = 2;
  assert.deepEqual((await rollback("1", "2")).body.code, "below_baseline");
  h.fake.state.baseline = 1;
  const back = await rollback("1", "2");
  assert.deepEqual([back.status, back.body.live], [200, "1"], back.text);
  const history = await call(h.app, "GET", "/api/admin/config-log", { key: ADMIN });
  assert.ok(history.body.records.some((r: any) => r.area === "hosting" && r.action === "replaced" && r.key === "live/1"));
});

// Turning hosting off and on again used to make a new signing key, and a rollback named that key while
// the kept version's package accepts only the one it was built with: every call to it failed its signature.
test("a rollback calls the version with the signing key it was built with, even after hosting was turned off and on", async () => {
  const h = await setup();
  await enable(h.app);
  assert.equal((await deploy(h.app, null, [{ path: "A.cs", text: "// 1" }])).status, 200);
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  assert.equal((await enable(h.app)).status, 200);
  assert.equal((await deploy(h.app, "1", [{ path: "A.cs", text: "// 2" }])).status, 200);
  const back = await call(h.app, "POST", "/api/hosting/rollback", { key: GRANT_OF.rollback, body: { version: "1", replaces: "2" } });
  assert.deepEqual([back.status, back.body.live], [200, "1"], back.text);
  const [first] = h.fake.state.published;
  const registry = (await call(h.app, "GET", "/api/admin/functions", { key: ADMIN })).body.registry;
  assert.equal(registry.endpoint.signingKeyId, first.signingKeyId, "the registry names the key version 1 was built with");
  const alice = await signIn(h.app, "alice");
  const played = await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: { day: 4 } } });
  assert.deepEqual([played.status, played.body], [200, { result: { day: 4 } }], played.text);
});

test("a signing key a kept version was built with cannot be removed: a rollback to it would fail every call", async () => {
  const h = await setup();
  await enable(h.app);
  assert.equal((await deploy(h.app, null, [{ path: "A.cs", text: "// 1" }])).status, 200);
  const keyOfOne = h.fake.state.published[0].signingKeyId;
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  // The registry removed and hosting off: nothing names the key but version 1, which is still kept.
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions", { key: ADMIN })).status, 200);
  const removed = await call(h.app, "DELETE", `/api/admin/functions/signing-keys/${keyOfOne}`, { key: ADMIN });
  assert.deepEqual([removed.status, removed.body.code], [409, "signing_key_in_use"], removed.text);
});

test("a rollback pings the version it goes back to with that version's key first: one that does not answer is refused, nothing changed", async () => {
  const h = await setup();
  await enable(h.app);
  await deploy(h.app, null, [{ path: "A.cs", text: "// 1" }]);
  await deploy(h.app, "1", [{ path: "A.cs", text: "// 2" }]);
  h.fake.state.pong = false;
  const back = await call(h.app, "POST", "/api/hosting/rollback", { key: GRANT_OF.rollback, body: { version: "1", replaces: "2" } });
  assert.deepEqual([back.status, back.body.code], [409, "rollback_check_failed"], back.text);
  assert.equal((await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions })).body.live, "2");
  // The platform not running it at all is ours: 503, nothing changed either.
  h.fake.state.pong = true;
  h.fake.state.notReady = 1_000;
  const unavailable = await call(h.app, "POST", "/api/hosting/rollback", { key: GRANT_OF.rollback, body: { version: "1", replaces: "2" } });
  assert.deepEqual([unavailable.status, unavailable.body.code], [503, "hosting_unavailable"]);
  assert.equal((await call(h.app, "GET", "/api/hosting/versions", { key: GRANT_OF.versions })).body.live, "2");
});

test("logs: the scope's newest calls across players, as text, read with the logs grant only and recorded", async () => {
  const h = await setup();
  await enable(h.app);
  await deploy(h.app, null);
  const alice = await signIn(h.app, "alice");
  const bob = await signIn(h.app, "bob");
  const tick = () => (h.clock.now = new Date(h.clock.now.getTime() + 1000));
  await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: { day: 1 } } });
  tick();
  await call(h.app, "POST", "/api/functions/claim", { session: bob.session, body: { args: { day: 2 } } });
  tick();
  await call(h.app, "POST", "/api/server/functions/claim", { key: SECRET, body: { args: { day: 3 } } });
  const res = await call(h.app, "GET", "/api/hosting/logs?limit=10", { key: GRANT_OF.logs });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(
    res.body.logs.map((l: any) => [l.playerId, l.function, l.outcome, l.lines]),
    [
      [null, "claim", "ok", ["claimed null"]],
      [bob.playerId, "claim", "ok", [`claimed ${bob.playerId}`]],
      [alice.playerId, "claim", "ok", [`claimed ${alice.playerId}`]],
    ]
  );
  const hers = await call(h.app, "GET", `/api/hosting/logs?player=${encodeURIComponent(alice.playerId)}`, { key: GRANT_OF.logs });
  assert.deepEqual(hers.body.logs.map((l: any) => l.playerId), [alice.playerId]);
  for (const query of ["limit=0", "limit=201", "limit=x", "player=nobody", "other=1"]) {
    const bad = await call(h.app, "GET", `/api/hosting/logs?${query}`, { key: GRANT_OF.logs });
    assert.equal(bad.status, 400, query);
  }
  // Recorded once an hour per member, so a window that polls does not push changes out of the history.
  await call(h.app, "GET", "/api/hosting/logs", { key: GRANT_OF.logs });
  const reads = async () => (await call(h.app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records.filter((r: any) => r.action === "read");
  assert.deepEqual((await reads()).map((r: any) => [r.area, r.key, r.actor.label]), [["hosting", "logs", "Dev One"]]);
  h.clock.now = new Date(h.clock.now.getTime() + 61 * 60_000);
  await call(h.app, "GET", "/api/hosting/logs", { key: GRANT_OF.logs });
  assert.equal((await reads()).length, 2);
});

test("a function that throws keeps the lines it logged before it threw, never what it threw", async () => {
  const h = await setup();
  await enable(h.app);
  await deploy(h.app, null);
  h.fake.state.reply = () => ({ failed: true, logs: ["before the throw"] });
  const alice = await signIn(h.app, "alice");
  const res = await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: {} } });
  assert.deepEqual([res.status, res.body.code], [502, "function_failed"]);
  const logs = await h.logs.list(OWNER, alice.playerId, 10);
  assert.deepEqual(logs.map((l) => [l.outcome, l.lines]), [["failed", ["before the throw"]]]);
  // Anything else beside `failed` is not a failure's answer: nothing kept.
  h.fake.state.reply = () => ({ failed: true, logs: ["x"], message: "boom" });
  h.clock.now = new Date(h.clock.now.getTime() + 1000);
  await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: {} } });
  assert.deepEqual((await h.logs.list(OWNER, alice.playerId, 10))[0].lines, []);
});

test("with website identity, a hosting grant must name its operation, and is never cached", async () => {
  let asked = 0;
  const answer = (extra: Record<string, unknown>) =>
    createWebsiteIdentity({
      websiteUrl: "https://website.test",
      sharedSecret: "s".repeat(32),
      fetch: async () => {
        asked++;
        return new Response(JSON.stringify({ projectId: "p1", scope: "production", ownerId: OWNER, keyType: "hosting", player: null, ...extra }), { status: 200 });
      },
    });
  for (const grantOperation of [undefined, "admin", "", 3]) {
    const resolved = await answer({ grantOperation }).resolve({ apiKey: "akh_x", scope: "production", sessionToken: null });
    assert.equal((resolved as { status?: number }).status, 503, String(grantOperation));
  }
  const identity = answer({ grantOperation: "logs", actor: { kind: "editor", label: "Dev One" }, player: { playerId: "steam:1", displayName: "x", provider: "steam" } });
  const resolved = await identity.resolve({ apiKey: "akh_x", scope: "production", sessionToken: "t" });
  assert.deepEqual(resolved, {
    project: { projectId: "p1", scope: "production", ownerId: OWNER, publisherId: null },
    keyType: "hosting",
    player: null,
    grantOperation: "logs",
    actor: { kind: "editor", label: "Dev One" },
  });
  asked = 0;
  await identity.resolve({ apiKey: "akh_x", scope: "production", sessionToken: "t" });
  await identity.resolve({ apiKey: "akh_x", scope: "production", sessionToken: "t" });
  assert.equal(asked, 2);
});

/**
 * The website's hosting limits, faked as the website keeps them (hosting-limits.ts): `places` maps each admitted scope to
 * the reservation holding it; a place another reservation holds is busy (every place here is "just taken"), and a
 * release gives back only the place its reservation holds. `answer` decides the next new scope; `gate` holds admits.
 */
function fakeAdmission(answer: () => "admit" | "refuse" | "unavailable" | "suspended" | "too_new" = () => "admit", gate?: Promise<void>) {
  const places = new Map<string, string | undefined>();
  const asked: string[] = [];
  const admission: HostingAdmission = {
    async admit(projectId, scope, reservation?: string) {
      asked.push(`admit ${projectId}/${scope}`);
      if (gate) await gate;
      const verdict = answer();
      if (verdict === "unavailable") throw new Error("the website could not be reached");
      const place = `${projectId}/${scope}`;
      if (places.has(place)) {
        const holder = places.get(place);
        return holder === reservation ? { admitted: true, reservation: holder ?? null } : { admitted: false, busy: true };
      }
      if (verdict === "refuse") return { admitted: false, limit: "scopes_per_project", allowed: 3 };
      if (verdict === "suspended") return { admitted: false, limit: "hosting_suspended", allowed: 0 };
      if (verdict === "too_new") return { admitted: false, limit: "account_too_new", allowed: 24 };
      places.set(place, reservation);
      return { admitted: true, reservation: reservation ?? null };
    },
    async release(projectId, scope, reservation?: string | null) {
      asked.push(`release ${projectId}/${scope}`);
      const place = `${projectId}/${scope}`;
      if (places.has(place) && (places.get(place) ?? null) === (reservation ?? null)) places.delete(place);
    },
  } as HostingAdmission;
  return { admission, places, asked };
}

test("turning hosting on takes a place from the website's limits first, and a refusal turns nothing on", async () => {
  let verdict: "admit" | "refuse" | "unavailable" = "refuse";
  const limits = fakeAdmission(() => verdict);
  const h = await setup({ admission: limits.admission });
  const refused = await enable(h.app);
  assert.deepEqual([refused.status, refused.body.code, refused.body.limit, refused.body.allowed], [403, "hosting_limit_reached", "scopes_per_project", 3]);
  assert.equal((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.hosting, null);
  // A website that cannot answer is not a yes: the limits are the only thing between a free account and a fleet.
  verdict = "unavailable";
  const unavailable = await enable(h.app);
  assert.deepEqual([unavailable.status, unavailable.body.code], [503, "hosting_unavailable"]);
  assert.equal((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.hosting, null);

  verdict = "admit";
  assert.equal((await enable(h.app, "editor")).status, 200);
  assert.deepEqual([...limits.places.keys()], ["p1/production"]);
  // Changing who may deploy on a scope already hosted takes no second place, and asks nothing.
  limits.asked.length = 0;
  verdict = "refuse";
  assert.equal((await enable(h.app, "both")).status, 200);
  assert.deepEqual(limits.asked, []);
});

// The website refuses a suspended project or account, and a free project whose owner's account is younger than a day.
// The backend answered any verdict it did not know as 503 hosting_unavailable ("try again"): it now says why.
test("a suspension or an account too new turns nothing on, and says why and what to do, each with its own code", async () => {
  let verdict: "suspended" | "too_new" | "admit" = "suspended";
  const limits = fakeAdmission(() => verdict);
  const h = await setup({ admission: limits.admission });
  const suspended = await enable(h.app);
  assert.deepEqual([suspended.status, suspended.body.code], [403, "hosting_suspended"], suspended.text);
  assert.match(suspended.body.error, /suspended/);
  // Whom to tell is supportLine's: the operator here (local identity), PurrNet support with website identity.
  assert.match(suspended.body.error, /Tell the operator of this backend to have it looked at and lifted/);
  assert.equal((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.hosting, null);
  verdict = "too_new";
  const tooNew = await enable(h.app);
  assert.deepEqual([tooNew.status, tooNew.body.code, tooNew.body.hours], [403, "hosting_account_too_new", 24], tooNew.text);
  assert.match(tooNew.body.error, /24 hours after/);
  assert.equal((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.hosting, null);
  verdict = "admit";
  assert.equal((await enable(h.app)).status, 200);
});

test("turning hosting off gives the scope's place back", async () => {
  const limits = fakeAdmission();
  const h = await setup({ admission: limits.admission });
  assert.equal((await enable(h.app)).status, 200);
  const off = await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN });
  assert.equal(off.status, 200, off.text);
  assert.deepEqual([...limits.places.keys()], []);
  assert.deepEqual(limits.asked, ["admit p1/production", "release p1/production"]);
});

test("turning hosting off while a version still serves keeps the scope's place until nothing hosted serves there", async () => {
  const limits = fakeAdmission();
  const h = await setup({ admission: limits.admission });
  assert.equal((await enable(h.app)).status, 200);
  assert.equal((await deploy(h.app, null)).status, 200);
  const off = await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN });
  assert.deepEqual([off.status, off.body.hosting, off.body.live], [200, null, "1"], off.text);
  // The live version keeps answering, so it keeps its place under the limits.
  assert.deepEqual([...limits.places.keys()], ["p1/production"]);
  const alice = await signIn(h.app, "alice");
  assert.equal((await call(h.app, "POST", "/api/functions/claim", { session: alice.session, body: { args: { day: 1 } } })).status, 200);
  // Turned on again, the scope holds the same place: nothing new is taken, and nothing is busy.
  assert.equal((await enable(h.app)).status, 200);
  assert.deepEqual([...limits.places.keys()], ["p1/production"]);
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  assert.deepEqual([...limits.places.keys()], ["p1/production"]);
  // The admin key removes the functions: nothing hosted serves any more, and the place is given back.
  const removed = await call(h.app, "DELETE", "/api/admin/functions", { key: ADMIN });
  assert.equal(removed.status, 200, removed.text);
  assert.deepEqual([...limits.places.keys()], []);
});

test("two requests turning hosting on at once never share a place: the one that lost never gives back the winner's", async () => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const limits = fakeAdmission(() => "admit", gate);
  const h = await setup({ admission: limits.admission });
  const both = Promise.all([enable(h.app, "editor"), enable(h.app, "both")]);
  while (limits.asked.length < 2) await new Promise((resolve) => setImmediate(resolve));
  open();
  const answers = await both;
  assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409], answers.map((a) => a.text).join(" | "));
  const lost = answers.find((a) => a.status === 409)!;
  assert.ok(["hosting_turning_on", "settings_changed"].includes(lost.body.code), lost.text);
  // Hosting is on, and its place is still held.
  assert.notEqual((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.hosting, null);
  assert.deepEqual([...limits.places.keys()], ["p1/production"]);
});
