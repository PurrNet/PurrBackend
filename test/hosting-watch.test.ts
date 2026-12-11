import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { verifySignature } from "../src/functions/signing.ts";
import { egressKeysFromSeed } from "../src/hosting/egress.ts";
import { createLocalHostedRuntime } from "../src/local/hosting.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryConfigLog,
  createMemoryFunctionLogStore,
  createMemoryFunctionSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
} from "../src/local/stores.ts";
import {
  HostedRuntimeError,
  type FunctionAllowance,
  type FunctionAllowanceVerdict,
  type HostedRuntime,
  type HostingLiveAlertStore,
  type UsageMeter,
  type HostingNotice,
  type HostingNoticeOutcome,
  type HostingNoticeStore,
  type HostingNotices,
  type HostingOperation,
  type HostingPlatform,
  type IdentityService,
  type ObjectStorage,
} from "../src/ports.ts";

// Automatic rollback after a deploy: in the 10 minutes after a version goes live by a deploy, the backend's own signed `_ping` may find
// it broken, and then the scope goes back to the version before it, by the same compare-and-set a rollback uses. Only
// signals no player can cause decide it: players' failed calls only bring the backend's own check forward.

const PUBLIC = "pk_pub_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 21);
const EGRESS = egressKeysFromSeed(Buffer.alloc(32, 22));
const GRANTS: Record<string, HostingOperation> = { akh_deploy: "deploy", akh_rollback: "rollback", akh_versions: "versions" };
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };
const MINUTE = 60_000;

/** The platform and Lambda, faked: each version's ping and calls can be made to fail on their own. */
function fakePlatform(clock: { now: Date }) {
  const runtime = createLocalHostedRuntime();
  const state = {
    next: 1,
    baseline: 1,
    /** Versions whose code no longer loads: Lambda reports a function error for every invoke. */
    broken: new Set<string>(),
    /** Versions answering the ping with something that is not its pong. */
    wrongPong: new Set<string>(),
    /** Per version: how many more pings fail (a function error) before it answers again. */
    failPings: new Map<string, number>(),
    /** Per version: what Lambda throws for every invoke of it, before or around the code. */
    lambda: new Map<string, HostedRuntimeError>(),
    /** Players' calls throw past the wrapper (a function error), whatever the version. */
    callsThrow: false,
    /** Runs before a version answers a ping. */
    onPing: null as null | ((version: string) => Promise<void>),
    pings: [] as string[],
    /** Every ping sent to Lambda, by version, whether or not the code ran (a refusal before it is one too). */
    pingInvokes: [] as string[],
  };
  const platform: HostingPlatform = {
    async publish(request) {
      const version = String(state.next++);
      const keys = { [request.signingKey.id]: request.signingKey.secret };
      runtime.install(request.functionName, version, async (payload) => {
        const envelope = JSON.parse(payload);
        if (!verifySignature(envelope.signature, envelope.body, keys, Math.floor(clock.now.getTime() / 1000))) {
          return { body: JSON.stringify({ refused: "signature" }) };
        }
        if (state.broken.has(version)) throw new Error("the version no longer loads");
        const body = JSON.parse(envelope.body);
        if (body.function === "_ping") {
          state.pings.push(version);
          await state.onPing?.(version);
          const left = state.failPings.get(version) ?? 0;
          if (left > 0) {
            state.failPings.set(version, left - 1);
            throw new Error("a static constructor threw");
          }
          return { body: JSON.stringify({ pong: state.wrongPong.has(version) ? "nope" : body.callId }) };
        }
        if (state.callsThrow) throw new Error("out of memory");
        return { body: JSON.stringify({ result: { version } }) };
      });
      return { ok: true, version, functions: [{ name: "claim", timeoutMs: 1000, callers: "any" }], baseline: state.baseline };
    },
    async deleteVersions(functionName, versions) {
      for (const version of versions) runtime.remove(functionName, version);
    },
    baseline: () => state.baseline,
  };
  const hosted: HostedRuntime = {
    async invoke(call) {
      if (JSON.parse(JSON.parse(call.payload).body).function === "_ping") state.pingInvokes.push(call.version);
      const failure = state.lambda.get(call.version);
      if (failure) throw failure;
      return runtime.invoke(call);
    },
  };
  return { platform, hosted, state };
}

type Shared = ReturnType<typeof shared>;

/** What two instances of the backend share: the database, the settings row, the history and the hosting account. */
function shared() {
  const db = openDatabase(":memory:");
  const clock = { now: new Date("2026-12-03T12:00:00.000Z") };
  return { db, clock, fake: fakePlatform(clock), settings: createMemoryFunctionSettingsStore(), configLog: createMemoryConfigLog(), logs: createMemoryFunctionLogStore() };
}

/**
 * One backend instance over `s`; `notices`: what the website is told (website identity only); `queue`: where notices
 * wait to be sent again (shared by instances and kept over a restart; without one, this instance's memory).
 */
