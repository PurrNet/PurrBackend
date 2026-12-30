// Payment providers: one module per store (Steam, Apple, Google Play, Stripe, Xsolla, the test store), all behind
// this one interface. A provider only talks to its store: it checks a receipt, starts or finishes a checkout, and
// reads the store's notifications. It never grants anything, never reads a catalog or an inventory and never sees a
// player's session: the app does that, the same way for every provider.
//
// Adding a provider is one file in this folder and one line in `registry.ts`; removing one is the reverse. A
// project's settings for a provider whose code is gone are kept but ignored (it is simply not offered).

import { timingSafeEqual } from "node:crypto";

/**
 * Where a game runs, as the client says when it asks what it can offer (`GET /api/payments/options?platform=`).
 * Only used to choose what to show: it never decides whether a payment is accepted (a receipt is checked with its
 * store whatever the client claims).
 */
export type ClientPlatform = "steam" | "ios" | "android" | "web" | "desktop" | "editor";
export const CLIENT_PLATFORMS: readonly ClientPlatform[] = ["steam", "ios", "android", "web", "desktop", "editor"];

/**
 * How a purchase goes:
 * - `receipt`: the game buys with the store's own SDK (Unity IAP on Apple and Google) and sends us what the store
 *   returned; we check it with the store and grant (`redeem`).
 * - `checkout`: we start the order with the store (`checkout`), the player approves it in the store's own UI (the
 *   Steam overlay, a Stripe or Xsolla page), and then the client (`finish`) or the store (`webhook`) tells us it was
 *   paid; we check that with the store and grant.
 */
export type PaymentFlow = "receipt" | "checkout";

/** One setting a studio fills in for a provider (its credentials and ids), for the dashboard and the admin API. */
export interface ProviderSettingField {
  name: string;
  title: string;
  description: string;
  /** Stored sealed, never shown again (only "set"), never logged or echoed. Keys, secrets, private keys. */
  secret: boolean;
  /** Left out: the provider cannot be enabled. */
  required: boolean;
  /** A whole-value pattern the value must match (JavaScript syntax, anchored by the app). */
  pattern?: string;
  /** Longest value accepted, in characters. Default 512; a private key or certificate needs more. */
  maxLength?: number;
  /** Multi-line text (a PEM or JSON key file) rather than one line. */
  multiline?: boolean;
  /** A value the dashboard may show as an example. Never a real secret. */
  example?: string;
}

/** A problem with a product's entry for a provider (`products[].stores.<provider>`), named by its field. */
export interface ProviderProblem {
  /** The field of the entry, e.g. `productId`; empty for the entry as a whole. */
  field: string;
  message: string;
}

/** A price in the minor unit of its currency (cents), by ISO 4217 code in upper case: `{ "USD": 499 }`. */
export type ProductPrices = Readonly<Record<string, number>>;

/** A product as the catalog defines it, as a provider sees it: what money buys. */
export interface PaymentProduct {
  id: string;
  /** Shown in a store's checkout page and the player's order list. */
  title: string;
  description?: string;
  /** The product's own prices (checkout providers that take a price from us: Steam, Stripe, Xsolla, test). */
  prices?: ProductPrices;
  /** This provider's entry for the product, as validated by its `validateProduct`. */
  store: Readonly<Record<string, unknown>>;
}

/** What a provider needs from the app for one call. */
export interface ProviderContext {
  /** The studio's settings for this provider, unsealed: only the fields the provider declares. */
  settings: Readonly<Record<string, string>>;
  /** The only way out to the network (`PaymentHttp`). */
  http: PaymentHttp;
  now: () => Date;
  /**
   * Whether the scope is a production one. A provider never decides from this whether a payment counts (the app
   * does: a sandbox payment never grants in production); it only uses it to pick a store's sandbox or live API when
   * the store has both and the settings do not say.
   */
  production: boolean;
  /** Where this project's notifications for this provider arrive (`/api/webhooks/payments/<id>`), absolute. */
  webhookUrl: string;
  /** Where a web checkout sends the player back to when they are done (a page that says "return to the game"). */
  returnUrl: string;
  /**
   * A receipt redeem through a provider with `buyerToken`: the token of the player redeeming, in that provider's
   * format (`buyerTokenOf` in `app.ts`, the same one `GET /api/payments/options` hands that player). The provider
   * refuses a receipt that carries another token (`receipt_other_buyer`), and one that carries none when the settings
   * say `requireBuyerToken` (`receipt_buyer_missing`): `checkBuyer`. Absent elsewhere; absent on a redeem, every
   * receipt that carries a token is refused.
   */
  buyerToken?: string;
}

