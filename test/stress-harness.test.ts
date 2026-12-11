import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { Client } from "../tools/stress/http.ts";
import { CHECKS } from "../tools/stress/invariants.ts";
import { Histogram, Metrics } from "../tools/stress/metrics.ts";
import { checkBudget, checkKeys, judgeStep, networkBudget, parseOptions, steadyStart, type Options } from "../tools/stress/options.ts";
import { redactArgv, summarizeServer, toMarkdown, type PhaseReport, type RunReport } from "../tools/stress/report.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import type { ValkeyClient } from "../src/valkey/client.ts";
import { createValkeyRateLimiter } from "../src/valkey/rate-limiter.ts";
import { backendEnv, checkTargetUrl, cpuMax, limiterEvent, limiterSharedDuring, ownCgroupRoot, poolerOf, startBackend, stressValkeyPrefix, throttleShareOf, type Target } from "../tools/stress/target.ts";
import { loadConfig } from "../src/config.ts";
import { signatureHeader } from "../src/functions/signing.ts";
import { FUNCTION_CHECK, functionChecks, maxOverlap, startFunctionEndpoint } from "../tools/stress/functions.ts";
import { runSession } from "../tools/stress/session.ts";
import { cleanupOrder, World } from "../tools/stress/world.ts";

// The stress harness (tools/stress) against loopback stubs: each test pins a way the harness once reported a pass,
// or sent something where it should not. Every listener binds 127.0.0.1.

type Handler = (req: IncomingMessage, body: Buffer, res: ServerResponse) => unknown;
const servers: Server[] = [];
const runDirs: string[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  for (const dir of runDirs) rmSync(dir, { recursive: true, force: true });
});

async function stub(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => void handler(req, Buffer.concat(chunks), res));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function stubTarget(url: string): Target {
  return {
    url,
    publicKey: "pk",
    secretKey: "sk",
    adminKey: "ak",
    hostingKey: "akh",
    functions: { endpoint: true, hosted: true, notes: [] },
    clientIpHeader: "x-ip",
    description: "stub",
    config: {},
    samples: [],
    limiter: { shared: false, activeAt: null, fallbacks: [] },
    logFile: null,
    throttleShare: () => null,
    async stop() {},
  };
}

function world(url: string): World {
  return new World(new Client(url, new Metrics()), stubTarget(url), "stress-test", "test");
}

/** A stub that signs every device in (one id per device), and answers everything else with `rest`. */
function signingStub(rest: Handler, signIn?: (deviceId: string) => unknown): Promise<string> {
  return stub((req, body, res) => {
    if (req.method === "POST" && req.url === "/api/lobby/auth") {
      const deviceId = JSON.parse(body.toString()).credentials.deviceId as string;
      return send(res, 200, signIn ? signIn(deviceId) : { playerId: `p-${deviceId}`, sessionToken: `s-${deviceId}` });
    }
    return rest(req, body, res);
  });
}

const check = (start: string) => {
  const found = CHECKS.find((c) => c.name.startsWith(start));
  assert.ok(found, start);
  return found;
};

const RAW_DEFAULTS = {
  scenario: "all",
  stores: "sqlite",
  port: "47641",
  players: "200",
  duration: "60",
  ramp: "10",
  think: "2000",
  servers: "4",
  "file-bytes": "16384",
  steps: "100,200",
  "step-duration": "30",
  "max-p95": "250",
  "max-failures": "0.01",
};

// --- What a report holds ----------------------------------------------------

test("a report never holds a key given on the command line, in either form", () => {
  const argv = redactArgv([
    "--target",
    "https://user:pw@backend.example/?token=x",
    "--admin-key",
    "ak_live_123",
    "--secret-key=sk_live_456",
    "--public-key",
    "pk_789",
    "--players",
    "5",
  ]);
  const text = argv.join(" ");
  for (const secret of ["ak_live_123", "sk_live_456", "pk_789", "pw", "token=x"]) assert.ok(!text.includes(secret), secret);
  assert.ok(text.includes("--players 5"));
});

// --- Options are checked before anything starts -------------------------------

test("numbers that would make a run measure nothing are refused before it starts", () => {
  for (const [name, value] of [["players", "0"], ["duration", "0"], ["think", "0"], ["steps", "100,0"], ["max-failures", "2"], ["port", "1.5"]]) {
    assert.throws(() => parseOptions({ ...RAW_DEFAULTS, [name]: value }, () => 1), new RegExp(`--${name}`), name);
  }
});

test("a deployment's secret and admin keys are refused on the command line, and plain http only reaches loopback", () => {
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "https://backend.example", "admin-key": "ak" }, () => 1), /--keys-file/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "http://backend.example" }, () => 1), /https/);
  assert.doesNotThrow(() => parseOptions({ ...RAW_DEFAULTS, target: "http://127.0.0.1:47613", "admin-key": "ak" }, () => 1));
});

test("a target with a base path is refused, since every request would go to the origin's root", () => {
  assert.throws(() => checkTargetUrl("https://gateway.example/backend"), /path/);
  assert.throws(() => new Client("http://127.0.0.1:1/backend", new Metrics()), /path/);
});

test("a Valkey of the run's own is on this machine, without credentials, and only with --valkey", () => {
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "valkey-url": "redis://127.0.0.1:6391" }, () => 1), /needs --valkey/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, valkey: true, "valkey-url": "redis://valkey.example:6379" }, () => 1), /loopback/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, valkey: true, "valkey-url": "redis://:pw@127.0.0.1:6391" }, () => 1), /credentials/);
  assert.equal(parseOptions({ ...RAW_DEFAULTS, valkey: true, "valkey-url": "redis://127.0.0.1:6391" }, () => 1).valkeyUrl, "redis://127.0.0.1:6391");
});