function instance(
  s: Shared,
  options: { notices?: HostingNotices; queue?: HostingNoticeStore; liveAlerts?: HostingLiveAlertStore; usage?: UsageMeter; allowance?: FunctionAllowance } = {}
): App {
  const local = createLocalIdentity({ db: s.db, projects: new Map([[PUBLIC, "p1"], [ADMIN, "p1"]]) });
  const identity: IdentityService = {
    ...local,
    describe: () => "test",
    async resolve(request, asked) {
      const operation = GRANTS[request.apiKey];
      if (!operation) return local.resolve(request, asked);
      return {
        project: { projectId: "p1", scope: request.scope, ownerId: `project:p1:scope:${request.scope}`, publisherId: null },
        keyType: "hosting",
        player: null,
        grantOperation: operation,
        actor: { kind: "editor", label: "Dev One" },
      };
    },
  };
  return createApp({
    identity,
    data: createSqlitePlayerDataStore(s.db),
    files: createSqlitePlayerFileIndex(s.db),
    policies: createSqlitePolicyStore(s.db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    now: () => s.clock.now,
    configLog: s.configLog,
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "https://backend.example.test" },
    ...(options.notices ? { hostingNotices: options.notices } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
    ...(options.allowance ? { functionAllowance: options.allowance } : {}),
    functions: {
      key: SEALING,
      settings: s.settings,
      logs: s.logs,
      http: async () => {
        throw new Error("a hosted scope never calls a URL");
      },
      hosted: s.fake.hosted,
      platform: s.fake.platform,
      pingRetryMs: [1, 1, 1],
      watchRecheckMs: 1,
      egressKey: EGRESS.privateKey,
      ...(options.queue ? { noticeQueue: options.queue } : {}),
      ...(options.liveAlerts ? { liveAlerts: options.liveAlerts } : {}),
    },
  });
}

async function setup() {
  const s = shared();
  const app = instance(s);
  assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  return { ...s, app };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; body?: unknown; scope?: string } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.9" });
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function deploy(app: App, replaces: string | null, scope?: string) {
  const res = await call(app, "POST", "/api/hosting/deploy", { key: "akh_deploy", scope, body: { files: [{ path: "A.cs", text: `// ${replaces}` }], replaces } });
  assert.equal(res.status, 200, res.text);
  return res.body.version as string;
}

const versions = async (app: App) => (await call(app, "GET", "/api/hosting/versions", { key: "akh_versions" })).body;
const history = async (app: App) => (await call(app, "GET", "/api/admin/config-log", { key: ADMIN })).body.records as any[];
const later = (h: { clock: { now: Date } }, ms: number) => {
  h.clock.now = new Date(h.clock.now.getTime() + ms);
};

async function signIn(app: App, deviceId: string, scope?: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { scope, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return res.body.sessionToken as string;
}

test("a deployed version that fails the backend's own check in its first 10 minutes goes back to the version before it, recorded and shown", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  h.fake.state.broken.add("2");
  // Not yet: the first check is a minute after the deploy.
  assert.equal(await h.app.checkHostedDeploys(), 0);
  assert.equal((await versions(h.app)).live, "2");
  later(h, MINUTE);
  assert.equal(await h.app.checkHostedDeploys(), 1);
  const view = await versions(h.app);
  assert.equal(view.live, "1");
  const two = view.versions.find((v: any) => v.version === "2");
  assert.equal(two.brokenAfterDeploy.reason, "rolled_back");
  assert.equal(two.brokenAfterDeploy.rolledBackTo, "1");
  assert.equal(two.brokenAfterDeploy.at, h.clock.now.toISOString());
  assert.match(two.brokenAfterDeploy.message, /version 2 .*version 1/i);
  assert.equal(view.versions.find((v: any) => v.version === "1").brokenAfterDeploy, null);
  // Who and why in the history: the backend itself, never a member.
  const record = (await history(h.app)).find((r) => r.action === "rolled_back_automatically");
  assert.ok(record);
  assert.deepEqual([record.area, record.key, record.actor.kind], ["hosting", "live/1/from/2", "purrnet"]);
  // Players' calls go to version 1 again.
  const session = await signIn(h.app, "alice");
  const played = await call(h.app, "POST", "/api/functions/claim", { session, body: {} });
  assert.deepEqual([played.status, played.body], [200, { result: { version: "1" } }], played.text);
  // The watch is over: nothing more is checked or changed.
  later(h, 2 * MINUTE);
  assert.equal(await h.app.checkHostedDeploys(), 0);
});

test("one broken answer is not enough: the check pings again, and a version that answers then stays", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  h.fake.state.failPings.set("2", 1);
  later(h, MINUTE);
  assert.equal(await h.app.checkHostedDeploys(), 1);
  assert.equal((await versions(h.app)).live, "2");
  assert.equal((await history(h.app)).some((r) => r.action === "rolled_back_automatically"), false);
});

test("a wrong answer to the ping is a broken version too", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  h.fake.state.wrongPong.add("2");
  later(h, MINUTE);
  await h.app.checkHostedDeploys();
  assert.equal((await versions(h.app)).live, "1");
});

