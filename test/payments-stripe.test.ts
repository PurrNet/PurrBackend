import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { STRIPE_VERSION, stripeProvider } from "../src/payments/stripe.ts";
import {
  PaymentError,
  type CheckoutOrder,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type PaymentProduct,
  type ProviderContext,
} from "../src/payments/types.ts";

// The Stripe provider against a fake Stripe: what it sends (form fields, headers), what it reads from a signed
// notification, and everything it must refuse. The signatures are computed here the way Stripe documents them
// (HMAC-SHA256 over `${t}.${body}` with the endpoint's signing secret).

const SECRET_KEY = "sk_test_51FakeKeyForTestsOnly0123456789abcdef";
const LIVE_KEY = "sk_live_51FakeLiveKeyForTestsOnly0123456789abcd";
const WEBHOOK_SECRET = "whsec_testSigningSecret0123456789abcdef";
const WEBHOOK_URL = "https://backend.test/api/webhooks/payments/wh_abc";
const RETURN_URL = "https://backend.test/payments/done";
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const ORDER_ID = "ord_AAAAAAAAAAAAAAAAAAAAAA";
const SESSION_ID = "cs_test_a1b2c3";

type Route = (request: PaymentHttpRequest) => { status: number; body: unknown } | undefined;

function fakeStripe(route: Route) {
  const requests: PaymentHttpRequest[] = [];
  const http = async (request: PaymentHttpRequest): Promise<PaymentHttpResponse> => {
    requests.push(request);
    const answer = route(request) ?? { status: 404, body: { error: { type: "invalid_request_error" } } };
    return { status: answer.status, headers: new Headers(), body: Buffer.from(JSON.stringify(answer.body)) };
  };
  return { http, requests };
}

function context(http: ProviderContext["http"], settings: Record<string, string> = {}): ProviderContext {
  return {
    settings: { secretKey: SECRET_KEY, webhookSecret: WEBHOOK_SECRET, ...settings },
    http,
    now: () => new Date(NOW),
    production: false,
    webhookUrl: WEBHOOK_URL,
    returnUrl: RETURN_URL,
  };
}

const product: PaymentProduct = {
  id: "gems_500",
  title: "500 gems",
  description: "A pile of gems",
  prices: { EUR: 459, USD: 499 },
  store: {},
};

function order(input: Record<string, unknown> = {}, p: PaymentProduct = product): CheckoutOrder {
  return { id: ORDER_ID, product: p, playerId: "player-1", input };
}

function form(request: PaymentHttpRequest): URLSearchParams {
  return new URLSearchParams(String(request.body));
}

function sign(body: string, options: { t?: number; secret?: string } = {}): string {
  const t = options.t ?? Math.floor(NOW / 1000);
  const v1 = createHmac("sha256", options.secret ?? WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
  return `t=${t},v1=${v1}`;
}

function event(type: string, object: Record<string, unknown>, livemode = false): string {
  return JSON.stringify({ id: "evt_1", object: "event", type, livemode, data: { object } });
}

function session(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SESSION_ID,
    object: "checkout.session",
    mode: "payment",
    client_reference_id: ORDER_ID,
    metadata: { order_id: ORDER_ID },
    payment_status: "paid",
    status: "complete",
    amount_total: 499,
    currency: "usd",
    livemode: false,
    payment_intent: "pi_123",
    ...fields,
  };
}

async function deliver(body: string, signature: string | null, http = fakeStripe(() => undefined).http, settings = {}) {
  const headers = new Headers();
  if (signature !== null) headers.set("stripe-signature", signature);
  return stripeProvider.webhook!(context(http, settings), Buffer.from(body), headers);
}

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

test("stripe is a checkout provider offered on the web, desktop and the editor only", () => {
  assert.equal(stripeProvider.id, "stripe");
  assert.equal(stripeProvider.flow, "checkout");
  assert.deepEqual([...stripeProvider.platforms].sort(), ["desktop", "editor", "web"]);
});

