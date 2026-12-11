import { fileDownloadOwner, type FileDownloadCount, type FileDownloadStore } from "./ports.ts";

// A project's file downloads per UTC month (README, "Default limits": `maxFileDownloadBytesPerProjectMonth`): what keeps
// a project from being used as a free file host, since storage is capped but downloads would not be.
//
// No download waits on a write, and few wait on a read: each instance keeps, per project, the month's total it last
// read from the shared store (read again once it is `refreshMs` old, one read per project at a time) and adds what it
// served since, flushed and not. Its counts go to the store in one batch every few seconds (`flush`, main.ts's timer,
// and at shutdown). So this instance's own downloads are seen at once; another instance's within `refreshMs` plus that
// instance's flush interval. What can go past the budget is that: other instances' downloads in that window. A download
// reserves its size when it is admitted (`check`: refused when it would go past the budget), so downloads admitted at
// once on one instance never pass against the same remaining bytes, and gives back what it
// did not send (a failure, a client that went away) from what is not flushed yet. Nothing that answered 200 is left
// uncounted: a failed flush keeps its counts and sends them again.

/** A month's counts this instance has not yet seen in the store's total: read, then served since. */
interface Known {
  month: string;
  /** The store's total for the month when it was last read. */
  total: number;
  /** When that read was started (ms, the app's clock). */
  readAt: number;
  /** Bytes this instance added to the store since that read started: maybe in `total` too, so counted at most twice. */
  flushedSince: number;
}

export interface FileDownloadBudgetOptions {
  store: FileDownloadStore;
  /** The budget per project and month, in bytes. */
  limit: number;
  now: () => Date;
  /** How old the month's total may be before it is read again (`FILE_DOWNLOAD_REFRESH_MS`). */
  refreshMs: number;
  /** Where the 80% and 100% notices go (ops alert on them). */
  warn?: (message: string) => void;
}

/**
 * A download's bytes, counted to its project's month from the moment it was admitted (`check`). `settle` says how many
 * it ended up sending, once: the rest is given back. Given back only from what this instance has not flushed yet; what
 * was flushed stays counted (only ever counting more, like a retried flush).
 */
export interface FileDownloadReservation {
  /** The body is another size than admitted (a replacement read instead): counted as that size from now. */
  resize(bytes: number): void;
  /** The download is over with `sent` bytes sent (0: none, it failed or was refused); the rest is given back. Once. */
  settle(sent: number): void;
}

export type FileDownloadVerdict = { allowed: true; reservation: FileDownloadReservation } | { allowed: false; resetsAt: Date };

export interface FileDownloadBudget {
  /**
   * Whether the project may serve a body of `bytes` now, and if so its reservation: refused when its month's total as
   * this instance knows it, with this body, would be past the budget (so downloads admitted at
   * once never all pass against the same remaining bytes). The bytes are counted at once, so the next check sees them.
   * Reads the store only when the total it has is `refreshMs` old (or of another month); throws when that read fails (a
   * failure of ours: 5xx, never a download served uncounted against an unknown total).
   */
  check(projectId: string, bytes: number): Promise<FileDownloadVerdict>;
  /** Counts a body served (its bytes) to the project's month; never waits and never fails. */
  record(projectId: string, bytes: number): void;
  /** Adds what was counted to the store. One flush at a time; a failed one keeps its counts for the next, and throws. */
  flush(): Promise<void>;
}

/** The UTC month of a time, `YYYY-MM`. */
export function downloadMonth(at: Date): string {
  return at.toISOString().slice(0, 7);
}

/** When the UTC month after `at`'s starts. */
export function nextDownloadMonth(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1));
}

const keyOf = (projectId: string, month: string) => `${projectId}\n${month}`;