/**
 * How a receipt store carries the buyer token a game sets at purchase:
 * - `uuid`: a lower-case UUID (Apple's `appAccountToken`);
 * - `id64`: at most 64 URL-safe characters (Google Play's `obfuscatedExternalAccountId`).
 */
export type BuyerTokenFormat = "uuid" | "id64";

/** The setting every provider with a buyer token declares: refuse receipts bought without one. */
export const REQUIRE_BUYER_TOKEN_SETTING: ProviderSettingField = {
  name: "requireBuyerToken",
  title: "Require the buyer token",
  description:
    "true: a purchase is redeemed only if the game set the player's buyer token (GET /api/payments/options, buyerToken) " +
    "when it bought it, so a receipt can never be credited to another account. false or left out: a purchase without " +
    "one is still accepted (games built before they set it); one with another player's token is refused either way.",
  secret: false,
  required: false,
  pattern: "true|false",
  maxLength: 5,
  example: "true",
};

/**
 * Checks the buyer token a store's receipt carries (`carried`, as the store reported it; undefined or empty when the
 * purchase had none) against the redeeming player's (`ctx.buyerToken`). `uuid` tokens compare without case.
 */
export function checkBuyer(ctx: ProviderContext, carried: string | undefined, format: BuyerTokenFormat): void {
  if (carried === undefined || carried === "") {
    if (ctx.settings.requireBuyerToken === "true") {
      throw new PaymentError(400, "receipt_buyer_missing", "this purchase was made without the player's buyer token, which this game requires");
    }
    return;
  }
  const expected = ctx.buyerToken;
  const same = (a: string, b: string) => {
    const x = Buffer.from(format === "uuid" ? a.toLowerCase() : a);
    const y = Buffer.from(format === "uuid" ? b.toLowerCase() : b);
    return x.length === y.length && timingSafeEqual(x, y);
  };
  if (expected === undefined || !same(carried, expected)) {
    throw new PaymentError(400, "receipt_other_buyer", "this purchase was made for another player; nothing was granted");
  }
}

/** A payment the store confirmed, as the provider read it from the store (never from the client). */
export interface VerifiedPayment {
  /**
   * The store's id of the transaction, unique within the store: what makes a payment grant once. Apple's
   * `transactionId`, Google's `orderId` (a test purchase without one: the SHA-256 of its token), Steam's order id,
   * Stripe's Checkout Session id, Xsolla's transaction id.
   */
  transactionId: string;
  /**
   * The product as the store names it: the store's product id for a receipt (the app maps it to a catalog
   * product), or our order id for a checkout (`CheckoutOrder.id`, which the app looks up).
   */
  storeProductId?: string;
  orderId?: string;
  /** Bought in the store's sandbox or test mode: granted only outside the production scope. */
  sandbox: boolean;
  /** How many of the product (Apple and Google allow more than one; others 1). */
  quantity: number;
  /** What was paid, as the store reports it, for the order's record. Absent when the store does not say. */
  paid?: { amount: number; currency: string };
  /**
   * What the store says it charged for, to hold against what the checkout asked (`CheckoutAsked`): the price as asked
   * for (never converted to the player's currency), and the store's items; null for what the notice does not say. A
   * provider whose checkouts say `asked` gives it with every payment.
   */
  charged?: { price: { amount: number; currency: string } | null; items: { sku: string; quantity: number }[] | null };
}

/**
 * What a checkout asked its store to charge for, kept on the order: a payment of anything else is not granted by itself
 * (`paidAsAsked` in orders.ts). `price`: our own; `sku`: one of an item the store prices. `sandbox`: opened in the
 * store's test mode, whatever the settings say by the time it is paid.
 */
export interface CheckoutAsked {
  sandbox: boolean;
  price?: { amount: number; currency: string };
  sku?: string;
}

/** A checkout the app is starting: our order, the product, and who buys it. */
export interface CheckoutOrder {
  /** Our order id (`ord_...`): sent to the store as its reference, so its notification names it back. */
  id: string;
  product: PaymentProduct;
  /** The player id, for stores that want a user id (Xsolla). Opaque to the store; never a session. */
  playerId: string;
  /** The checkout request's provider-specific fields, as the provider's `checkoutInput` accepted them. */
  input: Readonly<Record<string, unknown>>;
  /**
   * The buyer's network address, only when a player's own request started the checkout (a server's address is not the
   * buyer's). Steam's web approval needs it. Sent only to a store that requires it; never kept on the order.
   */
  buyerAddress?: string;
}