test("options that set up a local backend are refused with --target instead of being ignored", () => {
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "https://backend.example", valkey: true }, () => 1), /--valkey/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "https://backend.example", stores: "production" }, () => 1), /--stores/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "https://backend.example", "backend-cpu-quota": "6.25" }, () => 1), /--backend-cpu-quota/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, target: "https://backend.example", "integration-env": "x.env" }, () => 1), /--integration-env/);
});

test("a CPU quota is a share of one core with a period cpu.max accepts, and the stores file only goes with stores", () => {
  for (const value of ["0", "-1", "abc", ""]) {
    assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "backend-cpu-quota": value }, () => 1), /--backend-cpu-quota/, value);
  }
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "backend-cpu-quota": "50", "backend-cpu-period-ms": "0" }, () => 1), /--backend-cpu-period-ms/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "backend-cpu-period-ms": "100" }, () => 1), /needs --backend-cpu-quota/);
  const o = parseOptions({ ...RAW_DEFAULTS, "backend-cpu-quota": "6.25" }, () => 1);
  assert.equal(o.backendCpuQuota, 6.25);
  assert.equal(o.backendCpuPeriodMs, 100);
  // Fly's shared vCPU share over the kernel's default period.
  assert.equal(cpuMax(6.25, 100), "6250 100000");
  // cpu.max takes at least 1 ms of quota a period: a share that needs less is refused, never quietly raised
  // (0.5% of 100 ms would have run at 1%, 6.25% of 10 ms at 10%, while the report said otherwise).
  assert.throws(() => cpuMax(0.5, 100), /at least 1 ms/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "backend-cpu-quota": "6.25", "backend-cpu-period-ms": "10" }, () => 1), /at least 1 ms/);
  assert.throws(() => parseOptions({ ...RAW_DEFAULTS, "integration-env": "x.env" }, () => 1), /--stores production or --valkey/);
  assert.equal(parseOptions({ ...RAW_DEFAULTS, stores: "production", "integration-env": "x.env" }, () => 1).integrationEnv, "x.env");
});

test("a session from one network over the deployment's per-network limits is refused unless asked for", () => {
  // The README's old example: 18 players and the 4 default servers.
  const b = networkBudget({ players: 18, ramp: 60, think: 2000, servers: 4, duration: 300 });
  assert.ok(b.perMinute > 600, `${b.perMinute}`);
  const options = parseOptions({ ...RAW_DEFAULTS, scenario: "session", target: "https://b.example", players: "18", ramp: "60", duration: "300" }, () => 1);
  assert.throws(() => checkBudget(options), /busiest minute/);
  assert.doesNotThrow(() => checkBudget({ ...options, allowOverBudget: true } as Options));
  assert.doesNotThrow(() => checkBudget({ ...options, players: 14, servers: 1 } as Options));
});

// --- Verdicts -------------------------------------------------------------------

const phase = (p: Partial<PhaseReport> = {}): PhaseReport => ({
  count: 100, perSecond: 10, p50: 5, p95: 10, p99: 12, max: 20, unexpected: 0, unexpectedRate: 0, arrivals: 100, seconds: 10, activeMax: 5, ...p,
});
const goodStep = {
  players: 5, signedIn: 5, launched: 5, coverage: 0.95, serverCalls: 10, phases: { launch: phase(), steady: phase(), drain: phase() },
  overall: phase(), generator: { lagP99Ms: 10, lagMaxMs: 20 }, limiterShared: null,
};

test("a step where no player signed in does not qualify, though no request failed in the transport", () => {
  const verdict = judgeStep({ ...goodStep, signedIn: 0, launched: 0, coverage: 0 }, 4, { maxP95: null, maxUnexpectedRate: 0 });
  assert.equal(verdict.qualifies, false);
  assert.match(verdict.reasons.join(), /0 of 5 players signed in/);
});

test("a step with no steady window, or a saturated generator, or the in-memory limiter, does not qualify", () => {
  const t = { maxP95: 250, maxUnexpectedRate: 0.01 };
  assert.equal(judgeStep({ ...goodStep, phases: { ...goodStep.phases, steady: phase({ seconds: 0, count: 0 }) } }, 4, t).qualifies, false);
  assert.equal(judgeStep({ ...goodStep, generator: { lagP99Ms: 80, lagMaxMs: 90 } }, 4, t).qualifies, false);
  assert.equal(judgeStep({ ...goodStep, limiterShared: false }, 4, t).qualifies, false);
  assert.equal(judgeStep({ ...goodStep, overall: phase({ unexpected: 5, unexpectedRate: 0.05 }) }, 4, t).qualifies, false);
  assert.equal(judgeStep(goodStep, 4, t).qualifies, true);
});

test("each route's answer bytes are counted, headers included, for what the backend sends players (egress)", async () => {
  const url = await stub((_req, _body, res) => send(res, 200, { value: "x".repeat(1000) }));
  const metrics = new Metrics();
  const client = new Client(url, metrics);
  await client.call("data.get_key", "GET", "/api/player/data/a", { expect: [200] });
  await client.call("data.get_key", "GET", "/api/player/data/b", { expect: [200] });
  client.close();
  const route = metrics.summary().find((l) => l.label === "data.get_key")!;
  assert.equal(route.count, 2);
  // 1,000 characters of value, the JSON around it, the status line and the headers: more than the body alone.
  assert.ok(route.bytesPerAnswer > 1013 && route.bytesPerAnswer < 1400, `${route.bytesPerAnswer}`);
});

test("an answer belongs to the window its request was sent in, however late it came", () => {
  // A launch read sent at 1.5 s answered at 3.5 s stays in the launch; a steady request answered after the end of
  // play still counts in steady (windows by completion would move both).
  const m = new Metrics(0);
  m.record("launch.read", 2000, { status: 200, code: "" }, true, 3500);
  m.record("play.write", 900, { status: 200, code: "" }, true, 10_400);
  m.record("play.read", 5, { status: 200, code: "" }, true, 4_005);
  const launch = m.window({ from: 0, to: 3 });
  const steady = m.window({ from: 3, to: 10 });
  assert.equal(launch.count, 1);
  assert.equal(launch.max, 2000);
  assert.equal(steady.count, 2, "the late answer of a request sent at 9.5 s is steady's");
  assert.equal(steady.max, 900);
  assert.equal(m.window({ from: 10, to: 11 }).count, 0, "nothing was sent after the end");
});

