import type { RateLimiter } from "../ports.ts";

/** The most windows one process counts at once, of every subject and window length together. */
export const MAX_RATE_LIMIT_SUBJECTS = 50_000;

/** A cost is a whole number of requests, at least one: anything else is a bug in the caller, never free. */
export function checkedCost(cost: number): number {
  if (!Number.isSafeInteger(cost) || cost < 1) throw new Error(`Invalid rate limit cost ${cost}`);
  return cost;
}

type Window = { resetAt: number; count: number };

/**
 * Fixed-window counters in this process. Fine for one machine; a fleet needs a shared store.
 *
 * Bounded at `MAX_RATE_LIMIT_SUBJECTS` windows. Full of live windows, a new subject is refused (limited) until
 * one ends: dropping a live window instead would hand its used-up budget back, so a flood of new subjects would
 * reset everyone's limit. One map per window length, each in the order its windows started (a window that ends
 * and starts again is moved to the back), so within a map the order is also the order they end: the sweep of
 * ended windows reads from the front and stops at the first live one, never the whole map.
 */
export function createMemoryRateLimiter(now: () => number = Date.now): RateLimiter {
  const byLength = new Map<number, Map<string, Window>>();
  let size = 0;

  /** Removes every ended window; each removal is paid for once, by the window it removes. */
  const sweep = (at: number) => {
    for (const [length, windows] of byLength) {
      for (const [key, window] of windows) {
        // A clock that stepped back may leave a later window in front; the sweep only stops early then.
        if (window.resetAt > at) break;
        windows.delete(key);
        size--;
      }
      if (windows.size === 0) byLength.delete(length);
    }
  };
  /** Seconds until the first window of any length ends: when a refused newcomer may try again. */
  const firstEnd = (at: number) => {
    let soonest = Infinity;
    for (const windows of byLength.values()) {
      const first = windows.values().next().value as Window | undefined;
      if (first && first.resetAt < soonest) soonest = first.resetAt;
    }
    return Math.max(1, Math.ceil((soonest - at) / 1000));
  };

  return {
    async check(subject, limit, windowMs, cost = 1) {
      const spend = checkedCost(cost);
      const at = now();
      let windows = byLength.get(windowMs);
      let window = windows?.get(subject);
      if (!window || window.resetAt <= at) {
        if (window) {
          windows!.delete(subject);
          size--;
        }
        sweep(at);
        if (size >= MAX_RATE_LIMIT_SUBJECTS) return { limited: true, retryAfterSeconds: firstEnd(at) };
        windows = byLength.get(windowMs);
        if (!windows) byLength.set(windowMs, (windows = new Map()));
        window = { resetAt: at + windowMs, count: 0 };
        windows.set(subject, window);
        size++;
      }
      window.count += spend;
      if (window.count <= limit) return { limited: false, retryAfterSeconds: 0 };
      return { limited: true, retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - at) / 1000)) };
    },
  };
}