test("the secret key and the webhook secret are secret settings with Stripe's own patterns", () => {
  const field = (name: string) => stripeProvider.settings.find((s) => s.name === name)!;
  assert.equal(field("secretKey").secret, true);
  assert.equal(field("secretKey").required, true);
  assert.equal(field("webhookSecret").secret, true);
  assert.equal(field("returnUrl").secret, false);
  const key = new RegExp(`^(?:${field("secretKey").pattern})$`);
  assert.ok(key.test(SECRET_KEY) && key.test(LIVE_KEY) && key.test("rk_live_abcdefghijklmnop"));
  assert.ok(!key.test("pk_test_abcdefghijklmnop"), "a publishable key is refused");
  const whsec = new RegExp(`^(?:${field("webhookSecret").pattern})$`);
  assert.ok(whsec.test(WEBHOOK_SECRET) && !whsec.test("sk_test_abcdefghijklmnop"));
  const url = new RegExp(`^(?:${field("returnUrl").pattern})$`);
  assert.ok(url.test("https://studio.example/thanks") && !url.test("http://studio.example/thanks"));
});

test("a product entry is empty or names a Stripe price; without one the product needs prices", () => {
  assert.deepEqual(stripeProvider.validateProduct({}, { USD: 499 }), []);
  assert.deepEqual(stripeProvider.validateProduct({ priceId: "price_1AbC" }, undefined), []);
  assert.equal(stripeProvider.validateProduct({}, undefined).length, 1);
  assert.equal(stripeProvider.validateProduct({}, {}).length, 1);
  assert.equal(stripeProvider.validateProduct({ priceId: "prod_1AbC" }, { USD: 1 })[0].field, "priceId");
  assert.equal(stripeProvider.validateProduct({ priceId: "price_" + "a".repeat(300) }, { USD: 1 })[0].field, "priceId");
  assert.equal(stripeProvider.validateProduct({ sku: "x" }, { USD: 1 })[0].field, "sku");
  assert.equal(stripeProvider.validateProduct("price_1", { USD: 1 }).length, 1);
  assert.equal(stripeProvider.validateProduct(null, { USD: 1 }).length, 1);
});

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

function checkoutStripe() {
  return fakeStripe((request) => {
    if (request.method === "POST" && request.url === "https://api.stripe.com/v1/checkout/sessions") {
      return { status: 200, body: { id: SESSION_ID, object: "checkout.session", url: "https://checkout.stripe.com/c/pay/cs_test_a1b2c3" } };
    }
    return undefined;
  });
}

test("checkout creates a one-item payment session at the product's own price and opens its page", async () => {
  const stripe = checkoutStripe();
  const started = await stripeProvider.checkout!(context(stripe.http), order());
  assert.deepEqual(started, { next: { type: "open_url", url: "https://checkout.stripe.com/c/pay/cs_test_a1b2c3" }, storeRef: SESSION_ID });
  assert.equal(stripe.requests.length, 1);
  const request = stripe.requests[0];
  assert.equal(request.method, "POST");
  assert.equal(request.headers!["Authorization"], `Bearer ${SECRET_KEY}`);
  assert.equal(request.headers!["Stripe-Version"], STRIPE_VERSION);
  assert.equal(request.headers!["Idempotency-Key"], `purrnet-checkout-${ORDER_ID}`);
  assert.equal(request.headers!["Content-Type"], "application/x-www-form-urlencoded");
  const fields = form(request);
  assert.equal(fields.get("mode"), "payment");
  assert.equal(fields.get("line_items[0][quantity]"), "1");
  assert.equal(fields.get("line_items[0][price_data][currency]"), "usd", "USD comes first when the product has it");
  assert.equal(fields.get("line_items[0][price_data][unit_amount]"), "499");
  assert.equal(fields.get("line_items[0][price_data][product_data][name]"), "500 gems");
  assert.equal(fields.get("line_items[0][price_data][product_data][description]"), "A pile of gems");
  assert.equal(fields.get("client_reference_id"), ORDER_ID);
  assert.equal(fields.get("metadata[order_id]"), ORDER_ID);
  assert.equal(fields.get("payment_intent_data[metadata][order_id]"), ORDER_ID);
  assert.equal(fields.get("success_url"), RETURN_URL);
  assert.equal(fields.get("cancel_url"), RETURN_URL);
  assert.equal(fields.get("expires_at"), String(NOW / 1000 + 3600));
  assert.equal(fields.get("line_items[0][price]"), null);
  assert.ok(!String(request.body).includes(SECRET_KEY), "the key goes only in the Authorization header");
});