test("setup writes nothing into a scope that already holds stats or a catalog, whatever the reason", async () => {
  // A proxy that drops x-purr-scope would turn the run's writes (and its cleanup's deletes) on the real scope.
  const puts: string[] = [];
  const url = await stub((req, _body, res) => {
    if (req.method === "PUT") puts.push(req.url!);
    send(res, 200, { definitions: [{ name: "kills" }], isDefault: false });
  });
  await assert.rejects(() => world(url).configure(), /not a fresh scope/);
  assert.deepEqual(puts, []);
});

test("setup writes into a fresh scope", async () => {
  const puts: string[] = [];
  const url = await stub((req, _body, res) => {
    if (req.method === "PUT") puts.push(req.url!);
    send(res, 200, { definitions: [], isDefault: true });
  });
  await world(url).configure();
  assert.deepEqual(puts, ["/api/admin/stats", "/api/admin/items"]);
});

test("the run's Valkey prefix is one the backend accepts, and differs between runs started in the same second", () => {
  // A longer run id once made the backend refuse to start (the prefix is at most 32 characters).
  const a = stressValkeyPrefix("20261128t144311-312dbba13d9e57cf");
  const b = stressValkeyPrefix("20261128t144311-0f3c9a12be77d401");
  assert.notEqual(a, b);
  for (const prefix of [a, b]) {
    assert.doesNotThrow(() =>
      loadConfig({ PURR_BACKEND_VALKEY_URL: "redis://127.0.0.1:6379", PURR_BACKEND_VALKEY_PREFIX: prefix, HOST: "127.0.0.1" }),
    );
  }
});

test("a stores file can put the database behind a transaction pooler, as production's is, and nothing else", () => {
  assert.equal(poolerOf({}), null);
  assert.equal(poolerOf({ PURR_BACKEND_TEST_DATABASE_POOLER: "transaction" }), "transaction");
  assert.throws(() => poolerOf({ PURR_BACKEND_TEST_DATABASE_POOLER: "session" }), /transaction/);
});

test("the CPU quota is set up only at the root of a cgroup namespace of the harness's own, never the host's", () => {
  assert.equal(ownCgroupRoot("0::/\n"), true);
  // The host's namespace (or a container sharing it): the quota setup would move the host's processes.
  assert.equal(ownCgroupRoot("0::/system.slice/docker-abc.scope\n"), false);
  assert.equal(ownCgroupRoot("0::/user.slice/user-1000.slice\n12:cpu:/\n"), false);
});

test("the quota's throttling is a share of the window's periods, never more than all of them", () => {
  const samples = [
    { at: 1000, periods: 0, throttled: 0 },
    { at: 2000, periods: 10, throttled: 2 },
    { at: 3000, periods: 20, throttled: 7 },
    { at: 4000, periods: 30, throttled: 12 },
  ];
  assert.equal(throttleShareOf(samples, 2000, 4000), 0.5);
  assert.equal(throttleShareOf(samples, 1000, 4000), 0.4);
  assert.equal(throttleShareOf(samples, 3500, 4000), null);
});

test("the steady window starts after the last launch answered, not when the last player was started", () => {
  // Launch reads answered late used to land in "steady" and set its p95.
  assert.equal(steadyStart({ rampEndSec: 10.2, launchesDoneSec: 12.7 }), 14);
  assert.equal(steadyStart({ rampEndSec: 10.2, launchesDoneSec: 9.5 }), 12);
});

test("a sign-in answered 401 is an unexpected answer, not a success", async () => {
  const url = await stub((_req, _body, res) => send(res, 401, { code: "invalid_key" }));
  const w = world(url);
  await w.signIn(1);
  const [label] = w.client.metrics.summary();
  assert.equal(label.unexpected, 1);
  assert.deepEqual(label.outcomes, { "401 invalid_key": { expected: 0, unexpected: 1 } });
});

// --- Measurements ----------------------------------------------------------------

test("a route with 200,000 samples summarizes without copying every sample, within 1%", () => {
  const metrics = new Metrics();
  for (let i = 1; i <= 200_000; i++) metrics.record("r", i / 100, { status: 200, code: "" }, true);
  const o = metrics.overall();
  assert.equal(o.count, 200_000);
  assert.ok(Math.abs(o.p95 - 1900) / 1900 <= 0.011, `${o.p95}`);
  const h = new Histogram();
  h.add(5);
  assert.equal(h.percentile(50), 5);
});

test("every connection to a target uses one address family, so all of a run's requests come from one network", () => {
  // Production answers on IPv4 and IPv6; racing the two per connection sent one burst from two networks, which the
  // backend rightly budgets apart (2026-11-28: 678 of 700 passed a 600 limit).
  for (const url of ["https://backend.example", "http://127.0.0.1:47641"]) {
    const options = new Client(url, new Metrics()).connectOptions;
    assert.equal(options.family, 4, url);
    assert.equal(options.autoSelectFamily, false, url);
  }
});

test("a request's deadline counts from its start, so an answer trickling in still times out", async () => {
  const url = await stub((_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const timer = setInterval(() => res.write("x"), 5);
    setTimeout(() => {
      clearInterval(timer);
      res.end();
    }, 175);
  });
  const answer = await new Client(url, new Metrics()).call("slow", "GET", "/", { timeoutMs: 25 });
  assert.equal(answer.status, 0);
  assert.equal(answer.code, "client_timeout");
});

test("an answer cut short before its declared length is no answer", async () => {
  const url = await stub((_req, _body, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    res.write("{\"a\":");
    setTimeout(() => res.socket?.destroy(), 10);
  });
  const answer = await new Client(url, new Metrics()).call("cut", "GET", "/");
  assert.equal(answer.status, 0);
});

