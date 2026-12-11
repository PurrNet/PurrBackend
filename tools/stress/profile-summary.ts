// node tools/stress/profile-summary.ts <backend.cpuprofile> [top]
// Where a backend's CPU went in a stress run (--backend-cpu-prof): self time per function and per source file, and
// how much was idle, garbage collection or native code. Reads only the profile: function names and timings.

import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";

interface Node {
  id: number;
  callFrame: { functionName: string; url: string; lineNumber: number };
  children?: number[];
}
interface Profile {
  nodes: Node[];
  startTime: number;
  endTime: number;
  samples: number[];
  timeDeltas: number[];
}

const [file, topText] = process.argv.slice(2);
if (!file) {
  console.error("usage: node tools/stress/profile-summary.ts <backend.cpuprofile> [top]");
  process.exit(2);
}
const top = Number(topText ?? 25);
const profile = JSON.parse(readFileSync(file, "utf8")) as Profile;
const root = resolve(import.meta.dirname, "../..");
const byId = new Map(profile.nodes.map((n) => [n.id, n]));
const selfMicros = new Map<number, number>();
profile.samples.forEach((id, i) => selfMicros.set(id, (selfMicros.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)));
const total = profile.endTime - profile.startTime;

const where = (n: Node) => {
  const url = n.callFrame.url;
  if (!url) return "(native)";
  const path = url.startsWith("file://") ? decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:)/, "$1") : url;
  const shown = path.includes("node_modules") ? path.slice(path.indexOf("node_modules")) : path.startsWith("node:") ? path : relative(root, path);
  return shown.replaceAll("\\", "/");
};

const fn = new Map<string, number>();
const files = new Map<string, number>();
const special = new Map<string, number>();
for (const [id, micros] of selfMicros) {
  const n = byId.get(id)!;
  const name = n.callFrame.functionName || "(anonymous)";
  if (name === "(idle)" || name === "(garbage collector)" || name === "(program)" || name === "(root)") {
    special.set(name, (special.get(name) ?? 0) + micros);
    continue;
  }
  const at = where(n);
  fn.set(`${name}  ${at}:${n.callFrame.lineNumber + 1}`, (fn.get(`${name}  ${at}:${n.callFrame.lineNumber + 1}`) ?? 0) + micros);
  files.set(at, (files.get(at) ?? 0) + micros);
}

const pct = (micros: number) => `${((100 * micros) / total).toFixed(1).padStart(5)}%`;
const busy = total - (special.get("(idle)") ?? 0);
console.log(`profile: ${(total / 1e6).toFixed(1)} s, busy ${pct(busy)} (${(busy / 1e6).toFixed(1)} s)`);
for (const [name, micros] of [...special].sort((a, b) => b[1] - a[1])) console.log(`  ${pct(micros)}  ${name}`);
console.log(`\nself time by file (top ${top}):`);
for (const [name, micros] of [...files].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`  ${pct(micros)}  ${name}`);
console.log(`\nself time by function (top ${top}):`);
for (const [name, micros] of [...fn].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`  ${pct(micros)}  ${name}`);
