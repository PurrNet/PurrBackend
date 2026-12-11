import assert from "node:assert/strict";
import { createPrivateKey, sign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { appleProvider, createAppleProvider } from "../src/payments/apple.ts";
import { PaymentError, type PaymentProvider, type ProviderContext } from "../src/payments/types.ts";

// The Apple provider against test chains shaped like Apple's (test/fixtures/apple/generate.sh): Apple-signed
// transactions cannot be made here, so the provider under test trusts the fixture root instead of Apple Root CA - G3.
// `appleProvider` itself, with the pinned Apple root, must refuse every one of them.

const BUNDLE = "com.studio.game";

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/apple/${name}`, import.meta.url), "utf8");
}

function der(name: string): string {
  return new X509Certificate(fixture(name)).raw.toString("base64");
}

const CHAIN = [der("leaf.pem"), der("intermediate.pem"), der("root.pem")];
const OTHER_CHAIN = [der("other-leaf.pem"), der("other-intermediate.pem"), der("other-root.pem")];
const LEAF_KEY = fixture("leaf-key.pem");

const provider: PaymentProvider = createAppleProvider({ roots: [fixture("root.pem")] });

function ctx(settings: Record<string, string> = { bundleId: BUNDLE, appAppleId: "1234567890" }): ProviderContext {
  return {
    settings,
    http: async () => {
      throw new Error("the Apple provider never calls out");
    },
    now: () => new Date(),
    production: false,
    webhookUrl: "https://backend.test/api/webhooks/payments/p1",
    returnUrl: "https://backend.test/return",
  };
}

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jws(
  payload: Record<string, unknown>,
  options: { chain?: string[]; key?: string; header?: Record<string, unknown> } = {}
): string {
  const header = options.header ?? { alg: "ES256", x5c: options.chain ?? CHAIN };
  const input = `${b64url(header)}.${b64url(payload)}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: createPrivateKey(options.key ?? LEAF_KEY),
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${signature.toString("base64url")}`;
}

function transaction(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    transactionId: "2000000123456789",
    originalTransactionId: "2000000123456789",
    bundleId: BUNDLE,
    productId: "com.studio.game.gems500",
    purchaseDate: Date.now() - 1000,
    quantity: 1,
    type: "Consumable",
    inAppOwnershipType: "PURCHASED",
    signedDate: Date.now(),
    environment: "Production",
    storefront: "USA",
    price: 4990,
    currency: "USD",
    ...overrides,
  };
}

async function refusal(promise: Promise<unknown>): Promise<PaymentError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a refusal");
}

async function redeemCode(receipt: unknown, settings?: Record<string, string>): Promise<string> {
  const error = await refusal(provider.redeem!(ctx(settings), receipt));
  return error.code;
}

function notification(
  type: string,
  data: Record<string, unknown>,
  options: { key?: string; chain?: string[]; subtype?: string } = {}
): Buffer {
  const payload = {
    notificationType: type,
    ...(options.subtype ? { subtype: options.subtype } : {}),
    notificationUUID: "5a4f6b2c-0000-4000-8000-000000000001",
    version: "2.0",
    signedDate: Date.now(),
    data: { bundleId: BUNDLE, environment: "Production", appAppleId: 1234567890, ...data },
  };
  return Buffer.from(JSON.stringify({ signedPayload: jws(payload, options) }));
}

test("a valid transaction is accepted and read from the signed payload", async () => {
  const payment = await provider.redeem!(ctx(), { signedTransaction: jws(transaction({ quantity: 2 })) });
  assert.deepEqual(payment, {
    transactionId: "2000000123456789",
    storeProductId: "com.studio.game.gems500",
    sandbox: false,
    quantity: 2,
  });
});

test("a non-consumable is accepted", async () => {
  const payment = await provider.redeem!(ctx(), { signedTransaction: jws(transaction({ type: "Non-Consumable" })) });
  assert.equal(payment.transactionId, "2000000123456789");
});

test("a restored non-consumable is the same payment as its purchase, so it never grants twice", async () => {
  const bought = await provider.redeem!(ctx(), { signedTransaction: jws(transaction({ type: "Non-Consumable" })) });
  const restored = await provider.redeem!(ctx(), {
    signedTransaction: jws(transaction({ type: "Non-Consumable", transactionId: "2000000999999999" })),
  });
  assert.equal(restored.transactionId, bought.transactionId);
});

test("a family-shared purchase is refused: the family member did not pay for it", async () => {
  for (const type of ["Consumable", "Non-Consumable"]) {
    const code = await redeemCode({
      signedTransaction: jws(transaction({ type, transactionId: "2000000999999999", inAppOwnershipType: "FAMILY_SHARED" })),
    });
    assert.equal(code, "receipt_family_shared", type);
  }
});

test("a transaction without a known ownership type is refused", async () => {
  for (const inAppOwnershipType of [undefined, "SOMETHING_ELSE", 1]) {
    assert.equal(await redeemCode({ signedTransaction: jws(transaction({ inAppOwnershipType })) }), "receipt_invalid");
  }
});

test("a refund of a restored non-consumable names the purchase it refunds", async () => {
  const signedTransactionInfo = jws(
    transaction({ type: "Non-Consumable", transactionId: "2000000999999999", revocationDate: Date.now(), revocationReason: 0 })
  );
  const result = await provider.webhook!(ctx(), notification("REFUND", { signedTransactionInfo }), new Headers());
  assert.deepEqual(result, { ok: true, events: [{ type: "refunded", transactionId: "2000000123456789" }] });
});

test("a sandbox transaction is reported as sandbox", async () => {
  const payment = await provider.redeem!(ctx(), { signedTransaction: jws(transaction({ environment: "Sandbox" })) });
  assert.equal(payment.sandbox, true);
});

test("an unknown environment is refused", async () => {
  assert.equal(await redeemCode({ signedTransaction: jws(transaction({ environment: "Staging" })) }), "receipt_invalid");
});

test("a signature by a key that is not the leaf's is refused", async () => {
  const signed = jws(transaction(), { key: fixture("stray-key.pem") });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a payload changed after signing is refused", async () => {
  const [header, , signature] = jws(transaction()).split(".");
  const forged = `${header}.${b64url(transaction({ quantity: 100 }))}.${signature}`;
  assert.equal(await redeemCode({ signedTransaction: forged }), "receipt_invalid");
});

test("a chain to another root is refused", async () => {
  const signed = jws(transaction(), { chain: OTHER_CHAIN, key: fixture("other-leaf-key.pem") });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a chain that names the trusted root but whose intermediate another root signed is refused", async () => {
  const chain = [der("other-leaf.pem"), der("other-intermediate.pem"), der("root.pem")];
  const signed = jws(transaction(), { chain, key: fixture("other-leaf-key.pem") });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a leaf the intermediate did not sign is refused", async () => {
  const chain = [der("other-leaf.pem"), der("intermediate.pem"), der("root.pem")];
  const signed = jws(transaction(), { chain, key: fixture("other-leaf-key.pem") });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a leaf without Apple's receipt-signing marker is refused", async () => {
  const chain = [der("plain-leaf.pem"), der("intermediate.pem"), der("root.pem")];
  const signed = jws(transaction(), { chain, key: fixture("plain-leaf-key.pem") });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("an intermediate without Apple's WWDR marker is refused", async () => {
  // The leaf in the intermediate's place: signed by the intermediate, but neither a CA nor marked as one.
  const chain = [der("leaf.pem"), der("leaf.pem"), der("root.pem")];
  assert.equal(await redeemCode({ signedTransaction: jws(transaction(), { chain }) }), "receipt_invalid");
});

test("a chain of other than three certificates is refused", async () => {
  const signed = jws(transaction(), { chain: CHAIN.slice(0, 2) });
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("an algorithm other than ES256 is refused", async () => {
  for (const alg of ["none", "HS256", "ES384", "RS256"]) {
    const signed = jws(transaction(), { header: { alg, x5c: CHAIN } });
    assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid", alg);
  }
});

test("a transaction signed while a certificate of the chain was not valid is refused", async () => {
  const signed = jws(transaction({ signedDate: Date.UTC(2001, 0, 1) }));
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a transaction dated in the future is refused", async () => {
  const signed = jws(transaction({ signedDate: Date.now() + 10 * 60_000 }));
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a transaction without a signed date is refused", async () => {
  const signed = jws(transaction({ signedDate: undefined }));
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid");
});

test("a transaction for another bundle id is refused", async () => {
  const signed = jws(transaction({ bundleId: "com.someone.else" }));
  assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_not_ours");
});

test("a revoked transaction is refused", async () => {
  const signed = jws(transaction({ revocationDate: Date.now() - 500, revocationReason: 0 }));
  const error = await refusal(provider.redeem!(ctx(), { signedTransaction: signed }));
  assert.equal(error.code, "receipt_revoked");
  assert.equal(error.status, 402);
});

test("a subscription is refused with its own code", async () => {
  for (const type of ["Auto-Renewable Subscription", "Non-Renewing Subscription"]) {
    const signed = jws(transaction({ type }));
    assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_type_unsupported", type);
  }
});

test("a transaction with a missing or malformed field is refused", async () => {
  for (const overrides of [
    { transactionId: undefined },
    { transactionId: 2000000123456789 },
    { productId: "has spaces" },
    { quantity: 0 },
    { quantity: 1.5 },
    { type: "Something" },
  ]) {
    const signed = jws(transaction(overrides));
    assert.equal(await redeemCode({ signedTransaction: signed }), "receipt_invalid", JSON.stringify(overrides));
  }
});

test("oversize input is refused before it is read", async () => {
  const error = await refusal(provider.redeem!(ctx(), { signedTransaction: "a".repeat(16 * 1024 + 1) }));
  assert.equal(error.code, "receipt_too_large");
  assert.equal(error.status, 400);
});

test("a receipt of another shape is refused", async () => {
  assert.equal(await redeemCode(null), "receipt_invalid");
  assert.equal(await redeemCode("eyJ..."), "receipt_invalid");
  assert.equal(await redeemCode({}), "receipt_invalid");
  assert.equal(await redeemCode({ signedTransaction: 5 }), "receipt_invalid");
  assert.equal(await redeemCode({ signedTransaction: "a.b" }), "receipt_invalid");
  assert.equal(await redeemCode({ signedTransaction: "not!.base64.url" }), "receipt_invalid");
  assert.equal(await redeemCode({ signedTransaction: jws(transaction()), extra: 1 }), "unknown_field");
  // A field name is the caller's own text: named back only when it is short and plain.
  const odd = await refusal(provider.redeem!(ctx(), { signedTransaction: "x", [`${"z".repeat(300)}<i>`]: 1 }));
  assert.ok(!odd.message.includes("<i>") && odd.message.length < 200);
});

test("a refusal never carries the receipt or the store's internals", async () => {
  const signed = jws(transaction({ bundleId: "com.someone.else" }));
  const error = await refusal(provider.redeem!(ctx(), { signedTransaction: signed }));
  assert.ok(!error.message.includes("com.someone.else"));
  assert.ok(!error.message.includes(signed.slice(0, 20)));
});

test("the pinned Apple root trusts none of the test chains", async () => {
  const error = await refusal(appleProvider.redeem!(ctx(), { signedTransaction: jws(transaction()) }));
  assert.equal(error.code, "receipt_invalid");
});

test("the provider is a receipt provider for iOS", () => {
  assert.equal(appleProvider.id, "apple");
  assert.equal(appleProvider.flow, "receipt");
  assert.deepEqual([...appleProvider.platforms], ["ios"]);
  const bundle = appleProvider.settings.find((field) => field.name === "bundleId");
  assert.ok(bundle?.required);
  assert.ok(appleProvider.settings.every((field) => !field.secret));
});

test("a product entry names Apple's product id", () => {
  assert.deepEqual(appleProvider.validateProduct({ productId: "com.studio.game.gems_500" }, undefined), []);
  assert.equal(appleProvider.storeProductId!({ productId: "com.studio.game.gems_500" }), "com.studio.game.gems_500");
  assert.deepEqual(
    appleProvider.validateProduct({}, undefined).map((problem) => problem.field),
    ["productId"]
  );
  assert.deepEqual(
    appleProvider.validateProduct({ productId: "has spaces" }, undefined).map((problem) => problem.field),
    ["productId"]
  );
  assert.deepEqual(
    appleProvider.validateProduct({ productId: "a", priceId: "x" }, undefined).map((problem) => problem.field),
    ["priceId"]
  );
  assert.equal(appleProvider.validateProduct("a", undefined).length, 1);
});

test("a refund notification is read from its verified transaction", async () => {
  const signedTransactionInfo = jws(transaction({ revocationDate: Date.now(), revocationReason: 0 }));
  for (const type of ["REFUND", "REVOKE"]) {
    const result = await provider.webhook!(ctx(), notification(type, { signedTransactionInfo }), new Headers());
    assert.deepEqual(result, { ok: true, events: [{ type: "refunded", transactionId: "2000000123456789" }] }, type);
  }
});

test("a notification the app does not act on is answered with no events", async () => {
  const signedTransactionInfo = jws(transaction());
  for (const type of ["CONSUMPTION_REQUEST", "REFUND_DECLINED", "REFUND_REVERSED", "TEST", "ONE_TIME_CHARGE"]) {
    const result = await provider.webhook!(ctx(), notification(type, { signedTransactionInfo }), new Headers());
    assert.deepEqual(result, { ok: true, events: [] }, type);
  }
});

test("a forged notification acts on nothing", async () => {
  const signedTransactionInfo = jws(transaction());
  const forgedOuter = notification("REFUND", { signedTransactionInfo }, { key: fixture("stray-key.pem") });
  const outer = await provider.webhook!(ctx(), forgedOuter, new Headers());
  assert.equal(outer.ok, false);
  assert.ok(!outer.ok && outer.status === 401);

  const otherRoot = notification(
    "REFUND",
    { signedTransactionInfo },
    { chain: OTHER_CHAIN, key: fixture("other-leaf-key.pem") }
  );
  const rooted = await provider.webhook!(ctx(), otherRoot, new Headers());
  assert.ok(!rooted.ok && rooted.status === 401);

  // A genuine notification carrying a forged transaction: the inner JWS is checked too.
  const forgedInner = jws(transaction(), { key: fixture("stray-key.pem") });
  const inner = await provider.webhook!(ctx(), notification("REFUND", { signedTransactionInfo: forgedInner }), new Headers());
  assert.ok(!inner.ok && inner.status === 401);

  const pinned = await appleProvider.webhook!(ctx(), notification("REFUND", { signedTransactionInfo }), new Headers());
  assert.ok(!pinned.ok && pinned.status === 401);
});

test("a notification for another app acts on nothing", async () => {
  const signedTransactionInfo = jws(transaction());
  const result = await provider.webhook!(
    ctx(),
    notification("REFUND", { signedTransactionInfo, bundleId: "com.someone.else" }),
    new Headers()
  );
  assert.ok(!result.ok && result.status === 401);

  const otherTransaction = jws(transaction({ bundleId: "com.someone.else" }));
  const body = notification("REFUND", { signedTransactionInfo: otherTransaction });
  const inner = await provider.webhook!(ctx(), body, new Headers());
  assert.ok(!inner.ok && inner.status === 401);
});

test("a production notification for another Apple app id acts on nothing", async () => {
  const signedTransactionInfo = jws(transaction());
  const settings = { bundleId: BUNDLE, appAppleId: "1234567890" };
  const ours = await provider.webhook!(ctx(settings), notification("REFUND", { signedTransactionInfo }), new Headers());
  assert.ok(ours.ok);
  const theirs = await provider.webhook!(
    ctx(settings),
    notification("REFUND", { signedTransactionInfo, appAppleId: 42 }),
    new Headers()
  );
  assert.ok(!theirs.ok && theirs.status === 401);
});

test("a malformed or oversize notification acts on nothing", async () => {
  for (const body of [
    Buffer.from("not json"),
    Buffer.from("[]"),
    Buffer.from(JSON.stringify({})),
    Buffer.from(JSON.stringify({ signedPayload: 5 })),
    Buffer.from(JSON.stringify({ signedPayload: "a.b.c", extra: true })),
    Buffer.alloc(64 * 1024 + 1, 0x20),
  ]) {
    const result = await provider.webhook!(ctx(), body, new Headers());
    assert.equal(result.ok, false);
  }
});

test("the settings test checks the bundle id format and says what live receipts are checked against", async () => {
  const ok = await appleProvider.testSettings!(ctx());
  assert.equal(ok.ok, true);
  assert.match(ok.message, /Apple Root CA - G3/);
  const bad = await appleProvider.testSettings!(ctx({ bundleId: "not a bundle id", appAppleId: "1234567890" }));
  assert.equal(bad.ok, false);
  const badId = await appleProvider.testSettings!(ctx({ bundleId: BUNDLE, appAppleId: "abc" }));
  assert.equal(badId.ok, false);
  const noId = await appleProvider.testSettings!(ctx({ bundleId: BUNDLE }));
  assert.equal(noId.ok, false);
});

test("the Apple ID of the app is required: without it nothing is redeemed and no notification is acted on", async () => {
  const settings = { bundleId: BUNDLE };
  assert.equal(appleProvider.settings.find((f) => f.name === "appAppleId")?.required, true);
  await assert.rejects(provider.redeem!(ctx(settings), { signedTransaction: jws(transaction()) }), { code: "payment_settings_invalid" });
  const signedTransactionInfo = jws(transaction());
  const result = await provider.webhook!(ctx(settings), notification("REFUND", { signedTransactionInfo }), new Headers());
  assert.equal(result.ok, false);
});

// The buyer token (`appAccountToken`): the app hands each player a UUID to set at purchase; a transaction bought with
// another player's is refused, so a receipt passed to (or taken by) another account never credits it.
const BUYER = "3f2a9c1e-7b4d-4e8a-9c3b-5d6e7f8a9b0c";
const OTHER_BUYER = "11111111-2222-4333-8444-555555555555";
const SETTINGS = { bundleId: BUNDLE, appAppleId: "1234567890" };
const buyerCtx = (buyerToken: string | undefined, settings: Record<string, string> = SETTINGS): ProviderContext => ({
  ...ctx(settings),
  ...(buyerToken !== undefined ? { buyerToken } : {}),
});

test("Apple carries the buyer token as a UUID", () => {
  assert.equal(appleProvider.buyerToken, "uuid");
});

test("a transaction bought with this player's buyer token is accepted, whatever the case of its UUID", async () => {
  for (const token of [BUYER, BUYER.toUpperCase()]) {
    const payment = await provider.redeem!(buyerCtx(BUYER), { signedTransaction: jws(transaction({ appAccountToken: token })) });
    assert.equal(payment.transactionId, "2000000123456789");
  }
});

test("a transaction bought with another player's buyer token is refused: receipt_other_buyer", async () => {
  const receipt = { signedTransaction: jws(transaction({ appAccountToken: OTHER_BUYER })) };
  const error = await refusal(provider.redeem!(buyerCtx(BUYER), receipt));
  assert.deepEqual([error.status, error.code], [400, "receipt_other_buyer"]);
  assert.ok(!error.message.includes(OTHER_BUYER) && !error.message.includes(BUYER), "names neither token");
  // Without an expected token (never given by the app), a transaction that carries one is refused all the same.
  assert.equal((await refusal(provider.redeem!(buyerCtx(undefined), receipt))).code, "receipt_other_buyer");
  // Malformed is not ours to read.
  assert.equal((await refusal(provider.redeem!(buyerCtx(BUYER), { signedTransaction: jws(transaction({ appAccountToken: 42 })) }))).code, "receipt_invalid");
});

test("a transaction without a buyer token is accepted, unless the settings require one: receipt_buyer_missing", async () => {
  for (const tx of [transaction(), transaction({ appAccountToken: "" })]) {
    assert.ok(await provider.redeem!(buyerCtx(BUYER), { signedTransaction: jws(tx) }));
    assert.ok(await provider.redeem!(buyerCtx(BUYER, { ...SETTINGS, requireBuyerToken: "false" }), { signedTransaction: jws(tx) }));
    const error = await refusal(provider.redeem!(buyerCtx(BUYER, { ...SETTINGS, requireBuyerToken: "true" }), { signedTransaction: jws(tx) }));
    assert.deepEqual([error.status, error.code], [400, "receipt_buyer_missing"]);
  }
  // Required, and carried: accepted.
  const required = { ...SETTINGS, requireBuyerToken: "true" };
  assert.ok(await provider.redeem!(buyerCtx(BUYER, required), { signedTransaction: jws(transaction({ appAccountToken: BUYER })) }));
});

test("requireBuyerToken is an optional setting with a title and a description, true or false", () => {
  const field = appleProvider.settings.find((f) => f.name === "requireBuyerToken");
  assert.ok(field && field.title && field.description);
  assert.deepEqual([field.required, field.secret, field.pattern], [false, false, "true|false"]);
});
