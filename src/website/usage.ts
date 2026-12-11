import { randomUUID } from "node:crypto";
import { countFunctionCall, countRequest, type UsageCounts, type UsageMeter } from "../ports.ts";

// Usage reported to the website, which keeps every service's daily usage and
// shows it on the admin project pages; this service's rows are service `backend`. The website's side of the contract:
//
//   POST {websiteUrl}/api/internal/backend/usage
//   Authorization: Bearer <shared secret>
//   { "entries": [{ "projectId": "<uuid>", "requests": 3, "accepted": 2, "rejected": 1, "bytes": 120 }] }
//   { "entries": [{ "projectId": "<uuid>", "service": "functions", "requests": 2, "accepted": 1, "rejected": 1, "bytes": 30 }] }
//
//   The second shape is cloud code's answered calls (`recordFunctionCall`), service `functions`: requests are calls,
//   accepted results, rejected the studio's refusals, bytes the arguments. Never mixed with the first in one batch.
//   A PurrNet-hosted call counts by attempt (a timeout or an unreadable answer is a request, neither accepted nor
//   rejected), and a functions entry carries `hostedMs`, how long its hosted attempts ran, when there were any. The website refuses a field it does not know, so an entry with no hosted
//   attempts sends none: a website from before it still takes every studio endpoint's counts.
//
//   2xx: added to today's row (the website's UTC day when it arrives). A 4xx but 408 and 429: refused for good (the
//   website will never take that batch as it is), so the batch is dropped with a warning and later ones go on (sent
//   again forever, it would hold back every later batch of its service). Anything
//   else (408, 429, 5xx, no answer): kept here and sent again.
//
//   Every batch carries `batchId`, a uuid of its own. A batch the website did not answer
//   2xx may still have been taken (a timeout after it was counted), so it is sent again unchanged, under the same
//   name, and the website counts a name once. Before, it was merged into the next batch and could count twice. A
//   website from before the name refuses it (400), and so drops every batch: the website's side must be live first.
//
// Counted in memory per project and sent every few seconds, as the website's own services do, so metering adds no
// work to a request. A batch the website did not take is kept and sent again first: a website outage costs a delay,
// not the counts, and nothing newer goes before it. While it waits, new counts wait apart, merged per project, for a
// batch of their own. What waits is bounded (projects, and entries per call); past the bound a new project's counts are
// dropped with a warning, never the memory.

const FLUSH_INTERVAL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_PROJECTS = 10_000;
const MAX_ENTRIES_PER_POST = 500;
const WARN_EVERY_MS = 60_000;

export interface WebsiteUsageOptions {
  websiteUrl: string;
  sharedSecret: string;
  fetch?: typeof fetch;
  maxProjects?: number;
  maxEntriesPerPost?: number;
  warn?: (message: string) => void;
}

export interface WebsiteUsageMeter extends UsageMeter {
  /** Sends what is waiting now; never throws (what was not taken waits for the next flush). */
  flush(): Promise<void>;
  /** Flushes every 15 seconds until `stop`. The timer never keeps the process alive. */
  start(): void;
  /** Stops the timer and sends what is waiting, for a clean shutdown. */
  stop(): Promise<void>;
  /** Request counts waiting to be sent (tests). */
  pending(): Record<string, UsageCounts>;
  /** Answered function calls (and hosted attempts, with `hostedMs`) waiting to be sent (tests). */
  pendingFunctionCalls(): Record<string, Waiting>;
}

/** What this service reports: its requests, and apart from them the function calls its endpoints answered. */
type UsageService = "backend" | "functions";
const SERVICES: readonly UsageService[] = ["backend", "functions"];

/** A project's counts waiting to be sent; `hostedMs` only on function calls, and only once a hosted attempt ran. */
type Waiting = UsageCounts & { hostedMs?: number };

/** One post to the website: its name, sent again with it until taken, and its entries, never changed once named. */
interface Batch {
  batchId: string;
  entries: [string, Waiting][];
}

function copyOf(waiting: Map<string, Waiting>): Record<string, Waiting> {
  return Object.fromEntries([...waiting].map(([projectId, counts]) => [projectId, { ...counts }]));
}

function add(into: Waiting, from: Waiting): void {
  into.requests += from.requests;
  into.accepted += from.accepted;
  into.rejected += from.rejected;
  into.bytes += from.bytes;
  if (from.hostedMs !== undefined) into.hostedMs = (into.hostedMs ?? 0) + from.hostedMs;
}

