import assert from "node:assert/strict";
import { test } from "node:test";
import { createPaymentHttp } from "../src/payments/http.ts";
import { checkProviders, PAYMENT_PROVIDERS } from "../src/payments/registry.ts";
import { openSecrets, readPaymentsKey, sealSecrets } from "../src/payments/seal.ts";
import { testProvider } from "../src/payments/test.ts";
import type { PaymentProvider, ProviderContext } from "../src/payments/types.ts";

// The payments core's own pieces: the registry, the test store, sealing of secrets and the real network port.
// The routes are in payments-routes.test.ts; each real provider has its own test file.

const KEY = Buffer.alloc(32, 7);

test("the registry lists the test store, each provider once, each id usable as a catalog key", () => {
  assert.ok(PAYMENT_PROVIDERS.some((p) => p.id === "test"));
  assert.doesNotThrow(() => checkProviders(PAYMENT_PROVIDERS));
  assert.throws(() => checkProviders([testProvider, testProvider]), /listed twice/);
  assert.throws(() => checkProviders([{ ...testProvider, id: "Test Store" }]), /is not/);
  const receiptWithoutRedeem: PaymentProvider = { ...testProvider, id: "r", flow: "receipt" };
  assert.throws(() => checkProviders([receiptWithoutRedeem]), /without redeem/);
});

test("the test store is checkout only, always sandbox, takes no fields and needs the product's own prices", async () => {
  assert.equal(testProvider.flow, "checkout");
  assert.equal(testProvider.sandboxOnly, true);
  assert.deepEqual(testProvider.validateProduct({}, { USD: 499 }), []);
  assert.equal(testProvider.validateProduct({}, undefined).length, 1, "prices are required");
  assert.deepEqual(testProvider.validateProduct({ sku: "x" }, { USD: 1 }).map((p) => p.field), ["sku"]);
  assert.equal(testProvider.validateProduct([], { USD: 1 }).length, 1);
  assert.throws(() => testProvider.checkoutInput?.({ steamTicket: "x" }), (e: any) => e.code === "unknown_field");

  const ctx = {} as ProviderContext;
  const product = { id: "gems", title: "Gems", prices: { EUR: 459, USD: 499 }, store: {} };
  const started = await testProvider.checkout?.(ctx, { id: "ord_1", product, playerId: "system-uuid:a", input: {} });
  assert.deepEqual(started, { next: { type: "test" }, storeRef: "test_ord_1" });
  const order = { id: "ord_1", storeRef: "test_ord_1", product };
  assert.deepEqual(await testProvider.finish?.(ctx, order, { approve: true }), {
    transactionId: "test_ord_1",
    orderId: "ord_1",
    sandbox: true,
    quantity: 1,
    paid: { amount: 499, currency: "USD" },
  });
  assert.equal(await testProvider.finish?.(ctx, order, { approve: false }), "failed");
  for (const bad of [{}, { approve: "yes" }, { approve: true, extra: 1 }]) {
    await assert.rejects(Promise.resolve(testProvider.finish?.(ctx, order, bad)), (e: any) => e.code === "invalid_finish", JSON.stringify(bad));
  }
});

test("a payments key is 32 bytes as hex or base64; anything else is refused without echoing it", () => {
  assert.deepEqual(readPaymentsKey("07".repeat(32)), KEY);
  assert.deepEqual(readPaymentsKey(KEY.toString("base64")), KEY);
  assert.deepEqual(readPaymentsKey(KEY.toString("base64url")), KEY);
  for (const bad of ["", "short", "07".repeat(31), Buffer.alloc(31).toString("base64"), Buffer.alloc(33).toString("base64")]) {
    assert.throws(() => readPaymentsKey(bad), (e: Error) => !bad || !e.message.includes(bad));
  }
});

test("sealed secrets open only under the same key, owner and provider, and carry nothing readable", () => {
  const sealed = sealSecrets(KEY, "project:p1:scope:production", "stripe", { secretKey: "sk_live_very_secret" });
  assert.ok(!sealed.includes("sk_live_very_secret"));
  assert.ok(!Buffer.from(sealed.split(".")[2], "base64url").toString("utf8").includes("sk_live"));
  assert.deepEqual(openSecrets(KEY, "project:p1:scope:production", "stripe", sealed), { secretKey: "sk_live_very_secret" });
  assert.throws(() => openSecrets(KEY, "project:p2:scope:production", "stripe", sealed), "another owner's row");
  assert.throws(() => openSecrets(KEY, "project:p1:scope:production", "xsolla", sealed), "another provider's row");
  assert.throws(() => openSecrets(Buffer.alloc(32, 8), "project:p1:scope:production", "stripe", sealed), "another key");
  const parts = sealed.split(".");
  const flipped = Buffer.from(parts[2], "base64url");
  flipped[0] ^= 1;
  assert.throws(() => openSecrets(KEY, "project:p1:scope:production", "stripe", [parts[0], parts[1], flipped.toString("base64url"), parts[3]].join(".")));
  assert.notEqual(sealSecrets(KEY, "o", "p", {}), sealSecrets(KEY, "o", "p", {}), "a fresh nonce every time");
});

test("a sealed text with a shortened tag never opens, so a forger cannot try 2^32 tags instead of 2^128", () => {
  const sealed = sealSecrets(KEY, "project:p1:scope:production", "stripe", { secretKey: "sk_live_very_secret" });
  const parts = sealed.split(".");
  const short = Buffer.from(parts[3], "base64url").subarray(0, 4).toString("base64url");
  assert.throws(() => openSecrets(KEY, "project:p1:scope:production", "stripe", [parts[0], parts[1], parts[2], short].join(".")));
});

test("the payment network port is https only, never follows a redirect, and caps the answer", async () => {
  const seen: { url: string; redirect?: RequestRedirect }[] = [];
  const fake = (body: string, status = 200, headers: Record<string, string> = {}) =>
    (async (url: URL | RequestInfo, init?: RequestInit) => {
      seen.push({ url: String(url), redirect: init?.redirect });
      return new Response(body, { status, headers });
    }) as typeof fetch;
  const http = createPaymentHttp({ fetch: fake('{"ok":true}'), maxBytes: 64 });
  const answer = await http({ method: "GET", url: "https://api.store.test/v1/x" });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.toString(), '{"ok":true}');
  assert.equal(seen[0].redirect, "manual");
  await assert.rejects(http({ method: "GET", url: "http://api.store.test/v1/x" }), /https only/);
  await assert.rejects(http({ method: "GET", url: "https://user:pw@api.store.test/" }), /credentials/);
  await assert.rejects(createPaymentHttp({ fetch: fake("x".repeat(65)), maxBytes: 64 })({ method: "GET", url: "https://a.test/" }), /too large/);
  await assert.rejects(createPaymentHttp({ fetch: fake("x", 200, { "content-length": "100000" }), maxBytes: 64 })({ method: "GET", url: "https://a.test/" }), /too large/);
  const hanging = (async (_url: URL | RequestInfo, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
  await assert.rejects(createPaymentHttp({ fetch: hanging, timeoutMs: 20 })({ method: "GET", url: "https://a.test/" }));
});
