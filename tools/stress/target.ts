// What the harness loads: a backend it starts itself (SQLite, or the production stores in the local containers of
// `npm run test:integration`), or one already running somewhere else.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { DEV_HOST_DLL } from "../../src/local/dev-hosting.ts";
import { createS3ObjectStorage } from "../../src/s3/storage.ts";

export interface ProbeSample {
  /** Wall-clock milliseconds (`performance.timeOrigin + performance.now()`) at the end of the interval. */
  at: number;
  intervalMs: number;
  cpu: number;
  rssMb: number;
  heapMb: number;
  lagP99Ms: number;
  lagMaxMs: number;
}

/** Which rate limiter answered: a run labelled "Valkey" must have measured Valkey. */
export interface LimiterState {
  shared: boolean;
  /** Wall-clock ms when the backend said Valkey answered; null before (requests are limited in memory then). */
  activeAt: number | null;
  /** Wall-clock ms of each "rate limits are per instance" warning: the in-memory limiter answers for 30 s after. */
  fallbacks: number[];
}

/** Which cloud code the run can exercise on its target (README, "Stress tests"). */
export interface FunctionsSupport {
  /**
   * A studio endpoint the harness serves itself on 127.0.0.1 (tools/stress/functions.ts): only a backend on this machine
   * started with `PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS` can call it.
   */
  endpoint: boolean;
  /** PurrNet-hosted functions: the dev hosting runtime here, or a deployment's hosting with a standalone hosting key. */
  hosted: boolean;
  /** Why something is not available, for the report. */
  notes: string[];
}

export interface Target {
  url: string;
  publicKey: string;
  secretKey: string | null;
  adminKey: string | null;
  /** A standalone hosting key (`akh_`): deploys and reads the logs of the harness's hosted functions. */
  hostingKey: string | null;
  functions: FunctionsSupport;
  /**
   * The header the backend reads the client's address from, when the harness started it with one. Each virtual
   * player then sends its own address, as real players come from their own networks; without it every player
   * shares the harness's address and the per-network limits (30 sign-ins, 600 requests a minute) cap the run.
   */
  clientIpHeader: string | null;
  description: string;
  /** What the backend was started with, without a key or a password: for the report. */
  config: Record<string, string>;
  samples: ProbeSample[];
  limiter: LimiterState;
  logFile: string | null;
  /**
   * The share of the CPU quota's periods in `[fromMs, toMs]` (wall clock) in which the backend was throttled (cgroup
   * `nr_throttled / nr_periods`); null without a quota. Not `throttled_usec`: that is summed over the CPUs the
   * backend's threads ran on, so it is not wall time (it once showed 30.6 s "held back" in a 30.5 s step).
   */
  throttleShare(fromMs: number, toMs: number): number | null;
  stop(): Promise<void>;
}

const CGROUP_ROOT = "/sys/fs/cgroup";

/**
 * cgroup v2 `cpu.max` for `percent` of one core per `periodMs`. The kernel takes at least 1 ms of quota a period: a share
 * that needs less is refused, never raised to 1 ms while the report says the share asked for.
 */
export function cpuMax(percent: number, periodMs: number): string {
  const period = Math.round(periodMs * 1000);
  const quota = Math.round((period * percent) / 100);
  if (quota < 1000) throw new Error(`${percent}% of ${periodMs} ms is under the at least 1 ms of quota cpu.max takes a period`);
  return `${quota} ${period}`;
}

/**
 * A Valkey key prefix of the run's own, so no run inherits another's windows: the run id's random part, which fits the
 * backend's 32 characters (`PURR_BACKEND_VALKEY_PREFIX`, src/config.ts) where the whole id does not.
 */
export function stressValkeyPrefix(runId: string): string {
  const random = runId.split("-").pop()!;
  return `purr-stress:${random}:`;
}

