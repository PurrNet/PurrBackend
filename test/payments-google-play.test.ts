import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { test } from "node:test";
import { googlePlayProvider } from "../src/payments/google-play.ts";
import {
  PaymentError,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type ProviderContext,
  type VerifiedPayment,
} from "../src/payments/types.ts";

// Google Play: the client sends the product id and purchase token Unity IAP got from Play; we check them with the
// Android Publisher API under the studio's service account and consume the purchase. Google is faked here: it
// answers like the real API and checks the JWT the provider signs with the key the test generated.

const PACKAGE = "com.studio.game";
const PRODUCT = "gems_500";
const TOKEN = "opaque-token.AO-J1Oz_abc123";
const ACCESS_TOKEN = "ya29.access-token-from-google";
const EMAIL = "purr-backend@studio-project.iam.gserviceaccount.com";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const PURCHASE_URL =
  `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}` +
  `/purchases/products/${PRODUCT}/tokens/${encodeURIComponent(TOKEN)}`;

interface FakeGoogle {
  requests: PaymentHttpRequest[];
  tokenRequests: number;
  consumed: boolean;
  /** The purchase as Google holds it, or a status Google answers instead. */
  purchase: Record<string, unknown> | number;
  /** What the consume call answers. */
  consumeStatus: number;
  /** What the token endpoint answers (200 issues ACCESS_TOKEN). */
  tokenStatus: number;
  /** What the voided purchases list answers (testSettings). */
  voidedStatus: number;
  expiresIn: number;
}

function newKey(): { privatePem: string; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), publicKey };
}

function serviceAccount(privatePem: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "service_account",
    project_id: "studio-project",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: privatePem,
    client_email: EMAIL,
    token_uri: "https://evil.example/token",
    ...extra,
  }, null, 2);
}

function json(status: number, value: unknown): PaymentHttpResponse {
  return { status, headers: new Headers({ "content-type": "application/json" }), body: Buffer.from(JSON.stringify(value)) };
}