test("with managedPayments on, the session asks Stripe to be the merchant of record; off or left out, it does not", async () => {
  const field = stripeProvider.settings.find((f) => f.name === "managedPayments");
  assert.ok(field && !field.secret && !field.required);
  assert.match(field.description, /merchant of record/);
  assert.match(field.description, /3\.5%/);
  assert.ok(new RegExp(`^(?:${field.pattern})$`).test("true") && new RegExp(`^(?:${field.pattern})$`).test("false"));
  assert.ok(!new RegExp(`^(?:${field.pattern})$`).test("yes"));
  for (const [settings, expected] of [[{ managedPayments: "true" }, "true"], [{ managedPayments: "false" }, null], [{}, null]] as const) {
    const stripe = checkoutStripe();
    await stripeProvider.checkout!(context(stripe.http, settings), order());
    assert.equal(form(stripe.requests[0]).get("managed_payments[enabled]"), expected, JSON.stringify(settings));
  }
});

test("checkout takes the currency the client asks for, only when the product has a price in it", async () => {
  const stripe = checkoutStripe();
  const input = stripeProvider.checkoutInput!({ currency: "eur" });
  assert.deepEqual(input, { currency: "EUR" });
  await stripeProvider.checkout!(context(stripe.http), order(input));
  assert.equal(form(stripe.requests[0]).get("line_items[0][price_data][currency]"), "eur");
  assert.equal(form(stripe.requests[0]).get("line_items[0][price_data][unit_amount]"), "459");
  await assert.rejects(
    stripeProvider.checkout!(context(stripe.http), order({ currency: "GBP" })),
    (error: unknown) => error instanceof PaymentError && error.status === 400 && error.code === "currency_unavailable"
  );
});

test("checkout input is bounded: an unknown field or a malformed currency is refused", () => {
  const refused = (input: Record<string, unknown>, code: string) =>
    assert.throws(() => stripeProvider.checkoutInput!(input), (error: unknown) => error instanceof PaymentError && error.status === 400 && error.code === code);
  refused({ amount: 1 }, "unknown_field");
  refused({ currency: "us" }, "invalid_currency");
  refused({ currency: "USDX" }, "invalid_currency");
  refused({ currency: 840 }, "invalid_currency");
  assert.deepEqual(stripeProvider.checkoutInput!({}), {});
});

test("checkout with a Stripe price id sells that price, and the studio's return URL wins over ours", async () => {
  const stripe = checkoutStripe();
  const priced: PaymentProduct = { id: "pack", title: "Pack", store: { priceId: "price_1AbC" } };
  await stripeProvider.checkout!(context(stripe.http, { returnUrl: "https://studio.example/thanks" }), order({}, priced));
  const fields = form(stripe.requests[0]);
  assert.equal(fields.get("line_items[0][price]"), "price_1AbC");
  assert.equal(fields.get("line_items[0][price_data][currency]"), null);
  assert.equal(fields.get("success_url"), "https://studio.example/thanks");
});

test("a product with no prices and no Stripe price cannot be checked out", async () => {
  const stripe = checkoutStripe();
  await assert.rejects(
    stripeProvider.checkout!(context(stripe.http), order({}, { id: "x", title: "X", store: {} })),
    (error: unknown) => error instanceof PaymentError && error.status === 400
  );
  assert.equal(stripe.requests.length, 0);
});

test("the secret key is never in a thrown message, whatever Stripe answers", async () => {
  const cases: Route[] = [
    () => ({ status: 401, body: { error: { message: `Invalid API Key provided: ${SECRET_KEY}` } } }),
    () => ({ status: 500, body: { error: { message: SECRET_KEY } } }),
    () => ({ status: 200, body: { id: SESSION_ID } }),
  ];
  for (const route of cases) {
    const stripe = fakeStripe(route);
    await assert.rejects(stripeProvider.checkout!(context(stripe.http), order()), (error: unknown) => {
      assert.ok(error instanceof PaymentError);
      assert.equal(error.status, 502);
      assert.ok(!error.message.includes(SECRET_KEY) && !String(error.stack).includes(SECRET_KEY));
      return true;
    });
  }
  const unreachable = async () => {
    throw new Error(`connect failed with ${SECRET_KEY}`);
  };
  await assert.rejects(stripeProvider.checkout!(context(unreachable), order()), (error: unknown) => {
    assert.ok(error instanceof PaymentError && !error.message.includes(SECRET_KEY));
    return true;
  });
});