/** What the client does next after starting a checkout. */
export type CheckoutNext =
  /** Open this page (Stripe, Xsolla) in a browser or web view; the store's notification finishes the order. */
  | { type: "open_url"; url: string }
  /** The Steam overlay opens by itself; once the player approves, the client calls `finish`. */
  | { type: "steam_overlay" }
  /** The test store: call `finish` with `{ "approve": true }` (or false to cancel). */
  | { type: "test" };

export interface CheckoutStarted {
  next: CheckoutNext;
  /** The store's own reference for the order (Steam's order id, a Stripe session id), kept on the order. */
  storeRef?: string;
  /** What `PaymentProvider.abandon` needs to close this checkout: kept sealed, in nothing a player or studio reads. */
  abandonRef?: string;
  /** What the store was asked to charge for, when its notice says what it charged for (`VerifiedPayment.charged`). */
  asked?: CheckoutAsked;
}

/** What a store's notification said, about one of our orders or one store transaction. */
export type WebhookEvent =
  /** Paid: finish this order (named by our id, from the reference we gave the store). */
  | { type: "paid"; orderId: string; payment: VerifiedPayment }
  /** The store took the money back: refund what this transaction granted. */
  | { type: "refunded"; transactionId: string }
  /** The checkout ended unpaid (expired, cancelled). */
  | { type: "failed"; orderId: string };

export type WebhookResult =
  /** The signature checked out. `events` may be empty (a notification we do not act on). */
  | { ok: true; events: WebhookEvent[]; reply?: { status: number; body?: unknown } }
  /** Not from the store (bad or missing signature, wrong project): answered with `status` and nothing acted on. */
  | { ok: false; status: number; reason: string; reply?: { status: number; body?: unknown } };