function fakeGoogle(publicKey: KeyObject, clock: () => number): FakeGoogle & { http: ProviderContext["http"] } {
  const state: FakeGoogle = {
    requests: [],
    tokenRequests: 0,
    consumed: false,
    purchase: { kind: "androidpublisher#productPurchase", purchaseState: 0, consumptionState: 0, orderId: "GPA.3345-1234-5678-90123", acknowledgementState: 0, regionCode: "US" },
    consumeStatus: 200,
    tokenStatus: 200,
    voidedStatus: 200,
    expiresIn: 3599,
  };
  const http = async (request: PaymentHttpRequest): Promise<PaymentHttpResponse> => {
    state.requests.push(request);
    if (request.url === TOKEN_URL) {
      assert.equal(request.method, "POST");
      assert.equal(request.headers?.["content-type"], "application/x-www-form-urlencoded");
      const form = new URLSearchParams(String(request.body));
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [header, claims, signature] = String(form.get("assertion")).split(".");
      const signed = verify("sha256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"));
      if (!signed) return json(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." });
      const h = JSON.parse(Buffer.from(header, "base64url").toString());
      const c = JSON.parse(Buffer.from(claims, "base64url").toString());
      assert.equal(h.alg, "RS256");
      assert.equal(h.typ, "JWT");
      assert.equal(c.iss, EMAIL);
      assert.equal(c.scope, "https://www.googleapis.com/auth/androidpublisher");
      assert.equal(c.aud, TOKEN_URL);
      assert.equal(c.iat, Math.floor(clock() / 1000));
      assert.ok(c.exp > c.iat && c.exp - c.iat <= 3600);
      state.tokenRequests++;
      if (state.tokenStatus !== 200) return json(state.tokenStatus, { error: "invalid_grant", error_description: "secret detail from google" });
      return json(200, { access_token: ACCESS_TOKEN, expires_in: state.expiresIn, token_type: "Bearer" });
    }
    assert.ok(request.url.startsWith("https://androidpublisher.googleapis.com/androidpublisher/v3/applications/"));
    if (request.headers?.authorization !== `Bearer ${ACCESS_TOKEN}`) return json(401, { error: { code: 401 } });
    if (request.url === PURCHASE_URL && request.method === "GET") {
      if (typeof state.purchase === "number") {
        return json(state.purchase, { error: { code: state.purchase, message: "secret detail from google" } });
      }
      return json(200, { ...state.purchase, ...(state.consumed ? { consumptionState: 1, acknowledgementState: 1 } : {}) });
    }
    if (request.url === `${PURCHASE_URL}:consume` && request.method === "POST") {
      if (state.consumeStatus !== 200) return json(state.consumeStatus, { error: { code: state.consumeStatus } });
      state.consumed = true;
      return { status: 200, headers: new Headers(), body: Buffer.alloc(0) };
    }
    if (request.url.startsWith(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}/purchases/voidedpurchases?`)) {
      assert.equal(request.method, "GET");
      if (state.voidedStatus !== 200) return json(state.voidedStatus, { error: { code: state.voidedStatus } });
      return json(200, { voidedPurchases: [] });
    }
    // Any other package or product: Google does not know the token there.
    return json(404, { error: { code: 404, message: "The purchase token was not found." } });
  };
  return Object.assign(state, { http });
}

function setup(options: { serviceAccountJson?: string; packageName?: string } = {}) {
  const { privatePem, publicKey } = newKey();
  let clock = Date.UTC(2026, 10, 20, 12, 0, 0);
  const google = fakeGoogle(publicKey, () => clock);
  const ctx: ProviderContext = {
    settings: {
      packageName: options.packageName ?? PACKAGE,
      serviceAccountJson: options.serviceAccountJson ?? serviceAccount(privatePem),
    },
    http: google.http,
    now: () => new Date(clock),
    production: false,
    webhookUrl: "https://backend.example/api/webhooks/payments/wh_x",
    returnUrl: "https://backend.example/payments/done",
  };
  return { ctx, google, privatePem, advance: (ms: number) => { clock += ms; } };
}

function redeem(ctx: ProviderContext, receipt: unknown): Promise<VerifiedPayment> {
  assert.ok(googlePlayProvider.redeem);
  return googlePlayProvider.redeem(ctx, receipt);
}

/** A redeem, then the delivery the app reports once it granted it (`fulfill`: the consume). */
async function redeemAndFulfill(ctx: ProviderContext, receipt: unknown): Promise<VerifiedPayment> {
  const payment = await redeem(ctx, receipt);
  assert.ok(googlePlayProvider.fulfill);
  await googlePlayProvider.fulfill(ctx, payment, receipt);
  return payment;
}

async function refused(promise: Promise<unknown>, status: number, code: string): Promise<PaymentError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    assert.equal(error.code, code, error.message);
    return error;
  }
  assert.fail(`expected ${status} ${code}`);
}

test("describes itself as a receipt provider for android", () => {
  assert.equal(googlePlayProvider.id, "google-play");
  assert.equal(googlePlayProvider.flow, "receipt");
  assert.deepEqual(googlePlayProvider.platforms, ["android"]);
  const fields = Object.fromEntries(googlePlayProvider.settings.map((field) => [field.name, field]));
  assert.equal(fields.packageName.required, true);
  assert.equal(fields.packageName.secret, false);
  assert.equal(fields.serviceAccountJson.secret, true);
  assert.equal(fields.serviceAccountJson.required, true);
  assert.equal(fields.serviceAccountJson.multiline, true);
  assert.ok((fields.serviceAccountJson.maxLength ?? 0) >= 4096);
  assert.equal(googlePlayProvider.webhook, undefined);
});

test("a product entry names the Play product id, and nothing else", () => {
  assert.deepEqual(googlePlayProvider.validateProduct({ productId: "gems_500" }, undefined), []);
  assert.equal(googlePlayProvider.storeProductId?.({ productId: "gems_500" }), "gems_500");
  assert.deepEqual(googlePlayProvider.validateProduct({}, undefined).map((p) => p.field), ["productId"]);
  assert.deepEqual(googlePlayProvider.validateProduct({ productId: "Gems 500" }, undefined).map((p) => p.field), ["productId"]);
  assert.deepEqual(googlePlayProvider.validateProduct({ productId: "a".repeat(140) }, undefined).map((p) => p.field), ["productId"]);
  assert.deepEqual(googlePlayProvider.validateProduct({ productId: "gems", price: 1 }, undefined).map((p) => p.field), ["price"]);
  assert.equal(googlePlayProvider.validateProduct("gems", undefined).length, 1);
});

test("a purchased token is verified for the studio's package and paid once by its order id; consumed only once delivered", async () => {
  const { ctx, google } = setup();
  const receipt = { productId: PRODUCT, purchaseToken: TOKEN };
  const payment = await redeem(ctx, receipt);
  assert.deepEqual(payment, {
    transactionId: "GPA.3345-1234-5678-90123",
    storeProductId: PRODUCT,
    sandbox: false,
    quantity: 1,
  });
  // A grant the app refuses leaves it unconsumed, so Play refunds it after three days.
  assert.equal(google.consumed, false);
  assert.ok(!google.requests.some((r) => r.url.endsWith(":consume")));
  await googlePlayProvider.fulfill?.(ctx, payment, receipt);
  assert.equal(google.consumed, true);
  const consume = google.requests.find((r) => r.url.endsWith(":consume"));
  assert.ok(consume);
  assert.equal(consume.method, "POST");
});

test("the quantity Google reports is the quantity paid", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 0, consumptionState: 0, orderId: "GPA.1", quantity: 3 };
  assert.equal((await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN })).quantity, 3);
});

test("a license tester's purchase is reported as sandbox, with a token-derived id when it has no order id", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 0, consumptionState: 0, purchaseType: 0 };
  const payment = await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(payment.sandbox, true);
  assert.equal(payment.transactionId, `token-sha256:${createHash("sha256").update(TOKEN).digest("hex")}`);
});

test("a pending purchase is refused as not paid yet, and not consumed", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 2, consumptionState: 0, orderId: "GPA.2" };
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 402, "payment_pending");
  assert.equal(google.consumed, false);
});

test("a cancelled purchase is refused", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 1, consumptionState: 0, orderId: "GPA.3" };
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 400, "receipt_invalid");
  assert.equal(google.consumed, false);
});

test("a fully refunded purchase is refused", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 0, consumptionState: 1, orderId: "GPA.4", quantity: 1, refundableQuantity: 0 };
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 400, "receipt_invalid");
});

test("a partly refunded purchase grants only what is still paid for", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 0, consumptionState: 0, orderId: "GPA.5", quantity: 5, refundableQuantity: 1 };
  const payment = await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(payment.quantity, 1);
});

test("a refundable quantity larger than the purchase is not Google's answer, and is refused", async () => {
  const { ctx, google } = setup();
  google.purchase = { purchaseState: 0, consumptionState: 0, orderId: "GPA.6", quantity: 2, refundableQuantity: 3 };
  await assert.rejects(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }));
});

test("another package's token is refused, whether Google answers 404 or 400", async () => {
  for (const status of [404, 400, 410]) {
    const { ctx, google } = setup();
    google.purchase = status;
    const error = await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 400, "receipt_invalid");
    assert.doesNotMatch(error.message, /secret detail/);
    assert.equal(google.consumed, false);
  }
  // The package always comes from the settings: a token bought in another game is asked about under ours.
  const { ctx, google } = setup({ packageName: "com.other.game" });
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 400, "receipt_invalid");
  assert.ok(google.requests.some((r) => r.url.includes("/applications/com.other.game/")));
});

test("a token bought for another product is refused", async () => {
  const { ctx } = setup();
  await refused(redeem(ctx, { productId: "gems_100", purchaseToken: TOKEN }), 400, "receipt_invalid");
});

test("a purchase someone already consumed is still answered, so a retry after a failed grant finds its order", async () => {
  const { ctx, google } = setup();
  google.consumed = true;
  const payment = await redeemAndFulfill(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(payment.transactionId, "GPA.3345-1234-5678-90123");
});

test("a consume that fails is a store failure unless Google then reports the purchase consumed", async () => {
  const { ctx, google } = setup();
  google.consumeStatus = 503;
  await refused(redeemAndFulfill(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "store_unavailable");

  // Two redeems raced: the other one consumed it first.
  const raced = setup();
  raced.google.consumeStatus = 400;
  const http = raced.google.http;
  raced.ctx.http = async (request) => {
    const response = await http(request);
    if (request.url.endsWith(":consume")) raced.google.consumed = true;
    return response;
  };
  const payment = await redeemAndFulfill(raced.ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(payment.transactionId, "GPA.3345-1234-5678-90123");
});

test("wrong credentials are the studio's settings, answered 502 without Google's words", async () => {
  const { ctx, google } = setup();
  google.tokenStatus = 400;
  const error = await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "store_auth_failed");
  assert.doesNotMatch(error.message, /secret detail/);

  for (const status of [401, 403]) {
    const denied = setup();
    const http = denied.google.http;
    denied.ctx.http = async (request) =>
      request.url === PURCHASE_URL ? json(status, { error: { message: "secret detail from google" } }) : http(request);
    const failure = await refused(redeem(denied.ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "store_auth_failed");
    assert.match(failure.message, /Play Console/);
    assert.doesNotMatch(failure.message, /secret detail/);
  }
});

test("the private key and the access token never appear in any thrown message", async () => {
  const outcomes: Array<(s: ReturnType<typeof setup>) => void> = [
    (s) => { s.google.tokenStatus = 400; },
    (s) => { s.google.purchase = 404; },
    (s) => { s.google.purchase = 403; },
    (s) => { s.google.purchase = 500; },
    (s) => { s.google.purchase = { purchaseState: 2 }; },
    (s) => { s.google.consumeStatus = 500; },
    (s) => { s.ctx.http = async () => { throw new Error(`socket closed ${ACCESS_TOKEN} ${s.privatePem}`); }; },
  ];
  for (const arrange of outcomes) {
    const s = setup();
    arrange(s);
    try {
      await redeemAndFulfill(s.ctx, { productId: PRODUCT, purchaseToken: TOKEN });
      assert.fail("expected a refusal");
    } catch (error) {
      assert.ok(error instanceof PaymentError);
      const text = `${error.message} ${error.stack ?? ""}`;
      assert.doesNotMatch(text, /PRIVATE KEY/);
      assert.ok(!text.includes(s.privatePem.split("\n")[1]));
      assert.ok(!text.includes(ACCESS_TOKEN));
    }
  }
});

test("the access token is reused while valid and fetched again shortly before it expires", async () => {
  const { ctx, google, advance } = setup();
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  google.consumed = false;
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(google.tokenRequests, 1);
  advance(50 * 60 * 1000);
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(google.tokenRequests, 1);
  advance(9 * 60 * 1000);
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(google.tokenRequests, 2);
});

test("an access token Google refuses is not reused", async () => {
  const { ctx, google } = setup();
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  const http = google.http;
  ctx.http = async (request) => (request.url === PURCHASE_URL ? json(401, {}) : http(request));
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "store_auth_failed");
  ctx.http = http;
  await redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN });
  assert.equal(google.tokenRequests, 2);
});

test("a malformed service account key is refused before anything is sent", async () => {
  const { privatePem } = newKey();
  const bad = [
    "not json",
    "[]",
    JSON.stringify({ private_key: privatePem }),
    JSON.stringify({ client_email: EMAIL }),
    JSON.stringify({ client_email: "someone@gmail.com", private_key: privatePem }),
    JSON.stringify({ client_email: EMAIL, private_key: "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----\n" }),
    JSON.stringify({ type: "authorized_user", client_email: EMAIL, private_key: privatePem }),
    serviceAccount(privatePem, { padding: "x".repeat(9000) }),
  ];
  for (const serviceAccountJson of bad) {
    const { ctx, google } = setup({ serviceAccountJson });
    const error = await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "settings_invalid");
    assert.match(error.message, /service account/);
    assert.ok(!error.message.includes(privatePem.split("\n")[1]));
    assert.equal(google.requests.length, 0);
  }
});

test("the receipt is bounded and refused field by field before Google is asked", async () => {
  const bad: unknown[] = [
    null,
    "token",
    [],
    {},
    { productId: PRODUCT },
    { purchaseToken: TOKEN },
    { productId: PRODUCT, purchaseToken: "" },
    { productId: PRODUCT, purchaseToken: "a".repeat(1025) },
    { productId: PRODUCT, purchaseToken: "../../voidedpurchases" },
    { productId: PRODUCT, purchaseToken: "tok en" },
    { productId: "Gems/500", purchaseToken: TOKEN },
    { productId: "a".repeat(140), purchaseToken: TOKEN },
    { productId: 5, purchaseToken: TOKEN },
    { productId: PRODUCT, purchaseToken: TOKEN, packageName: "com.other.game" },
  ];
  for (const receipt of bad) {
    const { ctx, google } = setup();
    await refused(redeem(ctx, receipt), 400, "receipt_invalid");
    assert.equal(google.requests.length, 0, JSON.stringify(receipt));
  }
});

test("a package name in the settings that is not one is refused before Google is asked", async () => {
  const { ctx, google } = setup({ packageName: "com.studio/../x" });
  await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "settings_invalid");
  assert.equal(google.requests.length, 0);
});

test("an answer from Google that is not a purchase is a store failure, not a grant", async () => {
  for (const purchase of [{ purchaseState: "0" }, {}, { purchaseState: 0, quantity: 0 }, { purchaseState: 0, orderId: 7 }]) {
    const { ctx, google } = setup();
    google.purchase = purchase;
    await refused(redeem(ctx, { productId: PRODUCT, purchaseToken: TOKEN }), 502, "store_unavailable");
    assert.equal(google.consumed, false);
  }
});

test("testing the settings reads the package's voided purchases and changes nothing", async () => {
  assert.ok(googlePlayProvider.testSettings);
  const { ctx, google } = setup();
  const ok = await googlePlayProvider.testSettings(ctx);
  assert.equal(ok.ok, true);
  assert.ok(google.requests.every((r) => r.url === TOKEN_URL || r.method === "GET"));

  google.voidedStatus = 403;
  const denied = await googlePlayProvider.testSettings(ctx);
  assert.equal(denied.ok, false);
  assert.match(denied.message, /Play Console/);

  const broken = setup({ serviceAccountJson: "{" });
  const invalid = await googlePlayProvider.testSettings(broken.ctx);
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /service account/);

  const refusedKey = setup();
  refusedKey.google.tokenStatus = 400;
  const result = await googlePlayProvider.testSettings(refusedKey.ctx);
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.message, /secret detail/);
});

// The buyer token (`obfuscatedExternalAccountId`): the app hands each player an opaque id to set at purchase
// (`setObfuscatedAccountId`); a purchase made with another player's is refused, so it never credits another account.
const BUYER = "Zm9vYmFyLWJ1eWVyLXRva2VuLW9mLXRoaXMtcGxheWVyLTAx";
const OTHER_BUYER = "b3RoZXItcGxheWVyLWJ1eWVyLXRva2VuLTAwMDAwMDAwMDA";

test("Google Play carries the buyer token as an id of at most 64 characters", () => {
  assert.equal(googlePlayProvider.buyerToken, "id64");
  const field = googlePlayProvider.settings.find((f) => f.name === "requireBuyerToken");
  assert.ok(field && field.title && field.description);
  assert.deepEqual([field.required, field.secret, field.pattern], [false, false, "true|false"]);
});

test("a purchase made with this player's buyer token is accepted; with another player's it is refused: receipt_other_buyer", async () => {
  const receipt = { productId: PRODUCT, purchaseToken: TOKEN };
  const { ctx, google } = setup();
  google.purchase = { ...(google.purchase as Record<string, unknown>), obfuscatedExternalAccountId: BUYER };
  assert.equal((await redeem({ ...ctx, buyerToken: BUYER }, receipt)).transactionId, "GPA.3345-1234-5678-90123");
  const error = await refused(redeem({ ...ctx, buyerToken: OTHER_BUYER }, receipt), 400, "receipt_other_buyer");
  assert.ok(!error.message.includes(BUYER) && !error.message.includes(OTHER_BUYER), "names neither token");
  // Compared exactly: an id is not a UUID, its case counts.
  await refused(redeem({ ...ctx, buyerToken: BUYER.toLowerCase() }, receipt), 400, "receipt_other_buyer");
  // Without an expected token (never given by the app), a purchase that carries one is refused all the same.
  await refused(redeem(ctx, receipt), 400, "receipt_other_buyer");
  // Nothing was consumed: the purchase stays the buyer's to redeem.
  assert.equal(google.consumed, false);
  // Google's answer with a token that is not a string is unexpected, never a grant.
  google.purchase = { ...(google.purchase as Record<string, unknown>), obfuscatedExternalAccountId: 7 };
  await refused(redeem({ ...ctx, buyerToken: BUYER }, receipt), 502, "store_unavailable");
});

test("a purchase without a buyer token is accepted, unless the settings require one: receipt_buyer_missing", async () => {
  const receipt = { productId: PRODUCT, purchaseToken: TOKEN };
  const { ctx, google } = setup();
  assert.ok(await redeem({ ...ctx, buyerToken: BUYER }, receipt));
  assert.ok(await redeem({ ...ctx, buyerToken: BUYER, settings: { ...ctx.settings, requireBuyerToken: "false" } }, receipt));
  const required = { ...ctx, buyerToken: BUYER, settings: { ...ctx.settings, requireBuyerToken: "true" } };
  await refused(redeem(required, receipt), 400, "receipt_buyer_missing");
  google.purchase = { ...(google.purchase as Record<string, unknown>), obfuscatedExternalAccountId: BUYER };
  assert.ok(await redeem(required, receipt));
});
