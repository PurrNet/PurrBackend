// npm run stress -- [--scenario all|checks|session|ramp] [--stores sqlite|production] [--valkey] ...
// Starts a backend of its own (or loads --target), runs the scenario and writes a report. See README, "Stress tests".
//
// One way out, whatever ends the run (done, an error, Ctrl+C): new work stops, what is in flight finishes, every
// world's accounts and configuration are cleaned up within a budget, the backend stops, and the report is written,
// marked partial when the run did not finish.

import { randomBytes, randomInt } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { parseArgs, parseEnv } from "node:util";
import {
  FUNCTION_CHECK,
  functionChecks,
  setUpEndpointFunctions,
  setUpHostedFunctions,
  startFunctionEndpoint,
  type FunctionEndpoint,
} from "./functions.ts";
import { Client } from "./http.ts";
import { runChecks, SHARED_NETWORK_PAUSE_MS } from "./invariants.ts";
import { Metrics } from "./metrics.ts";
import { checkBudget, checkKeys, judgeStep, parseOptions, requiredKeys, steadyStart, type Options } from "./options.ts";
import { redactArgv, summarizeServer, writeReport, type FunctionCallsReport, type PhaseReport, type RunReport, type StepReport } from "./report.ts";
import { runSession } from "./session.ts";
import { externalTarget, limiterSharedDuring, startBackend, STRESS_PORT, wallClock, type Target } from "./target.ts";
import { sleep, World } from "./world.ts";

const ROOT = resolve(import.meta.dirname, "../..");

const { values } = parseArgs({
  options: {
    scenario: { type: "string", default: "all" },
    stores: { type: "string", default: "sqlite" },
    valkey: { type: "boolean" },
    "valkey-url": { type: "string" },
    pool: { type: "string" },
    "object-cache-mb": { type: "string" },
    port: { type: "string", default: String(STRESS_PORT) },
    target: { type: "string" },
    "public-key": { type: "string" },
    "secret-key": { type: "string" },
    "admin-key": { type: "string" },
    "keys-file": { type: "string" },
    // No default: on against the backend the harness starts, off against a deployment unless asked (options.ts).
    functions: { type: "boolean" },
    "keep-players": { type: "boolean", default: false },
    players: { type: "string", default: "200" },
    duration: { type: "string", default: "60" },
    ramp: { type: "string", default: "10" },
    think: { type: "string", default: "2000" },
    servers: { type: "string", default: "4" },
    "file-bytes": { type: "string", default: "16384" },
    steps: { type: "string", default: "100,200,400,800,1600" },
    "step-duration": { type: "string", default: "30" },
    "max-p95": { type: "string", default: "250" },
    "max-failures": { type: "string", default: "0.01" },
    seed: { type: "string" },
    "allow-over-budget": { type: "boolean", default: false },
    "backend-cpu-prof": { type: "boolean" },
    "backend-cpu-quota": { type: "string" },
    "backend-cpu-period-ms": { type: "string" },
    "integration-env": { type: "string" },
    out: { type: "string" },
    help: { type: "boolean", default: false },
  },
  allowPositionals: false,
  // --no-functions
  allowNegative: true,
});