export function createFileDownloadBudget(options: FileDownloadBudgetOptions): FileDownloadBudget {
  const { store, limit, now, refreshMs } = options;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const known = new Map<string, Known>();
  /** Reads under way, per project, with what was flushed while each ran (maybe in its answer, maybe not). */
  const reads = new Map<string, { month: string; flushedDuring: number; done: Promise<Known> }>();
  /** Counted, not yet added to the store, per project and month. */
  const pending = new Map<string, FileDownloadCount>();
  /** Being added now (one flush at a time): still counted here until the store took them. */
  let sending: FileDownloadCount[] = [];
  let flushing: Promise<void> | null = null;
  /** The highest notice given per project and month (80 or 100), so each is said once by this instance. */
  const told = new Map<string, number>();

  function unflushed(projectId: string, month: string): number {
    let bytes = pending.get(keyOf(projectId, month))?.bytes ?? 0;
    for (const entry of sending) if (entry.projectId === projectId && entry.month === month) bytes += entry.bytes;
    return bytes;
  }

  function usedOf(projectId: string, month: string): number {
    const entry = known.get(keyOf(projectId, month));
    const read = entry ? entry.total + entry.flushedSince : 0;
    return read + unflushed(projectId, month);
  }

  // Keyed by project and month: an older month's slow read, answering after the newer
  // month's, never replaces what is known of the newer month.
  function fresh(projectId: string, month: string): Promise<Known> {
    const key = keyOf(projectId, month);
    const running = reads.get(key);
    if (running) return running.done;
    const readAt = now().getTime();
    const read = {
      month,
      flushedDuring: 0,
      done: store.total(projectId, month).then(
        (total) => {
          const entry: Known = { month, total, readAt, flushedSince: read.flushedDuring };
          known.set(key, entry);
          return entry;
        },
      ).finally(() => {
        if (reads.get(key) === read) reads.delete(key);
      }),
    };
    reads.set(key, read);
    return read.done;
  }

  function count(projectId: string, month: string, bytes: number): void {
    const key = keyOf(projectId, month);
    const entry = pending.get(key);
    if (entry) entry.bytes += bytes;
    else pending.set(key, { projectId, month, bytes });
  }

  /** Takes back up to `bytes` of what this instance has not flushed yet; what was flushed stays counted. */
  function giveBack(projectId: string, month: string, bytes: number): void {
    const key = keyOf(projectId, month);
    const entry = pending.get(key);
    if (!entry || !(bytes > 0)) return;
    entry.bytes -= Math.min(bytes, entry.bytes);
    if (entry.bytes === 0) pending.delete(key);
  }

  function notice(projectId: string, month: string): void {
    const used = usedOf(projectId, month);
    const level = used >= limit ? 100 : used >= limit * 0.8 ? 80 : 0;
    const key = keyOf(projectId, month);
    if (level === 0 || (told.get(key) ?? 0) >= level) return;
    told.set(key, level);
    warn(
      `[backend] project=${projectId} file downloads at ${level}% of the monthly fair-use budget ` +
        `(${used} of ${limit} bytes, month ${month}${level === 100 ? "; downloads are refused until the month turns" : ""})`
    );
  }

  /** Forgets what belongs to months that are over: bounded by the projects that downloaded this month. */
  function forgetOld(month: string): void {
    for (const [key, entry] of known) if (entry.month !== month) known.delete(key);
    for (const key of told.keys()) if (!key.endsWith(`\n${month}`)) told.delete(key);
  }

  async function flushNow(): Promise<void> {
    if (pending.size === 0) return;
    sending = [...pending.values()];
    pending.clear();
    try {
      await store.add(sending);
    } catch (err) {
      // Kept, and sent again with the next flush: never lost, at worst counted twice (`FileDownloadStore.add`).
      for (const entry of sending) {
        const key = keyOf(entry.projectId, entry.month);
        const waiting = pending.get(key);
        if (waiting) waiting.bytes += entry.bytes;
        else pending.set(key, { ...entry });
      }
      sending = [];
      throw err;
    }
    for (const entry of sending) {
      const key = keyOf(entry.projectId, entry.month);
      const entryKnown = known.get(key);
      if (entryKnown) entryKnown.flushedSince += entry.bytes;
      const read = reads.get(key);
      if (read) read.flushedDuring += entry.bytes;
    }
    sending = [];
    forgetOld(downloadMonth(now()));
  }

  return {
    async check(projectId, bytes) {
      const at = now();
      const month = downloadMonth(at);
      const entry = known.get(keyOf(projectId, month));
      if (!entry || at.getTime() - entry.readAt >= refreshMs) await fresh(projectId, month);
      // From here to the count, nothing waits: two checks at once are decided one after the other.
      const size = Math.max(0, bytes);
      if (usedOf(projectId, month) + size > limit) {
        notice(projectId, month);
        return { allowed: false, resetsAt: nextDownloadMonth(at) };
      }
      // Counted under the month it was admitted in, whatever the clock says when it settles.
      count(projectId, month, size);
      notice(projectId, month);
      let counted = size;
      let settled = false;
      return {
        allowed: true,
        reservation: {
          resize(next) {
            if (settled || !(next >= 0) || next === counted) return;
            if (next > counted) count(projectId, month, next - counted);
            else giveBack(projectId, month, counted - next);
            counted = next;
            notice(projectId, month);
          },
          settle(sent) {
            if (settled) return;
            settled = true;
            giveBack(projectId, month, counted - Math.min(counted, Math.max(0, sent)));
          },
        },
      };
    },
    record(projectId, bytes) {
      if (!(bytes > 0)) return;
      const month = downloadMonth(now());
      count(projectId, month, bytes);
      notice(projectId, month);
    },
    flush() {
      flushing ??= flushNow().finally(() => {
        flushing = null;
      });
      return flushing;
    },
  };
}

/** The counts in memory: for tests, and for an app given no store (one instance's own, lost on a restart). */
export function createMemoryFileDownloadStore(): FileDownloadStore {
  const counts = new Map<string, number>();
  return {
    async add(entries) {
      for (const entry of entries) {
        const key = keyOf(fileDownloadOwner(entry.projectId), entry.month);
        counts.set(key, (counts.get(key) ?? 0) + entry.bytes);
      }
    },
    async total(projectId, month) {
      return counts.get(keyOf(fileDownloadOwner(projectId), month)) ?? 0;
    },
  };
}
