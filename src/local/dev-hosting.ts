import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HOSTED_FUNCTION_NAME_RE, HOSTED_VERSION_RE } from "../hosting/names.ts";
import {
  HostedRuntimeError,
  HostingPlatformError,
  type HostedAnswer,
  type HostedBuildProblem,
  type HostedInvocation,
  type HostedRuntime,
  type HostingPlatform,
} from "../ports.ts";

// PurrNet-hosted functions on a developer's own machine, for `npm run demo` and local testing of the editor's deploys.
// PurrServices' dev host (dotnet/PurrNet.Functions.DevHost) compiles a deploy with the hosting's own builder, and each
// version runs in its own `dotnet` process through the hosting's own Lambda runtime loop, against a runtime API this
// module serves on 127.0.0.1 (nothing listens anywhere else; the child only connects out). It runs the developer's own
// code with their own rights: no sandbox and no limits, so `main.ts` wires it only for a backend that listens on this
// machine alone (`PURR_BACKEND_DEV_HOSTING`). The hosting's real builder and deployer are Lambda functions (infra/).
// `ctx.backend` reaches nothing here: hosted code goes out only through the egress proxy, which a local run has not.

/** Where the dev host is built in the PurrServices checkout next to this one. */
export const DEV_HOST_DLL = resolve(
  fileURLToPath(new URL("../../../PurrServices/dotnet/PurrNet.Functions.DevHost/bin/Release/net8.0/PurrNet.Functions.DevHost.dll", import.meta.url))
);

/** The runtime baseline every local version is built at. */
const DEV_BASELINE = 1;
const BUILD_TIMEOUT_MS = 120_000;
/** The dev host's answer to a build: the function list or up to 50 problems of 500 characters. */
const MAX_BUILD_ANSWER_BYTES = 1024 * 1024;
const RUNTIME_PATH = "/2018-06-01/runtime";
/** The environment the dev host gets: what `dotnet` needs to start, never this backend's settings or keys. */
const CHILD_ENV_NAMES = new Set([
  "path", "pathext", "systemroot", "windir", "comspec", "temp", "tmp", "home", "userprofile", "appdata", "localappdata",
  "programfiles", "programfiles(x86)", "programdata", "dotnet_root", "dotnet_root(x86)", "lang", "lc_all",
]);

export interface DevHosting {
  platform: HostingPlatform;
  runtime: HostedRuntime;
  /** How many version processes run now. */
  running(): number;
  /** Stops every version process. */
  close(): Promise<void>;
}

interface Pending {
  id: string;
  payload: string;
  deadlineMs: number;
  maxBytes: number;
  sent: boolean;
  settle(outcome: HostedAnswer | HostedRuntimeError): void;
}

interface Worker {
  key: string;
  server: Server;
  child: ChildProcess;
  queue: Pending[];
  inFlight: Map<string, Pending>;
  /** The process's open `next`, waiting for a call. */
  waiting: ServerResponse | null;
  exited: Promise<void>;
  stopped: boolean;
}

