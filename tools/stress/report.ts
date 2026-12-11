// The run's report: Markdown for people, JSON next to it for comparing runs. Never a key: the command line is
// redacted before it is stored, and the target's configuration holds no secret.

import { writeFileSync } from "node:fs";
import type { CheckResult } from "./invariants.ts";
import type { LabelSummary, Latency, SecondSummary } from "./metrics.ts";
import type { ProbeSample } from "./target.ts";
import type { CleanupReport } from "./world.ts";

export interface PhaseReport extends Latency {
  /** Requests sent in the phase's seconds, and the most players playing in them. */
  arrivals: number;
  seconds: number;
  activeMax: number;
}

export interface StepReport {
  name: string;
  scope: string;
  players: number;
  attempted: number;
  signedIn: number;
  launched: number;
  plannedActions: number;
  actions: number;
  /** `actions / plannedActions`: how much of the model's load was delivered. */
  coverage: number;
  serverCalls: number;
  seconds: number;
  /**
   * By when each request was sent, however late its answer: launch (sign-ins and launch reads while players start,
   * until the last launch answered), steady (everyone playing), drain (sent after the end of play: next to nothing).
   */
  phases: { launch: PhaseReport; steady: PhaseReport; drain: PhaseReport };
  overall: Latency;
  labels: LabelSummary[];
  timeline: SecondSummary[];
  server: ServerSummary | null;
  /** The backend's CPU over the steady window alone, and over the launch: what per-answer costs are computed from. */
  serverSteady?: ServerSummary | null;
  serverLaunch?: ServerSummary | null;
  /** Share of the CPU quota's periods in the steady window in which the backend was throttled; null without a quota. */
  backendThrottleSteady?: number | null;
  generator: { lagP99Ms: number; lagMaxMs: number };
  /** Whether the Valkey limiter answered throughout (null when the target's limiter cannot be seen). */
  limiterShared: boolean | null;
  /**
   * Players' function calls (`POST /api/functions/<name>`), measured apart from the data routes above: their latency is
   * the function's, and a 429 `function_busy` is an answer (the call did not run), not a failure. Null without cloud code.
   */
  functions?: FunctionCallsReport | null;
  qualifies: boolean;
  reasons: string[];
}

export interface FunctionCallsReport {
  /** Which functions the players called: hosted code, or the harness's own endpoint on 127.0.0.1. */
  registry: "hosted" | "endpoint";
  overall: Latency;
  labels: LabelSummary[];
}

export interface ServerSummary {
  samples: number;
  cpuMean: number;
  cpuPeak: number;
  rssPeakMb: number;
  lagP99PeakMs: number;
  lagMaxMs: number;
}

export interface RunReport {
  schema: 2;
  startedAt: string;
  target: string;
  scenario: string;
  argv: string[];
  node: string;
  seed: number;
  config: Record<string, string>;
  /** True when the run was interrupted or failed before it finished: what is here is what was measured. */
  partial: boolean;
  error: string | null;
  checks: CheckResult[];
  /** Every world's cleanup against a deployment: the checks', each step's, and a setup that failed part way. */
  cleanups: (CleanupReport & { scope: string })[];
  steps: StepReport[];
  verdict: string[];
}

/** Options whose value is a key: never written to a report or a log. */
const SECRET_OPTIONS = new Set(["--public-key", "--secret-key", "--admin-key"]);

/** The command line with every key's value replaced, in both `--opt value` and `--opt=value` forms. */
export function redactArgv(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (SECRET_OPTIONS.has(name)) {
      if (eq >= 0) out.push(`${name}=[redacted]`);
      else {
        out.push(arg);
        if (i + 1 < argv.length) {
          out.push("[redacted]");
          i++;
        }
      }
    } else if (name === "--target") {
      out.push(eq >= 0 ? `--target=${redactUrl(arg.slice(eq + 1))}` : arg);
      if (eq < 0 && i + 1 < argv.length) out.push(redactUrl(argv[++i]));
    } else {
      out.push(arg);
    }
  }
  return out;
}

function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = "redacted";
      url.password = "";
    }
    url.search = url.search ? "?redacted" : "";
    return url.toString();
  } catch {
    return "[unparsed target]";
  }
}

/**
 * The backend's samples whose interval ended in `[fromMs, toMs]` (wall clock, the same clock the harness stamps its
 * steps with). CPU is weighted by each interval's length.
 */
