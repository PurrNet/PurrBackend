// How the backend signs what it sends a studio's cloud code endpoint, and how the endpoint checks it (the C# package
// does the same): `PurrNet-Signature: t=<unix seconds>,k=<signing key id>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
// The endpoint picks the secret by `k` (so a new key can be added before the old one goes), refuses a `t` more than
// five minutes from its clock, and compares in constant time. Like Stripe's webhook signatures, on purpose: studios
// may already know the shape.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "purrnet-signature";
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export interface SigningKey {
  id: string;
  secret: string;
  createdAt: string;
}

/** A new signing key: `fk_` and 12 random bytes as its id, `fks_` and 32 random bytes as its secret. */
export function newSigningKey(at: string): SigningKey {
  return { id: `fk_${randomBytes(12).toString("base64url")}`, secret: `fks_${randomBytes(32).toString("base64url")}`, createdAt: at };
}

function mac(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

/** The header value for `body`, sent at `timestamp` (unix seconds), signed with `key`. */
export function signatureHeader(key: { id: string; secret: string }, timestamp: number, body: string): string {
  return `t=${timestamp},k=${key.id},v1=${mac(key.secret, timestamp, body)}`;
}

/**
 * Whether `header` signs `body` with one of `secrets` (by key id), within the tolerance of `nowSeconds`. What an
 * endpoint runs; here for the tests and as the reference the C# package matches.
 */
export function verifySignature(
  header: string | null,
  body: string,
  secrets: Readonly<Record<string, string>>,
  nowSeconds: number,
  toleranceSeconds = SIGNATURE_TOLERANCE_SECONDS
): boolean {
  if (!header) return false;
  const fields = new Map<string, string>();
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at <= 0) return false;
    const name = part.slice(0, at).trim();
    if (fields.has(name)) return false;
    fields.set(name, part.slice(at + 1).trim());
  }
  const t = fields.get("t");
  const k = fields.get("k");
  const v1 = fields.get("v1");
  if (!t || !k || !v1 || !/^\d{1,12}$/.test(t) || !/^[0-9a-f]{64}$/.test(v1)) return false;
  const timestamp = Number(t);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) return false;
  const secret = Object.hasOwn(secrets, k) ? secrets[k] : undefined;
  if (!secret) return false;
  return timingSafeEqual(Buffer.from(mac(secret, timestamp, body), "hex"), Buffer.from(v1, "hex"));
}
