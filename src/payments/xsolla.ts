// Xsolla: a checkout provider. We ask Xsolla for a Pay Station token for our order, the player pays on Xsolla's page,
// and Xsolla's signed notification tells us it was paid. Checked against developers.xsolla.com on 2026-11-20:
//
// - Two ways to start a payment. A product offered at its own prices (entry `{}`) uses the merchant API's token
//   (`POST https://api.xsolla.com/merchant/v2/merchants/<merchantId>/token`) with `purchase.checkout` (amount,
//   currency): the "simple checkout" the design asks for, nothing set up in Xsolla. Xsolla's current reference no
//   longer documents `purchase.checkout` on that call (its webhooks still carry it), so it may need Xsolla to enable
//   it for the project. A product that names a Store item (`{ sku }`) uses the Store's
//   `POST https://store.xsolla.com/api/v3/project/<projectId>/admin/payment/token`, Xsolla's current recommended
//   way, which prices the item from the studio's Xsolla catalog. An item hidden from the store is refused (422, "Cart
//   is empty"; seen 2026-12-30).
// - Both take HTTP basic auth with `merchantId:apiKey` (the Store accepts the merchant id in place of the project id),
//   so the studio creates one company-wide key under Company settings > API keys.
// - The payment page is `https://secure.xsolla.com/paystation4/?token=<token>`, `sandbox-secure.xsolla.com` in
//   sandbox mode.
// - Notifications carry `Authorization: Signature <sha1(raw body + project secret key)>` in lower-case hex. Xsolla
//   wants 200/201/204 for done, 400 `{ error: { code, message } }` with `INVALID_SIGNATURE` or `INVALID_USER`, and a
//   5xx to retry later. Accounts registered after 2025-01-22 get combined `order_paid` / `order_canceled`
//   notifications (the payment under `billing`); older ones get `payment` / `refund` (and `order_paid` after them
//   for Store items). Both kinds are read; the app grants a store transaction once, so a second notice of the same
//   transaction grants nothing.
//
// Offered on the web, desktop builds and the editor only: Steam, the App Store and Google Play require their own
// billing for in-game purchases, so offering Xsolla there would break their rules.

import { createHash, timingSafeEqual } from "node:crypto";
import { PLAYER_ID_RE } from "../player-id.ts";
import { currencyDecimals } from "./currency.ts";
import {
  PaymentError,
  storeJson,
  type CheckoutAsked,
  type CheckoutOrder,
  type CheckoutStarted,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type PaymentProvider,
  type ProductPrices,
  type ProviderContext,
  type ProviderProblem,
  type VerifiedPayment,
  type WebhookEvent,
  type WebhookResult,
} from "./types.ts";

const STORE = "Xsolla";
const MERCHANT_API = "https://api.xsolla.com/merchant/v2";
const STORE_API = "https://store.xsolla.com/api";
const PAY_STATION = "https://secure.xsolla.com/paystation4/?token=";
const PAY_STATION_SANDBOX = "https://sandbox-secure.xsolla.com/paystation4/?token=";

const ID_PATTERN = "[0-9]{1,12}";
// Printable ASCII without spaces: anything else is not a key Xsolla issued, and a CR or LF would split a header.
const SECRET_PATTERN = "[!-~]{8,256}";
const RETURN_URL_PATTERN = "https://[!-~]{1,500}";
const SKU_RE = /^[A-Za-z0-9._-]{1,255}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
// What a token may look like before it goes into a URL we hand the client.
const TOKEN_RE = /^[A-Za-z0-9._-]{1,1024}$/;
// Our order ids: `ord_` + 16 random bytes in base64url.
const ORDER_ID_RE = /^ord_[A-Za-z0-9_-]{22}$/;
const MAX_WEBHOOK_BYTES = 64 * 1024;

