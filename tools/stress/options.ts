// The harness's options, checked before anything starts or is sent, and the rules a step is judged by. Pure: no I/O,
// so test/stress-harness.test.ts pins each rule.

import type { StepReport } from "./report.ts";
import { checkTargetUrl, isLoopbackHost } from "./target.ts";

export type Scenario = "all" | "checks" | "session" | "ramp";

export interface Options {
  scenario: Scenario;
  stores: "sqlite" | "production";
  valkey: boolean;
  /** A Valkey of this run's own (loopback only) instead of the integration containers': a fallback can be forced on it. */
  valkeyUrl: string | null;
  pool: number | null;
  port: number;
  objectCacheMb: number;
  /** A V8 CPU profile of the backend the harness starts. */
  backendCpuProf: boolean;
  /**
   * Linux only (cgroup v2, the harness's Docker image run --privileged): the backend held to this percent of one core
   * per period, e.g. 6.25, what a Fly shared vCPU guarantees once its burst is spent. Null: no quota.
   */
  backendCpuQuota: number | null;
  backendCpuPeriodMs: number;
  /** Where the production stores and Valkey are (default test/integration.env): another file inside a container. */
  integrationEnv: string | null;
  target: string | null;
  /**
   * Cloud code: players call functions in the session, and the function checks run. On by default against the backend
   * the harness starts; against a deployment only with `--functions`, since hosted calls cost its Lambda time and the
   * project's compute allowance.
   */
  functions: boolean;
  keepPlayers: boolean;
  players: number;
  duration: number;
  ramp: number;
  think: number;
  servers: number;
  fileBytes: number;
  steps: number[];
  stepDuration: number;
  maxP95: number;
  maxFailures: number;
  seed: number;
  allowOverBudget: boolean;
  out: string | null;
}

/** What one network may send a deployment (src/app.ts `DEFAULT_LIMITS`). */
export const NETWORK_PER_MINUTE = 600;
export const SIGN_INS_PER_MINUTE = 30;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** A step must deliver this share of its planned actions to count: below it, the load was not what was asked. */
export const MIN_COVERAGE = 0.8;
/** The load generator's own event-loop delay p99 above which its numbers are a lower bound. */
export const MAX_GENERATOR_LAG_MS = 50;
/** The fewest whole seconds of everyone playing that make a steady window. */
export const MIN_STEADY_SECONDS = 5;
/** Launch reads after a sign-in (session.ts `launch`). */
const LAUNCH_READS = 6;

type Raw = Record<string, string | boolean | undefined>;

function int(raw: Raw, name: string, min: number, max: number): number {
  const text = String(raw[name] ?? "");
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`--${name} must be a whole number from ${min} to ${max}, not "${text}"`);
  }
  return n;
}

function num(raw: Raw, name: string, min: number, max: number, exclusiveMin = false): number {
  const text = String(raw[name] ?? "");
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n) || n < min || n > max || (exclusiveMin && n === min)) {
    throw new Error(`--${name} must be a number ${exclusiveMin ? "above" : "from"} ${min}${Number.isFinite(max) ? ` to ${max}` : ""}, not "${text}"`);
  }
  return n;
}

/** `--valkey-url`: only with `--valkey`, `redis://` on this machine, no credentials (they would land in the report). */
function checkValkeyUrl(raw: Raw): string | null {
  if (raw["valkey-url"] === undefined) return null;
  const text = String(raw["valkey-url"]);
  if (!raw.valkey) throw new Error("--valkey-url needs --valkey");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`--valkey-url ${text} is not a URL`);
  }
  if (url.protocol !== "redis:" || url.username || url.password || url.pathname.length > 1 || !isLoopbackHost(url.hostname)) {
    throw new Error("--valkey-url must be redis://<loopback address>:<port>, without credentials: a Valkey of this run's own");
  }
  return url.toString();
}

