// Secrets at rest (payment providers' keys, cloud code signing secrets): sealed with AES-256-GCM under
// `PURR_BACKEND_SEALING_KEY` (read from `PURR_BACKEND_PAYMENTS_KEY` while that older name is still set). The caller
// binds in what the value belongs to (purpose, owner, name) as additional data, so a sealed value copied to another
// row, project or purpose does not open there. Never logged, never echoed.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key as configured: 32 bytes, as 64 hex characters or as base64 (padded or not, standard or url-safe). */
export function readSealingKey(text: string, name = "PURR_BACKEND_SEALING_KEY"): Buffer {
  const value = text.trim();
  const bytes = /^[0-9a-fA-F]{64}$/.test(value)
    ? Buffer.from(value, "hex")
    : /^[A-Za-z0-9+/_-]{43}=?$/.test(value)
      ? Buffer.from(value.replace(/-/g, "+").replace(/_/g, "/"), "base64")
      : Buffer.alloc(0);
  // Never echoed: the value is the key.
  if (bytes.length !== KEY_BYTES) throw new Error(`${name} must be 32 bytes, as 64 hex characters or base64`);
  return bytes;
}

/** `text` sealed for `context` (what it belongs to; it must be given again, exactly, to open it). */
export function sealText(key: Buffer, context: string, text: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));
  const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return [VERSION, iv.toString("base64url"), sealed.toString("base64url"), cipher.getAuthTag().toString("base64url")].join(".");
}

/**
 * The text sealed for `context`. Throws when it does not open under this key and context (another key, another row's
 * text, a changed byte): a secret that cannot be read is never guessed at.
 */
export function openText(key: Buffer, context: string, sealed: string): string {
  const [version, iv, body, tag, ...rest] = sealed.split(".");
  if (version !== VERSION || rest.length > 0 || !iv || body === undefined || !tag) throw new Error("a sealed value in an unknown form");
  // GCM takes tags as short as 4 bytes unless told otherwise: a shortened tag would cut a forger's work from 2^128
  // tries to 2^32. Ours are always the full 16.
  const authTag = Buffer.from(tag, "base64url");
  if (authTag.length !== TAG_BYTES) throw new Error("a sealed value in an unknown form");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(context, "utf8"));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
}
