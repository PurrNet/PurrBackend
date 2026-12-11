// Latency and outcomes per route label, plus a per-second timeline. Bounded: latencies go into log-scale histograms
// (1% buckets), so a run of any length costs the same memory and `overall()` never copies every sample.
//
// Every outcome is kept exactly (status and code), and marked expected or not by the caller: a 404 `not_found` on a
// player's first read of a save is expected, a 401 on a sign-in is not. Verdicts read `unexpected`, never status
// classes.

export interface Outcome {
  /** The HTTP status, or 0 when the request never got a whole answer (refused, reset, timed out, cut short). */
  status: number;
  /** The error `code` of the answer, or the socket error's code; empty on success. */
  code: string;
}

/** Histogram buckets grow by 1%: a percentile read from it is at most 1% above the true one. */
const GROWTH = 1.01;
const LOG_GROWTH = Math.log(GROWTH);
const SMALLEST_MS = 0.001;

export class Histogram {
  private readonly buckets = new Map<number, number>();
  count = 0;
  max = 0;
  sum = 0;

  add(ms: number, n = 1): void {
    const value = Math.max(0, ms);
    const index = value <= SMALLEST_MS ? 0 : Math.ceil(Math.log(value / SMALLEST_MS) / LOG_GROWTH);
    this.buckets.set(index, (this.buckets.get(index) ?? 0) + n);
    this.count += n;
    this.sum += value * n;
    if (value > this.max) this.max = value;
  }

  merge(other: Histogram): void {
    for (const [index, n] of other.buckets) this.buckets.set(index, (this.buckets.get(index) ?? 0) + n);
    this.count += other.count;
    this.sum += other.sum;
    if (other.max > this.max) this.max = other.max;
  }

  /** The p-th percentile (nearest rank), as its bucket's upper edge, never above the largest sample. */
  percentile(p: number): number {
    if (this.count === 0) return 0;
    const rank = Math.min(this.count, Math.max(1, Math.ceil((p / 100) * this.count)));
    let seen = 0;
    for (const index of [...this.buckets.keys()].sort((a, b) => a - b)) {
      seen += this.buckets.get(index)!;
      if (seen >= rank) return Math.min(this.max, index === 0 ? SMALLEST_MS : SMALLEST_MS * GROWTH ** index);
    }
    return this.max;
  }
}

export interface OutcomeCount {
  expected: number;
  unexpected: number;
}

interface LabelStats {
  latencies: Histogram;
  /** Bytes of every answer of the route (status line, headers, body), for egress per player. */
  bytes: number;
  /** Keyed `"<status> <code>"` (`"200 "`, `"404 not_found"`, `"0 client_timeout"`). */
  outcomes: Map<string, OutcomeCount>;
}

interface Second {
  arrivals: number;
  completions: number;
  unexpected: number;
  serverErrors: number;
  rateLimited: number;
  failed: number;
  /** Answers completed in this second: the timeline's per-second p95. */
  latencies: Histogram;
  /**
   * Answers to the requests sent in this second, whenever they came, and how many of those were unexpected: what a
   * phase is judged by, so a late answer stays in the phase its request belongs to.
   */
  sentLatencies: Histogram;
  sentUnexpected: number;
  /** The most players playing at any point of this second (`setActive`). */
  active: number;
}

export interface Latency {
  count: number;
  perSecond: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Answers the caller did not expect for that operation, any status. */
  unexpected: number;
  unexpectedRate: number;
}

export interface LabelSummary extends Latency {
  label: string;
  ok: number;
  clientErrors: number;
  rateLimited: number;
  serverErrors: number;
  failed: number;
  outcomes: Record<string, OutcomeCount>;
  /** Mean bytes of an answer of this route (status line, headers, body). */
  bytesPerAnswer: number;
}

export interface SecondSummary {
  second: number;
  arrivals: number;
  count: number;
  p95: number;
  unexpected: number;
  serverErrors: number;
  rateLimited: number;
  failed: number;
  active: number;
}

/** Seconds since `startedAt`, with the window `[from, to)` of whole seconds a phase spans. */
export interface Window {
  from: number;
  to: number;
}

function latency(h: Histogram, seconds: number, unexpected: number): Latency {
  return {
    count: h.count,
    perSecond: h.count / Math.max(seconds, 0.001),
    p50: h.percentile(50),
    p95: h.percentile(95),
    p99: h.percentile(99),
    max: h.max,
    unexpected,
    unexpectedRate: h.count ? unexpected / h.count : 0,
  };
}

export class Metrics {
  /** `performance.now()` when the step began: the timeline's second 0. */
  readonly startedAt: number;
  private readonly labels = new Map<string, LabelStats>();
  private readonly seconds: Second[] = [];
  private active = 0;

  constructor(startedAt = performance.now()) {
    this.startedAt = startedAt;
  }