test("timeouts, the platform's refusals and our own outages never roll back", async () => {
  for (const failure of [
    new HostedRuntimeError("timeout", "maybe"),
    new HostedRuntimeError("unreachable", "maybe"),
    new HostedRuntimeError("failed", "maybe"),
    new HostedRuntimeError("throttled", "no"),
    new HostedRuntimeError("stopped", "no"),
    new HostedRuntimeError("not_ready", "no"),
    new HostedRuntimeError("not_found", "no"),
  ]) {
    const h = await setup();
    await deploy(h.app, null);
    await deploy(h.app, "1");
    h.fake.state.lambda.set("2", failure);
    for (const step of [1, 2, 6]) {
      later(h, step * MINUTE);
      await h.app.checkHostedDeploys();
    }
    assert.equal((await versions(h.app)).live, "2", failure.reason);
    assert.equal((await history(h.app)).some((r) => r.action === "rolled_back_automatically" || r.action === "check_failed"), false, failure.reason);
  }
});

test("players' failed calls never roll back a version that answers the backend's check", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  h.fake.state.callsThrow = true;
  const session = await signIn(h.app, "cheater");
  for (let i = 0; i < 10; i++) {
    const res = await call(h.app, "POST", "/api/functions/claim", { session, body: {} });
    assert.equal(res.status, 502, res.text);
  }
  for (const step of [0, 1, 2, 6]) {
    later(h, step * MINUTE);
    await h.app.checkHostedDeploys();
  }
  assert.equal((await versions(h.app)).live, "2");
});

