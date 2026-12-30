// Google Play: receipt flow. The game buys with Unity IAP (Play Billing underneath) and sends the product id and the
// purchase token Play gave it. We ask the Android Publisher API about that token under the studio's own package
// name, with the studio's service account, and consume the purchase (consuming also acknowledges it: Play refunds
// and revokes a purchase that is not acknowledged within three days).
//
// Endpoints (Android Publisher API v3, checked against Google's reference on 2026-11-20):
// - `purchases.products.get`: GET .../applications/{packageName}/purchases/products/{productId}/tokens/{token}.
//   Preferred here over `purchases.productsv2.getproductpurchasev2` because its path binds the package AND the
//   product, so a token bought for a cheaper product is unknown to Google under ours; and because Google's Play
//   Billing guide still pairs it with `consume`, which only exists in this resource.
// - `purchases.products.consume`: POST the same path + `:consume`, empty body, empty answer.
// - `purchases.voidedpurchases.list`: GET, read only, for the settings test (same "View financial data" permission
//   the purchase check needs).
// - OAuth 2.0 for service accounts: a JWT (RS256, `iss` the service account's email, `scope`, `aud` the token URL,
//   `iat`, `exp` at most an hour later) posted as `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`.
//
// No webhook in v1: refunds arrive later through Real-time developer notifications (a Pub/Sub push to
// `webhookUrl`) or the Voided Purchases API. Until then a refund in the Play Console is not taken back here.

import { createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import {
  checkBuyer,
  PaymentError,
  REQUIRE_BUYER_TOKEN_SETTING,
  storeJson,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type PaymentProvider,
  type ProviderContext,
  type ProviderProblem,
  type VerifiedPayment,
} from "./types.ts";

const STORE = "Google Play";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_URL = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";

/** Android application id: dot-separated segments, each starting with a letter. Play caps it at 150 characters. */
const PACKAGE_NAME_PATTERN = "[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+";
const PACKAGE_NAME_MAX = 150;
/** Play product ids: start with a lower-case letter or digit; lower-case letters, digits, `_` and `.`. */
const PRODUCT_ID_PATTERN = "[a-z0-9][a-z0-9_.]*";
const PRODUCT_ID_MAX = 139;
/** Purchase tokens are opaque but URL-safe (letters, digits, `.`, `-`, `_`), a few hundred characters. */
const PURCHASE_TOKEN_RE = /^[A-Za-z0-9._-]{1,1024}$/;
const SERVICE_ACCOUNT_MAX = 8192;
const SERVICE_ACCOUNT_EMAIL_RE = /^[^@\s]{1,128}@[A-Za-z0-9.-]{1,128}\.gserviceaccount\.com$/;
const KEY_ID_RE = /^[a-f0-9]{40}$/;
const ORDER_ID_MAX = 256;
const MAX_QUANTITY = 10_000;
/** A cached access token is dropped this long before Google says it expires. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const TOKEN_CACHE_MAX = 1000;
/** Prefix of the transaction id of a purchase without an order id (license testers): never looks like `GPA.`. */
const TOKEN_ID_PREFIX = "token-sha256:";

const AUTH_MESSAGE =
  "Google Play refused the studio's service account: check that it is invited in the Play Console with access to " +
  "this app (View financial data, Manage orders and subscriptions) and that its key is current";
const SETTINGS_MESSAGE = "The Google Play settings are incomplete: a package name and a service account key are needed";

interface ServiceAccount {
  email: string;
  key: KeyObject;
  keyId?: string;
  /** SHA-256 of the email and the key: what the token cache is keyed by, so the key itself is never held twice. */
  cacheKey: string;
}

interface CachedToken {
  token: string;
  refreshAt: number;
}

// Access tokens per service account, in this process only. Keyed by a hash, never by the key; a token never leaves
// this module except in an Authorization header to Google.
const tokens = new Map<string, CachedToken>();
const inFlight = new Map<string, Promise<string>>();

function settingsError(message: string): PaymentError {
  return new PaymentError(502, "settings_invalid", message);
}

function unexpected(): PaymentError {
  return new PaymentError(502, "store_unavailable", `${STORE} answered something unexpected`);
}

function unreachable(): PaymentError {
  return new PaymentError(502, "store_unavailable", `${STORE} could not be reached; try again`);
}

function authFailed(): PaymentError {
  return new PaymentError(502, "store_auth_failed", AUTH_MESSAGE);
}

function invalidReceipt(message: string): PaymentError {
  return new PaymentError(400, "receipt_invalid", message);
}

/** Reads the service account key file. Every refusal names only what is wrong, never a piece of the file. */
function readServiceAccount(text: string | undefined): ServiceAccount {
  if (typeof text !== "string" || text.length === 0) throw settingsError(SETTINGS_MESSAGE);
  if (text.length > SERVICE_ACCOUNT_MAX) {
    throw settingsError(`The Google Play service account key is longer than ${SERVICE_ACCOUNT_MAX} characters`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw settingsError("The Google Play service account key is not JSON: paste the whole key file");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw settingsError("The Google Play service account key is not a key file");
  }
  const file = parsed as Record<string, unknown>;
  if (file.type !== undefined && file.type !== "service_account") {
    throw settingsError("The Google Play key is not a service account key (its type is not service_account)");
  }
  const email = file.client_email;
  if (typeof email !== "string" || !SERVICE_ACCOUNT_EMAIL_RE.test(email)) {
    throw settingsError("The Google Play service account key has no service account client_email");
  }
  if (typeof file.private_key !== "string" || file.private_key.length === 0) {
    throw settingsError("The Google Play service account key has no private_key");
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: file.private_key, format: "pem" });
  } catch {
    throw settingsError("The Google Play service account key's private_key is not a readable private key");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw settingsError("The Google Play service account key's private_key is not an RSA key");
  }
  // `token_uri` in the file is ignored on purpose: the token is only ever asked of Google's fixed host.
  const keyId = typeof file.private_key_id === "string" && KEY_ID_RE.test(file.private_key_id)
    ? file.private_key_id
    : undefined;
  const cacheKey = createHash("sha256").update(email).update("\n").update(file.private_key).digest("hex");
  return { email, key, keyId, cacheKey };
}