/**
 * `PURR_BACKEND_TEST_DATABASE_POOLER` of a stores file: "transaction" when the database URL is a transaction pooler
 * (production's Supabase pooler; tools/stress/docker.sh's PgBouncer), null when it is PostgreSQL itself.
 */
export function poolerOf(test: Record<string, string | undefined>): "transaction" | null {
  const value = test.PURR_BACKEND_TEST_DATABASE_POOLER;
  if (value === undefined || value === "") return null;
  if (value !== "transaction") throw new Error(`PURR_BACKEND_TEST_DATABASE_POOLER must be "transaction", not "${value}"`);
  return value;
}

/** Whether `/proc/self/cgroup` says this process is at the root of a cgroup v2 namespace of its own. */
export function ownCgroupRoot(procSelfCgroup: string): boolean {
  return procSelfCgroup.trim() === "0::/";
}

/**
 * A CFS quota on the backend alone (cgroup v2), as the relay's harness does: the harness's own processes move to a leaf
 * group (a group with processes cannot enable controllers for its children), the backend to a group with `cpu.max`.
 * Needs a writable cgroup v2 hierarchy: the harness's Docker image (tools/stress/Dockerfile) run --privileged.
 */
function prepareCpuQuota(percent: number, periodMs: number): string {
  if (process.platform !== "linux") throw new Error("--backend-cpu-quota needs Linux with cgroup v2 (tools/stress/Dockerfile, run --privileged)");
  // Only in a cgroup namespace of the harness's own (docker run --cgroupns=private): there the root seen is the
  // container's, and moving "every process at the root" moves only the container's. In the host's namespace it would
  // move the host's processes, so anything but "0::/" is refused.
  if (!ownCgroupRoot(readFileSync("/proc/self/cgroup", "utf8"))) {
    throw new Error("--backend-cpu-quota needs a cgroup namespace of its own (docker run --cgroupns=private): refusing to touch this cgroup tree");
  }
  try {
    const harness = join(CGROUP_ROOT, "purr-harness");
    const backend = join(CGROUP_ROOT, "purr-backend");
    mkdirSync(harness, { recursive: true });
    mkdirSync(backend, { recursive: true });
    for (const pid of readFileSync(join(CGROUP_ROOT, "cgroup.procs"), "utf8").split("\n").filter(Boolean)) {
      try {
        writeFileSync(join(harness, "cgroup.procs"), pid);
      } catch {
        // Kernel threads stay where they are.
      }
    }
    writeFileSync(join(CGROUP_ROOT, "cgroup.subtree_control"), "+cpu");
    writeFileSync(join(backend, "cpu.max"), cpuMax(percent, periodMs));
    return backend;
  } catch (error) {
    throw new Error(`--backend-cpu-quota could not set up a cgroup (${(error as Error).message}): run tools/stress/Dockerfile with --privileged on cgroup v2`);
  }
}

export interface ThrottleSample {
  /** Wall-clock ms. */
  at: number;
  periods: number;
  throttled: number;
}

function throttleSample(group: string): ThrottleSample | null {
  try {
    const stat = new Map(
      readFileSync(join(group, "cpu.stat"), "utf8")
        .split("\n")
        .map((l) => l.split(" "))
        .map(([k, v]) => [k, Number(v)] as const),
    );
    const periods = stat.get("nr_periods");
    const throttled = stat.get("nr_throttled");
    return periods === undefined || throttled === undefined ? null : { at: wallClock(), periods, throttled };
  } catch {
    return null;
  }
}

/** The share of periods throttled between the samples nearest inside `[fromMs, toMs]`; null with fewer than two. */
export function throttleShareOf(samples: ThrottleSample[], fromMs: number, toMs: number): number | null {
  const inside = samples.filter((s) => s.at >= fromMs && s.at <= toMs);
  if (inside.length < 2) return null;
  const first = inside[0];
  const last = inside[inside.length - 1];
  const periods = last.periods - first.periods;
  return periods > 0 ? (last.throttled - first.throttled) / periods : null;
}