test("checkout refuses a session page that is not https", async () => {
  const stripe = fakeStripe(() => ({ status: 200, body: { id: SESSION_ID, url: "http://checkout.stripe.com/pay" } }));
  await assert.rejects(stripeProvider.checkout!(context(stripe.http), order()), (error: unknown) => error instanceof PaymentError && error.status === 502);
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

test("a signed checkout.session.completed that is paid finishes our order with the session as the transaction", async () => {
  const body = event("checkout.session.completed", session());
  const result = await deliver(body, sign(body));
  assert.deepEqual(result, {
    ok: true,
    events: [
      {
        type: "paid",
        orderId: ORDER_ID,
        payment: { transactionId: SESSION_ID, orderId: ORDER_ID, sandbox: true, quantity: 1, paid: { amount: 499, currency: "USD" } },
      },
    ],
  });
});

test("a live-mode session is not sandbox; one whose mode is unclear is", async () => {
  const live = event("checkout.session.completed", session({ livemode: true }), true);
  const liveResult = await deliver(live, sign(live));
  assert.ok(liveResult.ok && liveResult.events[0].type === "paid" && liveResult.events[0].payment.sandbox === false);
  const unclear = event("checkout.session.completed", session({ livemode: "yes" }), true);
  const unclearResult = await deliver(unclear, sign(unclear));
  assert.ok(unclearResult.ok && unclearResult.events[0].type === "paid" && unclearResult.events[0].payment.sandbox === true);
});

test("a delayed payment that succeeds later is paid", async () => {
  const body = event("checkout.session.async_payment_succeeded", session());
  const result = await deliver(body, sign(body));
  assert.ok(result.ok && result.events.length === 1 && result.events[0].type === "paid");
});

test("a completed session that is not paid yet grants nothing", async () => {
  for (const status of ["unpaid", "no_payment_required"]) {
    const body = event("checkout.session.completed", session({ payment_status: status }));
    assert.deepEqual(await deliver(body, sign(body)), { ok: true, events: [] });
  }
});

test("an expired session or a failed delayed payment fails our order", async () => {
  for (const type of ["checkout.session.expired", "checkout.session.async_payment_failed"]) {
    const body = event(type, session({ payment_status: "unpaid", status: "expired" }));
    assert.deepEqual(await deliver(body, sign(body)), { ok: true, events: [{ type: "failed", orderId: ORDER_ID }] });
  }
});

test("a session that is not ours (no order id of ours) is acknowledged and ignored", async () => {
  for (const fields of [{ client_reference_id: null }, { client_reference_id: "cart_42" }, { metadata: {} }, { mode: "subscription" }]) {
    const body = event("checkout.session.completed", session(fields));
    assert.deepEqual(await deliver(body, sign(body)), { ok: true, events: [] });
  }
});

test("an event type we do not act on is acknowledged with no events", async () => {
  const body = event("customer.created", { id: "cus_1", object: "customer" });
  assert.deepEqual(await deliver(body, sign(body)), { ok: true, events: [] });
});

test("a forged signature, a missing one or one made with another secret is refused before anything is read", async () => {
  const body = event("checkout.session.completed", session());
  const good = sign(body);
  const t = Math.floor(NOW / 1000);
  const forged = [
    null,
    "",
    `t=${t},v1=${"0".repeat(64)}`,
    sign(body, { secret: "whsec_someoneElsesSecret000000000000" }),
    `t=${t}`,
    good.replace(/^t=\d+/, `t=${t + 1}`),
    `v1=${good.split("v1=")[1]}`,
    `t=${t},v0=${good.split("v1=")[1]}`,
    "x".repeat(10_000),
  ];
  for (const signature of forged) {
    const result = await deliver(body, signature);
    assert.equal(result.ok, false, String(signature).slice(0, 40));
    assert.ok(!result.ok && result.status >= 400 && result.status < 500);
  }
  const tampered = body.replace("499", "1");
  assert.equal((await deliver(tampered, good)).ok, false);
});

test("any one of several v1 signatures may match (a secret being rolled), and unknown entries are skipped", async () => {
  const body = event("checkout.session.completed", session());
  const t = Math.floor(NOW / 1000);
  const real = sign(body).split("v1=")[1];
  const header = `t=${t},v1=${"a".repeat(64)},v1=${real},v0=abc,payload=12ab`;
  const result = await deliver(body, header);
  assert.ok(result.ok && result.events.length === 1);
});

test("a stale or far-future timestamp is refused even with a correct signature", async () => {
  const body = event("checkout.session.completed", session());
  const now = Math.floor(NOW / 1000);
  assert.equal((await deliver(body, sign(body, { t: now - 301 }))).ok, false);
  assert.equal((await deliver(body, sign(body, { t: now + 301 }))).ok, false);
  assert.equal((await deliver(body, sign(body, { t: now - 299 }))).ok, true);
});

test("without a webhook secret nothing is accepted", async () => {
  const body = event("checkout.session.completed", session());
  const result = await deliver(body, sign(body), undefined, { webhookSecret: "" });
  assert.equal(result.ok, false);
});

test("a signed body that is not an event is refused, not thrown", async () => {
  for (const body of ["not json", "[]", "null", JSON.stringify({ type: 5 })]) {
    const result = await deliver(body, sign(body));
    assert.equal(result.ok, false);
  }
});

function refundStripe(sessions: unknown[]) {
  return fakeStripe((request) => {
    if (request.method === "GET" && request.url.startsWith("https://api.stripe.com/v1/checkout/sessions?")) {
      return { status: 200, body: { object: "list", data: sessions, has_more: false } };
    }
    return undefined;
  });
}

test("a full refund of a charge refunds the order's transaction: the session found by its payment intent", async () => {
  const stripe = refundStripe([session()]);
  const body = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_123", refunded: true, amount_refunded: 499 });
  const result = await deliver(body, sign(body), stripe.http);
  assert.deepEqual(result, { ok: true, events: [{ type: "refunded", transactionId: SESSION_ID }] });
  assert.equal(stripe.requests.length, 1);
  const url = new URL(stripe.requests[0].url);
  assert.equal(url.searchParams.get("payment_intent"), "pi_123");
  assert.equal(stripe.requests[0].headers!["Authorization"], `Bearer ${SECRET_KEY}`);
});

test("a partial refund, a charge with no payment intent or one not from our checkout refunds nothing", async () => {
  const partial = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_123", refunded: false, amount_refunded: 100 });
  const stripe = refundStripe([session()]);
  assert.deepEqual(await deliver(partial, sign(partial), stripe.http), { ok: true, events: [] });
  assert.equal(stripe.requests.length, 0, "a partial refund does not even ask");
  const noIntent = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: null, refunded: true });
  assert.deepEqual(await deliver(noIntent, sign(noIntent), stripe.http), { ok: true, events: [] });
  const strangeIntent = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_1&limit=100", refunded: true });
  assert.deepEqual(await deliver(strangeIntent, sign(strangeIntent), stripe.http), { ok: true, events: [] });
  const full = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_123", refunded: true });
  assert.deepEqual(await deliver(full, sign(full), refundStripe([]).http), { ok: true, events: [] });
  assert.deepEqual(await deliver(full, sign(full), refundStripe([session({ client_reference_id: "cart_1" })]).http), { ok: true, events: [] });
});