function readPackageName(value: string | undefined): string {
  if (
    typeof value !== "string" ||
    value.length > PACKAGE_NAME_MAX ||
    !new RegExp(`^${PACKAGE_NAME_PATTERN}$`).test(value)
  ) {
    throw settingsError(SETTINGS_MESSAGE);
  }
  return value;
}

/** The only way out: a network failure says only that Google could not be reached (its error may name a URL). */
async function send(ctx: ProviderContext, request: PaymentHttpRequest): Promise<PaymentHttpResponse> {
  try {
    return await ctx.http(request);
  } catch {
    throw unreachable();
  }
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function fetchAccessToken(ctx: ProviderContext, account: ServiceAccount): Promise<string> {
  const iat = Math.floor(ctx.now().getTime() / 1000);
  const header = base64url({ alg: "RS256", typ: "JWT", ...(account.keyId ? { kid: account.keyId } : {}) });
  const claims = base64url({ iss: account.email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 });
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), account.key).toString("base64url");
  const response = await send(ctx, {
    method: "POST",
    url: TOKEN_URL,
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${signature}`,
    }).toString(),
  });
  // 400 invalid_grant (a deleted or wrong key, a disabled account) and 401 are the studio's settings; Google's
  // words are not passed on.
  if (response.status === 400 || response.status === 401 || response.status === 403) throw authFailed();
  if (response.status !== 200) throw unreachable();
  const body = storeJson(response, STORE) as Record<string, unknown> | null;
  const token = body?.access_token;
  const expiresIn = body?.expires_in;
  if (
    typeof token !== "string" ||
    token.length === 0 ||
    token.length > 4096 ||
    /[\s]/.test(token) ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw unexpected();
  }
  const refreshAt = ctx.now().getTime() + expiresIn * 1000 - TOKEN_REFRESH_MARGIN_MS;
  if (refreshAt > ctx.now().getTime()) {
    if (tokens.size >= TOKEN_CACHE_MAX) tokens.delete(tokens.keys().next().value as string);
    tokens.set(account.cacheKey, { token, refreshAt });
  }
  return token;
}

/** An access token for the service account: the cached one while it is valid, else one fetched once at a time. */
async function accessToken(ctx: ProviderContext, account: ServiceAccount): Promise<string> {
  const cached = tokens.get(account.cacheKey);
  if (cached && cached.refreshAt > ctx.now().getTime()) return cached.token;
  tokens.delete(account.cacheKey);
  const pending = inFlight.get(account.cacheKey);
  if (pending) return pending;
  const fetching = fetchAccessToken(ctx, account).finally(() => inFlight.delete(account.cacheKey));
  inFlight.set(account.cacheKey, fetching);
  return fetching;
}

/** A call to the Publisher API. 401/403 drop the cached token (it may be revoked) and blame the settings. */
async function publisher(
  ctx: ProviderContext,
  account: ServiceAccount,
  method: "GET" | "POST",
  url: string
): Promise<PaymentHttpResponse> {
  const token = await accessToken(ctx, account);
  const response = await send(ctx, {
    method,
    url,
    headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    ...(method === "POST" ? { body: "" } : {}),
  });
  if (response.status === 401 || response.status === 403) {
    tokens.delete(account.cacheKey);
    throw authFailed();
  }
  return response;
}

function readReceipt(receipt: unknown): { productId: string; purchaseToken: string } {
  if (typeof receipt !== "object" || receipt === null || Array.isArray(receipt)) {
    throw invalidReceipt("The Google Play receipt must be an object with productId and purchaseToken");
  }
  const fields = receipt as Record<string, unknown>;
  for (const name of Object.keys(fields)) {
    if (name !== "productId" && name !== "purchaseToken") {
      throw invalidReceipt(`The Google Play receipt does not take the field ${JSON.stringify(name.slice(0, 64))}`);
    }
  }
  const { productId, purchaseToken } = fields;
  if (typeof productId !== "string" || productIdProblem(productId) !== undefined) {
    throw invalidReceipt("The Google Play receipt's productId is not a Play product id");
  }
  if (typeof purchaseToken !== "string" || !PURCHASE_TOKEN_RE.test(purchaseToken)) {
    throw invalidReceipt("The Google Play receipt's purchaseToken is not a Play purchase token");
  }
  return { productId, purchaseToken };
}

function productIdProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return "The Google Play product id is required";
  if (value.length > PRODUCT_ID_MAX) return `A Google Play product id is at most ${PRODUCT_ID_MAX} characters`;
  if (!new RegExp(`^${PRODUCT_ID_PATTERN}$`).test(value)) {
    return "A Google Play product id starts with a lower-case letter or digit and has only a-z, 0-9, _ and .";
  }
  return undefined;
}

interface Purchase {
  purchaseState: number;
  consumed: boolean;
  orderId?: string;
  test: boolean;
  quantity: number;
  /** The `obfuscatedExternalAccountId` the game set at purchase (the buyer token), when it set one. */
  buyer?: string;
}

/** The `ProductPurchase` Google answered, checked field by field; anything off is Google's answer, not a grant. */
function readPurchase(response: PaymentHttpResponse, productId: string): Purchase {
  const body = storeJson(response, STORE);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw unexpected();
  const p = body as Record<string, unknown>;
  // purchaseState: 0 purchased, 1 cancelled, 2 pending.
  if (p.purchaseState !== 0 && p.purchaseState !== 1 && p.purchaseState !== 2) throw unexpected();
  // consumptionState: 0 yet to be consumed, 1 consumed.
  if (p.consumptionState !== undefined && p.consumptionState !== 0 && p.consumptionState !== 1) throw unexpected();
  if (p.productId !== undefined && p.productId !== productId) throw unexpected();
  if (p.orderId !== undefined && (typeof p.orderId !== "string" || p.orderId.length > ORDER_ID_MAX)) {
    throw unexpected();
  }
  // Absent means 1.
  const quantity = p.quantity === undefined ? 1 : p.quantity;
  if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) {
    throw unexpected();
  }
  if (
    p.refundableQuantity !== undefined &&
    (typeof p.refundableQuantity !== "number" || !Number.isInteger(p.refundableQuantity) || p.refundableQuantity < 0 ||
      p.refundableQuantity > quantity)
  ) {
    throw unexpected();
  }
  // purchaseType is set only outside the standard flow: 0 test (license tester), 1 promo code, 2 rewarded ad.
  // Promo and rewarded purchases are real (the player redeemed a code or watched an ad), so only 0 is sandbox.
  if (p.purchaseType !== undefined && p.purchaseType !== 0 && p.purchaseType !== 1 && p.purchaseType !== 2) {
    throw unexpected();
  }
  // Play caps the obfuscated account id at 64 characters.
  const buyer = p.obfuscatedExternalAccountId;
  if (buyer !== undefined && buyer !== null && (typeof buyer !== "string" || buyer.length > 64)) throw unexpected();
  if (p.refundableQuantity === 0) {
    throw invalidReceipt("This Google Play purchase was refunded");
  }
  return {
    ...(typeof buyer === "string" && buyer !== "" ? { buyer } : {}),
    purchaseState: p.purchaseState,
    consumed: p.consumptionState === 1,
    orderId: typeof p.orderId === "string" && p.orderId.length > 0 ? p.orderId : undefined,
    test: p.purchaseType === 0,
    // What is still paid for: Play may refund part of a purchase of several before the game redeems it.
    quantity: p.refundableQuantity === undefined ? quantity : (p.refundableQuantity as number),
  };
}

async function getPurchase(
  ctx: ProviderContext,
  account: ServiceAccount,
  url: string,
  productId: string
): Promise<Purchase> {
  const response = await publisher(ctx, account, "GET", url);
  // 400/404/410: Google does not know this token for this package and product (another game's, another product's,
  // made up, or too old). The same answer for all of them.
  if (response.status === 400 || response.status === 404 || response.status === 410) {
    throw invalidReceipt("Google Play does not know this purchase for this game");
  }
  if (response.status !== 200) throw unreachable();
  return readPurchase(response, productId);
}

export const googlePlayProvider: PaymentProvider = {
  id: "google-play",
  title: "Google Play",
  flow: "receipt",
  untried: true,
  platforms: ["android"],
  buyerToken: "id64",
  settings: [
    {
      name: "packageName",
      title: "Package name",
      description: "The game's application id on Google Play. A purchase is accepted only if Play sold it in this app.",
      secret: false,
      required: true,
      pattern: PACKAGE_NAME_PATTERN,
      maxLength: PACKAGE_NAME_MAX,
      example: "com.studio.game",
    },
    {
      name: "serviceAccountJson",
      title: "Service account key (JSON)",
      description:
        "The JSON key file of a Google Cloud service account with the Google Play Android Developer API enabled, " +
        "invited in the Play Console (Users and permissions) with View financial data and Manage orders and " +
        "subscriptions for this app.",
      secret: true,
      required: true,
      maxLength: SERVICE_ACCOUNT_MAX,
      multiline: true,
    },
    REQUIRE_BUYER_TOKEN_SETTING,
  ],
  productSchema: {
    type: "object",
    properties: {
      productId: {
        type: "string",
        title: "Play product id",
        description: "The one-time product's id in the Play Console.",
        pattern: `^${PRODUCT_ID_PATTERN}$`,
        minLength: 1,
        maxLength: PRODUCT_ID_MAX,
      },
    },
    required: ["productId"],
    additionalProperties: false,
  },

  validateProduct(entry: unknown): ProviderProblem[] {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return [{ field: "", message: "The Google Play entry must be an object with productId" }];
    }
    const problems: ProviderProblem[] = [];
    for (const name of Object.keys(entry)) {
      if (name !== "productId") problems.push({ field: name, message: "Not a field of a Google Play entry" });
    }
    const problem = productIdProblem((entry as Record<string, unknown>).productId);
    if (problem) problems.push({ field: "productId", message: problem });
    return problems;
  },

  storeProductId(entry) {
    return String(entry.productId);
  },

  async redeem(ctx, receipt): Promise<VerifiedPayment> {
    const { productId, purchaseToken } = readReceipt(receipt);
    const packageName = readPackageName(ctx.settings.packageName);
    const account = readServiceAccount(ctx.settings.serviceAccountJson);
    const url =
      `${API_URL}/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}` +
      `/tokens/${encodeURIComponent(purchaseToken)}`;

    const purchase = await getPurchase(ctx, account, url, productId);
    if (purchase.purchaseState === 2) {
      throw new PaymentError(402, "payment_pending", "This Google Play purchase is not paid yet; try again once it is");
    }
    if (purchase.purchaseState === 1) throw invalidReceipt("This Google Play purchase was cancelled");
    // The buyer token the game set at purchase (`setObfuscatedAccountId`): this player's, or refused, unconsumed.
    checkBuyer(ctx, purchase.buyer, "id64");

    // Not consumed here: `fulfill` does it once the app has granted it. A grant that is refused leaves the purchase
    // unacknowledged, and Play refunds it after three days rather than keep money for nothing. Already consumed is
    // answered as paid all the same: the order is unique on the transaction id, so a retry after a grant (or a
    // redeem racing this one) finds the existing order instead of granting twice, and a token another player
    // already redeemed is refused there (receipt_used).
    const transactionId = purchase.orderId
      ?? `${TOKEN_ID_PREFIX}${createHash("sha256").update(purchaseToken).digest("hex")}`;
    return { transactionId, storeProductId: productId, sandbox: purchase.test, quantity: purchase.quantity };
  },

  async fulfill(ctx, _payment, receipt): Promise<void> {
    const { productId, purchaseToken } = readReceipt(receipt);
    const packageName = readPackageName(ctx.settings.packageName);
    const account = readServiceAccount(ctx.settings.serviceAccountJson);
    const url =
      `${API_URL}/${encodeURIComponent(packageName)}/purchases/products/${encodeURIComponent(productId)}` +
      `/tokens/${encodeURIComponent(purchaseToken)}`;
    // Consuming also acknowledges it, so Play keeps the money. Consumed already (a retry, a race) is done too.
    const consumed = await publisher(ctx, account, "POST", `${url}:consume`);
    if (consumed.status >= 200 && consumed.status <= 299) return;
    // Google's error for "already consumed" is not documented; ask again rather than guess from its words.
    const purchase = await getPurchase(ctx, account, url, productId);
    if (purchase.purchaseState !== 0 || !purchase.consumed) throw unreachable();
  },

  async testSettings(ctx) {
    try {
      const packageName = readPackageName(ctx.settings.packageName);
      const account = readServiceAccount(ctx.settings.serviceAccountJson);
      // Read only, and needs the same permission as checking a purchase. The last hour keeps the answer small.
      const startTime = ctx.now().getTime() - 60 * 60 * 1000;
      const response = await publisher(
        ctx,
        account,
        "GET",
        `${API_URL}/${encodeURIComponent(packageName)}/purchases/voidedpurchases?startTime=${startTime}`
      );
      if (response.status === 404 || response.status === 400) {
        return { ok: false, message: `Google Play does not know the package ${packageName} for this service account` };
      }
      if (response.status !== 200) return { ok: false, message: `${STORE} could not be reached; try again` };
      return { ok: true, message: `The service account can read purchases of ${packageName} on Google Play` };
    } catch (error) {
      if (error instanceof PaymentError) return { ok: false, message: error.message };
      return { ok: false, message: `${STORE} could not be checked` };
    }
  },
};
