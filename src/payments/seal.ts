// The payment providers' secret settings (API keys, webhook secrets, private keys) at rest: sealed with the sealing
// key (`src/seal.ts`), the owner and provider bound in as additional data, so a sealed value copied to another
// project's or another provider's row does not open there. Never logged, never echoed: what is answered back is only
// which secrets are set. The context text is what it always was: settings sealed before the general key still open.

import { openText, readSealingKey, sealText } from "../seal.ts";

/** The key as configured (see `readSealingKey`); kept under this name for the payments code and its tests. */
export function readPaymentsKey(text: string): Buffer {
  return readSealingKey(text, "PURR_BACKEND_PAYMENTS_KEY");
}

function context(ownerId: string, provider: string): string {
  return `purr-backend-payments\n${ownerId}\n${provider}`;
}

/** The secrets sealed into one text; `{}` seals too (a row with no secret set). */
export function sealSecrets(key: Buffer, ownerId: string, provider: string, secrets: Readonly<Record<string, string>>): string {
  return sealText(key, context(ownerId, provider), JSON.stringify(secrets));
}

/**
 * The secrets of a sealed text. Throws when it does not open under this key, owner and provider (another key,
 * another row's text, a changed byte): a secret that cannot be read is never guessed at, and nothing is sent.
 */
export function openSecrets(key: Buffer, ownerId: string, provider: string, sealed: string): Record<string, string> {
  const parsed: unknown = JSON.parse(openText(key, context(ownerId, provider), sealed));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("sealed payment settings are not an object");
  const secrets: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed)) if (typeof value === "string") secrets[name] = value;
  return secrets;
}
