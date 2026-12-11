import type { AnalyticsSink } from "../ports.ts";

// Analytics sent to the PurrNet website's Telemetry. The website's side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/telemetry
//   Authorization: Bearer <shared secret>
//   { "batches": [{ "projectId": "<uuid>", "events": [{ "event_name", "properties", "occurred_at" }] }] }
//
//   200 { "results": [{ "projectId", "outcome": "stored" | "refused" | "retry" }] }: one per batch, in order.
//   "refused" (Telemetry is off for the project, the owner is frozen, the day's quota is used up, an event the website
//   will not take) drops that batch; "retry" keeps it. Any other answer keeps everything for the next flush.
//
// Kept in memory and sent every few seconds, like the usage counts, so analytics adds no work to a request. Unlike the
// counts, what waits is about players: it is dropped after `MAX_AGE_MS` whether or not it was sent, and a player's
// deletion drops theirs at once (`forget`), also from the parts of a flush not posted yet. The website starts erasing a
// deleted player's Telemetry 10 minutes after the deletion (its `player-erasure.ts`). The budget against those 10
// minutes, for an event already in a POST when the deletion came: one POST (10 s timeout) plus the website's own
// ingest-queue retries (about 4 minutes) plus `MAX_AGE_MS` only for events queued before the deletion, which `forget`
// removes. Keep MAX_AGE_MS + 10 s + the website's queue retries well under its erasure delay.

const FLUSH_INTERVAL_MS = 5_000;
const REQUEST_TIMEOUT_MS = 10_000;
/** How long an event may wait to be sent: well inside the website's 10 minutes before a player's erasure starts. */
export const MAX_AGE_MS = 2 * 60_000;
/** The website takes at most 50 events per project batch (its user-telemetry.ts). */
const MAX_EVENTS_PER_BATCH = 50;
const MAX_BATCHES_PER_POST = 20;
/** Roughly what one POST may carry; the website refuses a body over 1 MiB. */
const MAX_POST_BYTES = 512 * 1024;
const MAX_WAITING_EVENTS = 20_000;
const MAX_WAITING_PER_PROJECT = 2_000;
const WARN_EVERY_MS = 60_000;

type TelemetryEvent = { event_name: string; properties: Record<string, unknown>; occurred_at: string };
type Waiting = { playerId: string | null; event: TelemetryEvent; queuedAt: number; bytes: number };

export interface WebsiteAnalyticsOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  now?: () => number;
  warn?: (message: string) => void;
  maxWaiting?: number;
}

export interface WebsiteAnalyticsSink extends AnalyticsSink {
  /** Sends what is waiting now; never throws. */
  flush(): Promise<void>;
  /** Flushes every 5 seconds until `stop`. The timer never keeps the process alive. */
  start(): void;
  /** Stops the timer and sends what is waiting, for a clean shutdown. */
  stop(): Promise<void>;
  /** Events waiting per project (tests). */
  pending(): Record<string, number>;
}