test("a call that finds the version broken brings the check forward, on whichever instance served it", async () => {
  const s = shared();
  const a = instance(s);
  const b = instance(s);
  assert.equal((await call(a, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(a, null);
  await deploy(a, "1");
  s.fake.state.broken.add("2");
  // 20 s after the deploy, a player's call on the other instance fails: that instance checks at once.
  later(s, 20_000);
  const session = await signIn(b, "alice");
  assert.equal((await call(b, "POST", "/api/functions/claim", { session, body: {} })).status, 502);
  assert.equal(await b.checkHostedDeploys(), 1);
  assert.equal((await versions(b)).live, "1");
  // The deploying instance's own check, later, finds it done: never a second rollback or record.
  later(s, MINUTE);
  await a.checkHostedDeploys();
  assert.equal((await versions(a)).live, "1");
  assert.equal((await history(a)).filter((r) => r.action === "rolled_back_automatically").length, 1);
});

test("two instances checking at once roll back once", async () => {
  const s = shared();
  const a = instance(s);
  const b = instance(s);
  assert.equal((await call(a, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(a, null);
  await deploy(a, "1");
  const session = await signIn(b, "alice");
  // Instance b learns of the watch from a call that answered.
  assert.equal((await call(b, "POST", "/api/functions/claim", { session, body: {} })).status, 200);
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await Promise.all([a.checkHostedDeploys(), b.checkHostedDeploys()]);
  assert.equal((await versions(a)).live, "1");
  assert.equal((await history(a)).filter((r) => r.action === "rolled_back_automatically").length, 1);
});

test("a newer deploy that lands during the check is never rolled back", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  h.fake.state.broken.add("2");
  // While the backend pings version 1 before going back to it, a member deploys version 3.
  let deployed = false;
  h.fake.state.onPing = async (version) => {
    if (version !== "1" || deployed) return;
    deployed = true;
    await deploy(h.app, "2");
  };
  later(h, MINUTE);
  await h.app.checkHostedDeploys();
  assert.ok(deployed);
  assert.equal((await versions(h.app)).live, "3");
  assert.equal((await history(h.app)).some((r) => r.action === "rolled_back_automatically"), false);
});

test("after the 10 minutes, or for a version made live by a rollback, nothing is checked", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  later(h, 11 * MINUTE);
  h.fake.state.broken.add("2");
  assert.equal(await h.app.checkHostedDeploys(), 0);
  assert.equal((await versions(h.app)).live, "2");

  const r = await setup();
  await deploy(r.app, null);
  await deploy(r.app, "1");
  const rollback = (version: string, replaces: string) => call(r.app, "POST", "/api/hosting/rollback", { key: "akh_rollback", body: { version, replaces } });
  assert.equal((await rollback("1", "2")).status, 200);
  assert.equal((await rollback("2", "1")).status, 200);
  r.fake.state.broken.add("2");
  later(r, MINUTE);
  assert.equal(await r.app.checkHostedDeploys(), 0);
  assert.equal((await versions(r.app)).live, "2");
});

test("with no version before it, one below the baseline, or one that fails its own check, the broken version stays live and it is recorded", async () => {
  // No version before it.
  const first = await setup();
  await deploy(first.app, null);
  first.fake.state.broken.add("1");
  later(first, MINUTE);
  await first.app.checkHostedDeploys();
  let view = await versions(first.app);
  assert.equal(view.live, "1");
  assert.equal(view.versions[0].brokenAfterDeploy.reason, "no_previous_version");
  assert.equal(view.versions[0].brokenAfterDeploy.rolledBackTo, null);
  assert.match(view.versions[0].brokenAfterDeploy.message, /deploy/i);
  const record = (await history(first.app)).find((r) => r.action === "check_failed");
  assert.deepEqual([record?.key, record?.actor.kind], ["versions/1", "purrnet"]);
  // Recorded once: the watch is over.
  later(first, 2 * MINUTE);
  assert.equal(await first.app.checkHostedDeploys(), 0);

  // The version before it was built on a runtime since replaced for its safety.
  const low = await setup();
  await deploy(low.app, null);
  low.fake.state.baseline = 2;
  await deploy(low.app, "1");
  low.fake.state.broken.add("2");
  later(low, MINUTE);
  await low.app.checkHostedDeploys();
  view = await versions(low.app);
  assert.equal(view.live, "2");
  assert.equal(view.versions[0].brokenAfterDeploy.reason, "previous_below_baseline");

  // The version before it does not answer its own check either.
  const both = await setup();
  await deploy(both.app, null);
  await deploy(both.app, "1");
  both.fake.state.broken.add("1");
  both.fake.state.broken.add("2");
  later(both, MINUTE);
  await both.app.checkHostedDeploys();
  view = await versions(both.app);
  assert.equal(view.live, "2");
  assert.equal(view.versions[0].brokenAfterDeploy.reason, "previous_check_failed");
});

test("with hosting turned off, a broken version is recorded and not rolled back", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  h.fake.state.broken.add("2");
  later(h, MINUTE);
  await h.app.checkHostedDeploys();
  const view = (await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body;
  assert.equal(view.live, "2");
  assert.equal(view.versions[0].brokenAfterDeploy.reason, "hosting_off");
});

test("the studio is told about an automatic rollback once, however many instances check, with what, which and when", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const notices = website(told);
  const a = instance(s, { notices });
  const b = instance(s, { notices });
  assert.equal((await call(a, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(a, null);
  await deploy(a, "1");
  const session = await signIn(b, "alice");
  assert.equal((await call(b, "POST", "/api/functions/claim", { session, body: {} })).status, 200);
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await Promise.all([a.checkHostedDeploys(), b.checkHostedDeploys()]);
  assert.equal((await versions(a)).live, "1");
  assert.deepEqual(told, [
    {
      projectId: "p1",
      scope: "production",
      kind: "rolled_back_automatically",
      brokenVersion: "2",
      rolledBackTo: "1",
      reason: "rolled_back",
      at: s.clock.now.toISOString(),
    },
  ]);
  later(s, 2 * MINUTE);
  await Promise.all([a.checkHostedDeploys(), b.checkHostedDeploys()]);
  assert.equal(told.length, 1);
});

test("the studio is told about a broken version that could not be rolled back, and why", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told) });
  assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(app, null);
  s.fake.state.broken.add("1");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  assert.deepEqual(told, [
    { projectId: "p1", scope: "production", kind: "check_failed", brokenVersion: "1", rolledBackTo: null, reason: "no_previous_version", at: s.clock.now.toISOString() },
  ]);
});

test("a notice that cannot be sent never stops or undoes the rollback", async () => {
  for (const send of [
    async () => {
      throw new Error("the website is down");
    },
    () => {
      throw new Error("thrown at once");
    },
  ]) {
    const s = shared();
    const app = instance(s, { notices: { send } as HostingNotices });
    assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
    await deploy(app, null);
    await deploy(app, "1");
    s.fake.state.broken.add("2");
    later(s, MINUTE);
    assert.equal(await app.checkHostedDeploys(), 1);
    assert.equal((await versions(app)).live, "1");
    assert.equal((await history(app)).filter((r) => r.action === "rolled_back_automatically").length, 1);
  }
});

/**
 * The website, faked: each notice it is sent goes in `told`, answered by `answers` in turn ("delivered" once they run
 * out). "retry": it could not take it now (down, a timeout, a 5xx); "refused": it never will (a body it refuses).
 */
function website(told: HostingNotice[], answers: HostingNoticeOutcome[] = []): HostingNotices {
  return {
    async send(notice) {
      told.push(notice);
      return answers.shift() ?? "delivered";
    },
  };
}

/** Version 2 deployed over version 1 and found broken a minute later by `checker`: rolled back to 1, the studio told. */
async function rollBackOnce(s: Shared, deployer: App, checker: App = deployer) {
  assert.equal((await call(deployer, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(deployer, null);
  await deploy(deployer, "1");
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await checker.checkHostedDeploys();
  assert.equal((await versions(checker)).live, "1");
}

test("a notice the website could not take is sent again after 1, 5, 15 and 60 minutes, until it takes it", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told, ["retry", "retry", "retry", "retry"]) });
  await rollBackOnce(s, app);
  assert.equal(told.length, 1, "tried at once");
  const tries: number[] = [];
  // Every 15 s for 90 minutes, as the timer does: the tries land on the backoff, never between.
  for (let step = 1; step <= 90 * 4; step++) {
    later(s, 15_000);
    const before = told.length;
    await app.checkHostedDeploys();
    if (told.length > before) tries.push(step * 15_000);
  }
  assert.deepEqual(tries, [1, 6, 21, 81].map((m) => m * MINUTE));
  // The same notice each time: the website's dedupe (one mail per scope and broken version) makes a resend harmless.
  assert.ok(told.every((n) => JSON.stringify(n) === JSON.stringify(told[0])));
  assert.deepEqual([told[0].kind, told[0].brokenVersion, told[0].rolledBackTo], ["rolled_back_automatically", "2", "1"]);
  // Taken at the fifth: never sent again.
  later(s, 3 * 60 * MINUTE);
  await app.checkHostedDeploys();
  assert.equal(told.length, 5);
});

test("a notice is given up about 24 hours after the rollback, with a warning that names no secret; a refused one at once", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told, Array(100).fill("retry")) });
  await rollBackOnce(s, app);
  for (let minute = 0; minute < 26 * 60; minute += 5) {
    later(s, 5 * MINUTE);
    await app.checkHostedDeploys();
  }
  // 1, 5, 15, 60, then hourly: at most a try an hour after the first hour, and none past the day.
  assert.ok(told.length >= 20 && told.length <= 28, `${told.length} tries`);
  const sentAt = told.length;
  later(s, 5 * 60 * MINUTE);
  await app.checkHostedDeploys();
  assert.equal(told.length, sentAt);
  const gaveUp = warn.mock.calls.map((c) => c.arguments.join(" ")).filter((m) => /gave up/i.test(m));
  assert.equal(gaveUp.length, 1, "warned once");
  assert.match(gaveUp[0], /p1\/production/);
  assert.match(gaveUp[0], /version 2/);

  // Refused (the website will never take that body): not sent again.
  const r = shared();
  const refused: HostingNotice[] = [];
  const other = instance(r, { notices: website(refused, ["refused"]) });
  await rollBackOnce(r, other);
  for (let minute = 0; minute < 120; minute++) {
    later(r, MINUTE);
    await other.checkHostedDeploys();
  }
  assert.equal(refused.length, 1);
});