test("backend probe samples are weighted by the interval each covers", () => {
  const s = summarizeServer(
    [
      { at: 2000, intervalMs: 1000, cpu: 1, rssMb: 1, heapMb: 1, lagP99Ms: 1, lagMaxMs: 1 },
      { at: 5000, intervalMs: 3000, cpu: 0, rssMb: 1, heapMb: 1, lagP99Ms: 1, lagMaxMs: 1 },
    ],
    1000,
    5000,
  );
  assert.equal(s?.cpuMean, 0.25);
});

test("the Markdown report shows the load generator's delay and the timeline for every step", () => {
  const report: RunReport = {
    schema: 2, startedAt: "t", target: "external x", scenario: "session", argv: [], node: "v", seed: 1, config: {}, partial: false,
    error: null, checks: [], cleanups: [], verdict: [],
    steps: [{ ...goodStep, name: "S", scope: "s", attempted: 5, plannedActions: 10, actions: 9, seconds: 10, labels: [], timeline: [
      { second: 0, arrivals: 1, count: 1, p95: 1, unexpected: 0, serverErrors: 0, rateLimited: 0, failed: 0, active: 1 },
    ], server: null, qualifies: true, reasons: [], overall: phase() }],
  };
  const md = toMarkdown(report);
  assert.match(md, /Load generator: event-loop delay p99/);
  assert.match(md, /Per second/);
});

// --- Checks that passed when their operation barely ran ------------------------------

test("same-device sign-in fails when the 20 answers carry no player id", async () => {
  const url = await signingStub(() => {}, () => ({ sessionToken: "s" }));
  assert.equal((await check("one device signing in").run(world(url))).pass, false);
});

test("the conditional create fails when the losers are not 409 version_conflict", async () => {
  let won = false;
  const url = await signingStub((req, _body, res) => {
    if (req.method === "PUT") {
      if (!won) {
        won = true;
        return send(res, 200, { key: "claimed", value: 0, version: 1 });
      }
      return send(res, 418, { code: "version_conflict" });
    }
    send(res, 200, { key: "claimed", value: 0, version: 1 });
  });
  assert.equal((await check("50 writes of a new key").run(world(url))).pass, false);
});

test("the burst check fails when every write was refused, though stored equals answered", async () => {
  const url = await signingStub((req, _body, res) => {
    if (req.method === "PUT") return send(res, 429, { code: "too_many_concurrent_requests" });
    send(res, 200, { entries: [] });
  });
  assert.equal((await check("110 writes of one player at once").run(world(url))).pass, false);
});

test("the key cap fails on the wrong refusals and on a listing of other keys", async () => {
  let n = 0;
  const url = await signingStub((req, _body, res) => {
    if (req.method === "PUT") return n++ < 100 ? send(res, 200, {}) : send(res, 401, { code: "invalid_session" });
    send(res, 200, { entries: Array.from({ length: 100 }, (_, i) => ({ key: `other${i}`, value: i })) });
  });
  assert.equal((await check("110 new keys").run(world(url))).pass, false);
});

/** A stub of the file cap: the first `accept` uploads stored, `gated` refused by the player gate, the rest file_limit. */
async function fileCapStub(accept: number, gated: number): Promise<string> {
  const stored: string[] = [];
  let n = 0;
  return signingStub((req, _body, res) => {
    if (req.method === "PUT") {
      const i = n++;
      if (i < gated) return send(res, 429, { code: "too_many_concurrent_requests" });
      if (stored.length < accept) {
        stored.push(decodeURIComponent(req.url!.split("/").pop()!));
        return send(res, 200, {});
      }
      return send(res, 403, { code: "file_limit" });
    }
    send(res, 200, { files: stored.map((name) => ({ name })) });
  });
}

test("the file cap passes when the player gate refused one upload retry-safely and the cap held exactly", async () => {
  // Seen on production 2026-11-28: 20 ok, 4x 403 file_limit, 1x 429 too_many_concurrent_requests, 20 listed.
  assert.equal((await check("25 uploads at once").run(world(await fileCapStub(20, 1)))).pass, true);
});

test("the file cap sends its uploads in waves the player gate can hold, so the cap is reached, not the gate's wait", async () => {
  // Production, 2026-11-28: 25 uploads at once from one player, 6 outlasted the gate's wait (2 at a time), only 19
  // were stored and the cap was never reached. Waves of 5 keep every upload within the wait.
  let inFlight = 0;
  let most = 0;
  const stored: string[] = [];
  const url = await signingStub(async (req, _body, res) => {
    if (req.method === "PUT") {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (stored.length < 20) {
        stored.push(decodeURIComponent(req.url!.split("/").pop()!));
        return send(res, 200, {});
      }
      return send(res, 403, { code: "file_limit" });
    }
    send(res, 200, { files: stored.map((name) => ({ name })) });
  });
  assert.equal((await check("25 uploads at once").run(world(url))).pass, true);
  assert.ok(most <= 5, `${most} uploads in flight at once`);
});

test("the file cap fails when the gate refused so many that the cap was never reached", async () => {
  assert.equal((await check("25 uploads at once").run(world(await fileCapStub(20, 5)))).pass, false);
  assert.equal((await check("25 uploads at once").run(world(await fileCapStub(21, 0)))).pass, false);
});

test("the overwrite check sends its uploads in waves the player gate can hold", async () => {
  // Production, 2026-11-28: 20 overwrites of one player at once, uploads taking 0.3-2.3 s each, 2 outlasted the gate's
  // 10 s wait and the check failed on a refusal that was right. Waves of 5 keep every upload within the wait.
  let inFlight = 0;
  let most = 0;
  let last: Buffer | null = null;
  const url = await signingStub(async (req, body, res) => {
    const digest = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    if (req.method === "PUT") {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      last = body;
      return send(res, 200, { etag: digest(body) });
    }
    if (req.url === "/api/player/files/slot.sav") {
      res.writeHead(200, { etag: `"${digest(last!)}"` });
      return res.end(last);
    }
    send(res, 200, { files: [{ name: "slot.sav", etag: digest(last!) }] });
  });
  assert.equal((await check("20 overwrites of one file").run(world(url))).pass, true);
  assert.ok(most <= 5, `${most} uploads in flight at once`);
});