test("a chargeback the studio lost refunds the order's transaction; one still open, won or not ours refunds nothing", async () => {
  assert.ok(stripeProvider.productSchema !== undefined);
  const lost = event("charge.dispute.closed", { id: "dp_1", object: "dispute", charge: "ch_1", payment_intent: "pi_123", status: "lost" });
  const stripe = refundStripe([session()]);
  assert.deepEqual(await deliver(lost, sign(lost), stripe.http), { ok: true, events: [{ type: "refunded", transactionId: SESSION_ID }] });
  assert.equal(new URL(stripe.requests[0].url).searchParams.get("payment_intent"), "pi_123");
  for (const status of ["won", "warning_closed", "needs_response"]) {
    const other = event("charge.dispute.closed", { id: "dp_1", object: "dispute", charge: "ch_1", payment_intent: "pi_123", status });
    const quiet = refundStripe([session()]);
    assert.deepEqual(await deliver(other, sign(other), quiet.http), { ok: true, events: [] });
    assert.equal(quiet.requests.length, 0);
  }
  const strange = event("charge.dispute.closed", { id: "dp_1", object: "dispute", payment_intent: "pi_1&limit=100", status: "lost" });
  assert.deepEqual(await deliver(strange, sign(strange), refundStripe([session()]).http), { ok: true, events: [] });
});