test("a notice waiting to be sent again outlives its instance: another one sends it, and two instances never both do", async () => {
  const { createSqliteHostingNoticeStore } = await import("../src/local/hosting-notices.ts");
  const s = shared();
  const queue = createSqliteHostingNoticeStore(s.db);
  const told: HostingNotice[] = [];
  // Instance a rolls back, the website is down, and a stops (never checks again).
  const a = instance(s, { notices: website(told, ["retry"]), queue });
  await rollBackOnce(s, a);
  assert.equal(told.length, 1);
  // Two new instances over the same store (a restart, a second machine): the notice is sent once, by one of them.
  const answers: HostingNoticeOutcome[] = [];
  const b = instance(s, { notices: website(told, answers), queue });
  const c = instance(s, { notices: website(told, answers), queue });
  later(s, MINUTE);
  await Promise.all([b.checkHostedDeploys(), c.checkHostedDeploys()]);
  assert.equal(told.length, 2);
  assert.equal(told[1].brokenVersion, "2");
  later(s, 2 * 60 * MINUTE);
  await Promise.all([b.checkHostedDeploys(), c.checkHostedDeploys()]);
  assert.equal(told.length, 2);
});

test("without a website (local identity) no notice is kept or sent", async () => {
  const { createMemoryHostingNoticeStore } = await import("../src/local/hosting-notices.ts");
  const s = shared();
  const queue = createMemoryHostingNoticeStore();
  const app = instance(s, { queue });
  await rollBackOnce(s, app);
  assert.deepEqual(await queue.claimDue(new Date(s.clock.now.getTime() + 365 * 24 * 60 * MINUTE).toISOString(), s.clock.now.toISOString(), 10), []);
});

// A studio's "never roll back past this": the admin key marks a kept version as the rollback floor.
const setFloor = (app: App, rollbackFloor: unknown, key = ADMIN) => call(app, "PUT", "/api/admin/functions/hosting", { key, body: { rollbackFloor } });

test("a member's rollback below the floor the admin key set is refused, naming the floor; at or above it goes", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  await deploy(h.app, "2");
  const set = await setFloor(h.app, "2");
  assert.equal(set.status, 200, set.text);
  assert.equal(set.body.rollbackFloor, "2");
  // Shown wherever the versions are: the member's versions answer and the admin key's.
  assert.equal((await versions(h.app)).rollbackFloor, "2");
  assert.equal((await call(h.app, "GET", "/api/admin/functions/hosting", { key: ADMIN })).body.rollbackFloor, "2");
  const rollback = (version: string, replaces: string) => call(h.app, "POST", "/api/hosting/rollback", { key: "akh_rollback", body: { version, replaces } });
  const refused = await rollback("1", "3");
  assert.deepEqual([refused.status, refused.body.code, refused.body.rollbackFloor], [409, "below_rollback_floor", "2"], refused.text);
  assert.match(refused.body.error, /version 1 .*version 2/i);
  assert.equal((await versions(h.app)).live, "3");
  assert.equal((await rollback("2", "3")).status, 200);
  assert.equal((await rollback("3", "2")).status, 200);
  // Recorded in the history, by the admin key.
  assert.ok((await history(h.app)).some((r) => r.area === "hosting" && r.key === "rollback-floor/2" && r.action === "created"));
  // Cleared with null: every kept version may go live again.
  assert.equal((await setFloor(h.app, null)).body.rollbackFloor, null);
  assert.equal((await rollback("1", "3")).status, 200);
  assert.ok((await history(h.app)).some((r) => r.area === "hosting" && r.key === "rollback-floor/2" && r.action === "deleted"));
});