export type Stores = "sqlite" | "production";

const ROOT = resolve(import.meta.dirname, "../..");
/** This harness's own port, apart from the backend's 47613 and the demo's 47615/47616. */
export const STRESS_PORT = 47641;
const CLIENT_IP_HEADER = "x-stress-client-ip";
const PROJECT_ID = "00000000-0000-4000-8000-0000000057e5";
// Local identity on this machine only: the keys need not be long, and are not secrets.
const PUBLIC_KEY = "pk_pub_stress";
const SECRET_KEY = "sk_stress";
const ADMIN_KEY = "ak_stress";
const HOSTING_KEY = "akh_stress";
const START_TIMEOUT_MS = 60_000;
/**
 * How long after a "rate limits are per instance" warning the limiter may be answering from memory: its breaker
 * (`BREAKER_MS`, 30 s, src/valkey/rate-limiter.ts), and any further trip within `WARN_EVERY_MS` (60 s) is not logged
 * again, so a warning vouches for nothing until both have passed. Seen 2026-11-27: Valkey paused 40 s, one warning.
 */
export const VALKEY_FALLBACK_WINDOW_MS = 30_000 + 60_000;
const PROBE_PREFIX = "[stress-probe] ";

export interface StartOptions {
  stores: Stores;
  port: number;
  runDir: string;
  runId: string;
  poolMax: number | null;
  valkey: boolean;
  /** Overrides the integration containers' Valkey (a loopback one of the run's own). */
  valkeyUrl?: string | null;
  /** Memory for objects in front of S3, recorded in the report (the backend's default is 64). */
  objectCacheMb: number;
  /** Write a V8 CPU profile of the backend (`--cpu-prof`) into the run folder. */
  cpuProfile?: boolean;
  /** Hold the backend to this percent of one core (Linux, cgroup v2). */
  cpuQuota?: number | null;
  cpuPeriodMs?: number;
  /** The stores' addresses instead of test/integration.env. */
  integrationEnvFile?: string | null;
  /** Cloud code: the sealing and egress keys, local function endpoints and, with .NET 8 and its dev host, dev hosting. */
  functions?: boolean;
}

/**
 * Whether PurrServices' dev host can run hosted functions here (`src/local/dev-hosting.ts`, what `npm run demo` uses):
 * the .NET 8 SDK on the path and the dev host built in the PurrServices checkout next to this one.
 */
export function devHostingNote(): string | null {
  if (!existsSync(DEV_HOST_DLL)) return `hosted functions need PurrServices' dev host built (${DEV_HOST_DLL})`;
  if (spawnSync("dotnet", ["--version"], { encoding: "utf8" }).status !== 0) return "hosted functions need the .NET 8 SDK (dotnet) on the path";
  return null;
}

export function wallClock(): number {
  return performance.timeOrigin + performance.now();
}

/** The environment of the backend the harness starts: nothing `PURR_BACKEND_*` comes from the shell. */
export function backendEnv(base: NodeJS.ProcessEnv, own: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && !name.startsWith("PURR_BACKEND_") && name !== "PORT" && name !== "HOST") env[name] = value;
  }
  return { ...env, ...own };
}

