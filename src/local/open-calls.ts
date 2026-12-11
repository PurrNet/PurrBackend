import type { OpenCallStore } from "../ports.ts";

// The hosted calls open now, in this process: right for one machine (development, tests, a single instance). A fleet
// needs the shared one (`src/valkey/open-calls.ts`): a grant used on another instance than the one that made its call
// would be refused there, which is safe but breaks the function.

/** The most calls one process holds open at once: past it a new call is refused (not made), never an old one dropped. */
export const MAX_OPEN_CALLS = 100_000;
const CALL_ID_RE = /^call_[A-Za-z0-9_-]{1,64}$/;

export function checkedCall(callId: string, ttlMs?: number): void {
  if (!CALL_ID_RE.test(callId)) throw new Error("Invalid call id");
  if (ttlMs !== undefined && (!Number.isSafeInteger(ttlMs) || ttlMs < 1)) throw new Error("Invalid call lifetime");
}

/** An owner id as admission keys it (`project:<id>:scope:<scope>`): bounded, printable, never empty. */
export function checkedAdmission(ownerId: string, limit?: number): void {
  if (typeof ownerId !== "string" || ownerId.length === 0 || ownerId.length > 512 || !/^[\x21-\x7e]+$/.test(ownerId)) {
    throw new Error("Invalid owner id");
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid limit");
}

export function createMemoryOpenCalls(now: () => number = Date.now): OpenCallStore {
  /** Call id to when it ends at the latest, in the order opened (lifetimes are close, so roughly the order they end). */
  const open = new Map<string, number>();
  /**
   * Each scope's admitted calls, each with when its place ends at the latest; a scope with none is removed. A call
   * closed without a release (given up on while the platform may still run it) keeps its place to that end.
   */
  const scopes = new Map<string, Map<string, number>>();

  const sweep = (at: number) => {
    for (const [id, endsAt] of open) {
      if (endsAt > at) break;
      open.delete(id);
    }
  };

  const openOne = (callId: string, ttlMs: number) => {
    const at = now();
    sweep(at);
    if (open.size >= MAX_OPEN_CALLS) {
      // A few long calls in front can hide ended ones behind them: look at every one before refusing.
      for (const [id, endsAt] of open) if (endsAt <= at) open.delete(id);
      if (open.size >= MAX_OPEN_CALLS) throw new Error("Too many hosted calls are open");
    }
    open.set(callId, at + ttlMs);
  };

  return {
    async open(callId, ttlMs) {
      checkedCall(callId, ttlMs);
      openOne(callId, ttlMs);
    },
    async admit(ownerId, callId, ttlMs, limit) {
      checkedCall(callId, ttlMs);
      checkedAdmission(ownerId, limit);
      const at = now();
      if (scopes.size >= MAX_OPEN_CALLS) {
        // Scopes whose calls all ran out without a release: dropped before one more is kept.
        for (const [owner, ids] of scopes) {
          for (const [id, endsAt] of ids) if (endsAt <= at) ids.delete(id);
          if (ids.size === 0) scopes.delete(owner);
        }
      }
      const admitted = scopes.get(ownerId) ?? new Map<string, number>();
      // A call that ended without a release (its lifetime ran out) holds no place.
      for (const [id, endsAt] of admitted) if (endsAt <= at) admitted.delete(id);
      if (admitted.size >= limit) return false;
      openOne(callId, ttlMs);
      admitted.set(callId, at + ttlMs);
      scopes.set(ownerId, admitted);
      return true;
    },
    async release(ownerId, callId) {
      checkedCall(callId);
      checkedAdmission(ownerId);
      open.delete(callId);
      const admitted = scopes.get(ownerId);
      admitted?.delete(callId);
      if (admitted && admitted.size === 0) scopes.delete(ownerId);
    },
    async close(callId) {
      checkedCall(callId);
      open.delete(callId);
    },
    async isOpen(callId) {
      checkedCall(callId);
      return (open.get(callId) ?? 0) > now();
    },
  };
}