export function parseOptions(raw: Raw, randomSeed: () => number): Options {
  const scenario = String(raw.scenario) as Scenario;
  if (!["all", "checks", "session", "ramp"].includes(scenario)) throw new Error(`--scenario ${scenario} is not one of all, checks, session, ramp`);
  const stores = String(raw.stores);
  if (stores !== "sqlite" && stores !== "production") throw new Error(`--stores ${stores} is not sqlite or production`);
  const target = typeof raw.target === "string" ? raw.target : null;
  if (target) {
    // These pick what the harness starts: against a running backend they would be silently ignored.
    for (const name of ["valkey", "valkey-url", "pool", "object-cache-mb", "backend-cpu-prof", "backend-cpu-quota", "backend-cpu-period-ms", "integration-env"]) {
      if (raw[name] !== undefined && raw[name] !== false) throw new Error(`--${name} sets up a backend the harness starts: not with --target`);
    }
    if (stores !== "sqlite") throw new Error("--stores sets up a backend the harness starts: not with --target");
    const host = checkTargetUrl(target).hostname;
    if (!isLoopbackHost(host) && (raw["secret-key"] !== undefined || raw["admin-key"] !== undefined)) {
      throw new Error("a deployment's secret and admin keys go in --keys-file, never on the command line (the process list shows it)");
    }
  } else if (raw["keep-players"]) {
    throw new Error("--keep-players is for --target: a backend the harness starts is thrown away whole");
  }
  const steps = String(raw.steps)
    .split(",")
    .map((s) => s.trim());
  if (steps.length === 0 || steps.some((s) => !/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 100_000)) {
    throw new Error(`--steps must be whole numbers of players from 1 to 100000, comma separated, not "${raw.steps}"`);
  }
  const duration = num(raw, "duration", 0, 86_400, true);
  if (raw["backend-cpu-period-ms"] !== undefined && raw["backend-cpu-quota"] === undefined) {
    throw new Error("--backend-cpu-period-ms needs --backend-cpu-quota");
  }
  if (raw["backend-cpu-quota"] !== undefined) {
    const percent = Number(raw["backend-cpu-quota"]);
    const periodMs = raw["backend-cpu-period-ms"] !== undefined ? Number(raw["backend-cpu-period-ms"]) : 100;
    // cpu.max takes at least 1 ms of quota a period; less would run at 1 ms while the report said the share asked.
    // Only once both are valid numbers: an invalid one gets its own message below.
    if (Number.isFinite(percent) && Number.isFinite(periodMs) && percent > 0 && periodMs >= 1 && periodMs * percent < 100) {
      throw new Error(`--backend-cpu-quota ${percent} of a ${periodMs} ms period is under 1 ms: cpu.max needs at least 1 ms of quota a period`);
    }
  }
  if (raw["integration-env"] !== undefined && stores !== "production" && !raw.valkey) {
    throw new Error("--integration-env says where the production stores and Valkey are: only with --stores production or --valkey");
  }
  const options: Options = {
    scenario,
    stores,
    valkey: Boolean(raw.valkey),
    valkeyUrl: checkValkeyUrl(raw),
    pool: raw.pool !== undefined ? int(raw, "pool", 1, 1000) : null,
    port: int(raw, "port", 0, 65535),
    objectCacheMb: raw["object-cache-mb"] !== undefined ? int(raw, "object-cache-mb", 0, 65536) : 64,
    backendCpuProf: Boolean(raw["backend-cpu-prof"]),
    backendCpuQuota: raw["backend-cpu-quota"] !== undefined ? num(raw, "backend-cpu-quota", 0, 6400, true) : null,
    backendCpuPeriodMs: raw["backend-cpu-period-ms"] !== undefined ? num(raw, "backend-cpu-period-ms", 1, 1000) : 100,
    integrationEnv: typeof raw["integration-env"] === "string" ? raw["integration-env"] : null,
    target,
    functions: raw.functions === undefined ? target === null : Boolean(raw.functions),
    keepPlayers: Boolean(raw["keep-players"]),
    players: int(raw, "players", 1, 100_000),
    duration,
    ramp: num(raw, "ramp", 0, 86_400),
    think: num(raw, "think", 0, 3_600_000, true),
    servers: int(raw, "servers", 0, 1000),
    fileBytes: int(raw, "file-bytes", 1, MAX_FILE_BYTES),
    steps: steps.map(Number),
    stepDuration: num(raw, "step-duration", 0, 86_400, true),
    maxP95: num(raw, "max-p95", 0, 3_600_000, true),
    maxFailures: num(raw, "max-failures", 0, 1),
    seed: raw.seed !== undefined ? int(raw, "seed", 0, 0xffffffff) : randomSeed(),
    allowOverBudget: Boolean(raw["allow-over-budget"]),
    out: typeof raw.out === "string" ? raw.out : null,
  };
  return options;
}

/**
 * The first whole second of the steady window (seconds since the step's metrics began): after every player was started
 * and after the last launch answered, plus a second's margin. Launch reads answered late belong to the launch, not to
 * steady play (counted as steady, they set the steady p95 of the quota ramps).
 */
export function steadyStart(t: { rampEndSec: number; launchesDoneSec: number }): number {
  return Math.ceil(Math.max(t.rampEndSec, t.launchesDoneSec)) + 1;
}

/** Which keys a scenario needs, checked before the target is touched. */
export function requiredKeys(options: Options): { admin: boolean; secret: boolean } {
  const checks = options.scenario === "all" || options.scenario === "checks";
  const load = options.scenario !== "checks";
  return { admin: true, secret: checks || (load && options.servers > 0) };
}

export function checkKeys(
  options: Options,
  keys: { publicKey?: string | null; secretKey: string | null; adminKey: string | null; hostingKey?: string | null },
): void {
  const needs = requiredKeys(options);
  if (!keys.publicKey) throw new Error("--target needs the public key (PUBLIC_KEY in --keys-file)");
  if (options.target && options.functions && !keys.hostingKey) {
    throw new Error(
      "--functions against a deployment deploys the harness's functions as hosted code in its own scope: it needs HOSTING_KEY " +
        "(a standalone hosting key, akh_) in --keys-file",
    );
  }
  if (needs.admin && !keys.adminKey) throw new Error("every scenario writes the scope's stats and catalog first: it needs ADMIN_KEY");
  if (needs.secret && !keys.secretKey) {
    throw new Error(
      options.scenario === "all" || options.scenario === "checks"
        ? "the checks grant gold as a game server: they need SECRET_KEY"
        : "the game servers of the load model need SECRET_KEY; pass --servers 0 to run players only",
    );
  }
}