export function createDevHosting(options: { dataDir: string; hostDll?: string; proxy?: string }): DevHosting {
  const hostDll = options.hostDll ?? DEV_HOST_DLL;
  const root = join(options.dataDir, "dev-hosting");
  // Hosted code reaches the backend only through the proxy, named by address; none runs here unless one is given.
  const proxy = options.proxy ?? "127.0.0.1:9";
  const workers = new Map<string, Worker>();
  const starting = new Map<string, Promise<Worker>>();
  let publishing: Promise<unknown> = Promise.resolve();

  const versionDir = (functionName: string, version: string) => join(root, functionName, version);

  function childEnv(runtimeApi?: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" };
    for (const [name, value] of Object.entries(process.env)) {
      if (CHILD_ENV_NAMES.has(name.toLowerCase())) env[name] = value;
    }
    if (runtimeApi) env.AWS_LAMBDA_RUNTIME_API = runtimeApi;
    return env;
  }

  /** Runs `dev host build <dir>` with the files on stdin; its JSON answer, or null when it did not give one. */
  function build(dir: string, files: { path: string; text: string }[]): Promise<Record<string, unknown> | null> {
    return new Promise((done) => {
      const child = spawn("dotnet", [hostDll, "build", dir], { env: childEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      const chunks: Buffer[] = [];
      let size = 0;
      let errors = "";
      const timer = setTimeout(() => child.kill(), BUILD_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BUILD_ANSWER_BYTES) child.kill();
        else chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (errors.length < 4000) errors += chunk.toString("utf8");
      });
      child.on("error", () => {
        clearTimeout(timer);
        done(null);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          console.warn(`[dev-hosting] the dev host's build stopped (${code}): ${errors.slice(0, 1000)}`);
          return done(null);
        }
        try {
          const answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          done(answer && typeof answer === "object" && !Array.isArray(answer) ? answer : null);
        } catch {
          done(null);
        }
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ files }));
    });
  }

  function nextVersion(functionName: string): string {
    const dir = join(root, functionName);
    const numbers = existsSync(dir) ? readdirSync(dir).filter((name) => HOSTED_VERSION_RE.test(name)).map(Number) : [];
    return String(numbers.length ? Math.max(...numbers) + 1 : 1);
  }

  async function publishOne(request: Parameters<HostingPlatform["publish"]>[0]) {
    if (!HOSTED_FUNCTION_NAME_RE.test(request.functionName)) throw new HostingPlatformError();
    if (!existsSync(hostDll)) {
      console.warn(`[dev-hosting] no dev host at ${hostDll}: build PurrServices' dotnet/PurrNet.Functions.DevHost (Release)`);
      throw new HostingPlatformError();
    }
    const building = join(root, request.functionName, `.building-${randomBytes(6).toString("hex")}`);
    mkdirSync(building, { recursive: true });
    try {
      const answer = await build(building, request.files);
      if (!answer) throw new HostingPlatformError();
      if (answer.ok !== true) {
        if (!Array.isArray(answer.problems)) throw new HostingPlatformError();
        return { ok: false as const, problems: answer.problems.map(readProblem) };
      }
      if (!Array.isArray(answer.functions)) throw new HostingPlatformError();
      const version = nextVersion(request.functionName);
      // The package's settings, as the deployer puts them in a Lambda package: the scope's signing key and the proxy.
      writeFileSync(
        join(building, "purr-hosting.json"),
        JSON.stringify({ signingKeys: { [request.signingKey.id]: request.signingKey.secret }, proxy })
      );
      renameSync(building, versionDir(request.functionName, version));
      // Started now, so the backend's ping is not the one that waits for `dotnet` to start.
      void ensureWorker(request.functionName, version).catch(() => {});
      return { ok: true as const, version, functions: answer.functions as unknown[], baseline: DEV_BASELINE };
    } finally {
      rmSync(building, { recursive: true, force: true });
    }
  }

  const platform: HostingPlatform = {
    publish(request) {
      // One at a time: version numbers come from what is on disk.
      const run = publishing.then(() => publishOne(request));
      publishing = run.catch(() => {});
      return run.catch((err) => {
        if (err instanceof HostingPlatformError) throw err;
        console.warn("[dev-hosting] publish failed:", err instanceof Error ? err.message : err);
        throw new HostingPlatformError();
      });
    },
    async deleteVersions(functionName, versions) {
      if (!HOSTED_FUNCTION_NAME_RE.test(functionName)) throw new HostingPlatformError();
      for (const version of versions) {
        if (!HOSTED_VERSION_RE.test(version)) throw new HostingPlatformError();
        const worker = workers.get(`${functionName}:${version}`);
        if (worker) await stop(worker);
        rmSync(versionDir(functionName, version), { recursive: true, force: true });
      }
    },
    baseline: () => DEV_BASELINE,
  };

  function ensureWorker(functionName: string, version: string): Promise<Worker> {
    const key = `${functionName}:${version}`;
    const live = workers.get(key);
    if (live && !live.stopped) return Promise.resolve(live);
    const already = starting.get(key);
    if (already) return already;
    const started = startWorker(key, versionDir(functionName, version)).finally(() => starting.delete(key));
    starting.set(key, started);
    return started;
  }

  async function startWorker(key: string, dir: string): Promise<Worker> {
    const worker = { key, queue: [], inFlight: new Map(), waiting: null, stopped: false } as unknown as Worker;
    worker.server = createServer((req, res) => serveRuntime(worker, req, res));
    await new Promise<void>((ready, failed) => {
      worker.server.once("error", failed);
      // Loopback only: no firewall prompt, nothing reachable from the network.
      worker.server.listen(0, "127.0.0.1", () => ready());
    });
    const port = (worker.server.address() as AddressInfo).port;
    worker.child = spawn("dotnet", [hostDll, "run", dir], { env: childEnv(`127.0.0.1:${port}`), stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    worker.child.stdin?.on("error", () => {});
    worker.child.stderr?.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split(/\r?\n/)) if (line.trim()) console.warn(`[dev-hosting ${key}] ${line.slice(0, 500)}`);
    });
    worker.exited = new Promise((exited) => {
      worker.child.once("exit", () => exited());
      worker.child.once("error", () => exited());
    });
    void worker.exited.then(() => retire(worker));
    workers.set(key, worker);
    return worker;
  }

  /** A process that ended: what it was running failed, what it never took did not run. */
  function retire(worker: Worker): void {
    if (workers.get(worker.key) === worker) workers.delete(worker.key);
    worker.stopped = true;
    for (const call of worker.inFlight.values()) call.settle({ kind: "function_error" });
    worker.inFlight.clear();
    for (const call of worker.queue) call.settle(new HostedRuntimeError("failed", "no"));
    worker.queue = [];
    worker.waiting?.destroy();
    worker.waiting = null;
    worker.server.close();
    worker.server.closeAllConnections();
  }

  async function stop(worker: Worker): Promise<void> {
    if (!worker.stopped) {
      worker.child.stdin?.end();
      const killer = setTimeout(() => worker.child.kill(), 3_000);
      await worker.exited;
      clearTimeout(killer);
    }
    retire(worker);
  }

  function dispatch(worker: Worker): void {
    const res = worker.waiting;
    if (!res) return;
    const call = worker.queue.shift();
    if (!call) return;
    worker.waiting = null;
    call.sent = true;
    worker.inFlight.set(call.id, call);
    res.writeHead(200, {
      "content-type": "application/json",
      "lambda-runtime-aws-request-id": call.id,
      "lambda-runtime-deadline-ms": String(call.deadlineMs),
    });
    res.end(call.payload);
  }

  function serveRuntime(worker: Worker, req: IncomingMessage, res: ServerResponse): void {
    const path = req.url ?? "";
    if (req.method === "GET" && path === `${RUNTIME_PATH}/invocation/next`) {
      worker.waiting?.destroy();
      worker.waiting = res;
      res.once("close", () => {
        if (worker.waiting === res) worker.waiting = null;
      });
      dispatch(worker);
      return;
    }
    const answered = /^\/2018-06-01\/runtime\/invocation\/([0-9a-f-]{36})\/(response|error)$/.exec(path);
    if (req.method === "POST" && answered) {
      const call = worker.inFlight.get(answered[1]);
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (call && size <= call.maxBytes) chunks.push(chunk);
      });
      req.on("end", () => {
        res.writeHead(202).end();
        if (!call) return;
        worker.inFlight.delete(call.id);
        if (answered[2] === "error") call.settle({ kind: "function_error" });
        else if (size > call.maxBytes) call.settle(new HostedRuntimeError("too_large", "maybe"));
        else call.settle({ kind: "answer", body: Buffer.concat(chunks) });
      });
      return;
    }
    if (req.method === "POST" && path === `${RUNTIME_PATH}/init/error`) {
      req.resume();
      res.writeHead(202).end();
      void stop(worker);
      return;
    }
    req.resume();
    res.writeHead(404).end();
  }

  const runtime: HostedRuntime = {
    async invoke(call: HostedInvocation): Promise<HostedAnswer> {
      if (!HOSTED_FUNCTION_NAME_RE.test(call.functionName) || !HOSTED_VERSION_RE.test(call.version)) {
        throw new HostedRuntimeError("failed", "no");
      }
      if (!existsSync(join(versionDir(call.functionName, call.version), "purr-hosting.json"))) throw new HostedRuntimeError("not_found", "no");
      let worker: Worker;
      try {
        worker = await ensureWorker(call.functionName, call.version);
      } catch {
        throw new HostedRuntimeError("unreachable", "no");
      }
      return new Promise<HostedAnswer>((answered, failed) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const pending: Pending = {
          id: randomUUID(),
          payload: call.payload,
          deadlineMs: Date.now() + call.timeoutMs,
          maxBytes: call.maxBytes,
          sent: false,
          settle(outcome) {
            clearTimeout(timer);
            pending.settle = () => {};
            if (outcome instanceof HostedRuntimeError) failed(outcome);
            else answered(outcome);
          },
        };
        // Past its time a call may still be running: the process is ended, as Lambda ends an environment that timed out.
        timer = setTimeout(() => {
          const ran = pending.sent ? "maybe" : "no";
          worker.queue = worker.queue.filter((queued) => queued !== pending);
          worker.inFlight.delete(pending.id);
          pending.settle(new HostedRuntimeError("timeout", ran));
          if (ran === "maybe") void stop(worker);
        }, call.timeoutMs);
        worker.queue.push(pending);
        dispatch(worker);
      });
    },
  };

  return {
    platform,
    runtime,
    running: () => [...workers.values()].filter((worker) => !worker.stopped).length,
    async close() {
      await Promise.all([...starting.values()].map((started) => started.catch(() => null)));
      await Promise.all([...workers.values()].map(stop));
    },
  };
}

function readProblem(value: unknown): HostedBuildProblem {
  const p = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    file: typeof p.file === "string" ? p.file : null,
    line: typeof p.line === "number" && Number.isSafeInteger(p.line) && p.line > 0 ? p.line : null,
    code: typeof p.code === "string" ? p.code : "build",
    message: typeof p.message === "string" ? p.message : "",
  };
}
