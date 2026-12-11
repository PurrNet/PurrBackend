import type { HostedFailureReason } from "../ports.ts";

// Every hosted call of every project goes to one upstream, the Lambda API. If it is slow or down, calls must not pile
// up and hold this process's sockets and memory while sign-in and data wait. So: a cap on hosted calls in flight in this process (past it, refused at once, never queued), and a
// breaker for the platform as a whole, beside the per-project one.

/** How a call ended: answered (`ok`, or the function's own failure), or why not. */
export type HostedOutcome = "ok" | "function_error" | HostedFailureReason;

export interface HostedGuardOptions {
  /** Hosted calls in flight in this process at most. */
  maxInFlight: number;
  /**
   * One project's share of them: past it the project's next call is refused
   * `project_busy` while other projects still get slots. Absent: no share (tests of the rest).
   */
  maxPerProject?: number;
  /** Transport failures in the window that open the breaker, when they are at least half of the calls counted. */
  tripAfter: number;
  windowMs: number;
  /** How long it stays open before one call may try. */
  openMs: number;
  now: () => number;
}

export interface HostedSlot {
  /** Gives the slot back. Call once, however the call ended. */
  leave(outcome: HostedOutcome): void;
}

export interface HostedGuard {
  /**
   * A slot for one call of `projectId`; `busy` when too many are in flight; `project_busy` when the project holds its
   * share of them; `open` while the platform is failing. Never waits.
   */
  enter(projectId?: string): HostedSlot | "busy" | "project_busy" | "open";
}

export const HOSTED_GUARD_DEFAULTS = { maxInFlight: 256, maxPerProject: 32, tripAfter: 20, windowMs: 10_000, openMs: 5_000 } as const;

/**
 * Hosted calls at once per project and scope: counted across instances in the
 * `OpenCallStore` (`admit`), and in each process too, so a store that cannot answer leaves this bound per process,
 * never none. Past it, 429 `function_busy`. Lambda's reserved concurrency stays the hard backstop.
 */
export const HOSTED_CALLS_PER_SCOPE = 5;

/**
 * A player's own hosted calls at once in one scope, on one backend process: without it
 * one player, or anyone holding a leaked public key, could hold all `HOSTED_CALLS_PER_SCOPE` places and leave every
 * other player `function_busy`. Past it, 429 `function_player_busy`. Players' calls only: a game server's and the
 * backend's own (rules, schedules) are the studio's, held to the scope's cap alone.
 */
export const HOSTED_CALLS_PER_PLAYER = 2;

/**
 * How long a rule's delivery or a scheduled run waits in this process for one of its scope's `HOSTED_CALLS_PER_SCOPE`
 * places before it is refused `function_busy` like any call (and tried again as before). Waited before its grant is
 * minted, so the wait never shortens it; with a function's longest `timeoutMs` (15 s) on top, still well inside the
 * worker's two-minute lease, so a waiting delivery is never claimed twice.
 */
export const HOSTED_SLOT_WAIT_MS = 30_000;

/**
 * Hosted calls per project per hour on one backend process while the month's allowance cannot be checked (the website
 * does not answer): a meter that cannot be read means the per-process fallback, never no limit. About a free month's average hour (1,000,000 calls / 720 hours ≈ 1,389) per process: enough for a game
 * through a short outage, and a bound on what an outage can cost. Past it, 503 `hosting_allowance_unavailable`.
 */
export const HOSTED_UNVERIFIED_CALLS_PER_HOUR = 1_000;

/** At most this many outcomes are kept for the window. */
const MAX_OUTCOMES = 2_000;

/**
 * What an outcome says about the platform: `up` (it answered), `down` (no connection, or it failed), or nothing. A
 * timeout is usually the studio's slow code, a throttle is a limit, and neither says the platform is down.
 */
function health(outcome: HostedOutcome): "up" | "down" | null {
  if (outcome === "unreachable" || outcome === "failed") return "down";
  if (outcome === "timeout" || outcome === "throttled") return null;
  return "up";
}

export function createHostedGuard(options: HostedGuardOptions): HostedGuard {
  let inFlight = 0;
  /** Each project's calls in flight; a project with none is removed, so this is bounded by `maxInFlight`. */
  const byProject = new Map<string, number>();
  let outcomes: { at: number; down: boolean }[] = [];
  let openUntil = 0;
  let probing = false;

  function trim(at: number): void {
    const from = at - options.windowMs;
    if (outcomes.length > MAX_OUTCOMES || (outcomes.length > 0 && outcomes[0].at <= from)) {
      outcomes = outcomes.filter((o) => o.at > from).slice(-MAX_OUTCOMES);
    }
  }

  function note(outcome: HostedOutcome, wasProbe: boolean): void {
    const at = options.now();
    const said = health(outcome);
    if (wasProbe) {
      probing = false;
      if (said === "down") {
        openUntil = at + options.openMs;
        return;
      }
      if (said === "up") {
        openUntil = 0;
        outcomes = [];
      }
      // A timeout or throttle says nothing: the next call after the pause probes again.
      return;
    }
    if (said === null) return;
    outcomes.push({ at, down: said === "down" });
    trim(at);
    const down = outcomes.filter((o) => o.down).length;
    if (down >= options.tripAfter && down * 2 >= outcomes.length) {
      openUntil = at + options.openMs;
      outcomes = [];
    }
  }

  return {
    enter(projectId = "") {
      const at = options.now();
      // The project's share first: a project at it is refused whatever the breaker says, and never takes the probe.
      const mine = byProject.get(projectId) ?? 0;
      if (options.maxPerProject !== undefined && mine >= options.maxPerProject) return "project_busy";
      let probe = false;
      if (openUntil > 0) {
        if (at < openUntil || probing) return "open";
        // Half open: one call tries.
        probe = true;
        probing = true;
      }
      if (inFlight >= options.maxInFlight) {
        if (probe) probing = false;
        return "busy";
      }
      inFlight++;
      byProject.set(projectId, mine + 1);
      let left = false;
      return {
        leave(outcome) {
          if (left) return;
          left = true;
          inFlight--;
          const rest = (byProject.get(projectId) ?? 1) - 1;
          if (rest > 0) byProject.set(projectId, rest);
          else byProject.delete(projectId);
          note(outcome, probe);
        },
      };
    },
  };
}
