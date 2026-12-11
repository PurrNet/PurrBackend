// The payment providers this build offers. Adding one is its file in this folder and one line below; removing one
// is the reverse. A project's settings for a provider that is not listed are kept and ignored (it is simply not
// offered), and a stored catalog's product entries for it are dropped when the catalog is read (`validateItems`).

import { appleProvider } from "./apple.ts";
import { googlePlayProvider } from "./google-play.ts";
import { steamProvider } from "./steam.ts";
import { stripeProvider } from "./stripe.ts";
import { testProvider } from "./test.ts";
import type { PaymentProvider } from "./types.ts";
import { xsollaProvider } from "./xsolla.ts";

/** A provider's id: the key of `products[].stores` and of the settings. */
export const PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

export const PAYMENT_PROVIDERS: readonly PaymentProvider[] = [
  testProvider,
  steamProvider,
  appleProvider,
  googlePlayProvider,
  stripeProvider,
  xsollaProvider,
];

/**
 * Checks a list of providers once, at start: ids unique and well formed, the flow's methods present, settings named
 * once. A list that fails stops the start (fail closed), it is never served half right.
 */
export function checkProviders(providers: readonly PaymentProvider[]): void {
  const ids = new Set<string>();
  for (const p of providers) {
    if (!PROVIDER_ID_RE.test(p.id)) throw new Error(`payment provider id "${p.id}" is not ${PROVIDER_ID_RE.source}`);
    if (ids.has(p.id)) throw new Error(`payment provider "${p.id}" is listed twice`);
    ids.add(p.id);
    if (p.flow === "receipt" && (!p.redeem || !p.storeProductId)) throw new Error(`payment provider "${p.id}" is a receipt provider without redeem and storeProductId`);
    if (p.flow === "checkout" && !p.checkout) throw new Error(`payment provider "${p.id}" is a checkout provider without checkout`);
    if (p.flow === "checkout" && !p.finish && !p.webhook) throw new Error(`payment provider "${p.id}" has no way to learn a checkout was paid`);
    const names = new Set<string>();
    for (const field of p.settings) {
      if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/.test(field.name) || names.has(field.name)) throw new Error(`payment provider "${p.id}": setting "${field.name}"`);
      names.add(field.name);
    }
  }
}

checkProviders(PAYMENT_PROVIDERS);
