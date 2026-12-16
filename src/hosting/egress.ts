// The egress token. Every hosted function leaves the hosting
// network through one proxy, from the same shared addresses, so the proxy cannot tell studios apart by address. Each
// hosted call therefore carries a token the backend minted: the project, scope and call, the hosts that call may reach,
// and an expiry no later than any call's grant. The wrapper sends it as proxy authorization on each CONNECT.
//
// Signed with Ed25519 (Node's standard library): the proxy holds only the public key, so a proxy broken into can check
// tokens and never make one. The token is readable by the studio's code; that is fine, it names only its own hosts.
//
// `et_<payload>.<signature>`, the payload base64url JSON, the signature over the payload's text. Read in exactly one
// form: anything else, however it was signed, is not a token.

import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { MAX_GRANT_TTL_MS } from "../functions/grant.ts";

export const EGRESS_TOKEN_PREFIX = "et_";
/** No token lives longer than a call's grant may. */
export const MAX_EGRESS_TTL_MS = MAX_GRANT_TTL_MS;
/** The backend's own host and at most 10 a studio allows. */
export const MAX_EGRESS_HOSTS = 11;
/** What a studio may allow (PUT /api/admin/functions/hosts): few and short enough that a token always fits its bound. */
export const MAX_ALLOWED_HOSTS = 5;
export const MAX_ALLOWED_HOST_LENGTH = 100;
const MAX_TOKEN_LENGTH = 2048;
/** A lower-case DNS name with at least one dot: never an address, a port, a wildcard or a trailing dot. */
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ID_RE = /^[A-Za-z0-9_:.-]{1,128}$/;

// The fixed DER headers of an Ed25519 key: PKCS #8 for the private seed, SubjectPublicKeyInfo for the public key.
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

export interface EgressToken {
  projectId: string;
  scope: string;
  /** The call it was minted for: the proxy caps bytes per call. */
  callId: string;
  /** Exact host names the call may open a tunnel to, port 443 only. */
  hosts: string[];
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

export interface EgressKeys {
  privateKey: KeyObject;
  publicKey: KeyObject;
  /** The raw public key in hex: what the proxy is configured with (`PURR_PROXY_EGRESS_PUBLIC_KEY`). */
  publicKeyHex: string;
}

/** The backend's key pair from its 32-byte seed (`PURR_BACKEND_EGRESS_KEY`). */
export function egressKeysFromSeed(seed: Buffer): EgressKeys {
  if (seed.length !== 32) throw new Error("an egress key is 32 bytes");
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const publicKeyHex = publicKey.export({ format: "der", type: "spki" }).subarray(SPKI_ED25519.length).toString("hex");
  return { privateKey, publicKey, publicKeyHex };
}

/** The proxy's key: the raw 32-byte Ed25519 public key in hex. Anything else stops the start. */
export function egressPublicKeyFromHex(hex: string): KeyObject {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("an egress public key is 32 bytes in hex");
  return createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(hex, "hex")]), format: "der", type: "spki" });
}

/** Whether a host is one a token may name. */
export function isEgressHost(host: string): boolean {
  return HOST_RE.test(host) && isIP(host) === 0;
}

/**
 * Whether a host is one a studio may allow. Never one of PurrNet's own: every hosted function leaves from the same
 * address, so our services would take them all for one caller, and the backend is reached with its call's grant alone.
 */
export function isAllowableHost(host: string): boolean {
  return host.length <= MAX_ALLOWED_HOST_LENGTH && isEgressHost(host) && !/(^|\.)(purrnet\.dev|purrservers\.com)$/.test(host);
}

/**
 * The backend's host in a hosted call's token: its own public host, or none when it has no name a proxy could reach (a backend on this machine).
 */
export function egressHostsFor(publicUrl: string | null): string[] {
  if (!publicUrl) return [];
  const host = new URL(publicUrl).hostname.toLowerCase();
  return isEgressHost(host) ? [host] : [];
}

export function mintEgressToken(privateKey: KeyObject, token: EgressToken): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, p: token.projectId, s: token.scope, c: token.callId, h: token.hosts, e: token.expiresAt }),
    "utf8"
  ).toString("base64url");
  return `${EGRESS_TOKEN_PREFIX}${payload}.${sign(null, Buffer.from(payload, "utf8"), privateKey).toString("base64url")}`;
}

/**
 * The token a string carries, or null: not signed by the key, changed, in any other form, expired, or living longer
 * than any call may (`MAX_EGRESS_TTL_MS` from now). Every null is the same refusal.
 */
export function readEgressToken(publicKey: KeyObject, raw: string, nowMs: number): EgressToken | null {
  if (raw.length > MAX_TOKEN_LENGTH || !raw.startsWith(EGRESS_TOKEN_PREFIX)) return null;
  const [payload, signature, ...rest] = raw.slice(EGRESS_TOKEN_PREFIX.length).split(".");
  if (!payload || !signature || rest.length > 0 || !/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return null;
  let valid: boolean;
  try {
    valid = verify(null, Buffer.from(payload, "utf8"), publicKey, Buffer.from(signature, "base64url"));
  } catch {
    return null;
  }
  if (!valid) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const fields = parsed as Record<string, unknown>;
  if (Object.keys(fields).sort().join(",") !== "c,e,h,p,s,v") return null;
  const { v, p, s, c, h, e } = fields;
  if (v !== 1 || typeof p !== "string" || typeof s !== "string" || typeof c !== "string" || typeof e !== "number") return null;
  if (!ID_RE.test(p) || !ID_RE.test(s) || !ID_RE.test(c)) return null;
  if (!Array.isArray(h) || h.length > MAX_EGRESS_HOSTS || !h.every((host) => typeof host === "string" && isEgressHost(host))) return null;
  if (!Number.isFinite(e) || e <= nowMs || e > nowMs + MAX_EGRESS_TTL_MS) return null;
  return { projectId: p, scope: s, callId: c, hosts: [...(h as string[])], expiresAt: e };
}