// Xsolla takes amounts in major units (4.99); our prices are in minor units (499).
function toMajor(minor: number, currency: string): number {
  const exponent = currencyDecimals(currency);
  // Rounded to the exponent so 459 / 100 is 4.59 and never 4.590000000000001 on the wire.
  return Number((minor / 10 ** exponent).toFixed(exponent));
}

function toMinor(major: number, currency: string): number {
  return Math.round(major * 10 ** currencyDecimals(currency));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

interface XsollaSettings {
  merchantId: string;
  projectId: string;
  apiKey: string;
  webhookSecret?: string;
  sandbox: boolean;
  returnUrl: string;
}

const anchored = (pattern: string) => new RegExp(`^(?:${pattern})$`);
const ID_RE = anchored(ID_PATTERN);
const SECRET_RE = anchored(SECRET_PATTERN);
const RETURN_URL_RE = anchored(RETURN_URL_PATTERN);

/** The settings for a call to Xsolla's API, or the names of the ones that are missing or malformed. */
function readSettings(ctx: ProviderContext): XsollaSettings | string[] {
  const { merchantId, projectId, apiKey, webhookSecret, sandbox, returnUrl } = ctx.settings;
  const bad: string[] = [];
  if (!merchantId || !ID_RE.test(merchantId)) bad.push("merchantId");
  if (!projectId || !ID_RE.test(projectId)) bad.push("projectId");
  if (!apiKey || !SECRET_RE.test(apiKey)) bad.push("apiKey");
  if (sandbox !== undefined && sandbox !== "" && sandbox !== "true" && sandbox !== "false") bad.push("sandbox");
  if (returnUrl !== undefined && returnUrl !== "" && !RETURN_URL_RE.test(returnUrl)) bad.push("returnUrl");
  if (bad.length > 0) return bad;
  return {
    merchantId: merchantId!,
    projectId: projectId!,
    apiKey: apiKey!,
    webhookSecret: webhookSecret && SECRET_RE.test(webhookSecret) ? webhookSecret : undefined,
    // Unset: the scope decides (types.ts, `production`). A sandbox payment is never granted in production anyway.
    sandbox: sandbox === "true" || ((sandbox === undefined || sandbox === "") && !ctx.production),
    returnUrl: returnUrl || ctx.returnUrl,
  };
}

function requireSettings(ctx: ProviderContext): XsollaSettings {
  const settings = readSettings(ctx);
  // The studio's settings are not the player's fault: ours, so a 5xx.
  if (Array.isArray(settings)) throw new PaymentError(503, "payments_unavailable", "Xsolla is not set up for this game");
  return settings;
}

function authorization(settings: XsollaSettings): string {
  return `Basic ${Buffer.from(`${settings.merchantId}:${settings.apiKey}`).toString("base64")}`;
}

/** Calls Xsolla. Whatever goes wrong, the error says only that Xsolla failed: never the key, never Xsolla's text. */
async function call(ctx: ProviderContext, request: PaymentHttpRequest): Promise<PaymentHttpResponse> {
  try {
    return await ctx.http(request);
  } catch {
    throw new PaymentError(502, "store_unavailable", `${STORE} could not be reached`);
  }
}

// ---------------------------------------------------------------------------
// Products and checkout input
// ---------------------------------------------------------------------------

function validateProduct(entry: unknown, prices: ProductPrices | undefined): ProviderProblem[] {
  if (!isObject(entry)) return [{ field: "", message: "must be an object: {} or { \"sku\": \"...\" }" }];
  const problems: ProviderProblem[] = [];
  for (const field of Object.keys(entry)) {
    if (field !== "sku") problems.push({ field, message: "is not a field of an Xsolla entry (only sku)" });
  }
  if ("sku" in entry) {
    if (typeof entry.sku !== "string" || !SKU_RE.test(entry.sku)) {
      problems.push({ field: "sku", message: "must be 1-255 letters, digits, periods, dashes or underscores" });
    }
  } else if (!prices || Object.keys(prices).length === 0) {
    problems.push({ field: "", message: "needs the product's prices, or a sku of an item in the Xsolla Store" });
  }
  return problems;
}

function checkoutInput(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(input)) {
    if (field === "currency") {
      if (typeof value !== "string" || !CURRENCY_RE.test(value)) {
        throw new PaymentError(400, "invalid_currency", "currency must be an ISO 4217 code in upper case, like USD");
      }
      out.currency = value;
    } else if (field === "country") {
      if (typeof value !== "string" || !COUNTRY_RE.test(value)) {
        throw new PaymentError(400, "invalid_country", "country must be an ISO 3166-1 alpha-2 code in upper case, like US");
      }
      out.country = value;
    } else {
      throw new PaymentError(400, "unknown_field", `${field.slice(0, 64)} is not a field of an Xsolla checkout`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

function chooseCurrency(order: CheckoutOrder): { currency: string; minor: number } {
  const prices = order.product.prices ?? {};
  const wanted = order.input.currency;
  if (typeof wanted === "string") {
    const minor = prices[wanted];
    if (minor === undefined) {
      throw new PaymentError(400, "currency_unavailable", "this product has no price in that currency");
    }
    return { currency: wanted, minor };
  }
  // USD when there is one (Xsolla converts for the player's payment method), otherwise the product's first price.
  const currency = prices.USD !== undefined ? "USD" : Object.keys(prices)[0];
  if (currency === undefined) throw new PaymentError(503, "payments_unavailable", "this product has no price");
  return { currency, minor: prices[currency]! };
}

async function checkout(ctx: ProviderContext, order: CheckoutOrder): Promise<CheckoutStarted> {
  const settings = requireSettings(ctx);
  const sku = order.product.store.sku;
  const country = order.input.country;
  let request: PaymentHttpRequest;
  const asked: CheckoutAsked = { sandbox: settings.sandbox };
  if (typeof sku === "string") {
    if (!SKU_RE.test(sku)) throw new PaymentError(503, "payments_unavailable", "this product's Xsolla entry is invalid");
    // The Store needs the player's country (or their IP, which we never forward) to price the item.
    if (typeof country !== "string") {
      throw new PaymentError(400, "country_required", "an Xsolla Store purchase needs the player's country");
    }
    const currency = order.input.currency;
    asked.sku = sku;
    request = {
      method: "POST",
      url: `${STORE_API}/v3/project/${settings.projectId}/admin/payment/token`,
      body: JSON.stringify({
        user: { id: { value: order.playerId }, country: { value: country } },
        purchase: { items: [{ sku, quantity: 1 }] },
        sandbox: settings.sandbox,
        settings: {
          external_id: order.id,
          return_url: settings.returnUrl,
          ...(typeof currency === "string" ? { currency } : {}),
        },
      }),
    };
  } else {
    const { currency, minor } = chooseCurrency(order);
    asked.price = { amount: minor, currency };
    request = {
      method: "POST",
      url: `${MERCHANT_API}/merchants/${settings.merchantId}/token`,
      body: JSON.stringify({
        user: {
          id: { value: order.playerId },
          ...(typeof country === "string" ? { country: { value: country, allow_modify: false } } : {}),
        },
        settings: {
          project_id: Number(settings.projectId),
          external_id: order.id,
          currency,
          return_url: settings.returnUrl,
          ...(settings.sandbox ? { mode: "sandbox" } : {}),
        },
        // Our order id twice. The project's "External ID" option decides whether Xsolla requires `external_id` (on) or
        // refuses it (off, 422; seen live 2026-11-20); refused, the checkout is asked again without it (below), and the
        // notification names the order in custom_parameters instead. No studio has a switch to find either way.
        custom_parameters: { purrnet_order: order.id },
        purchase: { checkout: { amount: toMajor(minor, currency), currency } },
      }),
    };
  }
  request.headers = {
    authorization: authorization(settings),
    "content-type": "application/json",
    accept: "application/json",
  };

  let response = await call(ctx, request);
  if (response.status === 422 && refusesExternalId(response) && typeof request.body === "string") {
    const sent = JSON.parse(request.body) as { settings?: Record<string, unknown>; custom_parameters?: unknown };
    // Only a request that names the order a second way (`custom_parameters`, the merchant token) may drop it: a Store
    // (sku) token without external_id names no order of ours, so its payment could never be granted.
    if (sent.settings && "external_id" in sent.settings && isObject(sent.custom_parameters)) {
      delete sent.settings.external_id;
      response = await call(ctx, { ...request, body: JSON.stringify(sent) });
    }
  }
  if (response.status < 200 || response.status > 299) {
    throw new PaymentError(502, "store_unavailable", `${STORE} refused the checkout (HTTP ${response.status})`);
  }
  const body = storeJson(response, STORE);
  const token = isObject(body) ? body.token : undefined;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) {
    throw new PaymentError(502, "store_unavailable", `${STORE} answered something unexpected`);
  }
  const orderId = isObject(body) ? body.order_id : undefined;
  const base = settings.sandbox ? PAY_STATION_SANDBOX : PAY_STATION;
  // The token is a credential for the payment page: the app keeps it sealed, only to close the page (`abandon`).
  return {
    next: { type: "open_url", url: `${base}${encodeURIComponent(token)}` },
    abandonRef: token,
    asked,
    ...(Number.isSafeInteger(orderId) && (orderId as number) > 0 ? { storeRef: String(orderId) } : {}),
  };
}

/**
 * Closes a checkout's payment page. Xsolla never says that a player left one, and its token lives 14 days, longer each
 * time it is used, so no clock of ours says when it is over: Xsolla is asked to end it. It refuses (409) once a payment
 * has begun with the token. Both answers seen from Xsolla's sandbox on 2026-12-30.
 */
async function abandon(ctx: ProviderContext, token: string): Promise<"ended" | "open"> {
  const settings = requireSettings(ctx);
  if (!TOKEN_RE.test(token) || /^\.+$/.test(token)) throw new PaymentError(502, "store_unavailable", `${STORE} answered something unexpected`);
  const response = await call(ctx, {
    method: "POST",
    url: `${MERCHANT_API}/projects/${settings.projectId}/token/${encodeURIComponent(token)}/expire`,
    // Xsolla answers 415 without the content type, though nothing is sent.
    headers: { authorization: authorization(settings), "content-type": "application/json", accept: "application/json" },
  });
  if (response.status === 409) return "open";
  if (response.status !== 200) throw new PaymentError(502, "store_unavailable", `${STORE} refused to close a checkout (HTTP ${response.status})`);
  const body = storeJson(response, STORE);
  if (!isObject(body) || body.status !== "expired") throw new PaymentError(502, "store_unavailable", `${STORE} answered something unexpected`);
  return "ended";
}

/** Whether a 422 is Xsolla refusing `settings.external_id`: the project's External ID option is off. */
function refusesExternalId(response: PaymentHttpResponse): boolean {
  try {
    const body = JSON.parse(response.body.toString("utf8")) as { extended_message?: { property_errors?: Record<string, unknown> } };
    return Object.hasOwn(body.extended_message?.property_errors ?? {}, "settings.external_id");
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

const NO_CONTENT = { status: 204 };

function xsollaError(code: string, message: string) {
  return { status: 400, body: { error: { code, message } } };
}

const INVALID_SIGNATURE = xsollaError("INVALID_SIGNATURE", "Invalid signature");
const INVALID_USER = xsollaError("INVALID_USER", "Invalid user");
const INVALID_PARAMETER = xsollaError("INVALID_PARAMETER", "Invalid parameter");

function signatureMatches(body: Buffer, header: string | null, secret: string): boolean {
  const match = header === null ? null : /^Signature ([0-9a-fA-F]{40})$/.exec(header.trim());
  if (match === null) return false;
  const expected = createHash("sha1").update(body).update(secret, "utf8").digest();
  return timingSafeEqual(Buffer.from(match[1]!.toLowerCase(), "hex"), expected);
}

function refused(status: number, reason: string, reply = INVALID_PARAMETER): WebhookResult {
  return { ok: false, status, reason, reply };
}

/** Xsolla's transaction id: a positive integer, as text. */
function transactionIdOf(transaction: unknown): string | undefined {
  if (!isObject(transaction)) return undefined;
  const id = transaction.id;
  return Number.isSafeInteger(id) && (id as number) > 0 ? String(id) : undefined;
}

/** An `{ amount, currency }` of a notification in minor units. The amount is a number, or in an order's parts text ("4.99"). */
function moneyOf(value: unknown): { amount: number; currency: string } | undefined {
  if (!isObject(value)) return undefined;
  const { currency } = value;
  const amount = typeof value.amount === "string" && /^[0-9]{1,12}(\.[0-9]{1,8})?$/.test(value.amount) ? Number(value.amount) : value.amount;
  if (typeof currency !== "string" || !CURRENCY_RE.test(currency)) return undefined;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0 || amount > 1e12) return undefined;
  return { amount: toMinor(amount, currency), currency };
}

/** The Store items of an order, or null when the notice names none or one cannot be read. */
function itemsOf(value: unknown): { sku: string; quantity: number }[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const items = [];
  for (const item of value) {
    if (!isObject(item) || typeof item.sku !== "string" || !SKU_RE.test(item.sku) || !Number.isSafeInteger(item.quantity)) return null;
    items.push({ sku: item.sku, quantity: item.quantity as number });
  }
  return items;
}

/**
 * What Xsolla charged for (`VerifiedPayment.charged`): the checkout's own price as a `payment` carries it
 * (`purchase.checkout`), or the order's of a combined `order_paid`. `payment_details` is what the player's method paid,
 * in its own currency, with taxes: it is kept for the record and never compared.
 */
function chargedOf(payload: Record<string, unknown>, billing: Record<string, unknown>): VerifiedPayment["charged"] {
  const checkout = isObject(billing.purchase) ? billing.purchase.checkout : undefined;
  return { price: moneyOf(checkout) ?? moneyOf(payload.order) ?? null, items: itemsOf(payload.items) };
}

/** Our order id in `custom_parameters`, as our checkout sent it. */
function customOrderOf(part: Record<string, unknown>): string | undefined {
  const id = isObject(part.custom_parameters) ? part.custom_parameters.purrnet_order : undefined;
  return typeof id === "string" && ORDER_ID_RE.test(id) ? id : undefined;
}

/**
 * A payment: our order, Xsolla's transaction id, sandbox or not, what was paid and what for. Both kinds were read
 * from Xsolla's sandbox on 2026-12-30: one project sends `payment` for our own price and a combined `order_paid` for a
 * Store item. From developers.xsolla.com only: `custom_parameters` is beside `billing` in a combined notice (a Store
 * item's has none, `external_id` names the order), and `dry_run` is 1 for a test payment and left out of a real one.
 */
function paidEvent(payload: Record<string, unknown>, billing: Record<string, unknown>): { event: WebhookEvent } | { reason: string } {
  const transaction = billing.transaction;
  const transactionId = transactionIdOf(transaction);
  if (!isObject(transaction) || transactionId === undefined) return { reason: "payment without a transaction id" };
  // Or the external id, which a project may use instead.
  const orderId = customOrderOf(payload) ?? customOrderOf(billing) ?? transaction.external_id;
  if (typeof orderId !== "string" || !ORDER_ID_RE.test(orderId)) return { reason: "payment not for one of our orders" };
  // Anything but an absent or zero `dry_run` is a test: read wrong, a test payment would grant real items.
  const { dry_run: dryRun } = transaction;
  const testOrder = isObject(payload.order) && payload.order.mode === "sandbox";
  const paid = moneyOf(isObject(billing.payment_details) ? billing.payment_details.payment : undefined);
  const payment: VerifiedPayment = {
    transactionId,
    orderId,
    storeProductId: orderId,
    sandbox: testOrder || (dryRun !== undefined && dryRun !== null && dryRun !== 0 && dryRun !== false),
    quantity: 1,
    ...(paid ? { paid } : {}),
    charged: chargedOf(payload, billing),
  };
  return { event: { type: "paid", orderId, payment } };
}

async function webhook(ctx: ProviderContext, body: Buffer, headers: Headers): Promise<WebhookResult> {
  if (body.length > MAX_WEBHOOK_BYTES) return refused(413, "notification too large");
  const secret = ctx.settings.webhookSecret;
  // Without the secret we cannot tell Xsolla from anyone: ours to fix, and a 5xx makes Xsolla try again later.
  if (!secret || !SECRET_RE.test(secret)) {
    return { ok: false, status: 503, reason: "webhook secret not set", reply: { status: 503 } };
  }
  if (!signatureMatches(body, headers.get("authorization"), secret)) {
    return refused(400, "bad signature", INVALID_SIGNATURE);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return refused(400, "notification is not JSON");
  }
  if (!isObject(payload) || typeof payload.notification_type !== "string") {
    return refused(400, "notification without a type");
  }
  // A combined notification (`order_paid`, `order_canceled`) carries the payment under `billing`.
  const billing = isObject(payload.billing) ? payload.billing : payload;
  const projectSettings = isObject(billing.settings) ? billing.settings : undefined;
  if (projectSettings && projectSettings.project_id !== undefined) {
    if (String(projectSettings.project_id) !== ctx.settings.projectId) {
      return refused(400, "notification for another project");
    }
  }

  switch (payload.notification_type) {
    case "user_validation": {
      // Every well-formed player id is a user: the app checks the order's player when the payment arrives.
      const user = payload.user;
      const id = isObject(user) ? user.id : undefined;
      const valid = typeof id === "string" && PLAYER_ID_RE.test(id);
      return { ok: true, events: [], reply: valid ? NO_CONTENT : INVALID_USER };
    }
    case "payment":
    case "order_paid": {
      // An `order_paid` sent after a separate `payment` (older accounts) has no `billing`: already handled.
      if (payload.notification_type === "order_paid" && billing === payload) {
        return { ok: true, events: [], reply: NO_CONTENT };
      }
      const read = paidEvent(payload, billing);
      if ("reason" in read) return { ok: true, events: [], reply: INVALID_PARAMETER };
      return { ok: true, events: [read.event], reply: NO_CONTENT };
    }
    case "refund":
    case "order_canceled": {
      const transactionId = transactionIdOf(billing.transaction);
      if (transactionId === undefined) {
        // An order cancelled before it was paid has no transaction: nothing was granted.
        if (payload.notification_type === "order_canceled") return { ok: true, events: [], reply: NO_CONTENT };
        return { ok: true, events: [], reply: INVALID_PARAMETER };
      }
      return { ok: true, events: [{ type: "refunded", transactionId }], reply: NO_CONTENT };
    }
    default:
      // `partial_refund`, `payment_declined`, anti-fraud and subscription notices: nothing for us to act on. A
      // partial refund leaves the grant in place (a product is all or nothing).
      return { ok: true, events: [], reply: NO_CONTENT };
  }
}

// ---------------------------------------------------------------------------
// The Test button
// ---------------------------------------------------------------------------

type TestResult = { ok: true; message: string } | { ok: false; message: string };

async function testSettings(ctx: ProviderContext): Promise<TestResult> {
  const settings = readSettings(ctx);
  if (Array.isArray(settings)) return { ok: false, message: `Missing or malformed: ${settings.join(", ")}` };
  let response: PaymentHttpResponse;
  try {
    // A read: the merchant's projects. Needs the same company-wide key the token calls need.
    response = await ctx.http({
      method: "GET",
      url: `${STORE_API}/v2/merchant/${settings.merchantId}/projects?limit=100`,
      headers: { authorization: authorization(settings), accept: "application/json" },
    });
  } catch {
    return { ok: false, message: `${STORE} could not be reached` };
  }
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      message:
        `${STORE} refused the API key for merchant ${settings.merchantId}. ` +
        "Use a key from Company settings > API keys.",
    };
  }
  if (response.status !== 200) return { ok: false, message: `${STORE} answered HTTP ${response.status}` };
  let body: unknown;
  try {
    body = storeJson(response, STORE);
  } catch {
    return { ok: false, message: `${STORE} answered something unexpected` };
  }
  const items = isObject(body) && Array.isArray(body.items) ? body.items : undefined;
  if (items === undefined) return { ok: false, message: `${STORE} answered something unexpected` };
  // Xsolla names each project by `project_id` here (seen live 2026-11-20); `id` is what its older merchant API uses.
  const found = items.some((item) => isObject(item) && (String(item.project_id) === settings.projectId || String(item.id) === settings.projectId));
  const secretNote = settings.webhookSecret
    ? "Send a test webhook from Xsolla to check the secret key."
    : "The webhook secret key is not set yet.";
  if (found) {
    return {
      ok: true,
      message: `${STORE} accepted the API key; project ${settings.projectId} belongs to merchant ${settings.merchantId}` +
        ` (${settings.sandbox ? "sandbox" : "live"} mode). ${secretNote}`,
    };
  }
  if (isObject(body) && body.has_more === true) {
    return { ok: true, message: `${STORE} accepted the API key for merchant ${settings.merchantId}. ${secretNote}` };
  }
  return { ok: false, message: `Project ${settings.projectId} is not one of merchant ${settings.merchantId}'s projects` };
}

export const xsollaProvider: PaymentProvider = {
  id: "xsolla",
  title: "Xsolla",
  flow: "checkout",
  // Not steam, ios or android: those stores require their own billing for in-game purchases.
  platforms: ["web", "desktop", "editor"],
  settings: [
    {
      name: "merchantId",
      title: "Merchant ID",
      description: "Your company's id in Xsolla's Publisher Account (Company settings > Company).",
      secret: false,
      required: true,
      pattern: ID_PATTERN,
      maxLength: 12,
      example: "121212",
    },
    {
      name: "projectId",
      title: "Project ID",
      description: "The game's project id in Xsolla's Publisher Account, shown next to the project's name.",
      secret: false,
      required: true,
      pattern: ID_PATTERN,
      maxLength: 12,
      example: "44056",
    },
    {
      name: "apiKey",
      title: "API key",
      description: "A company-wide key from Company settings > API keys in Xsolla's Publisher Account.",
      secret: true,
      required: true,
      pattern: SECRET_PATTERN,
      maxLength: 256,
    },
    {
      name: "webhookSecret",
      title: "Webhook secret key",
      description: "The project's secret key from Project settings > Webhooks, which signs Xsolla's notifications.",
      secret: true,
      required: true,
      pattern: SECRET_PATTERN,
      maxLength: 256,
    },
    {
      name: "sandbox",
      title: "Sandbox mode",
      description: "\"true\" for Xsolla's sandbox (test cards, never granted in production), \"false\" for live. " +
        "Left out: live in the production scope, sandbox elsewhere.",
      secret: false,
      required: false,
      pattern: "true|false",
      maxLength: 5,
      example: "true",
    },
    {
      name: "returnUrl",
      title: "Return URL",
      description: "Where Xsolla sends the player after paying (https). Left out: the backend's own done page.",
      secret: false,
      required: false,
      pattern: RETURN_URL_PATTERN,
      maxLength: 508,
      example: "https://game.example/thanks",
    },
  ],
  productSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      sku: {
        type: "string",
        pattern: "^[A-Za-z0-9._-]{1,255}$",
        description: "An item of your Xsolla Store, sold at its Xsolla price. Left out: sold at the product's own prices.",
      },
    },
  },
  validateProduct,
  checkoutInput,
  checkout,
  abandon,
  webhook,
  testSettings,
};