export function createWebsiteUsageMeter(options: WebsiteUsageOptions): WebsiteUsageMeter {
  const doFetch = options.fetch ?? fetch;
  const endpoint = new URL("/api/internal/backend/usage", options.websiteUrl).toString();
  const maxProjects = options.maxProjects ?? MAX_PROJECTS;
  const maxEntries = options.maxEntriesPerPost ?? MAX_ENTRIES_PER_POST;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  // Requests (service `backend`, the website's default) and answered function calls (service `functions`) wait
  // apart and go in batches of their own: a website that cannot take one service's batch now holds back only that
  // service, and the other's counts still arrive.
  const queues: Record<UsageService, Map<string, Waiting>> = { backend: new Map(), functions: new Map() };
  // Batches cut from a queue and not yet known taken, oldest first, each with its name: sent again exactly as they
  // are until the website answers 2xx. One cut at most (a queue is cut only when none waits), so this holds no more
  // than the queue's own bound.
  const unsent: Record<UsageService, Batch[]> = { backend: [], functions: [] };
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushing: Promise<void> | null = null;
  let lastWarning = 0;

  function warnOften(message: string): void {
    const now = Date.now();
    if (now - lastWarning < WARN_EVERY_MS) return;
    lastWarning = now;
    warn(`[backend] usage: ${message}`);
  }

  function keep(service: UsageService, projectId: string, counts: Waiting): void {
    const waiting = queues[service];
    const entry = waiting.get(projectId);
    if (entry) return add(entry, counts);
    if (waiting.size >= maxProjects) return warnOften(`more than ${maxProjects} projects waiting to be reported; a new one's counts were dropped`);
    waiting.set(projectId, { ...counts });
  }

  /**
   * Sends one batch: "taken" (2xx), "refused" (a 4xx but 408 and 429: the website will never take it as it is, so it
   * is dropped and said, never sent again) or "again" (anything else: kept and sent again). Never the secret, a
   * project or a body in a log.
   */
  async function send(service: UsageService, batch: Batch): Promise<"taken" | "refused" | "again"> {
    try {
      const response = await doFetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${options.sharedSecret}`, "content-type": "application/json" },
        body: JSON.stringify({
          batchId: batch.batchId,
          entries: batch.entries.map(([projectId, counts]) =>
            service === "backend" ? { projectId, ...counts } : { projectId, service, ...counts }
          ),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      await response.body?.cancel().catch(() => {});
      if (response.ok) return "taken";
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        // Said every time, never rate limited: counts are lost and someone must look (a contract mismatch, a website
        // without `batchId`).
        warn(
          `[backend] usage: the website refused a ${service} batch for good (HTTP ${response.status}); its ` +
            `${batch.entries.length} project entries were dropped (batch ${batch.batchId}) so later counts are not held back`
        );
        return "refused";
      }
      warnOften(`the website answered HTTP ${response.status}; the counts are kept and sent again`);
    } catch (err) {
      warnOften(`the website could not be reached (${err instanceof Error ? err.name : "error"}); the counts are kept and sent again`);
    }
    return "again";
  }

  async function flushNow(): Promise<void> {
    for (const service of SERVICES) {
      const batches = unsent[service];
      // Earlier batches first, as they are. New counts are cut into named batches only once every earlier batch is
      // taken: a batch is never changed after it is named, and never overtaken.
      if (!(await sendAll(service, batches))) continue;
      const waiting = queues[service];
      const entries = [...waiting];
      waiting.clear();
      for (let i = 0; i < entries.length; i += maxEntries) {
        batches.push({ batchId: randomUUID(), entries: entries.slice(i, i + maxEntries) });
      }
      await sendAll(service, batches);
    }
  }

  /** Sends the batches in order until one is to be sent again; true when none is (each taken, or refused for good). */
  async function sendAll(service: UsageService, batches: Batch[]): Promise<boolean> {
    while (batches.length > 0) {
      if ((await send(service, batches[0])) === "again") return false;
      batches.shift();
    }
    return true;
  }

  /** What waits to be sent, per project: the named batches not yet taken and the counts not yet in one. */
  function waitingOf(service: UsageService): Record<string, Waiting> {
    const all = new Map<string, Waiting>();
    for (const [projectId, counts] of [...unsent[service].flatMap((batch) => batch.entries), ...queues[service]]) {
      const entry = all.get(projectId);
      if (entry) add(entry, counts);
      else all.set(projectId, { ...counts });
    }
    return copyOf(all);
  }

  const meter: WebsiteUsageMeter = {
    record(projectId, request) {
      const counts: UsageCounts = { requests: 0, accepted: 0, rejected: 0, bytes: 0 };
      countRequest(counts, request);
      keep("backend", projectId, counts);
    },
    recordFunctionCall(projectId, call) {
      const counts: Waiting = { requests: 0, accepted: 0, rejected: 0, bytes: 0 };
      countFunctionCall(counts, call);
      // A hosted attempt's duration, in whole milliseconds; a studio endpoint's call carries none.
      if (call.hostedMs !== undefined) counts.hostedMs = Number.isFinite(call.hostedMs) && call.hostedMs > 0 ? Math.round(call.hostedMs) : 0;
      keep("functions", projectId, counts);
    },
    flush() {
      // One flush at a time: a slow website never has two batches of the same counts in flight.
      flushing ??= flushNow().finally(() => {
        flushing = null;
      });
      return flushing;
    },
    start() {
      if (timer) return;
      timer = setInterval(() => void meter.flush(), FLUSH_INTERVAL_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await meter.flush();
    },
    pending: () => waitingOf("backend"),
    pendingFunctionCalls: () => waitingOf("functions"),
  };
  return meter;
}