test("a refund Stripe cannot be asked about is a 502 of ours, so Stripe sends it again", async () => {
  const down = fakeStripe(() => ({ status: 500, body: {} }));
  const full = event("charge.refunded", { id: "ch_1", object: "charge", payment_intent: "pi_123", refunded: true });
  await assert.rejects(deliver(full, sign(full), down.http), (error: unknown) => error instanceof PaymentError && error.status === 502);
});

// ---------------------------------------------------------------------------
// Setup and the Test button
// ---------------------------------------------------------------------------

test("setup creates the webhook endpoint for this project's URL and returns its signing secret", async () => {
  const stripe = fakeStripe((request) => {
    if (request.method === "POST" && request.url === "https://api.stripe.com/v1/webhook_endpoints") {
      return { status: 200, body: { id: "we_new", object: "webhook_endpoint", url: WEBHOOK_URL, secret: "whsec_newSecret0123456789abcdef" } };
    }
    if (request.method === "GET" && request.url.startsWith("https://api.stripe.com/v1/webhook_endpoints")) {
      return { status: 200, body: { object: "list", data: [{ id: "we_new", url: WEBHOOK_URL, metadata: { purrnet_backend: "1" } }], has_more: false } };
    }
    return undefined;
  });
  const added = await stripeProvider.setup!(context(stripe.http, { webhookSecret: "" }));
  assert.deepEqual(added.settings, { webhookSecret: "whsec_newSecret0123456789abcdef" });
  await added.retire?.();
  const create = stripe.requests.find((r) => r.method === "POST")!;
  const fields = form(create);
  assert.equal(fields.get("url"), WEBHOOK_URL);
  assert.equal(fields.get("api_version"), STRIPE_VERSION);
  assert.equal(fields.get("metadata[purrnet_backend]"), "1");
  assert.deepEqual(fields.getAll("enabled_events[]").sort(), [
    "charge.dispute.closed",
    "charge.refunded",
    "checkout.session.async_payment_failed",
    "checkout.session.async_payment_succeeded",
    "checkout.session.completed",
    "checkout.session.expired",
  ]);
  assert.equal(stripe.requests.filter((r) => r.method === "DELETE").length, 0);
});

test("saving again replaces only our own old endpoints for the same URL", async () => {
  const endpoints = [
    { id: "we_old", url: WEBHOOK_URL, metadata: { purrnet_backend: "1" } },
    { id: "we_studio", url: WEBHOOK_URL, metadata: {} },
    { id: "we_other_project", url: "https://backend.test/api/webhooks/payments/wh_other", metadata: { purrnet_backend: "1" } },
    { id: "we_new", url: WEBHOOK_URL, metadata: { purrnet_backend: "1" } },
    { id: "we_bad/../x", url: WEBHOOK_URL, metadata: { purrnet_backend: "1" } },
  ];
  const stripe = fakeStripe((request) => {
    if (request.method === "POST") return { status: 200, body: { id: "we_new", url: WEBHOOK_URL, secret: "whsec_newSecret0123456789abcdef" } };
    if (request.method === "GET") return { status: 200, body: { object: "list", data: endpoints, has_more: false } };
    if (request.method === "DELETE") return { status: 200, body: { id: request.url.split("/").pop(), deleted: true } };
    return undefined;
  });
  const added = await stripeProvider.setup!(context(stripe.http));
  // The old endpoint used to go before the new secret was saved, so a failed save left Stripe sending
  // to an endpoint whose secret the backend never kept. Setup only creates; the old ones go once the save committed.
  assert.equal(stripe.requests.filter((r) => r.method === "DELETE").length, 0, "nothing is deleted before the save");
  await added.retire!();
  const deleted = stripe.requests.filter((r) => r.method === "DELETE").map((r) => r.url);
  assert.deepEqual(deleted, ["https://api.stripe.com/v1/webhook_endpoints/we_old"]);
});