export function summarizeServer(samples: ProbeSample[], fromMs: number, toMs: number): ServerSummary | null {
  const window = samples.filter((s) => s.at > fromMs && s.at <= toMs);
  if (window.length === 0) return null;
  const totalMs = window.reduce((n, s) => n + s.intervalMs, 0);
  return {
    samples: window.length,
    cpuMean: totalMs > 0 ? window.reduce((n, s) => n + s.cpu * s.intervalMs, 0) / totalMs : 0,
    cpuPeak: Math.max(...window.map((s) => s.cpu)),
    rssPeakMb: Math.max(...window.map((s) => s.rssMb)),
    lagP99PeakMs: Math.max(...window.map((s) => s.lagP99Ms)),
    lagMaxMs: Math.max(...window.map((s) => s.lagMaxMs)),
  };
}

const f = (n: number, digits = 1) => n.toFixed(digits);

function phaseLine(name: string, p: PhaseReport): string {
  return (
    `| ${name} | ${p.seconds} | ${p.arrivals} | ${p.count} | ${f(p.perSecond)} | ${f(p.p50)} | ${f(p.p95)} | ${f(p.p99)} | ` +
    `${p.unexpected} | ${p.activeMax} |`
  );
}

export function toMarkdown(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`# Backend stress run, ${report.startedAt}`, "");
  if (report.partial) lines.push(`**Partial report**: ${report.error ?? "the run was interrupted"}. What follows is what was measured.`, "");
  lines.push(`- Target: ${report.target}`);
  lines.push(`- Scenario: \`${report.scenario}\` (\`npm run stress -- ${report.argv.join(" ")}\`)`);
  lines.push(`- Seed: ${report.seed}; Node ${report.node}`);
  const config = Object.entries(report.config).map(([k, v]) => `${k} ${v}`).join("; ");
  if (config) lines.push(`- Configuration: ${config}`);
  lines.push("");
  if (report.verdict.length) {
    lines.push("## Verdict", "");
    for (const v of report.verdict) lines.push(`- ${v}`);
    lines.push("");
  }
  if (report.checks.length) {
    lines.push("## Correctness under concurrency", "", "| | Check | Result |", "| --- | --- | --- |");
    for (const c of report.checks) lines.push(`| ${c.pass ? "PASS" : "**FAIL**"} | ${c.name} | ${c.detail} |`);
    lines.push("");
  }
  if (report.cleanups.length) {
    lines.push("## Cleanup", "");
    for (const c of report.cleanups) lines.push(`- \`${c.scope}\`: ${cleanupLine(c)}`);
    lines.push("");
  }
  for (const step of report.steps) {
    const o = step.overall;
    lines.push(`## ${step.name}`, "");
    lines.push(
      `${step.qualifies ? "Qualifies" : "**Does not qualify**"}${step.reasons.length ? `: ${step.reasons.join("; ")}` : ""}.`,
      "",
      `${step.signedIn}/${step.players} players signed in (${step.attempted} tried), ${step.launched} launched; ` +
        `${step.actions} of ${step.plannedActions} planned actions answered as expected (coverage ${f(step.coverage * 100, 0)}%); ` +
        `${step.serverCalls} server calls. Scope \`${step.scope}\`.`,
      "",
      `All ${o.count} requests in ${f(step.seconds, 0)} s: p50 ${f(o.p50)} ms, p95 ${f(o.p95)} ms, p99 ${f(o.p99)} ms, max ${f(o.max, 0)} ms; ` +
        `${o.unexpected} unexpected answers (${f(o.unexpectedRate * 100, 2)}%). The phases below separate the launch from play.`,
      "",
      "| Phase | s | Sent | Answered | Answered/s | p50 | p95 | p99 | Unexpected | Players playing (max) |",
      "| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: |",
      phaseLine("Launch", step.phases.launch),
      phaseLine("**Steady**", step.phases.steady),
      phaseLine("Drain", step.phases.drain),
      "",
    );
    const g = step.generator;
    lines.push(
      `Load generator: event-loop delay p99 ${f(g.lagP99Ms)} ms, max ${f(g.lagMaxMs)} ms` +
        `${g.lagP99Ms > 50 ? " (**saturated: the numbers are a lower bound**)" : ""}.`,
    );
    if (step.server) {
      const s = step.server;
      lines.push(
        `Backend process (${s.samples} samples): CPU ${f(s.cpuMean * 100, 0)}% of a core on average, ${f(s.cpuPeak * 100, 0)}% peak; ` +
          `RSS peak ${f(s.rssPeakMb, 0)} MB; event-loop delay p99 peak ${f(s.lagP99PeakMs)} ms (max ${f(s.lagMaxMs)} ms).`,
      );
    }
    for (const [label, s] of [["steady window", step.serverSteady], ["launch", step.serverLaunch]] as const) {
      if (s) lines.push(`Backend CPU, ${label} only: ${f(s.cpuMean * 100, 1)}% of a core on average, ${f(s.cpuPeak * 100, 0)}% peak.`);
    }
    if (step.backendThrottleSteady != null) {
      lines.push(`CPU quota: throttled in ${f(step.backendThrottleSteady * 100, 0)}% of the steady window's periods (cgroup cpu.stat).`);
    }
    if (step.limiterShared !== null) lines.push(`Rate limits: ${step.limiterShared ? "Valkey throughout" : "**in memory for part or all of the step**"}.`);
    lines.push("");
    lines.push(...routeTable("Route", step.labels));
    if (step.functions) {
      const fo = step.functions.overall;
      const where = step.functions.registry === "hosted" ? "PurrNet-hosted code" : "the harness's own endpoint on 127.0.0.1";
      lines.push(
        "",
        `### Cloud code calls (${where})`,
        "",
        `Players' \`POST /api/functions/<name>\`, apart from the routes above (not in their phases or p95): ${fo.count} calls, ` +
          `p50 ${f(fo.p50)} ms, p95 ${f(fo.p95)} ms, max ${f(fo.max, 0)} ms; ${fo.unexpected} unexpected. ` +
          "A 429 `function_busy` is expected: the scope's 5 places were taken and the call did not run.",
        "",
        ...routeTable("Function", step.functions.labels),
      );
    }
    lines.push("", "<details><summary>Per second</summary>", "", "| s | sent | answered | p95 | unexpected | 429 | 5xx | failed | playing |");
    lines.push("| --: | --: | --: | --: | --: | --: | --: | --: | --: |");
    for (const s of step.timeline) {
      lines.push(`| ${s.second} | ${s.arrivals} | ${s.count} | ${f(s.p95)} | ${s.unexpected} | ${s.rateLimited} | ${s.serverErrors} | ${s.failed} | ${s.active} |`);
    }
    lines.push("", "</details>", "");
  }
  return lines.join("\n");
}

