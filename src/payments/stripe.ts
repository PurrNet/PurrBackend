// Stripe: web checkout. We create a Checkout Session at the product's own price (or a Stripe price the studio
// names), the player pays on Stripe's page, and Stripe's signed notification tells us it was paid, expired or
// refunded. The studio pastes one secret key; `setup` creates the webhook endpoint and keeps its signing secret.
//
// Checked against Stripe's API reference on 2026-11-20 (API version below): Checkout Sessions create and list,
// webhook endpoints create (its `secret` is only in the create answer), list and delete, webhook signatures
// (`Stripe-Signature: t=...,v1=...`, HMAC-SHA256 over `${t}.${body}`, unknown entries ignored), the balance.

import { createHmac, timingSafeEqual } from "node:crypto";
import { currencyDecimals, fromStoreAmount, toStoreAmount } from "./currency.ts";
import {
  PaymentError,
  storeJson,
  type CheckoutOrder,
  type CheckoutStarted,
  type PaymentProvider,
  type ProductPrices,
  type ProviderContext,
  type ProviderProblem,
  type WebhookEvent,
  type WebhookResult,
} from "./types.ts";

/** Pinned so the answers and the events (the endpoint is created with it too) keep the shape read here. */
export const STRIPE_VERSION = "2026-11-18.endive";

const API = "https://api.stripe.com/v1";
/** Stripe's own default tolerance for a signature's timestamp, applied both ways. */
const SIGNATURE_TOLERANCE_S = 300;
const MAX_SIGNATURE_HEADER = 4096;
/** Stripe accepts 30 minutes to 24 hours; an hour leaves room for a slow player and for clock skew. */
const SESSION_LIFETIME_S = 3600;
/** The currency picked when the client names none and the product has several. Then the rest, sorted. */
const PREFERRED_CURRENCIES = ["USD", "EUR", "GBP"];
/** Marks the webhook endpoints we made, so a re-save only ever removes our own. */
const ENDPOINT_MARK = "purrnet_backend";
const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "checkout.session.expired",
  "charge.refunded",
  // A chargeback is a dispute, never a `charge.refunded`.
  "charge.dispute.closed",
];

const SECRET_KEY_PATTERN = "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{8,250}";
const WEBHOOK_SECRET_PATTERN = "whsec_[A-Za-z0-9+/=_-]{16,250}";
const RETURN_URL_PATTERN = "https://[^\\s<>\"]{1,500}";
const PRICE_ID = /^price_[A-Za-z0-9]{1,200}$/;
const ORDER_ID = /^ord_[A-Za-z0-9_-]{1,64}$/;
const SESSION_ID = /^cs_(?:test|live)_[A-Za-z0-9]{1,250}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9]{1,250}$/;
const ENDPOINT_ID = /^we_[A-Za-z0-9]{1,250}$/;
const CURRENCY = /^[A-Za-z]{3}$/;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What every call here needs of a restricted key: checkouts, the webhook endpoint made on save, the Test button. */
const RESTRICTED_KEY_NEEDS = "a restricted key needs Checkout Sessions (write), Webhook Endpoints (write) and Balance (read)";

function secretKey(ctx: ProviderContext): string {
  const key = ctx.settings.secretKey;
  if (!key || !new RegExp(`^(?:${SECRET_KEY_PATTERN})$`).test(key)) {
    throw new PaymentError(503, "payments_unavailable", "Stripe has no valid secret key set");
  }
  return key;
}

/**
 * One call to Stripe. The key goes only in the Authorization header; no message here ever carries it, nor
 * anything Stripe said (its error messages can quote the key, masked or not).
 */