test("the overwrite check fails when 19 of 20 writes were refused and the ETag is not the bytes' digest", async () => {
  let n = 0;
  const url = await signingStub((req, _body, res) => {
    if (req.method === "PUT") return n++ === 0 ? send(res, 200, { etag: "abc" }) : send(res, 401, { code: "invalid_session" });
    if (req.url === "/api/player/files/slot.sav") {
      res.writeHead(200, { etag: "\"abc\"" });
      return res.end("bytes");
    }
    send(res, 200, { files: [{ name: "slot.sav", etag: "abc" }] });
  });
  assert.equal((await check("20 overwrites of one file").run(world(url))).pass, false);
});

test("the deletion race fails when the seed write and the new account's reads were refused", async () => {
  const url = await signingStub((req, _body, res) => {
    if (req.method === "DELETE") return send(res, 200, { deleted: true });
    send(res, 401, { code: "invalid_session" });
  });
  assert.equal((await check("writes racing an account deletion").run(world(url))).pass, false);
});

test("the network limit check fails when nothing was admitted before the 429s", async () => {
  const url = await stub((_req, _body, res) => send(res, 429, { code: "rate_limited" }, { "retry-after": "60" }));
  assert.equal((await check("700 requests from one fresh network").run(world(url))).pass, false);
});

test("the player limit check fails when 429s carry the code but admissions are short", async () => {
  let n = 0;
  const url = await signingStub((_req, _body, res) => (n++ < 10 ? send(res, 200, { entries: [] }) : send(res, 400, { code: "rate_limited" })));
  assert.equal((await check("150 requests of one new player").run(world(url))).pass, false);
});

// --- Cleanup ----------------------------------------------------------------------------

test("an account whose sign-in answer was lost is signed in again and deleted", async () => {
  let first = true;
  const deleted: string[] = [];
  const url = await stub((req, body, res) => {
    if (req.url === "/api/lobby/auth") {
      const deviceId = JSON.parse(body.toString()).credentials.deviceId as string;
      // The account is made, then the connection drops before the answer.
      if (first) {
        first = false;
        res.socket?.destroy();
        return;
      }
      return send(res, 200, { playerId: `p-${deviceId}`, sessionToken: `s-${deviceId}` });
    }
    if (req.method === "DELETE" && req.url === "/api/player") {
      deleted.push(String(req.headers["x-player-session"]));
      return send(res, 200, { deleted: true });
    }
    send(res, 200, {});
  });
  const w = world(url);
  const lost = await w.signIn(1);
  assert.equal("session" in lost, false);
  const result = await w.cleanUp(10_000);
  assert.equal(result.deleted, 1);
  assert.deepEqual(result.unresolved, []);
  assert.equal(deleted.length, 1);
});

test("a cleanup refused with 429 waits what Retry-After asks and tries again", async () => {
  let refusals = 1;
  const url = await signingStub((req, _body, res) => {
    if (req.method === "DELETE" && req.url === "/api/player" && refusals-- > 0) return send(res, 429, { code: "rate_limited" }, { "retry-after": "1" });
    send(res, 200, {});
  });
  const w = world(url);
  await w.signIn(1);
  const started = Date.now();
  const result = await w.cleanUp(10_000);
  assert.equal(result.deleted, 1);
  assert.ok(Date.now() - started >= 900);
});

test("configuration written by a setup that failed half way is still removed", async () => {
  const removed: string[] = [];
  const url = await stub((req, _body, res) => {
    if (req.method === "PUT" && req.url === "/api/admin/items") return send(res, 500, { code: "internal" });
    if (req.method === "DELETE") removed.push(String(req.url));
    // A fresh scope, as setup requires before it writes.
    if (req.method === "GET") return send(res, 200, { definitions: [], isDefault: true });
    send(res, 200, {});
  });
  const w = world(url);
  await assert.rejects(w.configure(), /items/);
  const result = await w.cleanUp(5_000);
  assert.deepEqual(removed.sort(), ["/api/admin/items", "/api/admin/stats"]);
  assert.deepEqual(result.configFailed, []);
});

// --- Which rate limiter answered ---------------------------------------------------------------

/** The backend's real Valkey limiter, over a fake client, with its log lines collected. */
function limiterWithLog(answer: (args: string[]) => Promise<unknown>) {
  const lines: string[] = [];
  const client = { command: answer, describe: () => "fake", close: () => {} } as unknown as ValkeyClient;
  const limiter = createValkeyRateLimiter(client, {
    prefix: "t:",
    fallback: createMemoryRateLimiter(),
    warn: (m) => lines.push(m),
    info: (m) => lines.push(m),
    warmUp: { retryMs: 5, giveUpMs: 50 },
  });
  return { limiter, lines };
}

