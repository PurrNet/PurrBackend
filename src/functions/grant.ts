// The call grant: what a studio's function acts with on the backend for
// the one player who called it. Minted by the backend for each call and handed to the endpoint in the signed request;
// accepted only on `/api/server/players/<that player>/...` of that project and scope, until it expires (the call's
// timeout and a few seconds). A function that leaks one leaks one player for a few seconds.
//
// Stateless, so any instance checks what another minted: `fg_<payload>.<mac>`, the payload base64url JSON, the mac an
// HMAC-SHA256 under a key derived from the sealing key for this purpose only. Nothing is stored, nothing to revoke;
// it ends with its expiry. Instances compare their clocks only here, over seconds: Fly's are synchronised far closer.

import { createHmac, timingSafeEqual } from "node:crypto";

export const GRANT_PREFIX = "fg_";
/** The longest a grant may live: the longest function timeout (15 s) and some room for its last write. */
export const MAX_GRANT_TTL_MS = 30_000;
const MAX_GRANT_LENGTH = 1024;

export interface FunctionGrant {
  projectId: string;
  scope: string;
  playerId: string;
  /**
   * The account of the id it was minted for: the id's newest deletion record when it was minted ('' for an id never
   * deleted). A write with it after a later deletion is refused (410), so a grant never outlives its account and
   * never writes into the next account of the same id.
   */
  generation: string;
  /** The call it was minted for (`call_...`), for logs and the endpoint's own dedupe. */
  callId: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  /**
   * Minted for a rule's call (no loops): what the function writes with it sets off no rules.
   * Signed with the rest, so a function cannot drop it.
   */
  fromRule?: boolean;
  /**
   * Minted for a call of a hosted function: it works
   * only while its call is open (`OpenCallStore`) and only on the routes hosted grants may use (`requireServer`).
   * Signed with the rest, so hosted code cannot drop it.
   */
  hosted?: boolean;
}

/** The key grants are made with: derived from the sealing key, used for nothing else. */
export function grantKey(sealingKey: Buffer): Buffer {
  return createHmac("sha256", sealingKey).update("purr-backend-function-grants-v1").digest();
}

function mac(key: Buffer, payload: string): Buffer {
  return createHmac("sha256", key).update(payload, "utf8").digest();
}

export function mintGrant(key: Buffer, grant: FunctionGrant): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 2, p: grant.projectId, s: grant.scope, pl: grant.playerId, g: grant.generation, c: grant.callId, e: grant.expiresAt, ...(grant.fromRule ? { r: 1 } : {}), ...(grant.hosted ? { h: 1 } : {}) }),
    "utf8"
  ).toString("base64url");
  return `${GRANT_PREFIX}${payload}.${mac(key, payload).toString("base64url")}`;
}

/**
 * The grant a token carries, or null: not one of ours (another key, a changed byte, the wrong form), expired, or
 * living longer than any grant may (`MAX_GRANT_TTL_MS` from now). Every null is the same answer to the caller.
 */
export function readGrant(key: Buffer, token: string, nowMs: number): FunctionGrant | null {
  if (token.length > MAX_GRANT_LENGTH || !token.startsWith(GRANT_PREFIX)) return null;
  const [payload, tag, ...rest] = token.slice(GRANT_PREFIX.length).split(".");
  if (!payload || !tag || rest.length > 0 || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{43}$/.test(tag)) return null;
  if (!timingSafeEqual(mac(key, payload), Buffer.from(tag, "base64url"))) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const { v, p, s, pl, g, c, e, r, h } = parsed ?? {};
  // Version 1 had no generation: it is refused, never read as "an id never deleted".
  if (v !== 2 || typeof p !== "string" || typeof s !== "string" || typeof pl !== "string" || typeof g !== "string" || typeof c !== "string" || typeof e !== "number") {
    return null;
  }
  if (r !== undefined && r !== 1) return null;
  if (h !== undefined && h !== 1) return null;
  if (!Number.isFinite(e) || e <= nowMs || e > nowMs + MAX_GRANT_TTL_MS) return null;
  return { projectId: p, scope: s, playerId: pl, generation: g, callId: c, expiresAt: e, ...(r === 1 ? { fromRule: true } : {}), ...(h === 1 ? { hosted: true } : {}) };
}