test("setup refuses an answer without a signing secret", async () => {
  const stripe = fakeStripe((request) => (request.method === "POST" ? { status: 200, body: { id: "we_new" } } : undefined));
  await assert.rejects(stripeProvider.setup!(context(stripe.http)), (error: unknown) => error instanceof PaymentError && error.status === 502);
});

test("a key Stripe refuses, or a restricted one that may not make webhooks, is said in plain words when the settings are saved", async () => {
  for (const [status, said] of [[401, /refused the secret key/], [403, /Checkout Sessions.*write.*Webhook Endpoints.*write.*Balance.*read/i]] as const) {
    const stripe = fakeStripe(() => ({ status, body: { error: { message: `key ${SECRET_KEY}` } } }));
    await assert.rejects(stripeProvider.setup!(context(stripe.http)), (error: unknown) => {
      assert.ok(error instanceof PaymentError);
      assert.deepEqual([error.status, error.code], [400, "settings_refused"]);
      assert.match(error.message, said);
      assert.ok(!error.message.includes(SECRET_KEY));
      return true;
    });
  }
});

test("the Test button proves the key with the balance and says which mode it is in", async () => {
  const stripe = fakeStripe((request) =>
    request.method === "GET" && request.url === "https://api.stripe.com/v1/balance" ? { status: 200, body: { object: "balance", livemode: false } } : undefined
  );
  const result = await stripeProvider.testSettings!(context(stripe.http));
  assert.equal(result.ok, true);
  assert.match(result.message, /test mode/);
  const live = fakeStripe(() => ({ status: 200, body: { object: "balance", livemode: true } }));
  assert.match((await stripeProvider.testSettings!(context(live.http, { secretKey: LIVE_KEY }))).message, /live mode/);
  const refused = fakeStripe(() => ({ status: 401, body: { error: { message: `Invalid API Key provided: ${SECRET_KEY}` } } }));
  const bad = await stripeProvider.testSettings!(context(refused.http));
  assert.equal(bad.ok, false);
  assert.ok(!bad.message.includes(SECRET_KEY));
  const noSecret = await stripeProvider.testSettings!(context(stripe.http, { webhookSecret: "" }));
  assert.match(noSecret.message, /webhook/i);
});

test("Stripe is asked in the unit it takes for each currency, and what was paid reads back in ours", async () => {
  // ISK and UGX have no decimals but Stripe takes them as if they had two; the ariary has none at Stripe.
  for (const [currency, price, sent] of [["ISK", 5000, "500000"], ["UGX", 20000, "2000000"], ["MGA", 500000, "5000"], ["JPY", 500, "500"], ["KWD", 1500, "1500"], ["EUR", 459, "459"]] as const) {
    const stripe = checkoutStripe();
    await stripeProvider.checkout!(context(stripe.http), order({}, { ...product, prices: { [currency]: price } }));
    assert.equal(form(stripe.requests[0]).get("line_items[0][price_data][unit_amount]"), sent, currency);
    const body = event("checkout.session.completed", session({ amount_total: Number(sent), currency: currency.toLowerCase() }));
    const result = await stripeProvider.webhook!(context(stripe.http), Buffer.from(body), new Headers({ "stripe-signature": sign(body) }));
    assert.ok(result.ok && result.events[0]?.type === "paid");
    assert.deepEqual(result.events[0].payment.paid, { amount: price, currency });
  }
});

test("a price Stripe cannot charge exactly is refused before a session is made", async () => {
  const stripe = checkoutStripe();
  await assert.rejects(
    stripeProvider.checkout!(context(stripe.http), order({}, { ...product, prices: { MGA: 150 } })),
    (error: unknown) => error instanceof PaymentError && error.status === 400 && error.code === "currency_unavailable"
  );
  assert.equal(stripe.requests.length, 0);
});