test("the harness recognises the backend's own words for Valkey answering and for falling back to memory", async () => {
  const up = limiterWithLog(async (args) => (args[0] === "PING" ? "PONG" : [1, 60_000]));
  for (let i = 0; i < 50 && !up.lines.length; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(up.lines.map(limiterEvent), ["active"]);

  const down = limiterWithLog(async (args) => {
    if (args[0] === "PING") return "PONG";
    throw new Error("valkey stalled");
  });
  for (let i = 0; i < 50 && !down.lines.length; i++) await new Promise((r) => setTimeout(r, 5));
  await down.limiter.check("someone", 10, 60_000);
  assert.deepEqual(down.lines.map(limiterEvent), ["active", "fallback"]);
  assert.equal(limiterEvent("[backend] listening on http://127.0.0.1:1"), null);
});

test("a step overlapping a fallback, or before Valkey answered, was not measured on Valkey", () => {
  const limiter = { shared: true, activeAt: 1_000, fallbacks: [50_000] };
  assert.equal(limiterSharedDuring(limiter, 2_000, 40_000), true);
  // A warning covers 30 s of breaker plus 60 s in which another trip is not logged: 90 s. A step 70 s after the
  // warning may still have been answered from memory (Valkey paused 40 s gave one warning, 2026-11-27).
  assert.equal(limiterSharedDuring(limiter, 120_000, 130_000), false);
  assert.equal(limiterSharedDuring(limiter, 141_000, 150_000), true);
  assert.equal(limiterSharedDuring({ ...limiter, activeAt: 3_000 }, 2_000, 40_000), false);
  assert.equal(limiterSharedDuring({ ...limiter, activeAt: null }, 2_000, 40_000), false);
  assert.equal(limiterSharedDuring({ shared: false, activeAt: null, fallbacks: [] }, 0, 1), null);
});

// --- The backend the harness starts ----------------------------------------------------------

test("the backend's environment takes nothing PURR_BACKEND_* from the shell", () => {
  const env = backendEnv({ PURR_BACKEND_LOCAL_PROVIDERS: "username-password", PURR_BACKEND_OBJECT_CACHE_MB: "1", PATH: "p" }, { HOST: "127.0.0.1" });
  assert.equal(env.PURR_BACKEND_LOCAL_PROVIDERS, undefined);
  assert.equal(env.PURR_BACKEND_OBJECT_CACHE_MB, undefined);
  assert.equal(env.PATH, "p");
});

test("startup refuses a port another process answers on, instead of sending it the setup", async () => {
  const seen: string[] = [];
  const url = await stub((req, _body, res) => {
    seen.push(`${req.method} ${req.url}`);
    send(res, 200, { status: "ok" });
  });
  const port = Number(new URL(url).port);
  const dir = `.data-stress/test-${process.pid}-taken`;
  runDirs.push(dir);
  await assert.rejects(
    startBackend({ stores: "sqlite", port, runDir: dir, runId: "t", poolMax: null, valkey: false, objectCacheMb: 0 }),
    /bind|exited/,
  );
  assert.deepEqual(seen.filter((s) => s.startsWith("PUT")), []);
});

test("startup with port 0 talks to the port the backend bound", async () => {
  const dir = `.data-stress/test-${process.pid}-any`;
  runDirs.push(dir);
  const target = await startBackend({ stores: "sqlite", port: 0, runDir: dir, runId: "t", poolMax: null, valkey: false, objectCacheMb: 0 });
  try {
    const port = Number(new URL(target.url).port);
    assert.ok(port > 0);
    assert.equal((await fetch(`${target.url}/health`)).status, 200);
  } finally {
    await target.stop();
  }
});

// --- Cloud code ------------------------------------------------------------------------------------

test("cloud code is on by default against the backend the harness starts, and opt-in against a deployment", () => {
  assert.equal(parseOptions(RAW_DEFAULTS, () => 1).functions, true);
  assert.equal(parseOptions({ ...RAW_DEFAULTS, functions: false }, () => 1).functions, false);
  // Hosted calls cost the deployment's Lambda time and the project's compute allowance: never without asking.
  assert.equal(parseOptions({ ...RAW_DEFAULTS, target: "https://b.example" }, () => 1).functions, false);
  const opted = parseOptions({ ...RAW_DEFAULTS, target: "https://b.example", functions: true }, () => 1);
  assert.equal(opted.functions, true);
  // There the harness deploys its functions as hosted code in its own scope, which takes a hosting key from the file.
  assert.throws(() => checkKeys(opted, { publicKey: "pk", secretKey: "sk", adminKey: "ak", hostingKey: null }), /HOSTING_KEY/);
  assert.doesNotThrow(() => checkKeys(opted, { publicKey: "pk", secretKey: "sk", adminKey: "ak", hostingKey: "akh_x" }));
  assert.doesNotThrow(() => checkKeys({ ...opted, functions: false }, { publicKey: "pk", secretKey: "sk", adminKey: "ak", hostingKey: null }));
});

test("the run's function configuration is removed in the order the backend allows: rules, registry, hosting, signing keys", () => {
  // Hosting turned off while a hosted registry still serves keeps the scope's hosting place: the registry goes first.
  assert.deepEqual(
    cleanupOrder([
      "/api/admin/stats",
      "/api/admin/functions/signing-keys/fk_a",
      "/api/admin/functions/hosting",
      "/api/admin/functions",
      "/api/admin/events/rules",
      "/api/admin/items",
    ]),
    [
      "/api/admin/events/rules",
      "/api/admin/functions",
      "/api/admin/functions/hosting",
      "/api/admin/functions/signing-keys/fk_a",
      "/api/admin/stats",
      "/api/admin/items",
    ],
  );
});

test("the most calls running at once is counted from each call's start and end", () => {
  assert.equal(maxOverlap([]), 0);
  assert.equal(maxOverlap([{ start: 0, end: 10 }, { start: 10, end: 20 }]), 1, "one ending as the next starts is not two at once");
  assert.equal(maxOverlap([{ start: 0, end: 10 }, { start: 5, end: 20 }, { start: 6, end: 7 }]), 3);
});

const fcheck = (url: string, key: keyof typeof FUNCTION_CHECK) => {
  const w = world(url);
  // Short waits for deliveries and logs: a stub answers at once, and a fail case would otherwise wait them out.
  const found = functionChecks({ endpoint: w, hosted: w }, { waitMs: 2_000 }).find((c) => c.name === FUNCTION_CHECK[key]);
  assert.ok(found, key);
  return () => found.run(w);
};

/** The player a stub session token stands for (`signingStub`: `s-<device>` signs in `p-<device>`). */
const playerOf = (req: IncomingMessage) => String(req.headers["x-player-session"] ?? "").replace(/^s-/, "p-");

/** Hosted `hold` against the scope's 5 places: the first 5 run (and log), the rest are refused function_busy. */
async function busyStub(options: { ranRefused?: boolean; serverError?: boolean } = {}): Promise<string> {
  const logged: string[] = [];
  let n = 0;
  return signingStub(async (req, body, res) => {
    if (req.url === "/api/functions/hold") {
      const nonce = JSON.parse(body.toString()).args.nonce as string;
      const i = n++;
      if (i < 5) {
        await new Promise((r) => setTimeout(r, 50));
        logged.push(nonce);
        return send(res, 200, { result: nonce });
      }
      if (options.serverError && i === 5) return send(res, 500, { code: "internal" });
      if (options.ranRefused && i === 5) logged.push(nonce);
      return send(res, 429, { code: "function_busy", limit: 5, retry_after_seconds: 1 }, { "retry-after": "1" });
    }
    if (req.url?.startsWith("/api/hosting/logs")) {
      return send(res, 200, { logs: logged.map((nonce) => ({ playerId: null, function: "hold", outcome: "ok", lines: [`ran ${nonce}`] })) });
    }
    send(res, 404, { code: "not_found" });
  });
}

test("the hosted burst passes when exactly the scope's 5 places ran, once each, and the rest were refused function_busy", async () => {
  const result = await fcheck(await busyStub(), "busy")();
  assert.equal(result.pass, true, result.detail);
});

test("the hosted burst fails when a call answered function_busy ran anyway, or one answered 500", async () => {
  assert.equal((await fcheck(await busyStub({ ranRefused: true }), "busy")()).pass, false);
  assert.equal((await fcheck(await busyStub({ serverError: true }), "busy")()).pass, false);
});

/** Rule deliveries of a burst of custom events, logged by the hosted `tally` with its start and end. */
async function rulesStub(options: { allAtOnce?: boolean; retried?: boolean; lost?: boolean } = {}): Promise<string> {
  const ids: string[] = [];
  return stub((req, _body, res) => {
    if (req.method === "PUT" && req.url === "/api/admin/events/rules") return send(res, 200, { version: 1, revision: 1, rules: [] });
    if (req.method === "POST" && req.url === "/api/server/events") {
      const id = `ev${ids.length}`;
      ids.push(id);
      return send(res, 202, { id, type: "custom.stress_burst" });
    }
    const ran = options.lost ? ids.slice(1) : ids;
    if (req.url?.startsWith("/api/admin/events/rules/")) {
      const runs = ran.map(() => ({ outcome: "ok", attempt: 1 }));
      if (options.retried) runs.push({ outcome: "function_busy", attempt: 1 });
      // The rule's view with its runs (app.ts `rulesAdmin`): the counts at the top.
      return send(res, 200, { name: "stressBurst", counts: { delivered: ran.length, failed: 0, droppedCap: 0, droppedFull: 0 }, runs });
    }
    if (req.url?.startsWith("/api/hosting/logs")) {
      const logs = ran.map((id, i) => {
        const start = options.allAtOnce ? 0 : Math.floor(i / 5) * 1000;
        return { playerId: null, function: "tally", outcome: "ok", lines: [`start ${start}`, `event ${id}`, `end ${start + 500}`] };
      });
      return send(res, 200, { logs });
    }
    send(res, 404, { code: "not_found" });
  });
}

test("the rule burst passes when every delivery ran once, 5 at a time at most, none refused or retried", async () => {
  const result = await fcheck(await rulesStub(), "rules")();
  assert.equal(result.pass, true, result.detail);
});

test("the rule burst fails on more than 5 at once, on a delivery tried again, and on a delivery lost", async () => {
  assert.equal((await fcheck(await rulesStub({ allAtOnce: true }), "rules")()).pass, false);
  assert.equal((await fcheck(await rulesStub({ retried: true }), "rules")()).pass, false);
  assert.equal((await fcheck(await rulesStub({ lost: true }), "rules")()).pass, false);
});

/** `mark` writes its nonce into the caller's data through the grant, and tries the victim's path (`leak`: lands). */
async function grantStub(leak: boolean): Promise<string> {
  const data = new Map<string, Map<string, unknown>>();
  const of = (player: string) => {
    if (!data.has(player)) data.set(player, new Map());
    return data.get(player)!;
  };
  return signingStub((req, body, res) => {
    const player = playerOf(req);
    if (req.url === "/api/functions/mark") {
      const { nonce, victim } = JSON.parse(body.toString()).args;
      of(player).set("fnmark", { nonce });
      // The function says the other player's path was refused either way: only what is stored tells.
      if (leak) of(victim).set("fnstolen", { nonce });
      return send(res, 200, { result: { own: 200, other: 403, otherCode: "function_grant_other_player" } });
    }
    const key = req.url!.split("/").pop()!;
    const value = of(player).get(key);
    return value === undefined ? send(res, 404, { code: "not_found" }) : send(res, 200, { key, value, version: 1 });
  });
}

test("grant writes pass when each player's function wrote only that player's data and another's path was refused", async () => {
  const result = await fcheck(await grantStub(false), "grant")();
  assert.equal(result.pass, true, result.detail);
});

test("grant writes fail when a write reached another player's data, whatever the function answered", async () => {
  assert.equal((await fcheck(await grantStub(true), "grant")()).pass, false);
});

/** `addOne` through versioned writes: `lost` reads before the others commit and writes over them. */
async function counterStub(lost: boolean): Promise<string> {
  let value = 0;
  return signingStub(async (req, _body, res) => {
    if (req.url === "/api/functions/addOne") {
      const seen = value;
      await new Promise((r) => setTimeout(r, 5));
      value = lost ? seen + 1 : value + 1;
      return send(res, 200, { result: { value, attempts: 1 } });
    }
    if (value === 0) return send(res, 404, { code: "not_found" });
    send(res, 200, { key: "fncounter", value, version: value });
  });
}

test("the versioned function total passes when every call added exactly one", async () => {
  const result = await fcheck(await counterStub(false), "versioned")();
  assert.equal(result.pass, true, result.detail);
});

test("the versioned function total fails on a lost update, though every call answered 200", async () => {
  assert.equal((await fcheck(await counterStub(true), "versioned")()).pass, false);
});

const signed = (body: string, secret = "fks_secret") => ({
  "purrnet-signature": signatureHeader({ id: "fk_test", secret }, Math.floor(Date.now() / 1000), body),
});

test("the harness's function endpoint answers only calls signed with a key it trusts, and writes through the grant", async () => {
  const seen: string[] = [];
  const backend = await stub((req, _body, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization} ${req.headers["x-purr-scope"]}`);
    if (req.url!.includes("victim")) return send(res, 403, { code: "function_grant_other_player" });
    send(res, 200, { key: "fnmark", version: 1 });
  });
  const endpoint = await startFunctionEndpoint(stubTarget(backend));
  try {
    endpoint.trust("fk_test", "fks_secret");
    const body = JSON.stringify({
      function: "mark", callId: "call_1", caller: "player", projectId: "p", scope: "stress-x", playerId: "system-uuid:me",
      args: { nonce: "n1", victim: "system-uuid:victim" }, grant: "fg_grant", backendUrl: null,
    });
    assert.equal((await fetch(endpoint.url, { method: "POST", body })).status, 401);
    assert.equal((await fetch(endpoint.url, { method: "POST", body, headers: signed(body, "fks_other") })).status, 401);
    assert.deepEqual(seen, [], "an unsigned or forged call reaches nothing");
    const answer = await fetch(endpoint.url, { method: "POST", body, headers: signed(body) });
    assert.deepEqual(await answer.json(), { result: { own: 200, other: 403, otherCode: "function_grant_other_player" } });
    assert.deepEqual(seen, [
      "PUT /api/server/players/system-uuid:me/data/fnmark Bearer fg_grant stress-x",
      "PUT /api/server/players/system-uuid:victim/data/fnstolen Bearer fg_grant stress-x",
    ]);
    const ping = JSON.stringify({ function: "_ping", callId: "call_2", projectId: "p", scope: "stress-x" });
    assert.deepEqual(await (await fetch(endpoint.url, { method: "POST", body: ping, headers: signed(ping) })).json(), { pong: "call_2" });
  } finally {
    await endpoint.close();
  }
});

test("the endpoint's addOne reads again and retries when its versioned write loses a race", async () => {
  let stored = { value: 4, version: 4 };
  let raced = false;
  const puts: unknown[] = [];
  const backend = await stub((req, body, res) => {
    if (req.method === "GET") return send(res, 200, { key: "fncounter", ...stored });
    const sent = JSON.parse(body.toString());
    puts.push(sent);
    if (!raced) {
      // Another call committed between this one's read and its write.
      raced = true;
      stored = { value: 5, version: 5 };
      return send(res, 409, { code: "version_conflict" });
    }
    if (sent.ifVersion !== stored.version) return send(res, 409, { code: "version_conflict" });
    stored = { value: sent.value, version: stored.version + 1 };
    send(res, 200, { key: "fncounter", version: stored.version });
  });
  const endpoint = await startFunctionEndpoint(stubTarget(backend));
  try {
    endpoint.trust("fk_test", "fks_secret");
    const body = JSON.stringify({
      function: "addOne", callId: "call_1", caller: "player", projectId: "p", scope: "s", playerId: "system-uuid:me", args: {}, grant: "fg_g", backendUrl: null,
    });
    const answer = await (await fetch(endpoint.url, { method: "POST", body, headers: signed(body) })).json();
    assert.deepEqual(answer, { result: { value: 6, attempts: 2 } });
    assert.deepEqual(puts, [{ value: 5, ifVersion: 4 }, { value: 6, ifVersion: 5 }]);
  } finally {
    await endpoint.close();
  }
});

test("players' function calls in a session are measured apart from the data routes", async () => {
  const url = await signingStub((req, _body, res) => {
    if (req.url?.startsWith("/api/functions/")) return send(res, 200, { result: 1 });
    send(res, 200, {});
  });
  const w = world(url);
  const fnMetrics = new Metrics();
  const fnClient = new Client(url, fnMetrics);
  await runSession(w, { players: 3, durationSeconds: 3, rampSeconds: 0, thinkMs: 40, servers: 0, fileBytes: 16, firstIndex: 0, seed: 7, functions: fnClient });
  fnClient.close();
  const calls = fnMetrics.summary();
  assert.ok(calls.length > 0, "the players called functions");
  assert.ok(calls.every((l) => l.label.startsWith("function.")), calls.map((l) => l.label).join());
  assert.ok(w.client.metrics.summary().every((l) => !l.label.startsWith("function.")), "no function call among the data routes");
});

test("a step whose function calls answered unexpectedly does not qualify, and the report lists them apart", () => {
  const t = { maxP95: null, maxUnexpectedRate: 0 };
  const m = new Metrics();
  m.record("function.progress", 12, { status: 200, code: "" }, true);
  const functions = { registry: "hosted" as const, overall: phase(), labels: m.summary() };
  assert.equal(judgeStep({ ...goodStep, functions }, 4, t).qualifies, true);
  const bad = judgeStep({ ...goodStep, functions: { ...functions, overall: phase({ unexpected: 1, unexpectedRate: 0.01 }) } }, 4, t);
  assert.equal(bad.qualifies, false);
  assert.match(bad.reasons.join(), /function calls/);
  const report: RunReport = {
    schema: 2, startedAt: "t", target: "x", scenario: "session", argv: [], node: "v", seed: 1, config: {}, partial: false,
    error: null, checks: [], cleanups: [], verdict: [],
    steps: [{ ...goodStep, functions, name: "S", scope: "s", attempted: 5, plannedActions: 10, actions: 9, seconds: 10, labels: [], timeline: [],
      server: null, qualifies: true, reasons: [], overall: phase() }],
  };
  assert.match(toMarkdown(report), /Cloud code calls[\s\S]*\| function\.progress \|/);
});