if (values.help) {
  console.log(`npm run stress -- [options]

  --scenario all|checks|session|ramp   all = checks, then session (default all)
  --stores sqlite|production           production = PostgreSQL + S3 from test/integration.env's containers
  --valkey                             shared rate limits in the integration Valkey (waits until it answers)
  --valkey-url redis://127.0.0.1:P     with --valkey: a Valkey of this run's own instead (loopback only), e.g. one to
                                       pause mid-run and see a step marked as answered from memory
  --pool N                             PostgreSQL connections (default 8)
  --object-cache-mb N                  the backend's object cache in front of S3 (default 64)
  --backend-cpu-prof                   write a V8 CPU profile of the backend into its run folder (cpu-profile/);
                                       tools/stress/profile-summary.ts lists where its time went
  --backend-cpu-quota P                Linux, cgroup v2: hold the backend to P percent of one core (6.25 = a Fly
                                       shared vCPU's share once its burst is spent). tools/stress/Dockerfile, --privileged
  --backend-cpu-period-ms M            the quota's period (default 100, the kernel's)
  --integration-env FILE               where the production stores and Valkey are, instead of test/integration.env
                                       (tools/stress/docker.env inside the harness's container network)
  --target URL --keys-file FILE        load a backend that is already running instead. URL is an origin
                                       (https://host[:port]; http only for loopback). FILE holds PUBLIC_KEY=,
                                       ADMIN_KEY= (every scenario) and SECRET_KEY= (checks, and game servers unless
                                       --servers 0). Its players must sign in at the backend (system-uuid), not the
                                       website. All players share this machine's address there, so the per-network
                                       limits apply: checks wait a minute between them and sign in fewer players, and
                                       a load over the limits is refused unless --allow-over-budget.
  --public-key K                       instead of PUBLIC_KEY; --secret-key/--admin-key only for a loopback target
  --keep-players                       against --target, keep the players and the scope's configuration
                                       (by default every account made is deleted through DELETE /api/player)
  --functions / --no-functions         cloud code: players call functions in the session, and the function checks
                                       run, each in a scope of the run's own whose functions, rules and hosting are
                                       removed afterwards. On by default against the backend the harness starts (its
                                       own endpoint on 127.0.0.1, and hosted code through PurrServices' dev host when
                                       .NET 8 and the dev host are there). OFF by default against --target: there it
                                       deploys hosted code with HOSTING_KEY (a standalone hosting key, akh_) from
                                       --keys-file, and every hosted call costs the deployment's Lambda time and the
                                       project's compute allowance (each call counts toward the month's function
                                       calls too), and the run takes up to 2 of the project's hosted scopes while it
                                       lasts. The grant checks need the harness's endpoint and do not run there.
  --players N --duration S --ramp S --think MS --servers N --file-bytes N    the session scenario
  --steps a,b,c --step-duration S --max-p95 MS --max-failures F             the ramp: stops at the first
                                       step that does not qualify (README, "Stress tests"); exits 1 if none does
  --seed N                             the model's random choices (default: random, written to the report)
  --out DIR                            reports (default .data-stress/reports)`);
  process.exit(0);
}

let options: Options;
try {
  options = parseOptions(values, () => randomInt(0, 0xffffffff));
} catch (error) {
  console.error(`npm run stress: ${(error as Error).message}`);
  process.exit(2);
}

// 8 random bytes: runs started in the same second from many machines (the plan for measuring production) must never
// share a scope, or one run's cleanup deletes another's configuration (2 bytes collided at ~0.3%).
const runId = `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}-${randomBytes(8).toString("hex")}`;
const runDir = join(ROOT, ".data-stress", runId);
const outDir = options.out ? resolve(options.out) : join(ROOT, ".data-stress", "reports");
const external = options.target !== null;