test("the check after a deploy never rolls back below the floor: the broken version stays live, marked and told", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told) });
  assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(app, null);
  await deploy(app, "1");
  // Version 2 fixes an exploit: version 1 must never come back.
  assert.equal((await setFloor(app, "2")).status, 200);
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  const view = await versions(app);
  assert.equal(view.live, "2");
  assert.equal(view.versions[0].brokenAfterDeploy.reason, "previous_below_floor");
  assert.match(view.versions[0].brokenAfterDeploy.message, /never roll back past/i);
  assert.deepEqual([told[0]?.kind, told[0]?.reason, told[0]?.rolledBackTo], ["check_failed", "previous_below_floor", null]);
});

test("only the admin key sets the floor, only to a kept version, and the floor outlasts deploys and hosting turned off and on", async () => {
  const h = await setup();
  await deploy(h.app, null);
  await deploy(h.app, "1");
  // A member's hosting grant never reaches configuration.
  for (const key of ["akh_rollback", "akh_deploy", "akh_versions", PUBLIC]) {
    assert.notEqual((await setFloor(h.app, "1", key)).status, 200, key);
  }
  for (const [body, status, code] of [
    [{ rollbackFloor: "x" }, 400, "invalid_hosting"],
    [{ rollbackFloor: 2 }, 400, "invalid_hosting"],
    [{ rollbackFloor: "9" }, 404, "version_not_kept"],
    [{}, 400, "invalid_hosting"],
    [{ rollbackFloor: "1", extra: true }, 400, "unknown_field"],
  ] as const) {
    const res = await call(h.app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body });
    assert.deepEqual([res.status, res.body.code], [status, code], JSON.stringify(body));
  }
  assert.equal((await versions(h.app)).rollbackFloor, null);
  assert.equal((await setFloor(h.app, "1")).status, 200);
  await deploy(h.app, "2");
  assert.equal((await versions(h.app)).rollbackFloor, "1");
  // Off, it cannot be set (rollbacks are refused anyway); on again, it is still there.
  assert.equal((await call(h.app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
  assert.deepEqual([(await setFloor(h.app, "2")).status, (await setFloor(h.app, "2")).body.code], [409, "hosting_not_enabled"]);
  assert.equal((await call(h.app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "both" } })).status, 200);
  assert.equal((await versions(h.app)).rollbackFloor, "1");
  // Set with who may deploy in one change, too.
  const both = await call(h.app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor", rollbackFloor: "2" } });
  assert.deepEqual([both.status, both.body.hosting.deployFrom, both.body.rollbackFloor], [200, "editor", "2"]);
});

// A watched version must not go unchecked when the instance that deployed it stops and no call arrives: every instance
// picks up the watches it does not hold from the stored `watchUntil`.
test("an instance that never deployed nor served the version picks up its checks from the stored watch, and rolls back once", async () => {
  const s = shared();
  const a = instance(s);
  assert.equal((await call(a, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(a, null);
  await deploy(a, "1");
  // Instance a stops here: it never checks again, and no player calls.
  const b = instance(s);
  const c = instance(s);
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await Promise.all([b.checkHostedDeploys(), c.checkHostedDeploys()]);
  assert.equal((await versions(b)).live, "1");
  assert.equal((await history(b)).filter((r) => r.action === "rolled_back_automatically").length, 1);
});

test("an instance picking up a watch keeps to its schedule, and checks once when it comes after the last", async () => {
  const s = shared();
  const a = instance(s);
  assert.equal((await call(a, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(a, null);
  const b = instance(s);
  const ran: number[] = [];
  for (let minute = 1; minute <= 12; minute++) {
    later(s, MINUTE);
    ran.push(await b.checkHostedDeploys());
  }
  assert.deepEqual(ran, [1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
  // Started between the last scheduled check and the end of the watch: one check, then none.
  const t = shared();
  const d = instance(t);
  assert.equal((await call(d, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  await deploy(d, null);
  const e = instance(t);
  later(t, 9.5 * MINUTE);
  assert.equal(await e.checkHostedDeploys(), 1);
  later(t, 15_000);
  assert.equal(await e.checkHostedDeploys(), 0);
  later(t, MINUTE);
  assert.equal(await e.checkHostedDeploys(), 0);
});

test("checks run at 1, 3 and 9 minutes after the deploy, and no more", async () => {
  const h = await setup();
  await deploy(h.app, null);
  const ran: number[] = [];
  for (let minute = 1; minute <= 12; minute++) {
    later(h, MINUTE);
    ran.push(await h.app.checkHostedDeploys());
  }
  assert.deepEqual(ran, [1, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0]);
});

// The live check: outside the 10 minutes after a deploy,
// a hosted scope that had real calls in the last hour gets the same signed `_ping` about once a minute, on the same
// timer. Two broken answers in a row tell the owner once, with no rollback (there is no new deploy to undo), and not
// again until the scope answered healthy and then broke again. Idle scopes are never woken; the pings are ours.

const COMPUTE = { used: 0, limit: 1_000_000_000, resetsAt: "2027-01-01T00:00:00.000Z" };

/** Hosting on, version 1 (and 2 over it with `two`) deployed, and one player's call answered. */
async function liveScope(s: Shared, app: App, options: { two?: boolean; scope?: string } = {}) {
  const scope = options.scope;
  assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, scope, body: { deployFrom: "editor" } })).status, 200);
  await deploy(app, null, scope);
  if (options.two) await deploy(app, "1", scope);
  const session = await signIn(app, `player-${scope ?? "production"}`, scope);
  const played = await call(app, "POST", "/api/functions/claim", { session, scope, body: {} });
  assert.equal(played.status, 200, played.text);
  return session;
}

test("inside the 10 minutes after a deploy only the deploy's own checks ping; after them, a scope with calls is pinged once a minute", async () => {
  const h = await setup();
  await deploy(h.app, null);
  const session = await signIn(h.app, "alice");
  assert.equal((await call(h.app, "POST", "/api/functions/claim", { session, body: {} })).status, 200);
  const ran: number[] = [];
  for (let minute = 1; minute <= 13; minute++) {
    later(h, MINUTE);
    const before = h.fake.state.pingInvokes.length;
    await h.app.checkHostedDeploys();
    ran.push(h.fake.state.pingInvokes.length - before);
  }
  assert.deepEqual(ran, [1, 0, 1, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
  // The 15 s timer runs four times a minute; the scope is pinged once.
  const before = h.fake.state.pingInvokes.length;
  for (let i = 0; i < 3; i++) {
    later(h, 15_000);
    await h.app.checkHostedDeploys();
  }
  assert.equal(h.fake.state.pingInvokes.length, before);
  later(h, 15_000);
  await h.app.checkHostedDeploys();
  assert.equal(h.fake.state.pingInvokes.length, before + 1);
});

test("a scope with no real call in the last hour is never pinged: idle functions are never woken", async () => {
  const h = await setup();
  await deploy(h.app, null);
  later(h, 11 * MINUTE);
  const before = h.fake.state.pingInvokes.length;
  for (let minute = 0; minute < 10; minute++) {
    await h.app.checkHostedDeploys();
    later(h, MINUTE);
  }
  assert.equal(h.fake.state.pingInvokes.length, before, "never called: never pinged");
  // One call: pinged every minute while it is less than an hour old, and not after.
  const session = await signIn(h.app, "alice");
  assert.equal((await call(h.app, "POST", "/api/functions/claim", { session, body: {} })).status, 200);
  const pinged: boolean[] = [];
  for (let minute = 0; minute < 70; minute++) {
    const count = h.fake.state.pingInvokes.length;
    await h.app.checkHostedDeploys();
    pinged.push(h.fake.state.pingInvokes.length > count);
    later(h, MINUTE);
  }
  assert.ok(pinged.slice(0, 60).every(Boolean), `pinged every minute of the hour: ${pinged.join(",")}`);
  assert.equal(pinged.lastIndexOf(true), 59, "the last ping is inside the hour after the call");
});

test("a live version that fails two pings in a row after its deploy's 10 minutes: the owner is told once, nothing is rolled back, PurrNet records it", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told) });
  const session = await liveScope(s, app, { two: true });
  later(s, 11 * MINUTE);
  await app.checkHostedDeploys();
  assert.deepEqual(told, [], "healthy: nothing to tell");
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  const at = s.clock.now.toISOString();
  assert.deepEqual(told, [
    { projectId: "p1", scope: "production", kind: "broken_live", brokenVersion: "2", rolledBackTo: null, reason: "live_check_failed", at },
  ]);
  // No rollback: version 1 is kept, but nothing new was deployed to undo.
  const view = await versions(app);
  assert.equal(view.live, "2");
  assert.equal(view.versions[0].brokenAfterDeploy, null);
  const records = () => history(app).then((all) => all.filter((r) => r.action === "live_check_failed"));
  const [record] = await records();
  assert.ok(record, "recorded in the history");
  assert.deepEqual([record.area, record.key, record.actor.kind], ["hosting", "versions/2", "purrnet"]);
  // Still broken, players still calling it, the timer still running: never told again.
  for (let minute = 0; minute < 5; minute++) {
    await call(app, "POST", "/api/functions/claim", { session, body: {} });
    later(s, MINUTE);
    await app.checkHostedDeploys();
  }
  assert.equal(told.length, 1);
  assert.equal((await records()).length, 1);
  // Seen healthy, then broken again: told again, as its own event.
  s.fake.state.broken.delete("2");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  assert.equal(told.length, 1);
  s.fake.state.broken.add("2");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  assert.equal(told.length, 2);
  const again: HostingNotice = told[told.length - 1];
  assert.deepEqual([again.kind, again.brokenVersion, again.at], ["broken_live", "2", s.clock.now.toISOString()]);
  assert.equal((await records()).length, 2);
});

test("one broken answer, a timeout or a refusal before the code ran never tells the owner", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told) });
  await liveScope(s, app);
  later(s, 11 * MINUTE);
  s.fake.state.failPings.set("1", 1);
  await app.checkHostedDeploys();
  for (const failure of [new HostedRuntimeError("timeout", "maybe"), new HostedRuntimeError("failed", "maybe"), new HostedRuntimeError("throttled", "no")]) {
    s.fake.state.lambda.set("1", failure);
    later(s, MINUTE);
    await app.checkHostedDeploys();
    later(s, MINUTE);
    await app.checkHostedDeploys();
  }
  assert.deepEqual(told, []);
  assert.equal((await history(app)).some((r) => r.action === "live_check_failed"), false);
});

test("two instances that both served the scope both ping it, and the owner is told once", async () => {
  const { createMemoryHostingLiveAlertStore } = await import("../src/local/hosting-notices.ts");
  const s = shared();
  const told: HostingNotice[] = [];
  const notices = website(told);
  const liveAlerts = createMemoryHostingLiveAlertStore();
  const a = instance(s, { notices, liveAlerts });
  const b = instance(s, { notices, liveAlerts });
  const session = await liveScope(s, a);
  assert.equal((await call(b, "POST", "/api/functions/claim", { session, body: {} })).status, 200);
  later(s, 11 * MINUTE);
  s.fake.state.broken.add("1");
  const before = s.fake.state.pingInvokes.length;
  await Promise.all([a.checkHostedDeploys(), b.checkHostedDeploys()]);
  assert.equal(s.fake.state.pingInvokes.length - before, 4, "each instance pings what it served, twice");
  assert.equal(told.length, 1);
  assert.equal(told[0].kind, "broken_live");
  assert.equal((await history(a)).filter((r) => r.action === "live_check_failed").length, 1);
});

test("the live check's pings are ours: never counted as the studio's calls or hosted compute", async () => {
  const s = shared();
  const counted: unknown[] = [];
  const usage: UsageMeter = { record() {}, recordFunctionCall: (_project, c) => void counted.push(c) };
  const allowance: FunctionAllowance = { check: async () => ({ allowed: true, compute: COMPUTE }), month: async () => null };
  const app = instance(s, { usage, allowance });
  await liveScope(s, app);
  assert.equal(counted.length, 1, "the player's call is counted");
  later(s, 11 * MINUTE);
  const before = s.fake.state.pingInvokes.length;
  for (let minute = 0; minute < 10; minute++) {
    await app.checkHostedDeploys();
    later(s, MINUTE);
  }
  assert.equal(s.fake.state.pingInvokes.length - before, 10);
  assert.equal(counted.length, 1, "no ping is a call or compute of the studio's");
});

test("a scope turned off, a deleted or lapsed project, and paused functions are never pinged", async () => {
  for (const why of ["hosting_off", "deleted", "lapsed", "paused"] as const) {
    const s = shared();
    let verdict: FunctionAllowanceVerdict = { allowed: true, compute: COMPUTE };
    const app = instance(s, { allowance: { check: async () => verdict, month: async () => null } });
    const session = await liveScope(s, app);
    later(s, 11 * MINUTE);
    let before = s.fake.state.pingInvokes.length;
    await app.checkHostedDeploys();
    assert.equal(s.fake.state.pingInvokes.length - before, 1, `${why}: pinged while it serves`);
    if (why === "hosting_off") assert.equal((await call(app, "DELETE", "/api/admin/functions/hosting", { key: ADMIN })).status, 200);
    if (why === "deleted") verdict = { allowed: false, deleted: true };
    if (why === "lapsed") verdict = { allowed: false, lapsed: true };
    if (why === "paused") {
      // The operator's kill switch: Lambda refuses every invoke before the code runs.
      s.fake.state.lambda.set("1", new HostedRuntimeError("stopped", "no"));
      const refused = await call(app, "POST", "/api/functions/claim", { session, body: {} });
      assert.equal(refused.body.code, "functions_paused", refused.text);
    }
    before = s.fake.state.pingInvokes.length;
    for (let minute = 0; minute < 10; minute++) {
      later(s, MINUTE);
      await app.checkHostedDeploys();
    }
    assert.equal(s.fake.state.pingInvokes.length, before, `${why}: never pinged`);
  }
});

test("at most 20 scopes are pinged per round; the rest are pinged in the next rounds", async () => {
  const s = shared();
  const app = instance(s);
  for (let i = 0; i < 25; i++) await liveScope(s, app, { scope: `s${i}` });
  later(s, 11 * MINUTE);
  let before = s.fake.state.pingInvokes.length;
  await app.checkHostedDeploys();
  assert.equal(s.fake.state.pingInvokes.length - before, 20);
  before = s.fake.state.pingInvokes.length;
  later(s, 15_000);
  await app.checkHostedDeploys();
  assert.equal(s.fake.state.pingInvokes.length - before, 5);
});

test("a version the check after its deploy already reported broken is not reported again until it was seen healthy", async () => {
  const s = shared();
  const told: HostingNotice[] = [];
  const app = instance(s, { notices: website(told) });
  await liveScope(s, app);
  s.fake.state.broken.add("1");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  assert.deepEqual(told.map((n) => [n.kind, n.reason]), [["check_failed", "no_previous_version"]]);
  later(s, 10 * MINUTE);
  for (let minute = 0; minute < 3; minute++) {
    await app.checkHostedDeploys();
    later(s, MINUTE);
  }
  assert.equal(told.length, 1, "the owner already knows");
  s.fake.state.broken.delete("1");
  await app.checkHostedDeploys();
  s.fake.state.broken.add("1");
  later(s, MINUTE);
  await app.checkHostedDeploys();
  assert.deepEqual(told.map((n) => n.kind), ["check_failed", "broken_live"]);
});
