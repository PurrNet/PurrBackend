// Preloaded into the backend the stress harness starts (`node --import`), never into a deployment. It prints lines
// the harness reads from stdout:
// - once, which address this process bound (or why it could not), with the run's nonce, so the harness sends its
//   first request only to a socket its own child holds, never to whatever else answers on the port;
// - once a second, the process's CPU, memory and event-loop delay, stamped with this machine's wall clock (the
//   harness stamps its steps with the same clock) and the length of the interval it covers.
// It reads only the process's own counters: nothing of a request, a player or a key.

import { writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { Server } from "node:net";
import { monitorEventLoopDelay } from "node:perf_hooks";

const PREFIX = "[stress-probe] ";
const nonce = process.env.STRESS_PROBE_NONCE ?? "";
const write = (line: object) => process.stdout.write(`${PREFIX}${JSON.stringify(line)}\n`);

let announced = false;
const listen = Server.prototype.listen;
Server.prototype.listen = function (this: Server, ...args: unknown[]) {
  if (!announced) {
    announced = true;
    const onListening = () => {
      this.off("error", onError);
      write({ event: "listening", nonce, address: this.address() });
    };
    // Observes only: the backend's own listener still decides what a bind failure does.
    const onError = (error: NodeJS.ErrnoException) => {
      this.off("listening", onListening);
      write({ event: "listen_error", nonce, code: error.code ?? "error" });
    };
    this.once("listening", onListening);
    this.on("error", onError);
  }
  return (listen as (...a: unknown[]) => Server).apply(this, args);
} as typeof Server.prototype.listen;

// --backend-cpu-prof: V8's sampling profiler from the start, written where the harness says when it asks (over IPC,
// just before it stops this process). The profile holds function names and timings, nothing of a request.
const profileFile = process.env.STRESS_CPU_PROFILE;
if (profileFile && process.send) {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.setSamplingInterval", { interval: 500 });
  await session.post("Profiler.start");
  process.on("message", async (message) => {
    if (message !== "write-profile") return;
    const { profile } = await session.post("Profiler.stop");
    writeFileSync(profileFile, JSON.stringify(profile));
    process.send?.("profile-written");
  });
  // The channel must not keep the backend alive on its own.
  process.channel?.unref();
}

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
let lastCpu = process.cpuUsage();
let lastAt = performance.now();

setInterval(() => {
  const cpu = process.cpuUsage(lastCpu);
  const now = performance.now();
  const memory = process.memoryUsage();
  const intervalMs = now - lastAt;
  write({
    event: "sample",
    at: performance.timeOrigin + now,
    intervalMs,
    // Cores used on average over the interval: above 1 means libuv's threads (hashing, file IO) are busy too.
    cpu: (cpu.user + cpu.system) / 1000 / intervalMs,
    rssMb: memory.rss / 1048576,
    heapMb: memory.heapUsed / 1048576,
    lagP99Ms: delay.percentile(99) / 1e6,
    lagMaxMs: delay.max / 1e6,
  });
  lastCpu = process.cpuUsage();
  lastAt = now;
  delay.reset();
}, 1000).unref();