export async function startBackend(options: StartOptions): Promise<Target> {
  mkdirSync(options.runDir, { recursive: true });
  const nonce = randomBytes(12).toString("hex");
  const own: Record<string, string> = {
    PORT: String(options.port),
    HOST: "127.0.0.1",
    PURR_BACKEND_DATA_DIR: join(options.runDir, "data"),
    PURR_BACKEND_IDENTITY: "local",
    PURR_BACKEND_LOCAL_PROJECTS: `${PUBLIC_KEY}=${PROJECT_ID},${SECRET_KEY}=${PROJECT_ID},${ADMIN_KEY}=${PROJECT_ID}`,
    // The one sign-in the load model uses, whatever the shell says.
    PURR_BACKEND_LOCAL_PROVIDERS: "system-uuid",
    PURR_BACKEND_CLIENT_IP_HEADER: CLIENT_IP_HEADER,
    PURR_BACKEND_OBJECT_CACHE_MB: String(options.objectCacheMb),
    STRESS_PROBE_NONCE: nonce,
  };
  const config: Record<string, string> = {
    identity: "local (system-uuid)",
    clientIpHeader: CLIENT_IP_HEADER,
    objectCacheMb: String(options.objectCacheMb),
  };

  // Cloud code: keys of this run's own (this machine only, thrown away with the run), the harness's own endpoint on
  // 127.0.0.1, and the dev hosting runtime `npm run demo` uses when it can run here. A standalone hosting key deploys.
  const functions: FunctionsSupport = { endpoint: false, hosted: false, notes: [] };
  if (options.functions) {
    own.PURR_BACKEND_SEALING_KEY = randomBytes(32).toString("hex");
    own.PURR_BACKEND_EGRESS_KEY = randomBytes(32).toString("hex");
    own.PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS = "on";
    own.PURR_BACKEND_LOCAL_PROJECTS += `,${HOSTING_KEY}=${PROJECT_ID}`;
    functions.endpoint = true;
    const note = devHostingNote();
    if (note) functions.notes.push(note);
    else {
      own.PURR_BACKEND_DEV_HOSTING = "on";
      functions.hosted = true;
    }
    config.functions = `harness endpoint on 127.0.0.1${functions.hosted ? " + dev hosting (PurrServices dev host)" : `; no hosting: ${note}`}`;
  }

  let description = "SQLite + folder storage";
  config.stores = "sqlite";
  if (options.stores === "production") {
    const test = integrationEnv(options.integrationEnvFile);
    own.PURR_BACKEND_DATABASE_URL = test.PURR_BACKEND_TEST_DATABASE_URL;
    own.PURR_BACKEND_DATABASE_TLS = "off";
    // A schema of its own: the stress rows never mix with the integration tests' or the website's.
    own.PURR_BACKEND_DATABASE_SCHEMA = "purr_stress";
    own.PURR_BACKEND_DATABASE_POOL_MAX = String(options.poolMax ?? 8);
    const pooler = poolerOf(test);
    if (pooler) {
      own.PURR_BACKEND_DATABASE_POOLER = pooler;
      config.databasePooler = pooler;
    }
    const s3 = {
      endpoint: test.PURR_BACKEND_TEST_S3_ENDPOINT,
      region: test.PURR_BACKEND_TEST_S3_REGION,
      bucket: "purr-stress",
      accessKeyId: test.PURR_BACKEND_TEST_S3_ACCESS_KEY_ID,
      secretAccessKey: test.PURR_BACKEND_TEST_S3_SECRET_ACCESS_KEY,
    };
    await createS3ObjectStorage(s3).ensureBucket();
    own.PURR_BACKEND_S3_ENDPOINT = s3.endpoint;
    own.PURR_BACKEND_S3_REGION = s3.region;
    own.PURR_BACKEND_S3_BUCKET = s3.bucket;
    own.PURR_BACKEND_S3_ACCESS_KEY_ID = s3.accessKeyId;
    own.PURR_BACKEND_S3_SECRET_ACCESS_KEY = s3.secretAccessKey;
    description = `PostgreSQL (schema purr_stress, pool ${options.poolMax ?? 8}) + S3 (cloudserver)`;
    Object.assign(config, { stores: "postgres + s3", schema: "purr_stress", pool: String(options.poolMax ?? 8), bucket: s3.bucket });
  }
  if (options.valkey) {
    own.PURR_BACKEND_VALKEY_URL = options.valkeyUrl ?? integrationEnv(options.integrationEnvFile).PURR_BACKEND_TEST_VALKEY_URL;    // A prefix per run: one run's counters never carry into the next one's windows.
    own.PURR_BACKEND_VALKEY_PREFIX = stressValkeyPrefix(options.runId);
    description += " + Valkey rate limits";
    config.limiter = `valkey (prefix ${own.PURR_BACKEND_VALKEY_PREFIX})`;
  } else {
    config.limiter = "memory";
  }

  const logFile = join(options.runDir, "backend.log");
  const log = createWriteStream(logFile);
  // --backend-cpu-prof: the probe runs V8's profiler in the backend and writes it when asked over IPC (stop(), below):
  // V8's own --cpu-prof writes only on a clean exit, and on Windows a child is stopped by killing it.
  const profileFile = options.cpuProfile ? join(options.runDir, "backend.cpuprofile") : null;
  if (profileFile) {
    own.STRESS_CPU_PROFILE = profileFile;
    config.cpuProfile = profileFile;
  }
  const cgroup = options.cpuQuota ? prepareCpuQuota(options.cpuQuota, options.cpuPeriodMs ?? 100) : null;
  if (cgroup) {
    config.cpuQuota = `${options.cpuQuota}% of one core per ${options.cpuPeriodMs ?? 100} ms (cgroup v2 cpu.max ${cpuMax(options.cpuQuota!, options.cpuPeriodMs ?? 100)})`;
    description += `, CPU held to ${options.cpuQuota}% of one core`;
  }
  const nodeArgs = ["--import", "./tools/stress/server-probe.ts", "src/main.ts"];
  // With a quota the backend joins its group before Node starts, so nothing it runs escapes the quota.
  const command = cgroup ? "/bin/sh" : process.execPath;
  const args = cgroup
    ? ["-c", 'printf "%s\\n" "$$" > "$1" || exit 1; shift; exec "$@"', "purr-backend", join(cgroup, "cgroup.procs"), process.execPath, ...nodeArgs]
    : nodeArgs;
  const child = spawn(command, args, {
    cwd: ROOT,
    env: backendEnv(process.env, own),
    // An IPC channel only when profiling: the probe is asked for the profile through it before the stop.
    stdio: profileFile ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  const samples: ProbeSample[] = [];
  // The quota's periods and throttled periods, once a second, so a step's share is taken over its own window.
  const throttles: ThrottleSample[] = [];
  const throttleTimer = cgroup
    ? setInterval(() => {
        const s = throttleSample(cgroup);
        if (s) throttles.push(s);
      }, 1000)
    : null;
  throttleTimer?.unref();
  const limiter: LimiterState = { shared: options.valkey, activeAt: options.valkey ? null : wallClock(), fallbacks: [] };
  const startup = startupWatch(child, nonce);

  const onLine = (line: string) => {
    if (line.startsWith(PROBE_PREFIX)) {
      let event: any;
      try {
        event = JSON.parse(line.slice(PROBE_PREFIX.length));
      } catch {
        return;
      }
      if (event.event === "sample") samples.push(event as ProbeSample);
      else startup.probe(event);
      return;
    }
    log.write(`${line}\n`);
    const event = limiterEvent(line);
    if (event === "active") limiter.activeAt ??= wallClock();
    if (event === "fallback") limiter.fallbacks.push(wallClock());
    if (event === "gave-up") startup.fail("the backend gave up on Valkey: its limits are per process");
  };
  lines(child.stdout!, onLine);
  lines(child.stderr!, onLine);
  // The backend never outlives the harness, whatever ends it.
  const kill = () => child.kill();
  process.once("exit", kill);

  try {
    const port = await startup.listening(options.port);
    const url = `http://127.0.0.1:${port}`;
    await waitHealthy(url, startup);
    if (options.valkey) await startup.until(() => limiter.activeAt !== null, "Valkey to answer the backend's rate limiter");
    startup.done();
    return {
      url,
      publicKey: PUBLIC_KEY,
      secretKey: SECRET_KEY,
      adminKey: ADMIN_KEY,
      hostingKey: functions.hosted ? HOSTING_KEY : null,
      functions,
      clientIpHeader: CLIENT_IP_HEADER,
      description,
      config: { ...config, port: String(port) },
      samples,
      limiter,
      logFile,
      throttleShare(fromMs, toMs) {
        return cgroup ? throttleShareOf(throttles, fromMs, toMs) : null;
      },
      async stop() {
        if (throttleTimer) clearInterval(throttleTimer);
        process.off("exit", kill);
        if (profileFile && child.connected) await writeProfile(child);
        await stopChild(child);
        log.end();
      },
    };
  } catch (error) {
    startup.done();
    if (throttleTimer) clearInterval(throttleTimer);
    process.off("exit", kill);
    await stopChild(child);
    log.end();
    throw new Error(`${(error as Error).message}; see ${logFile}`);
  }
}

/** What a backend log line says about its rate limiter, in the backend's own words (src/valkey/rate-limiter.ts). */
export function limiterEvent(line: string): "active" | "fallback" | "gave-up" | null {
  if (line.includes("[backend] valkey reachable after")) return "active";
  if (line.includes("[backend] rate limits are per instance")) return "fallback";
  if (line.includes("[backend] valkey unreachable")) return "gave-up";
  return null;
}

/**
 * Whether the Valkey limiter answered the whole of `[fromMs, toMs]` (wall clock): it was active before the window
 * and no fallback window (`VALKEY_FALLBACK_WINDOW_MS` from each warning) overlapped it. Null when the limiter is not shared or not ours
 * to see (memory, or a deployment).
 */
export function limiterSharedDuring(limiter: LimiterState, fromMs: number, toMs: number): boolean | null {
  if (!limiter.shared) return null;
  if (limiter.activeAt === null || limiter.activeAt > fromMs) return false;
  return !limiter.fallbacks.some((at) => at <= toMs && at + VALKEY_FALLBACK_WINDOW_MS >= fromMs);
}

/** A target URL the harness may send keys to: an origin, and https unless it is this machine. */
export function checkTargetUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--target ${raw} is not a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`--target must be http(s), not ${url.protocol}`);
  if (url.username || url.password) throw new Error("--target must not carry credentials");
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error(`--target must be an origin like https://host[:port]: every route is at the root, so a path (${url.pathname}) would be dropped`);
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error("--target over plain http sends the project's keys in the clear: use https, or a loopback address");
  }
  return url;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost") return true;
  if (isIP(host) === 4) return host.startsWith("127.");
  return host === "::1";
}