/** The most one network sends a deployment in the session's first and busiest minute, and its sign-ins. */
export function networkBudget(o: Pick<Options, "players" | "ramp" | "think" | "servers" | "duration">): { perMinute: number; signInsPerMinute: number } {
  const ramp = Math.min(o.ramp, o.duration / 2);
  const startingInAMinute = ramp <= 60 ? o.players : Math.ceil((o.players * 60) / ramp);
  const playing = (o.players * 60_000) / o.think;
  return {
    perMinute: Math.ceil(startingInAMinute * (1 + LAUNCH_READS) + playing + o.servers * 60),
    signInsPerMinute: startingInAMinute,
  };
}

/** Refuses a load from one network that the deployment's own limits would cut off, unless asked to go over. */
export function checkBudget(options: Options): string | null {
  if (!options.target || options.scenario === "checks") return null;
  const players = options.scenario === "ramp" ? Math.max(...options.steps) : options.players;
  const duration = options.scenario === "ramp" ? options.stepDuration : options.duration;
  const b = networkBudget({ ...options, players, duration });
  const over = b.perMinute > NETWORK_PER_MINUTE || b.signInsPerMinute > SIGN_INS_PER_MINUTE;
  const line =
    `from this one network the run sends up to ${b.perMinute} requests and ${b.signInsPerMinute} sign-ins in its busiest minute ` +
    `(limits: ${NETWORK_PER_MINUTE} and ${SIGN_INS_PER_MINUTE})`;
  if (over && !options.allowOverBudget) {
    throw new Error(`${line}: lower --players or --servers, raise --think or --ramp, or pass --allow-over-budget to measure the limits`);
  }
  return line;
}

export interface Thresholds {
  /** The steady phase's p95 must stay at or under this (null: not judged, the session). */
  maxP95: number | null;
  maxUnexpectedRate: number;
}

/**
 * Whether a step's numbers stand for the load it was asked for: everyone signed in and launched, the planned load
 * delivered, a steady window to measure, the generator not the bottleneck, the limiter the one it says, and the
 * thresholds kept. Each reason it does not is listed.
 */
export function judgeStep(
  step: Pick<StepReport, "players" | "signedIn" | "launched" | "coverage" | "phases" | "overall" | "generator" | "limiterShared" | "serverCalls"> &
    Partial<Pick<StepReport, "functions">>,
  servers: number,
  t: Thresholds,
): { qualifies: boolean; reasons: string[]; generatorBound: boolean } {
  const reasons: string[] = [];
  if (step.signedIn < step.players) reasons.push(`${step.signedIn} of ${step.players} players signed in`);
  if (step.launched < step.signedIn) reasons.push(`${step.launched} of ${step.signedIn} launches answered in full`);
  if (step.coverage < MIN_COVERAGE) reasons.push(`${(step.coverage * 100).toFixed(0)}% of the planned actions done (at least ${MIN_COVERAGE * 100}%)`);
  if (servers > 0 && step.serverCalls === 0) reasons.push("no game server call answered");
  const steady = step.phases.steady;
  if (steady.seconds < MIN_STEADY_SECONDS || steady.count === 0) {
    reasons.push(`no steady window (${steady.seconds} s with everyone playing; at least ${MIN_STEADY_SECONDS})`);
  }
  if (step.overall.count === 0 || step.overall.unexpectedRate > t.maxUnexpectedRate) {
    reasons.push(`${(step.overall.unexpectedRate * 100).toFixed(2)}% unexpected answers (limit ${(t.maxUnexpectedRate * 100).toFixed(2)}%)`);
  }
  // Function calls are measured apart (their latency is the function's, not the data routes'), but held to the same rule.
  const fn = step.functions?.overall;
  if (fn && (fn.count === 0 || fn.unexpectedRate > t.maxUnexpectedRate)) {
    reasons.push(
      fn.count === 0
        ? "no function calls answered"
        : `${(fn.unexpectedRate * 100).toFixed(2)}% unexpected answers to function calls (limit ${(t.maxUnexpectedRate * 100).toFixed(2)}%)`,
    );
  }
  if (t.maxP95 !== null && steady.p95 > t.maxP95) reasons.push(`steady p95 ${steady.p95.toFixed(0)} ms (limit ${t.maxP95})`);
  if (step.limiterShared === false) reasons.push("the rate limits were answered from memory, not Valkey");
  const generatorBound = step.generator.lagP99Ms > MAX_GENERATOR_LAG_MS;
  if (generatorBound) reasons.push(`the load generator was saturated (event-loop delay p99 ${step.generator.lagP99Ms.toFixed(0)} ms)`);
  return { qualifies: reasons.length === 0, reasons, generatorBound };
}
