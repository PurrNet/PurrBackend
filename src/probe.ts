// The latency probe: how long one round trip takes from where this process runs to each service the backend
// depends on. Run on a deployed machine (`npm run probe`, README "Regions"); the targets are wired in
// `probe-main.ts`. This file is only the measuring and the report, so it is tested without any service.

/** One service to time: `once` makes the smallest call the service answers, and throws when it fails. */
export interface ProbeTarget {
  /** What it is, for the report: database, bucket, valkey, website. */
  name: string;
  /** Which one, from the client's own `describe()`: never a URL with credentials. */
  label: string;
  once(signal: AbortSignal): Promise<void>;
}

export interface ProbeResult {
  name: string;
  label: string;
  /** The first call, which also opens the connection (TCP, TLS, sign-in); null when it failed. */
  first: number | null;
  /** Timed calls that succeeded, after the first. */
  samples: number;
  /** Calls that failed or timed out, the first included. */
  failures: number;
  /** The last failure's code or error name; never its message, which can carry a URL or a value. */
  failure?: string;
  min: number | null;
  median: number | null;
  p95: number | null;
  max: number | null;
}

export const DEFAULT_ROUNDS = 20;
export const MAX_ROUNDS = 200;
const DEFAULT_TIMEOUT_MS = 5_000;

export function parseRounds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_ROUNDS;
  const rounds = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(rounds >= 1 && rounds <= MAX_ROUNDS)) throw new Error(`rounds must be a whole number from 1 to ${MAX_ROUNDS}`);
  return rounds;
}

/** Nearest-rank percentile; null for no samples. */
export function percentile(samples: number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
}

/** A failure as a short code (ECONNREFUSED) or error name, nothing else. */
export function failureLabel(err: unknown): string {
  if (!(err instanceof Error)) return "error";
  const code = (err as { code?: unknown }).code;
  if (typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  return /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "error";
}

class ProbeTimeout extends Error {
  override name = "timeout";
}

/** One call, cut off after `timeoutMs`; resolves to its duration, or throws. */
async function timed(target: ProbeTarget, timeoutMs: number, now: () => number): Promise<number> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ProbeTimeout());
    }, timeoutMs);
  });
  const started = now();
  try {
    await Promise.race([target.once(controller.signal), timeout]);
    return now() - started;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Times each target `rounds` times after one first call, one target after another and one call at a time, so no
 * measurement waits behind another.
 */
export async function measure(
  targets: ProbeTarget[],
  options: { rounds: number; timeoutMs?: number; now?: () => number },
): Promise<ProbeResult[]> {
  const now = options.now ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const results: ProbeResult[] = [];
  for (const target of targets) {
    let failures = 0;
    let failure: string | undefined;
    const attempt = async (): Promise<number | null> => {
      try {
        return await timed(target, timeoutMs, now);
      } catch (err) {
        failures++;
        failure = failureLabel(err);
        return null;
      }
    };
    const first = await attempt();
    const samples: number[] = [];
    for (let i = 0; i < options.rounds; i++) {
      const took = await attempt();
      if (took !== null) samples.push(took);
    }
    results.push({
      name: target.name,
      label: target.label,
      first,
      samples: samples.length,
      failures,
      ...(failure ? { failure } : {}),
      min: samples.length ? Math.min(...samples) : null,
      median: percentile(samples, 0.5),
      p95: percentile(samples, 0.95),
      max: samples.length ? Math.max(...samples) : null,
    });
  }
  return results;
}

const ms = (value: number | null) => (value === null ? "-" : value.toFixed(1));

/** A plain-text table: one line per target, milliseconds. */
export function formatReport(results: ProbeResult[], region: string): string {
  const lines = [`Latency from region ${region} (ms; "first" includes opening the connection)`];
  const rows = [
    ["target", "first", "min", "median", "p95", "max", "ok", "failed", "via"],
    ...results.map((r) => [
      r.name,
      ms(r.first),
      ms(r.min),
      ms(r.median),
      ms(r.p95),
      ms(r.max),
      String(r.samples),
      r.failures ? `${r.failures} (${r.failure ?? "error"})` : "0",
      r.label,
    ]),
  ];
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  for (const row of rows) lines.push(row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd());
  return lines.join("\n");
}