export function externalTarget(
  url: string,
  keys: { publicKey: string; secretKey: string | null; adminKey: string | null; hostingKey: string | null },
  functions = false,
): Target {
  const origin = checkTargetUrl(url);
  const notes = functions
    ? ["the grant and versioned-write checks need the harness's own function endpoint, which a deployment cannot reach (it serves 127.0.0.1 only)"]
    : [];
  return {
    url: origin.origin,
    ...keys,
    // A deployment calls no endpoint on this machine: only hosted code, deployed with the hosting key.
    functions: { endpoint: false, hosted: functions && keys.hostingKey !== null, notes },
    clientIpHeader: null,
    description: `external ${origin.host}`,
    config: { target: origin.origin },
    samples: [],
    // Not ours to see: the report says so instead of claiming either.
    limiter: { shared: false, activeAt: null, fallbacks: [] },
    logFile: null,
    throttleShare: () => null,
    async stop() {},
  };
}

function integrationEnv(override?: string | null): Record<string, string> {
  const file = override ? resolve(override) : join(ROOT, "test", "integration.env");
  if (!existsSync(file)) throw new Error(`${override ?? "test/integration.env"} is missing: the production stores need its containers`);
  return parseEnv(readFileSync(file, "utf8")) as Record<string, string>;
}