export function createWebsiteAnalyticsSink(options: WebsiteAnalyticsOptions): WebsiteAnalyticsSink {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const endpoint = new URL("/api/internal/backend/telemetry", options.websiteUrl).toString();
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const maxWaiting = options.maxWaiting ?? MAX_WAITING_EVENTS;
  const waiting = new Map<string, Waiting[]>();
  let total = 0;
  /** Players forgotten while a POST was out: what of theirs comes back from it is not kept. */
  let forgottenInFlight: Set<string> | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushing: Promise<void> | null = null;
  let lastWarning = 0;

  const playerKey = (projectId: string, playerId: string) => `${projectId}\n${playerId}`;

  function warnOften(message: string): void {
    const at = now();
    if (at - lastWarning < WARN_EVERY_MS) return;
    lastWarning = at;
    warn(`[backend] analytics: ${message}`);
  }

  function keep(projectId: string, entries: Waiting[]): void {
    if (entries.length === 0) return;
    const list = waiting.get(projectId) ?? [];
    for (const entry of entries) {
      if (total >= maxWaiting || list.length >= MAX_WAITING_PER_PROJECT) {
        warnOften("too many events waiting to be sent; new ones were dropped");
        break;
      }
      list.push(entry);
      total++;
    }
    if (list.length > 0) waiting.set(projectId, list);
  }

  function take(): { projectId: string; entries: Waiting[] }[] {
    const cutoff = now() - MAX_AGE_MS;
    const batches: { projectId: string; entries: Waiting[] }[] = [];
    let expired = 0;
    for (const [projectId, list] of waiting) {
      const fresh = list.filter((w) => w.queuedAt >= cutoff);
      expired += list.length - fresh.length;
      for (let i = 0; i < fresh.length; i += MAX_EVENTS_PER_BATCH) batches.push({ projectId, entries: fresh.slice(i, i + MAX_EVENTS_PER_BATCH) });
    }
    waiting.clear();
    total = 0;
    if (expired > 0) warnOften(`${expired} events could not be sent in ${MAX_AGE_MS / 1000} s and were dropped`);
    return batches;
  }

  /** The outcome of each batch of one POST, or null when the POST as a whole was not taken. Never the secret in a log. */
  async function send(part: { projectId: string; entries: Waiting[] }[]): Promise<string[] | null> {
    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
        body: JSON.stringify({ batches: part.map((b) => ({ projectId: b.projectId, events: b.entries.map((e) => e.event) })) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        warnOften(`the website answered HTTP ${response.status}; the events are kept and sent again`);
        return null;
      }
      const body = (await response.json().catch(() => null)) as { results?: unknown } | null;
      const results = Array.isArray(body?.results) ? body.results : [];
      return part.map((batch, i) => {
        const result = results[i] as { projectId?: unknown; outcome?: unknown } | undefined;
        // An answer that is not about this batch's project is no answer about it.
        if (result?.projectId !== batch.projectId) return "retry";
        return result.outcome === "stored" || result.outcome === "refused" ? result.outcome : "retry";
      });
    } catch (err) {
      warnOften(`the website could not be reached (${err instanceof Error ? err.name : "error"}); the events are kept and sent again`);
      return null;
    }
  }

  function keepAgain(projectId: string, entries: Waiting[]): void {
    const forgotten = forgottenInFlight;
    keep(projectId, forgotten ? entries.filter((e) => e.playerId === null || !forgotten.has(playerKey(projectId, e.playerId))) : entries);
  }

  /**
   * What of a batch may still go, checked right before its POST: a flush posts its parts one after another, so a
   * player's deletion (`forget`) or the age limit can come while earlier parts are out.
   */
  function stillSendable(batch: { projectId: string; entries: Waiting[] }): Waiting[] {
    const cutoff = now() - MAX_AGE_MS;
    const forgotten = forgottenInFlight;
    return batch.entries.filter(
      (e) => e.queuedAt >= cutoff && (e.playerId === null || !forgotten?.has(playerKey(batch.projectId, e.playerId)))
    );
  }

  async function flushNow(): Promise<void> {
    const taken = take();
    if (taken.length === 0) return;
    forgottenInFlight = new Set();
    try {
      let refused = 0;
      for (let i = 0; i < taken.length; ) {
        // Each batch is filtered as it joins a part, right before that part's POST, not when the flush began.
        const part: { projectId: string; entries: Waiting[] }[] = [];
        let bytes = 0;
        while (i < taken.length && part.length < MAX_BATCHES_PER_POST) {
          const entries = stillSendable(taken[i]);
          if (entries.length === 0) {
            i++;
            continue;
          }
          const size = entries.reduce((n, e) => n + e.bytes, 0);
          if (part.length > 0 && bytes + size > MAX_POST_BYTES) break;
          part.push({ projectId: taken[i++].projectId, entries });
          bytes += size;
        }
        if (part.length === 0) continue;
        const outcomes = await send(part);
        part.forEach((b, j) => {
          const outcome = outcomes?.[j] ?? "retry";
          if (outcome === "retry") keepAgain(b.projectId, b.entries);
          else if (outcome === "refused") refused += b.entries.length;
        });
      }
      if (refused > 0) warnOften(`the website refused ${refused} events (Telemetry off, owner frozen or quota used up); they were dropped`);
    } finally {
      forgottenInFlight = null;
    }
  }

  const sink: WebsiteAnalyticsSink = {
    send(projectId, playerId, events) {
      keep(
        projectId,
        events.map((event) => ({ playerId, event, queuedAt: now(), bytes: Buffer.byteLength(JSON.stringify(event)) }))
      );
    },
    forget(projectId, playerId) {
      forgottenInFlight?.add(playerKey(projectId, playerId));
      const list = waiting.get(projectId);
      if (!list) return;
      const kept = list.filter((w) => w.playerId !== playerId);
      total -= list.length - kept.length;
      if (kept.length > 0) waiting.set(projectId, kept);
      else waiting.delete(projectId);
    },
    flush() {
      // One flush at a time: a slow website never has the same events in flight twice.
      flushing ??= flushNow().finally(() => {
        flushing = null;
      });
      return flushing;
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void sink.flush(), FLUSH_INTERVAL_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await sink.flush();
    },
    pending: () => Object.fromEntries([...waiting].map(([projectId, list]) => [projectId, list.length])),
  };
  return sink;
}