  private second(at: number): Second {
    const index = Math.max(0, Math.floor((at - this.startedAt) / 1000));
    while (this.seconds.length <= index) {
      this.seconds.push({
        arrivals: 0,
        completions: 0,
        unexpected: 0,
        serverErrors: 0,
        rateLimited: 0,
        failed: 0,
        latencies: new Histogram(),
        sentLatencies: new Histogram(),
        sentUnexpected: 0,
        active: this.active,
      });
    }
    return this.seconds[index];
  }

  /** A request was sent (arrivals per second, to tell a slower model from a slower backend). */
  arrive(at = performance.now()): void {
    this.second(at).arrivals++;
  }

  /** How many players are playing now. */
  setActive(n: number, at = performance.now()): void {
    this.active = n;
    const second = this.second(at);
    if (n > second.active) second.active = n;
  }

  record(label: string, ms: number, outcome: Outcome, expected: boolean, at = performance.now(), bytes = 0): void {
    let stats = this.labels.get(label);
    if (!stats) {
      stats = { latencies: new Histogram(), outcomes: new Map(), bytes: 0 };
      this.labels.set(label, stats);
    }
    stats.latencies.add(ms);
    stats.bytes += bytes;
    const key = `${outcome.status} ${outcome.code}`;
    const count = stats.outcomes.get(key) ?? { expected: 0, unexpected: 0 };
    if (expected) count.expected++;
    else count.unexpected++;
    stats.outcomes.set(key, count);

    const second = this.second(at);
    second.completions++;
    second.latencies.add(ms);
    if (!expected) second.unexpected++;
    if (outcome.status >= 500) second.serverErrors++;
    if (outcome.status === 429) second.rateLimited++;
    if (outcome.status === 0) second.failed++;

    const sent = this.second(at - ms);
    sent.sentLatencies.add(ms);
    if (!expected) sent.sentUnexpected++;
  }

  elapsedSeconds(at = performance.now()): number {
    return (at - this.startedAt) / 1000;
  }

  /** Successful (expected) answers of the labels that start with `prefix`. */
  expectedCount(prefix: string): number {
    let n = 0;
    for (const [label, stats] of this.labels) {
      if (!label.startsWith(prefix)) continue;
      for (const c of stats.outcomes.values()) n += c.expected;
    }
    return n;
  }

  summary(seconds = this.elapsedSeconds()): LabelSummary[] {
    const out: LabelSummary[] = [];
    for (const [label, stats] of [...this.labels].sort((a, b) => a[0].localeCompare(b[0]))) {
      let ok = 0;
      let clientErrors = 0;
      let rateLimited = 0;
      let serverErrors = 0;
      let failed = 0;
      let unexpected = 0;
      for (const [key, c] of stats.outcomes) {
        const status = Number(key.slice(0, key.indexOf(" ")));
        const n = c.expected + c.unexpected;
        unexpected += c.unexpected;
        if (status === 0) failed += n;
        else if (status === 429) rateLimited += n;
        else if (status >= 500) serverErrors += n;
        else if (status >= 400) clientErrors += n;
        else ok += n;
      }
      out.push({
        label,
        ...latency(stats.latencies, seconds, unexpected),
        ok,
        clientErrors,
        rateLimited,
        serverErrors,
        failed,
        outcomes: Object.fromEntries([...stats.outcomes].sort((a, b) => a[0].localeCompare(b[0]))),
        bytesPerAnswer: stats.latencies.count ? stats.bytes / stats.latencies.count : 0,
      });
    }
    return out;
  }

  timeline(): SecondSummary[] {
    return this.seconds.map((s, second) => ({
      second,
      arrivals: s.arrivals,
      count: s.completions,
      p95: s.latencies.percentile(95),
      unexpected: s.unexpected,
      serverErrors: s.serverErrors,
      rateLimited: s.rateLimited,
      failed: s.failed,
      active: s.active,
    }));
  }

  /**
   * The answers to every request sent in the whole seconds `[from, to)` of the step, however late each came, with the
   * arrivals (requests sent) in the same seconds.
   */
  window(w: Window): Latency & { arrivals: number; seconds: number; activeMax: number } {
    const h = new Histogram();
    let unexpected = 0;
    let arrivals = 0;
    let activeMax = 0;
    const from = Math.max(0, Math.floor(w.from));
    const to = Math.max(from, Math.floor(w.to));
    for (let i = from; i < to && i < this.seconds.length; i++) {
      h.merge(this.seconds[i].sentLatencies);
      unexpected += this.seconds[i].sentUnexpected;
      arrivals += this.seconds[i].arrivals;
      activeMax = Math.max(activeMax, this.seconds[i].active);
    }
    return { ...latency(h, to - from, unexpected), arrivals, seconds: to - from, activeMax };
  }

  /** Every answer of the step together. */
  overall(seconds = this.elapsedSeconds()): Latency {
    const h = new Histogram();
    let unexpected = 0;
    for (const stats of this.labels.values()) {
      h.merge(stats.latencies);
      for (const c of stats.outcomes.values()) unexpected += c.unexpected;
    }
    return latency(h, seconds, unexpected);
  }
}