function routeTable(first: string, labels: LabelSummary[]): string[] {
  const lines = [
    `| ${first} | n | p50 | p95 | p99 | max | 2xx/3xx | 4xx | 429 | 5xx | failed | unexpected | outcomes (expected/unexpected) |`,
    "| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --- |",
  ];
  for (const l of labels) {
    const outcomes = Object.entries(l.outcomes)
      .map(([k, c]) => `${k.trim()} ${c.expected}/${c.unexpected}`)
      .join(", ");
    lines.push(
      `| ${l.label} | ${l.count} | ${f(l.p50)} | ${f(l.p95)} | ${f(l.p99)} | ${f(l.max, 0)} | ${l.ok} | ${l.clientErrors} | ${l.rateLimited} | ` +
        `${l.serverErrors} | ${l.failed} | ${l.unexpected} | ${outcomes} |`,
    );
  }
  return lines;
}

function cleanupLine(c: CleanupReport): string {
  const unresolved = c.unresolved.length ? `; **${c.unresolved.length} not confirmed deleted**: ${c.unresolved.join(", ")}` : "";
  const config = c.configFailed.length ? `; **configuration not removed**: ${c.configFailed.join(", ")}` : "";
  return (
    `${c.deleted} of ${c.devices} test accounts deleted through DELETE /api/player${unresolved}; ` +
    `configuration removed: ${c.configRemoved.join(", ") || "none"}${config}. The privacy log's account_deleted records and the ` +
    `configuration history stay, by design.`
  );
}

export function writeReport(report: RunReport, base: string): { markdown: string; json: string } {
  const markdown = `${base}.md`;
  const json = `${base}.json`;
  writeFileSync(markdown, toMarkdown(report));
  writeFileSync(json, JSON.stringify(report, null, 2));
  return { markdown, json };
}