/** Aborted on the first Ctrl+C (or SIGTERM): no new work, what runs finishes, cleanup and the report still happen. */
const stop = new AbortController();
const onSignal = () => {
  if (stop.signal.aborted) {
    console.log("\nsecond interrupt: quitting now; the report and the cleanup are skipped");
    process.exit(130);
  }
  console.log("\ninterrupted: no new work; finishing what is in flight, cleaning up, writing a partial report (Ctrl+C again to quit now)");
  stop.abort();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

const report: RunReport = {
  schema: 2,
  startedAt: new Date().toISOString(),
  target: external ? `external ${new URL(options.target!).host}` : "",
  scenario: options.scenario,
  argv: redactArgv(process.argv.slice(2)),
  node: process.version,
  seed: options.seed,
  config: {},
  partial: false,
  error: null,
  checks: [],
  cleanups: [],
  steps: [],
  verdict: [],
};

let failed = false;
// Set inside `main`; read after it whatever happened (`as`: the compiler cannot see the assignment there).
let target = null as Target | null;
/** The harness's own function endpoint on 127.0.0.1, when the target can call it. */
let endpoint = null as FunctionEndpoint | null;

/**
 * Every world's cleanup, against a deployment (a backend the harness started is thrown away whole). `always`: the
 * function checks' worlds, cleaned up on a backend the harness started too, so the run shows their removal works.
 */
async function cleanUp(world: World, always = false): Promise<void> {
  if ((!external && !always) || options.keepPlayers) return;
  console.log(`cleanup of ${world.scope}: deleting ${world.deviceIds().length} test accounts, then the scope's configuration`);
  const result = await world.cleanUp();
  report.cleanups.push({ scope: world.scope, ...result });
  const bad = result.unresolved.length + result.configFailed.length;
  console.log(`cleanup: ${result.deleted}/${result.devices} accounts deleted${bad ? `; ${bad} NOT confirmed (in the report)` : ""}`);
  if (bad) {
    failed = true;
    report.verdict.push(`Cleanup of ${world.scope}: ${bad} accounts or configuration records not confirmed removed (listed in the report).`);
  }
}

const limiterShared = (t: Target, fromMs: number, toMs: number) => limiterSharedDuring(t.limiter, fromMs, toMs);

/** Whether this run already sent the target anything (preflight, checks, an earlier step, a cleanup). */
let networkUsed = false;

async function runLoadStep(name: string, scope: string, players: number, durationSeconds: number, firstIndex: number, maxP95: number | null, maxUnexpectedRate: number): Promise<StepReport> {
  const t = target!;
  // Every player shares this machine's address at a deployment: the budget checked for this step (checkBudget) is
  // a whole minute's, so the previous traffic's window must end first, or this step's 429s are someone else's
  // (the checks' cleanup once ran into the session's first minute).
  if (!t.clientIpHeader && networkUsed) {
    console.log(`  (waiting ${SHARED_NETWORK_PAUSE_MS / 1000} s for this network's rate limit windows to end)`);
    await sleep(SHARED_NETWORK_PAUSE_MS, stop.signal);
  }
  networkUsed = true;
  // The scope's functions first, on a client of their own and before the step's clock starts: a hosted deploy builds
  // for a while, and is not the load.
  const setupWorld = new World(new Client(t.url, new Metrics()), t, scope, runId);
  let registry: FunctionCallsReport["registry"] | null = null;
  if (options.functions && (t.functions.hosted || endpoint)) {
    try {
      if (t.functions.hosted) {
        console.log(`  deploying the harness's hosted functions in ${scope}`);
        await setUpHostedFunctions(setupWorld);
        registry = "hosted";
      } else {
        await setUpEndpointFunctions(setupWorld, endpoint!);
        registry = "endpoint";
      }
    } catch (error) {
      await cleanUp(setupWorld);
      setupWorld.client.close();
      throw error;
    }
    setupWorld.client.close();
  }
  const metrics = new Metrics();
  const client = new Client(t.url, metrics);
  const world = new World(client, t, scope, runId);
  // What setup wrote is the step's world's to remove.
  for (const path of setupWorld.configured) world.configured.add(path);
  // Players' function calls: measured apart from the data routes, from the same second 0.
  const functionMetrics = new Metrics(metrics.startedAt);
  const functionClient = new Client(t.url, functionMetrics);
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const fromWall = wallClock();
  const progress = setInterval(() => {
    const o = metrics.overall();
    console.log(`  [${name}] ${metrics.elapsedSeconds().toFixed(0)} s: ${o.count} answered, p95 ${o.p95.toFixed(0)} ms, unexpected ${o.unexpected}`);
  }, 10_000);
  try {
    await world.configure();
    const session = await runSession(world, {
      players,
      durationSeconds,
      rampSeconds: Math.min(options.ramp, durationSeconds / 2),
      thinkMs: options.think,
      servers: options.servers,
      fileBytes: options.fileBytes,
      firstIndex,
      seed: options.seed,
      signal: stop.signal,
      functions: registry ? functionClient : null,
    });
    clearInterval(progress);
    const toWall = wallClock();
    const sec = (at: number) => (at - metrics.startedAt) / 1000;
    const phase = (from: number, to: number): PhaseReport => metrics.window({ from, to });
    const launchEnd = steadyStart({ rampEndSec: sec(session.rampEndAt), launchesDoneSec: sec(session.launchesDoneAt) });
    const deadline = Math.floor(sec(session.deadlineAt));
    const end = Math.ceil(sec(session.endedAt));
    // Wall-clock bounds of a window of whole seconds, for the backend's samples (CPU, quota) over the same seconds.
    const wallAt = (s: number) => performance.timeOrigin + metrics.startedAt + s * 1000;
    const step: StepReport = {
      name,
      scope,
      players,
      attempted: session.attempted,
      signedIn: session.signedIn,
      launched: session.launched,
      plannedActions: session.plannedActions,
      actions: session.actions,
      coverage: session.plannedActions ? session.actions / session.plannedActions : 0,
      serverCalls: session.serverCalls,
      seconds: sec(session.endedAt),
      phases: {
        launch: phase(Math.floor(sec(session.startedAt)), Math.min(launchEnd, deadline)),
        steady: phase(launchEnd, deadline),
        drain: phase(deadline, end),
      },
      overall: metrics.overall(sec(session.endedAt)),
      labels: metrics.summary(sec(session.endedAt)),
      timeline: metrics.timeline(),
      server: summarizeServer(t.samples, fromWall, toWall),
      // The steady window's own CPU: per-answer cost is steady CPU over steady answers, never the whole step's CPU
      // (configuration, launch, drain) over steady answers.
      serverSteady: launchEnd < deadline ? summarizeServer(t.samples, wallAt(launchEnd), wallAt(deadline)) : null,
      serverLaunch: summarizeServer(t.samples, wallAt(Math.floor(sec(session.startedAt))), wallAt(Math.min(launchEnd, deadline))),
      backendThrottleSteady: launchEnd < deadline ? t.throttleShare(wallAt(launchEnd), wallAt(deadline)) : null,
      generator: { lagP99Ms: lag.percentile(99) / 1e6, lagMaxMs: lag.max / 1e6 },
      limiterShared: limiterShared(t, fromWall, toWall),
      functions: registry
        ? { registry, overall: functionMetrics.overall(sec(session.endedAt)), labels: functionMetrics.summary(sec(session.endedAt)) }
        : null,
      qualifies: false,
      reasons: [],
    };
    if (stop.signal.aborted) {
      step.reasons.push("interrupted");
    } else {
      const judged = judgeStep(step, options.servers, { maxP95, maxUnexpectedRate });
      step.qualifies = judged.qualifies;
      step.reasons = judged.reasons;
    }
    return step;
  } finally {
    clearInterval(progress);
    lag.disable();
    // Measured first: the cleanup's waits and deletions are not the load. Runs on an error and an interrupt too.
    await cleanUp(world);
    client.close();
    functionClient.close();
  }
}

/**
 * The cloud code checks, each kind in a scope of the run's own (`-fn`: the harness's endpoint; `-hosted`: hosted
 * code), removed afterwards whatever the target. What the target cannot run is named in the verdict, never passed.
 */
async function runFunctionChecks(t: Target): Promise<void> {
  const notRun: string[] = [];
  if (!t.functions.hosted) notRun.push(FUNCTION_CHECK.busy, FUNCTION_CHECK.rules);
  if (!endpoint) notRun.push(FUNCTION_CHECK.grant, FUNCTION_CHECK.versioned);
  const client = new Client(t.url, new Metrics());
  const id = runId.toLowerCase();
  const worlds = {
    endpoint: endpoint ? new World(client, t, `stress-${id}-fn`, runId) : null,
    hosted: t.functions.hosted ? new World(client, t, `stress-${id}-hosted`, runId) : null,
  };
  try {
    if (worlds.endpoint || worlds.hosted) {
      if (!t.clientIpHeader && networkUsed) {
        console.log(`  (waiting ${SHARED_NETWORK_PAUSE_MS / 1000} s for this network's rate limit windows to end)`);
        await sleep(SHARED_NETWORK_PAUSE_MS, stop.signal);
      }
      if (stop.signal.aborted) return;
      if (worlds.endpoint) await setUpEndpointFunctions(worlds.endpoint, endpoint!);
      if (worlds.hosted) {
        console.log(`  deploying the harness's hosted functions in ${worlds.hosted.scope}`);
        await setUpHostedFunctions(worlds.hosted);
      }
      report.checks.push(...(await runChecks((worlds.hosted ?? worlds.endpoint)!, stop.signal, functionChecks(worlds))));
    }
  } finally {
    for (const w of [worlds.endpoint, worlds.hosted]) if (w) await cleanUp(w, true);
    client.close();
    if (notRun.length) {
      const why = t.functions.notes.length ? ` (${t.functions.notes.join("; ")})` : "";
      report.verdict.push(`Cloud code checks NOT RUN on this target${why}: ${notRun.join("; ")}.`);
    }
  }
}

async function main(): Promise<void> {
  if (external) {
    const file = values["keys-file"] ? (parseEnv(readFileSync(values["keys-file"], "utf8")) as Record<string, string>) : {};
    const keys = {
      publicKey: values["public-key"] ?? file.PUBLIC_KEY ?? null,
      secretKey: values["secret-key"] ?? file.SECRET_KEY ?? null,
      adminKey: values["admin-key"] ?? file.ADMIN_KEY ?? null,
      // Only from the file: it deploys code to the deployment.
      hostingKey: options.functions ? (file.HOSTING_KEY ?? null) : null,
    };
    checkKeys(options, keys);
    const budget = checkBudget(options);
    if (budget) console.log(`note: ${budget}`);
    target = externalTarget(options.target!, { ...keys, publicKey: keys.publicKey! }, options.functions);
    if (options.functions) {
      console.log("note: --functions: hosted calls run on the deployment's hosting and count toward the project's compute allowance and function calls");
    }
    // Before anything is written: the target signs players in itself and takes each key as the kind it is.
    const probe = new World(new Client(target.url, new Metrics()), target, `stress-${runId.toLowerCase()}-preflight`, runId);
    try {
      networkUsed = true;
      await probe.preflight({ secret: requiredKeys(options).secret, hosting: options.functions });
    } finally {
      probe.client.close();
    }
  } else {
    console.log(`starting a backend on 127.0.0.1:${options.port} (${options.stores}${options.valkey ? " + valkey" : ""}), run ${runId}`);
    target = await startBackend({
      stores: options.stores,
      port: options.port,
      runDir,
      runId: runId.toLowerCase(),
      poolMax: options.pool,
      valkey: options.valkey,
      valkeyUrl: options.valkeyUrl,
      cpuProfile: options.backendCpuProf,
      objectCacheMb: options.objectCacheMb,
      cpuQuota: options.backendCpuQuota,
      cpuPeriodMs: options.backendCpuPeriodMs,
      integrationEnvFile: options.integrationEnv,
      functions: options.functions,
    });
  }
  report.target = target.description;
  report.config = target.config;
  console.log(`seed ${options.seed}`);
  if (options.functions) {
    if (target.functions.endpoint) endpoint = await startFunctionEndpoint(target);
    for (const note of target.functions.notes) console.log(`note: ${note}`);
  }

  if ((options.scenario === "all" || options.scenario === "checks") && !stop.signal.aborted) {
    console.log("correctness under concurrency:");
    const client = new Client(target.url, new Metrics());
    const world = new World(client, target, `stress-${runId.toLowerCase()}-checks`, runId);
    const fromWall = wallClock();
    try {
      await world.configure();
      networkUsed = true;
      report.checks = await runChecks(world, stop.signal);
    } finally {
      await cleanUp(world);
      client.close();
    }
    if (options.functions && !stop.signal.aborted) {
      console.log("cloud code under concurrency:");
      await runFunctionChecks(target);
    }
    const bad = report.checks.filter((c) => !c.pass);
    const shared = limiterShared(target, fromWall, wallClock());
    if (shared === false) {
      failed = true;
      report.verdict.push("Checks: the rate limits were answered from memory for part of the checks, not Valkey: the limit checks did not test Valkey.");
    }
    if (bad.length) {
      failed = true;
      report.verdict.push(`${bad.length} of ${report.checks.length} correctness checks FAILED: ${bad.map((c) => c.name).join("; ")}`);
    } else if (report.checks.length) {
      report.verdict.push(`All ${report.checks.length} correctness checks passed.`);
    }
  }

  if ((options.scenario === "all" || options.scenario === "session") && !stop.signal.aborted) {
    console.log(`session: ${options.players} players for ${options.duration} s`);
    const step = await runLoadStep(
      `Session: ${options.players} players, ${options.duration} s`,
      `stress-${runId.toLowerCase()}`,
      options.players,
      options.duration,
      0,
      null,
      0,
    );
    report.steps.push(step);
    if (step.qualifies) {
      report.verdict.push(
        `Session: every player signed in and launched, ${(step.coverage * 100).toFixed(0)}% of the planned actions, no unexpected answer; ` +
          `steady p95 ${step.phases.steady.p95.toFixed(0)} ms at ${step.phases.steady.perSecond.toFixed(0)} answers/s` +
          (step.functions
            ? `; ${step.functions.overall.count} function calls (${step.functions.registry}), p95 ${step.functions.overall.p95.toFixed(0)} ms.`
            : "."),
      );
    } else {
      failed = true;
      report.verdict.push(`Session FAILED: ${step.reasons.join("; ")}.`);
    }
  }

  if (options.scenario === "ramp") {
    let firstIndex = 0;
    let lastGood: StepReport | null = null;
    for (const [i, players] of options.steps.entries()) {
      if (stop.signal.aborted) break;
      console.log(`ramp: ${players} players for ${options.stepDuration} s`);
      // A scope per step: no step inherits another's accounts, boards or files.
      const step = await runLoadStep(
        `Ramp: ${players} players`,
        `stress-${runId.toLowerCase()}-s${i + 1}`,
        players,
        options.stepDuration,
        firstIndex,
        options.maxP95,
        options.maxFailures,
      );
      firstIndex += players;
      report.steps.push(step);
      const s = step.phases.steady;
      console.log(`  -> steady ${s.perSecond.toFixed(0)} answers/s, p95 ${s.p95.toFixed(0)} ms; ${step.qualifies ? "qualifies" : `does not qualify: ${step.reasons.join("; ")}`}`);
      if (!step.qualifies) {
        report.verdict.push(`Ramp stopped at ${players} players: ${step.reasons.join("; ")}.`);
        break;
      }
      lastGood = step;
    }
    if (lastGood) {
      const s = lastGood.phases.steady;
      report.verdict.push(
        `Capacity of this model: ${lastGood.players} concurrent players qualified (steady ${s.perSecond.toFixed(0)} answers/s, p95 ${s.p95.toFixed(0)} ms, ` +
          `coverage ${(lastGood.coverage * 100).toFixed(0)}%).`,
      );
    } else {
      failed = true;
      report.verdict.push("Capacity: no step qualified.");
    }
    if (report.steps.some((s) => s.generator.lagP99Ms > 50)) {
      report.verdict.push("The load generator was saturated in a step: run it on another machine to go further.");
    }
  }
}

try {
  mkdirSync(outDir, { recursive: true });
  await main();
} catch (error) {
  failed = true;
  report.error = (error as Error).message;
  console.error(`\nthe run stopped: ${report.error}`);
} finally {
  if (endpoint) await endpoint.close();
  if (target) await target.stop();
}
report.partial = stop.signal.aborted || report.error !== null;
if (stop.signal.aborted) failed = true;
const files = writeReport(report, join(outDir, `${runId}-${options.scenario}-${external ? "external" : options.stores}`));
console.log(`\n${report.verdict.join("\n")}\n\n${report.partial ? "partial " : ""}report: ${files.markdown}`);
if (target?.logFile) console.log(`backend log: ${target.logFile}`);
process.exit(failed ? 1 : 0);