function lines(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buffered = "";
  stream.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let newline: number;
    while ((newline = buffered.indexOf("\n")) >= 0) {
      onLine(buffered.slice(0, newline).replace(/\r$/, ""));
      buffered = buffered.slice(newline + 1);
    }
  });
}

interface StartupWatch {
  /** A probe event from the child's stdout. */
  probe(event: { event: string; nonce?: string; address?: { port?: number }; code?: string }): void;
  fail(reason: string): void;
  /** The port the child bound, once its probe says so; refused if another process holds the asked one. */
  listening(asked: number): Promise<number>;
  /** Resolves once `ready()` holds, failing on the child's exit, a failure, or the startup deadline. */
  until(ready: () => boolean | Promise<boolean>, what: string): Promise<void>;
  /** The time left before the startup deadline, in ms. */
  remaining(): number;
  /** A promise that rejects when the child exits or startup fails: raced against every wait. */
  failed: Promise<never>;
  done(): void;
}

/**
 * Every wait of the start is bounded by one deadline and raced against the child's exit, so neither a listener that
 * holds a request nor a child that died leaves the harness waiting.
 */
export function startupWatch(child: ChildProcess, nonce: string, timeoutMs = START_TIMEOUT_MS): StartupWatch {
  const deadline = Date.now() + timeoutMs;
  let reject!: (error: Error) => void;
  const failed = new Promise<never>((_, r) => (reject = r));
  failed.catch(() => {});
  let bound: ((port: number) => void) | null = null;
  let boundPort: number | null = null;
  const onExit = (code: number | null, signal: string | null) => reject(new Error(`the backend exited (${code ?? signal}) while starting`));
  const onError = (error: Error) => reject(new Error(`the backend could not start: ${error.message}`));
  child.once("exit", onExit);
  child.once("error", onError);
  const timer = setTimeout(() => reject(new Error(`the backend was not ready within ${timeoutMs / 1000} s`)), timeoutMs);

  const race = <T>(p: Promise<T>) => Promise.race([p, failed]);
  return {
    failed,
    remaining: () => Math.max(0, deadline - Date.now()),
    probe(event) {
      if (event.nonce !== nonce) return;
      if (event.event === "listen_error") reject(new Error(`the backend could not bind its port (${event.code}): is another process on it?`));
      if (event.event === "listening" && typeof event.address?.port === "number") {
        boundPort = event.address.port;
        bound?.(boundPort);
      }
    },
    fail: (reason) => reject(new Error(reason)),
    async listening(asked) {
      const port = await race(new Promise<number>((r) => (boundPort !== null ? r(boundPort) : (bound = r))));
      if (asked !== 0 && port !== asked) throw new Error(`the backend bound port ${port}, not ${asked}`);
      return port;
    },
    async until(ready, what) {
      while (!(await race(Promise.resolve(ready())))) {
        if (Date.now() >= deadline) throw new Error(`gave up waiting for ${what} after ${timeoutMs / 1000} s`);
        await race(new Promise((r) => setTimeout(r, 250)));
      }
    },
    done() {
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
    },
  };
}

/** `/health` of the port the child bound, each try bounded by what is left of the start's deadline. */
async function waitHealthy(url: string, startup: StartupWatch): Promise<void> {
  await startup.until(async () => {
    try {
      const answer = await fetch(`${url}/health`, { signal: AbortSignal.timeout(Math.max(1, Math.min(2_000, startup.remaining()))) });
      await answer.body?.cancel();
      return answer.ok;
    } catch {
      return false;
    }
  }, "/health");
}

/** Asks the backend's probe to stop its profiler and write the profile; waits up to 30 s for it. */
function writeProfile(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off("message", onMessage);
      resolve();
    };
    const onMessage = (message: unknown) => {
      if (message === "profile-written") done();
    };
    const timer = setTimeout(done, 30_000);
    child.on("message", onMessage);
    child.send("write-profile");
  });
}

function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 12_000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}
