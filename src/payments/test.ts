// The test store: a checkout provider with no store behind it, so a purchase can be tried end to end with no store
// account (`npm run demo`, the sample's shop, the tests). Every payment it reports is a sandbox one, so it never
// grants in the `production` scope, and it is not offered there at all.
//
// The flow is the checkout flow every real provider follows: `checkout` answers `{ type: "test" }`, and the client
// then calls `finish` with `{ "approve": true }` (paid) or `{ "approve": false }` (cancelled).

import { CLIENT_PLATFORMS, PaymentError, type PaymentProvider, type ProductPrices, type ProviderProblem } from "./types.ts";

/** The currency a test payment is recorded in when the product has a price in it; otherwise its first. */
const PREFERRED_CURRENCY = "USD";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What a test payment records as paid: the product's price in USD, or in its first currency. */
function paidOf(prices: ProductPrices | undefined): { amount: number; currency: string } | undefined {
  if (!prices) return undefined;
  const currency = PREFERRED_CURRENCY in prices ? PREFERRED_CURRENCY : Object.keys(prices).sort()[0];
  return currency === undefined ? undefined : { amount: prices[currency], currency };
}

export const testProvider: PaymentProvider = {
  id: "test",
  title: "Test store",
  flow: "checkout",
  platforms: CLIENT_PLATFORMS,
  sandboxOnly: true,
  settings: [],
  productSchema: {
    type: "object",
    title: "Test store",
    description:
      "Offered in the test store at the product's own prices (prices is required). Every purchase there is a sandbox one: it grants in every scope but production, where the test store is not offered. Takes no fields: {}.",
    additionalProperties: false,
    properties: {},
  },
  validateProduct(entry: unknown, prices: ProductPrices | undefined): ProviderProblem[] {
    const problems: ProviderProblem[] = [];
    if (!isObject(entry)) return [{ field: "", message: "Must be an object: {} offers the product in the test store." }];
    for (const field of Object.keys(entry)) problems.push({ field, message: "Unknown field: the test store takes none ({})." });
    if (!prices || Object.keys(prices).length === 0) problems.push({ field: "", message: "The test store sells at the product's own prices: give the product prices." });
    return problems;
  },
  checkoutInput(input) {
    const [field] = Object.keys(input);
    if (field !== undefined) throw new PaymentError(400, "unknown_field", "The test store's checkout takes no fields of its own");
    return {};
  },
  async checkout(_ctx, order) {
    return { next: { type: "test" }, storeRef: `test_${order.id}` };
  },
  async finish(_ctx, order, input) {
    const fields = Object.keys(input);
    if (fields.some((field) => field !== "approve") || typeof input.approve !== "boolean") {
      throw new PaymentError(400, "invalid_finish", 'The test store finishes with { "approve": true } (paid) or { "approve": false } (cancelled)');
    }
    if (!input.approve) return "failed";
    const paid = paidOf(order.product.prices);
    return { transactionId: `test_${order.id}`, orderId: order.id, sandbox: true, quantity: 1, ...(paid ? { paid } : {}) };
  },
  async testSettings() {
    return { ok: true, message: "The test store needs no settings: every purchase in it is a sandbox one, never granted in production." };
  },
};