async function stripeCall(
  ctx: ProviderContext,
  method: "GET" | "POST" | "DELETE",
  path: string,
  options: { form?: [string, string][]; idempotencyKey?: string } = {}
): Promise<Json> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey(ctx)}`,
    "Stripe-Version": STRIPE_VERSION,
  };
  if (options.form) headers["Content-Type"] = "application/x-www-form-urlencoded";
  if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
  let response;
  try {
    response = await ctx.http({
      method,
      url: `${API}${path}`,
      headers,
      body: options.form ? new URLSearchParams(options.form).toString() : undefined,
    });
  } catch {
    throw new PaymentError(502, "store_unavailable", "Stripe could not be reached");
  }
  if (response.status < 200 || response.status >= 300) {
    throw new PaymentError(502, "store_unavailable", `Stripe refused the request (HTTP ${response.status})`);
  }
  const body = storeJson(response, "Stripe");
  if (!isObject(body)) throw new PaymentError(502, "store_unavailable", "Stripe answered something unexpected");
  return body;
}

// Where Stripe's unit is not the currency's own smallest one (docs.stripe.com/currencies): the króna and the Ugandan
// shilling are taken as if they had two decimals, the ariary as if it had none.
const STRIPE_DECIMALS: Readonly<Record<string, number>> = { ISK: 2, UGX: 2, MGA: 0 };

function stripeDecimals(currency: string): number {
  return Object.hasOwn(STRIPE_DECIMALS, currency) ? STRIPE_DECIMALS[currency] : currencyDecimals(currency);
}

/** The currency to charge in: the client's choice when the product has it, else USD, EUR, GBP, then any. */
function pickCurrency(prices: ProductPrices, wanted: unknown): string {
  if (typeof wanted === "string") {
    if (!Object.hasOwn(prices, wanted)) {
      throw new PaymentError(400, "currency_unavailable", "This product has no price in the currency asked for");
    }
    return wanted;
  }
  const preferred = PREFERRED_CURRENCIES.find((code) => Object.hasOwn(prices, code));
  return preferred ?? Object.keys(prices).sort()[0];
}

function lineItem(order: CheckoutOrder): [string, string][] {
  const priceId = order.product.store.priceId;
  // A Stripe price decides its own currency (and its own `currency_options`); a currency the client asks for
  // cannot be checked against it here, so it is left to Stripe's page.
  if (typeof priceId === "string" && PRICE_ID.test(priceId)) {
    return [
      ["line_items[0][price]", priceId],
      ["line_items[0][quantity]", "1"],
    ];
  }
  const prices = order.product.prices;
  if (!prices || Object.keys(prices).length === 0) {
    throw new PaymentError(400, "currency_unavailable", "This product has no price to sell it at on Stripe");
  }
  const currency = pickCurrency(prices, order.input.currency);
  const amount = prices[currency];
  if (!Number.isSafeInteger(amount) || amount < 1) {
    throw new PaymentError(400, "currency_unavailable", "This product has no valid price in that currency");
  }
  const unitAmount = toStoreAmount(amount, currency, stripeDecimals(currency));
  if (unitAmount === null) {
    throw new PaymentError(400, "currency_unavailable", "Stripe cannot charge this product's price in that currency exactly");
  }
  const item: [string, string][] = [
    ["line_items[0][quantity]", "1"],
    ["line_items[0][price_data][currency]", currency.toLowerCase()],
    ["line_items[0][price_data][unit_amount]", String(unitAmount)],
    ["line_items[0][price_data][product_data][name]", order.product.title],
  ];
  // Stripe refuses an empty description, so it is only sent when there is one.
  if (order.product.description) {
    item.push(["line_items[0][price_data][product_data][description]", order.product.description]);
  }
  return item;
}

async function checkout(ctx: ProviderContext, order: CheckoutOrder): Promise<CheckoutStarted> {
  const returnUrl = ctx.settings.returnUrl || ctx.returnUrl;
  const expiresAt = Math.floor(ctx.now().getTime() / 1000) + SESSION_LIFETIME_S;
  const form: [string, string][] = [
    ["mode", "payment"],
    ...lineItem(order),
    // Both carry our order id back: `client_reference_id` is what the notification is read by, the metadata is
    // the mark that the session is ours (a studio's other sessions on the same account are ignored).
    ["client_reference_id", order.id],
    ["metadata[order_id]", order.id],
    // So the order shows on the payment in Stripe's dashboard too (refunds are made there).
    ["payment_intent_data[metadata][order_id]", order.id],
    ["success_url", returnUrl],
    ["cancel_url", returnUrl],
    ["expires_at", String(expiresAt)],
    // Stripe as the merchant of record (Managed Payments): it then handles tax and compliance for the sale.
    ...(ctx.settings.managedPayments === "true" ? ([["managed_payments[enabled]", "true"]] as [string, string][]) : []),
  ];
  // The order id is unique, so a retried request answers the same session instead of making a second one.
  const session = await stripeCall(ctx, "POST", "/checkout/sessions", {
    form,
    idempotencyKey: `purrnet-checkout-${order.id}`,
  });
  const id = session.id;
  const url = session.url;
  // Any https page: a studio may give Checkout its own domain.
  if (typeof id !== "string" || !SESSION_ID.test(id) || typeof url !== "string" || !url.startsWith("https://")) {
    throw new PaymentError(502, "store_unavailable", "Stripe answered something unexpected");
  }
  return { next: { type: "open_url", url }, storeRef: id };
}

function checkoutInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const accepted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(input)) {
    if (name !== "currency") {
      const shown = /^[A-Za-z0-9_]{1,40}$/.test(name) ? `"${name}"` : "a field";
      throw new PaymentError(400, "unknown_field", `A Stripe checkout does not take ${shown}`);
    }
    if (typeof value !== "string" || !CURRENCY.test(value)) {
      throw new PaymentError(400, "invalid_currency", "currency must be a three-letter ISO 4217 code");
    }
    accepted.currency = value.toUpperCase();
  }
  return accepted;
}

function validateProduct(entry: unknown, prices: ProductPrices | undefined): ProviderProblem[] {
  if (!isObject(entry)) return [{ field: "", message: "must be an object: {} or { \"priceId\": \"price_...\" }" }];
  const problems: ProviderProblem[] = [];
  for (const name of Object.keys(entry)) {
    if (name !== "priceId") problems.push({ field: name.slice(0, 40), message: "is not a Stripe product field" });
  }
  if (entry.priceId !== undefined) {
    if (typeof entry.priceId !== "string" || !PRICE_ID.test(entry.priceId)) {
      problems.push({ field: "priceId", message: "must be a Stripe price id (price_...)" });
    }
  } else if (!prices || Object.keys(prices).length === 0) {
    problems.push({ field: "", message: "the product needs its own prices, or a Stripe priceId" });
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

/** Checks `Stripe-Signature` as Stripe documents it. True only for a `t` in tolerance and a matching `v1`. */
function signatureValid(body: Buffer, header: string | null, secret: string, now: Date): boolean {
  if (!header || header.length > MAX_SIGNATURE_HEADER) return false;
  let timestamp: string | undefined;
  const signatures: Buffer[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t") {
      if (timestamp !== undefined || !/^\d{1,12}$/.test(value)) return false;
      timestamp = value;
    } else if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) {
      signatures.push(Buffer.from(value, "hex"));
    }
    // v0 (test events, a scheme we do not trust) and debug entries (secret, destination, payload) are skipped.
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  const age = Math.floor(now.getTime() / 1000) - Number(timestamp);
  if (Math.abs(age) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest();
  // Every candidate is compared, so the time taken does not say which one matched.
  let match = false;
  for (const signature of signatures) {
    if (timingSafeEqual(signature, expected)) match = true;
  }
  return match;
}

/** Our order id from a Checkout Session, or undefined when the session is not one we made. */
function ourOrderId(session: Json): string | undefined {
  const reference = session.client_reference_id;
  const metadata = session.metadata;
  if (session.mode !== "payment" || typeof reference !== "string" || !ORDER_ID.test(reference)) return undefined;
  if (!isObject(metadata) || metadata.order_id !== reference) return undefined;
  return reference;
}

function paidEvent(session: Json, eventLivemode: unknown): WebhookEvent[] {
  const orderId = ourOrderId(session);
  const id = session.id;
  if (!orderId || typeof id !== "string" || !SESSION_ID.test(id) || session.payment_status !== "paid") return [];
  const amount = session.amount_total;
  const currency = session.currency;
  const paid =
    Number.isSafeInteger(amount) && (amount as number) >= 0 && typeof currency === "string" && CURRENCY.test(currency)
      ? { amount: fromStoreAmount(amount as number, currency.toUpperCase(), stripeDecimals(currency.toUpperCase())), currency: currency.toUpperCase() }
      : undefined;
  return [
    {
      type: "paid",
      orderId,
      payment: {
        transactionId: id,
        orderId,
        // Live only when Stripe says so plainly; anything unclear is test mode, which never grants in production.
        sandbox: !(session.livemode === true && eventLivemode === true),
        quantity: 1,
        ...(paid ? { paid } : {}),
      },
    },
  ];
}

/**
 * `charge.refunded` names the charge and its payment intent, not the session; our transaction id is the session
 * id. The session is found by asking Stripe for the Checkout Session of that payment intent (a list filter Stripe
 * documents), so nothing more is kept on the order. Only a full refund takes back the grant: a partial one is a
 * goodwill gesture the studio made and is left alone.
 */
async function refundEvent(ctx: ProviderContext, charge: Json): Promise<WebhookEvent[]> {
  if (charge.refunded !== true) return [];
  return refundOfIntent(ctx, charge.payment_intent);
}

/**
 * A chargeback (`charge.dispute.closed`): taken back only once the studio lost it. While it is open the player keeps
 * what they bought, and a dispute the studio won changes nothing; taking it back at `funds_withdrawn` would punish a
 * player whose bank got it wrong.
 */
async function disputeEvent(ctx: ProviderContext, dispute: Json): Promise<WebhookEvent[]> {
  if (dispute.status !== "lost") return [];
  return refundOfIntent(ctx, dispute.payment_intent);
}

/** The refund of our order paid with this payment intent: its Checkout Session, asked of Stripe. */
async function refundOfIntent(ctx: ProviderContext, intent: unknown): Promise<WebhookEvent[]> {
  if (typeof intent !== "string" || !PAYMENT_INTENT_ID.test(intent)) return [];
  const list = await stripeCall(ctx, "GET", `/checkout/sessions?payment_intent=${intent}&limit=1`);
  const session = Array.isArray(list.data) ? list.data[0] : undefined;
  if (!isObject(session) || session.payment_intent !== intent || !ourOrderId(session)) return [];
  const id = session.id;
  if (typeof id !== "string" || !SESSION_ID.test(id)) return [];
  return [{ type: "refunded", transactionId: id }];
}

async function webhook(ctx: ProviderContext, body: Buffer, headers: Headers): Promise<WebhookResult> {
  const secret = ctx.settings.webhookSecret;
  if (!secret || !new RegExp(`^(?:${WEBHOOK_SECRET_PATTERN})$`).test(secret)) {
    return { ok: false, status: 503, reason: "Stripe's webhook signing secret is not set" };
  }
  if (!signatureValid(body, headers.get("stripe-signature"), secret, ctx.now())) {
    return { ok: false, status: 400, reason: "bad or missing Stripe-Signature" };
  }
  let event: unknown;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    return { ok: false, status: 400, reason: "not a Stripe event" };
  }
  if (!isObject(event) || typeof event.type !== "string" || !isObject(event.data) || !isObject(event.data.object)) {
    return { ok: false, status: 400, reason: "not a Stripe event" };
  }
  const object = event.data.object;
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return { ok: true, events: paidEvent(object, event.livemode) };
    case "checkout.session.expired":
    case "checkout.session.async_payment_failed": {
      const orderId = ourOrderId(object);
      return { ok: true, events: orderId ? [{ type: "failed", orderId }] : [] };
    }
    case "charge.refunded":
      // A Stripe failure here throws a 502: the app answers 5xx and Stripe delivers the event again.
      return { ok: true, events: await refundEvent(ctx, object) };
    case "charge.dispute.closed":
      return { ok: true, events: await disputeEvent(ctx, object) };
    default:
      return { ok: true, events: [] };
  }
}

// ---------------------------------------------------------------------------
// Setup and the Test button
// ---------------------------------------------------------------------------

/**
 * Creates this project's webhook endpoint and returns its signing secret. Stripe shows a secret only when the
 * endpoint is created, so a re-save cannot read the old one back: it creates a new endpoint, and once the app has
 * stored the new secret, `retire` deletes the older ones for the same URL that carry our mark (never the studio's own
 * endpoints, never another project's URL). Never before: until the new secret is stored, the old endpoint is the one
 * whose notices the backend can check. A save that fails leaves the new endpoint behind; the next save's `retire`
 * removes it with the rest.
 */
async function setup(ctx: ProviderContext): Promise<{ settings: Record<string, string>; retire: () => Promise<void> }> {
  const form: [string, string][] = [
    ["url", ctx.webhookUrl],
    ...WEBHOOK_EVENTS.map((type): [string, string] => ["enabled_events[]", type]),
    ["api_version", STRIPE_VERSION],
    ["description", "PurrNet Backend payments"],
    [`metadata[${ENDPOINT_MARK}]`, "1"],
  ];
  let created: Json;
  try {
    created = await stripeCall(ctx, "POST", "/webhook_endpoints", { form });
  } catch (error) {
    if (error instanceof PaymentError && /HTTP 401/.test(error.message)) {
      throw new PaymentError(400, "settings_refused", "Stripe refused the secret key: copy it again from Developers > API keys in Stripe. Nothing was saved");
    }
    if (error instanceof PaymentError && /HTTP 403/.test(error.message)) {
      throw new PaymentError(400, "settings_refused", `Stripe accepted the key, but it may not make the webhook endpoint: ${RESTRICTED_KEY_NEEDS}. Nothing was saved`);
    }
    throw error;
  }
  const secret = created.secret;
  const createdId = created.id;
  // Without the new endpoint's own id, `retire` could not tell it from the old ones.
  if (typeof secret !== "string" || !new RegExp(`^(?:${WEBHOOK_SECRET_PATTERN})$`).test(secret) || typeof createdId !== "string" || !ENDPOINT_ID.test(createdId)) {
    throw new PaymentError(502, "store_unavailable", "Stripe answered something unexpected");
  }
  const retire = async () => {
    const stale: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const list = await stripeCall(ctx, "GET", `/webhook_endpoints?limit=100${after ? `&starting_after=${after}` : ""}`);
      const data = Array.isArray(list.data) ? list.data : [];
      for (const endpoint of data) {
        if (!isObject(endpoint) || typeof endpoint.id !== "string" || !ENDPOINT_ID.test(endpoint.id)) continue;
        after = endpoint.id;
        const mine = isObject(endpoint.metadata) && endpoint.metadata[ENDPOINT_MARK] === "1";
        if (mine && endpoint.url === ctx.webhookUrl && endpoint.id !== createdId) stale.push(endpoint.id);
      }
      if (list.has_more !== true || data.length === 0) break;
    }
    for (const id of stale) await stripeCall(ctx, "DELETE", `/webhook_endpoints/${id}`);
  };
  return { settings: { webhookSecret: secret }, retire };
}

async function testSettings(ctx: ProviderContext): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  let balance: Json;
  try {
    balance = await stripeCall(ctx, "GET", "/balance");
  } catch (error) {
    if (error instanceof PaymentError && error.status === 503) return { ok: false, message: "No valid Stripe secret key is set." };
    if (error instanceof PaymentError && /HTTP 401/.test(error.message)) return { ok: false, message: "Stripe refused the secret key." };
    if (error instanceof PaymentError && /HTTP 403/.test(error.message)) {
      return { ok: false, message: `Stripe accepted the key, but it may not read the balance: ${RESTRICTED_KEY_NEEDS}.` };
    }
    return { ok: false, message: "Stripe could not be reached or answered something unexpected." };
  }
  const live = balance.livemode === true;
  let message = `Stripe accepted the key (${live ? "live mode" : "test mode"}).`;
  if (!live && ctx.production) message += " Test-mode payments are never granted in the production scope.";
  const secret = ctx.settings.webhookSecret;
  if (!secret || !new RegExp(`^(?:${WEBHOOK_SECRET_PATTERN})$`).test(secret)) {
    message += " The webhook signing secret is not set: save the settings again to create the webhook endpoint.";
  }
  return { ok: true, message };
}

export const stripeProvider: PaymentProvider = {
  id: "stripe",
  title: "Stripe",
  flow: "checkout",
  // Not `steam`: Steam's rules ask games sold there to take in-game payments through Steam. Not `ios` or
  // `android`: Apple's and Google's rules restrict paying outside their own billing inside apps (with exceptions
  // by country that a studio has to apply for), so a store build offers Apple or Google there instead.
  platforms: ["web", "desktop", "editor"],
  settings: [
    {
      name: "secretKey",
      title: "Secret key",
      description: "Your Stripe secret key (sk_live_... or sk_test_...) or a restricted key (rk_...) with Checkout Sessions (write), Webhook Endpoints (write) and Balance (read). A test key takes test payments, which are never granted in the production scope.",
      secret: true,
      required: true,
      pattern: SECRET_KEY_PATTERN,
      maxLength: 300,
      example: "sk_test_...",
    },
    {
      name: "webhookSecret",
      title: "Webhook signing secret",
      description: "Filled in for you when the settings are saved (we create the webhook endpoint in your Stripe account). Only paste one if you made the endpoint yourself.",
      secret: true,
      required: false,
      pattern: WEBHOOK_SECRET_PATTERN,
      maxLength: 300,
      example: "whsec_...",
    },
    {
      name: "returnUrl",
      title: "Return page",
      description: "Where Stripe sends the player after paying or cancelling. Left out: a page of ours that says to return to the game.",
      secret: false,
      required: false,
      pattern: RETURN_URL_PATTERN,
      maxLength: 512,
      example: "https://studio.example/thanks",
    },
    {
      name: "managedPayments",
      title: "Stripe as merchant of record",
      description:
        '"true": each checkout asks Stripe Managed Payments to sell as the merchant of record, so Stripe collects and ' +
        "remits sales tax and VAT and handles the buyer's compliance, for its Managed Payments fee of 3.5% per " +
        "transaction (see Stripe's pricing). Stripe decides which products are eligible, and Managed Payments must be enabled on your Stripe " +
        'account. "false" or left out: you are the merchant of record.',
      secret: false,
      required: false,
      pattern: "true|false",
      maxLength: 5,
      example: "true",
    },
  ],
  productSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      priceId: {
        type: "string",
        pattern: PRICE_ID.source,
        description: "A one-time Stripe price to sell instead of the product's own prices.",
      },
    },
  },
  validateProduct,
  checkoutInput,
  checkout,
  webhook,
  testSettings,
  setup,
};