/** A refusal a provider makes about the caller's input or the store's answer, with a code from the README table. */
export class PaymentError extends Error {
  /** 400 bad input, 402 not paid, 409 the order's state, 502 the store failed or answered something unexpected. */
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface PaymentProvider {
  /** Lower case, `[a-z][a-z0-9-]*`: the key of `products[].stores` and of the settings. */
  id: string;
  title: string;
  flow: PaymentFlow;
  /** Where it is offered (`ClientPlatform`). */
  platforms: readonly ClientPlatform[];
  /**
   * Every payment it reports is a sandbox one (the test store): it is never offered in the `production` scope, and the
   * app refuses to start a checkout with it there. Optional; left out, the provider says per payment (`sandbox`).
   */
  sandboxOnly?: boolean;
  /**
   * Nobody has bought through it for real yet: it cannot be switched on until the operator names it
   * (`PURR_BACKEND_PAYMENTS_PROVIDERS`). Removed once it was tried against its live store.
   */
  untried?: boolean;
  /** The settings a studio fills in. */
  settings: readonly ProviderSettingField[];
  /**
   * JSON Schema of a product's entry for this provider (`products[].stores.<id>`), published inside the items schema.
   * An empty object schema means "offered here at the product's own prices".
   */
  productSchema: Readonly<Record<string, unknown>>;
  /** Problems with a product's entry (`productSchema` enforced); `prices` is the product's own prices. */
  validateProduct(entry: unknown, prices: ProductPrices | undefined): ProviderProblem[];
  /**
   * For a receipt provider whose store carries a token the game sets at purchase: its format. The app then hands each
   * player their token (`GET /api/payments/options`, `buyerToken`) and passes it to `redeem` (`ProviderContext.
   * buyerToken`), which refuses a receipt bought with another (`checkBuyer`). Such a provider declares
   * `REQUIRE_BUYER_TOKEN_SETTING` among its settings.
   */
  buyerToken?: BuyerTokenFormat;
  /** For a receipt provider: how its product entry names the store's product id (to map a receipt back). */
  storeProductId?(entry: Readonly<Record<string, unknown>>): string;
  /**
   * Receipt flow: checks `receipt` (as the client sent it; the provider bounds and validates it) with the store and
   * returns the payment. Throws `PaymentError` for a receipt that is malformed, not ours, not paid or revoked.
   * Must check the receipt is for this studio's app (bundle id, package name) from `settings`.
   */
  redeem?(ctx: ProviderContext, receipt: unknown): Promise<VerifiedPayment>;
  /**
   * Receipt flow, optional: tells the store the purchase was delivered (Google Play: consume it). Called only after
   * the app granted it, or found it granted to this player already, so a grant that is refused leaves the purchase
   * unconsumed for the store to refund. A failure here never undoes the grant: the app keeps it on the order and its
   * sweep calls this again (`App.retryFulfillments`) with the same payment and receipt, as does the next redeem of the
   * same receipt. So it must be safe to call more than once. Throws `PaymentError` (or anything) on failure.
   */
  fulfill?(ctx: ProviderContext, payment: VerifiedPayment, receipt: unknown): Promise<void>;
  /** Checkout flow: the provider's extra fields of a checkout request (Steam: the Steam ticket); unknown ones refused. */
  checkoutInput?(input: Readonly<Record<string, unknown>>): Record<string, unknown>;
  /** Checkout flow: starts the order with the store. */
  checkout?(ctx: ProviderContext, order: CheckoutOrder): Promise<CheckoutStarted>;
  /**
   * Checkout flow, when the client finishes it (Steam, test): checks with the store that the order was paid.
   * "pending": not yet; "failed": the player cancelled or the store refused.
   */
  finish?(
    ctx: ProviderContext,
    order: { id: string; storeRef: string | null; product: PaymentProduct },
    input: Readonly<Record<string, unknown>>
  ): Promise<VerifiedPayment | "pending" | "failed">;
  /**
   * With `finish`, for a store that takes the money when `finish` asks it to and tells nobody else (Steam): asks how the
   * order stands, changing nothing. The app keeps every order it lets `finish` capture until it knows how that went; one
   * it does not know of (our failure, a deploy, a lost answer) its sweep asks about here. "pending": not paid, may still
   * be; "failed": never will be. Throws `PaymentError` (or anything) when the store did not say.
   */
  settle?(ctx: ProviderContext, order: { id: string; storeRef: string | null; product: PaymentProduct }): Promise<VerifiedPayment | "pending" | "failed">;
  /**
   * Checkout flow, for a store that never says a page was left unpaid (Xsolla): closes the checkout at the store, so
   * nobody can pay on it any more. `ref` is the checkout's `abandonRef`. "ended": the store said it is closed and unpaid,
   * the only answer that frees its place in a product's limit; "open": a payment has begun on it. Called by the app's
   * sweep once the order is `ORDER_PENDING_MS` old, and again later after "open" or a failure, so it must be safe to call
   * more than once. Throws `PaymentError` (or anything) when the store did not say.
   */
  abandon?(ctx: ProviderContext, ref: string): Promise<"ended" | "open">;
  /** A store's notification: checks its signature with the settings first, then reads it. Never throws on bad input. */
  webhook?(ctx: ProviderContext, body: Buffer, headers: Headers): Promise<WebhookResult>;
  /**
   * The dashboard's "Test" button: checks the settings work against the store, changing nothing there.
   * Answers a message a person reads (never a secret).
   */
  testSettings?(ctx: ProviderContext): Promise<{ ok: true; message: string } | { ok: false; message: string }>;
  /**
   * Optional one-time setup done for the studio when they save the settings, so they need not do it in the store's
   * own dashboard (Stripe: create the webhook endpoint and keep its signing secret). Returns settings to add, and what
   * to remove once they are saved (`retire`: Stripe's older endpoints). Setup itself only adds: what is in use stays
   * until its replacement is stored, so a save that fails leaves the settings that were working.
   */
  setup?(ctx: ProviderContext): Promise<{ settings: Record<string, string>; retire?: () => Promise<void> }>;
}

// ---------------------------------------------------------------------------
// The network, as the providers see it
// ---------------------------------------------------------------------------

export interface PaymentHttpRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Always https, to the provider's own fixed hosts: a provider never builds a host from input. */
  url: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export interface PaymentHttpResponse {
  status: number;
  headers: Headers;
  body: Buffer;
}

/**
 * The one way providers reach a store. The real one (`main.ts`) is `fetch` with a timeout, https only, and a cap on
 * the answer's size; tests give a fake that answers like the store. Throws when the store cannot be reached.
 */
export type PaymentHttp = (request: PaymentHttpRequest) => Promise<PaymentHttpResponse>;

/** A field name the caller sent, as an error may name it: quoted when short and plain, otherwise not named at all. */
export function namedField(field: string): string {
  return /^[A-Za-z0-9_]{1,32}$/.test(field) ? `"${field}"` : "that field";
}

/** Reads a JSON answer from a store, or throws a 502 that says only that the store answered something unexpected. */
export function storeJson(response: PaymentHttpResponse, store: string): unknown {
  try {
    return JSON.parse(response.body.toString("utf8"));
  } catch {
    throw new PaymentError(502, "store_unavailable", `${store} answered something unexpected`);
  }
}
