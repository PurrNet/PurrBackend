import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { xsollaProvider } from "../src/payments/xsolla.ts";
import {
  PaymentError,
  type CheckoutOrder,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type ProviderContext,
} from "../src/payments/types.ts";

// The Xsolla provider against a fake Xsolla: what it sends (token requests, auth), what it reads from Xsolla's
// notifications (signed with the project's secret key) and what it answers back, which Xsolla's own webhook tester
// checks (204, or 400 with an error code).

const API_KEY = "xs_api_key_DO_NOT_LEAK_1234567890";
const WEBHOOK_SECRET = "xs_webhook_secret_DO_NOT_LEAK_abcdef";
const ORDER_ID = "ord_AAAAAAAAAAAAAAAAAAAAAA";
const PLAYER_ID = "guest:abc123";

const SETTINGS = {
  merchantId: "121212",
  projectId: "44056",
  apiKey: API_KEY,
  webhookSecret: WEBHOOK_SECRET,
  sandbox: "true",
};

function answer(status: number, body: unknown): PaymentHttpResponse {
  return { status, headers: new Headers(), body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) };
}

function setup(settings: Record<string, string> = SETTINGS, reply: (r: PaymentHttpRequest) => PaymentHttpResponse = () =>
  answer(200, { token: "tok_abc.DEF-123" })) {
  const requests: PaymentHttpRequest[] = [];
  const ctx: ProviderContext = {
    settings,
    http: async (request) => {
      requests.push(request);
      return reply(request);
    },
    now: () => new Date(Date.UTC(2026, 10, 20, 12, 0, 0)),
    production: false,
    webhookUrl: "https://backend.example/api/webhooks/payments/wh_x",
    returnUrl: "https://backend.example/payments/done",
  };
  return { ctx, requests };
}

function order(prices: Record<string, number> | undefined, store: Record<string, unknown> = {}, input = {}): CheckoutOrder {
  return {
    id: ORDER_ID,
    product: { id: "gems_500", title: "500 gems", prices, store },
    playerId: PLAYER_ID,
    input,
  };
}

function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
}

function signed(payload: unknown, secret = WEBHOOK_SECRET): { body: Buffer; headers: Headers } {
  const body = Buffer.from(JSON.stringify(payload));
  const signature = createHash("sha1").update(Buffer.concat([body, Buffer.from(secret)])).digest("hex");
  return { body, headers: new Headers({ authorization: `Signature ${signature}`, "content-type": "application/json" }) };
}

async function rejects(promise: Promise<unknown>): Promise<PaymentError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected a rejection");
}

function paymentWebhook(overrides: Record<string, unknown> = {}) {
  return {
    notification_type: "payment",
    settings: { project_id: 44056, merchant_id: 121212 },
    user: { id: PLAYER_ID },
    purchase: { checkout: { currency: "USD", amount: 4.99 }, total: { currency: "USD", amount: 4.99 } },
    transaction: { id: 987654321, external_id: ORDER_ID, dry_run: 1 },
    payment_details: { payment: { currency: "USD", amount: 4.99 } },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Declaration
// ---------------------------------------------------------------------------

test("xsolla is a checkout provider offered on web, desktop and the editor only", () => {
  assert.equal(xsollaProvider.id, "xsolla");
  assert.equal(xsollaProvider.flow, "checkout");
  assert.deepEqual([...xsollaProvider.platforms].sort(), ["desktop", "editor", "web"]);
});

test("the api key and the webhook secret are secret settings and the ids are digits", () => {
  const byName = new Map(xsollaProvider.settings.map((field) => [field.name, field]));
  assert.equal(byName.get("apiKey")?.secret, true);
  assert.equal(byName.get("webhookSecret")?.secret, true);
  assert.equal(byName.get("merchantId")?.secret, false);
  for (const name of ["merchantId", "projectId"]) {
    const pattern = new RegExp(`^(?:${byName.get(name)?.pattern})$`);
    assert.ok(pattern.test("44056"));
    assert.ok(!pattern.test("44056a"));
    assert.ok(!pattern.test(""));
  }
  const returnUrl = new RegExp(`^(?:${byName.get("returnUrl")?.pattern})$`);
  assert.ok(returnUrl.test("https://game.example/done"));
  assert.ok(!returnUrl.test("http://game.example/done"));
  assert.equal(byName.get("returnUrl")?.required, false);
});

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

test("an empty entry is offered at the product's own prices and needs them", () => {
  assert.deepEqual(xsollaProvider.validateProduct({}, { USD: 499 }), []);
  assert.equal(xsollaProvider.validateProduct({}, undefined).length, 1);
  assert.equal(xsollaProvider.validateProduct({}, {}).length, 1);
});

test("an entry may name a Store sku instead, with Xsolla's sku characters only", () => {
  assert.deepEqual(xsollaProvider.validateProduct({ sku: "gems.500_pack-1" }, undefined), []);
  assert.equal(xsollaProvider.validateProduct({ sku: "gems 500" }, undefined)[0]?.field, "sku");
  assert.equal(xsollaProvider.validateProduct({ sku: "" }, undefined)[0]?.field, "sku");
  assert.equal(xsollaProvider.validateProduct({ sku: "a".repeat(256) }, undefined)[0]?.field, "sku");
  assert.equal(xsollaProvider.validateProduct({ sku: 5 }, undefined)[0]?.field, "sku");
});

test("an entry with a field the provider does not take, or that is not an object, is refused", () => {
  assert.equal(xsollaProvider.validateProduct({ priceId: "x" }, { USD: 1 })[0]?.field, "priceId");
  assert.equal(xsollaProvider.validateProduct(null, { USD: 1 }).length, 1);
  assert.equal(xsollaProvider.validateProduct([], { USD: 1 }).length, 1);
});

// ---------------------------------------------------------------------------
// Checkout input
// ---------------------------------------------------------------------------

test("checkout input takes only a currency and a country, each well-formed", () => {
  const read = xsollaProvider.checkoutInput!;
  assert.deepEqual(read({}), {});
  assert.deepEqual(read({ currency: "EUR", country: "DE" }), { currency: "EUR", country: "DE" });
  for (const bad of [{ currency: "eur" }, { currency: "EURO" }, { currency: 978 }, { country: "DEU" }, { country: "de" }]) {
    assert.throws(() => read(bad), (error) => error instanceof PaymentError && error.status === 400);
  }
  assert.throws(
    () => read({ steamTicket: "x" }),
    (error) => error instanceof PaymentError && error.status === 400 && error.code === "unknown_field"
  );
});

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

test("a checkout at the product's price asks Xsolla for a Pay Station token with the merchant's basic auth", async () => {
  const { ctx, requests } = setup();
  const started = await xsollaProvider.checkout!(ctx, order({ USD: 499, EUR: 459 }));
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "https://api.xsolla.com/merchant/v2/merchants/121212/token");
  assert.equal(request.headers?.authorization, basic("121212", API_KEY));
  assert.equal(request.headers?.["content-type"], "application/json");
  const body = JSON.parse(String(request.body));
  assert.equal(body.user.id.value, PLAYER_ID);
  assert.equal(body.settings.project_id, 44056);
  // Our order travels both as the external id and in custom_parameters (see the next test for why).
  assert.equal(body.settings.external_id, ORDER_ID);
  assert.deepEqual(body.custom_parameters, { purrnet_order: ORDER_ID });
  assert.equal(body.settings.currency, "USD");
  assert.equal(body.settings.mode, "sandbox");
  assert.equal(body.settings.return_url, "https://backend.example/payments/done");
  assert.deepEqual(body.purchase.checkout, { amount: 4.99, currency: "USD" });
  assert.deepEqual(started.next, {
    type: "open_url",
    url: "https://sandbox-secure.xsolla.com/paystation4/?token=tok_abc.DEF-123",
  });
  // The api key travels only in the Authorization header.
  assert.ok(!request.url.includes(API_KEY));
  assert.ok(!String(request.body).includes(API_KEY));
});

test("a live checkout opens the live Pay Station and sends no sandbox mode", async () => {
  const { ctx, requests } = setup({ ...SETTINGS, sandbox: "false", returnUrl: "https://game.example/thanks" });
  const started = await xsollaProvider.checkout!(ctx, order({ USD: 499 }));
  const body = JSON.parse(String(requests[0]!.body));
  assert.equal(body.settings.mode, undefined);
  assert.equal(body.settings.return_url, "https://game.example/thanks");
  assert.deepEqual(started.next, { type: "open_url", url: "https://secure.xsolla.com/paystation4/?token=tok_abc.DEF-123" });
});

test("without a sandbox setting a production scope is live and any other scope is sandbox", async () => {
  const { sandbox: _, ...unset } = SETTINGS;
  const test1 = setup(unset);
  await xsollaProvider.checkout!(test1.ctx, order({ USD: 499 }));
  assert.equal(JSON.parse(String(test1.requests[0]!.body)).settings.mode, "sandbox");
  const prod = setup(unset);
  prod.ctx.production = true;
  await xsollaProvider.checkout!(prod.ctx, order({ USD: 499 }));
  assert.equal(JSON.parse(String(prod.requests[0]!.body)).settings.mode, undefined);
});

test("a zero-decimal currency is sent as whole units and a three-decimal one as thousandths", async () => {
  const yen = setup();
  await xsollaProvider.checkout!(yen.ctx, order({ JPY: 500 }));
  assert.deepEqual(JSON.parse(String(yen.requests[0]!.body)).purchase.checkout, { amount: 500, currency: "JPY" });
  const won = setup();
  await xsollaProvider.checkout!(won.ctx, order({ KRW: 6500 }, {}, { currency: "KRW" }));
  assert.deepEqual(JSON.parse(String(won.requests[0]!.body)).purchase.checkout, { amount: 6500, currency: "KRW" });
  const dinar = setup();
  await xsollaProvider.checkout!(dinar.ctx, order({ KWD: 1250 }));
  assert.deepEqual(JSON.parse(String(dinar.requests[0]!.body)).purchase.checkout, { amount: 1.25, currency: "KWD" });
});

test("the player's chosen currency must be one of the product's prices", async () => {
  const { ctx, requests } = setup();
  await xsollaProvider.checkout!(ctx, order({ USD: 499, EUR: 459 }, {}, { currency: "EUR" }));
  assert.deepEqual(JSON.parse(String(requests[0]!.body)).purchase.checkout, { amount: 4.59, currency: "EUR" });
  const error = await rejects(xsollaProvider.checkout!(ctx, order({ USD: 499 }, {}, { currency: "GBP" })));
  assert.equal(error.status, 400);
  assert.equal(error.code, "currency_unavailable");
  assert.equal(requests.length, 1);
});

test("a product sold by sku asks the Store for a payment token for that item", async () => {
  const { ctx, requests } = setup(SETTINGS, () => answer(201, { token: "tok_sku", order_id: 641 }));
  const started = await xsollaProvider.checkout!(ctx, order(undefined, { sku: "gems_500" }, { country: "US" }));
  const request = requests[0]!;
  assert.equal(request.url, "https://store.xsolla.com/api/v3/project/44056/admin/payment/token");
  assert.equal(request.headers?.authorization, basic("121212", API_KEY));
  const body = JSON.parse(String(request.body));
  assert.equal(body.user.id.value, PLAYER_ID);
  assert.equal(body.user.country.value, "US");
  assert.deepEqual(body.purchase.items, [{ sku: "gems_500", quantity: 1 }]);
  assert.equal(body.sandbox, true);
  assert.equal(body.settings.external_id, ORDER_ID);
  assert.equal(started.storeRef, "641");
  assert.deepEqual(started.next, { type: "open_url", url: "https://sandbox-secure.xsolla.com/paystation4/?token=tok_sku" });
});

test("a sku checkout without the player's country is refused before Xsolla is asked", async () => {
  const { ctx, requests } = setup();
  const error = await rejects(xsollaProvider.checkout!(ctx, order(undefined, { sku: "gems_500" })));
  assert.equal(error.status, 400);
  assert.equal(error.code, "country_required");
  assert.equal(requests.length, 0);
});

test("a refusal or an odd answer from Xsolla is a 502 that names neither the key nor the secret", async () => {
  const cases: Array<() => PaymentHttpResponse> = [
    () => answer(401, { error: API_KEY }),
    () => answer(422, { message: `bad ${API_KEY}` }),
    () => answer(200, "not json"),
    () => answer(200, { token: "has spaces <script>" }),
    () => answer(200, {}),
  ];
  for (const reply of cases) {
    const { ctx } = setup(SETTINGS, reply);
    const error = await rejects(xsollaProvider.checkout!(ctx, order({ USD: 499 })));
    assert.equal(error.status, 502);
    assert.ok(!error.message.includes(API_KEY));
    assert.ok(!error.message.includes(WEBHOOK_SECRET));
  }
  const { ctx } = setup(SETTINGS, () => {
    throw new Error(`connect failed with ${API_KEY}`);
  });
  const error = await rejects(xsollaProvider.checkout!(ctx, order({ USD: 499 })));
  assert.equal(error.status, 502);
  assert.equal(error.code, "store_unavailable");
  assert.ok(!error.message.includes(API_KEY));
});

test("checkout with missing or malformed settings fails closed without calling Xsolla", async () => {
  for (const settings of [
    { ...SETTINGS, apiKey: "" },
    { ...SETTINGS, merchantId: "12/../34" },
    { ...SETTINGS, projectId: "x" },
    { ...SETTINGS, apiKey: "key\r\nX-Injected: 1" },
    { ...SETTINGS, returnUrl: "javascript:alert(1)" },
  ]) {
    const { ctx, requests } = setup(settings);
    const error = await rejects(xsollaProvider.checkout!(ctx, order({ USD: 499 })));
    assert.ok(error.status >= 500);
    assert.equal(requests.length, 0);
    assert.ok(!error.message.includes(API_KEY));
  }
});

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

test("a signed payment notification reads as paid for our order, with Xsolla's transaction id", async () => {
  const { ctx } = setup();
  const { body, headers } = signed(paymentWebhook());
  const result = await xsollaProvider.webhook!(ctx, body, headers);
  assert.ok(result.ok);
  assert.deepEqual(result.reply, { status: 204 });
  assert.deepEqual(result.events, [
    {
      type: "paid",
      orderId: ORDER_ID,
      payment: {
        transactionId: "987654321",
        orderId: ORDER_ID,
        storeProductId: ORDER_ID,
        sandbox: true,
        quantity: 1,
        paid: { amount: 499, currency: "USD" },
        charged: { price: { amount: 499, currency: "USD" }, items: null },
      },
    },
  ]);
});

test("a payment as Xsolla's sandbox really sends it is charged at the price and paid with the tax", async () => {
  // Every field of a sandbox notification of 2026-12-30, with ids, address and email replaced.
  const usd = (amount: number) => ({ currency: "USD", amount });
  const none = { ...usd(0), percent: 0 };
  const { body, headers } = signed({
    notification_type: "payment",
    settings: { project_id: 44056, merchant_id: 121212 },
    purchase: { checkout: usd(4.99), total: usd(4.99) },
    user: { ip: "192.0.2.1", email: "player@example.com", id: PLAYER_ID, country: "US", zip: "12345" },
    transaction: {
      id: 987654321,
      external_id: ORDER_ID,
      payment_method_order_id: "100000000000000001",
      dry_run: 1,
      agreement: 1000001,
      payment_date: "2026-12-30T19:14:37+03:00",
      payment_method: 1380,
      payment_method_name: "Bank card",
    },
    payment_details: {
      payment: usd(5.39),
      payment_method_sum: usd(5.39),
      xsolla_balance_sum: usd(0),
      payout: usd(4.45),
      xsolla_fee: usd(0.27),
      payment_method_fee: usd(0.27),
      vat: none,
      sales_tax: { ...usd(0.4), percent: 8 },
      direct_wht: none,
      payout_currency_rate: "1",
      repatriation_commission: usd(0),
      country_wht: none,
      user_acquisition_fee: none,
    },
    custom_parameters: { purrnet_order: ORDER_ID },
  });
  const result = await xsollaProvider.webhook!(setup().ctx, body, headers);
  assert.ok(result.ok);
  assert.deepEqual(result.reply, { status: 204 });
  assert.deepEqual(result.events, [
    {
      type: "paid",
      orderId: ORDER_ID,
      payment: {
        transactionId: "987654321",
        orderId: ORDER_ID,
        storeProductId: ORDER_ID,
        sandbox: true,
        quantity: 1,
        paid: { amount: 539, currency: "USD" },
        charged: { price: { amount: 499, currency: "USD" }, items: null },
      },
    },
  ]);
});

test("a payment is sandbox when Xsolla's notice says so, never because of what the settings say by then", async () => {
  // The settings may have changed since the checkout: its own mode is kept on the order (`asked.sandbox`).
  const sandboxOf = async (settings: Record<string, string>, transaction: Record<string, unknown>) => {
    const { ctx } = setup(settings);
    const payload = paymentWebhook({ transaction: { id: 5, external_id: ORDER_ID, ...transaction } });
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(result.ok && result.events[0]?.type === "paid");
    return result.events[0].payment.sandbox;
  };
  for (const sandbox of ["true", "false"]) {
    assert.equal(await sandboxOf({ ...SETTINGS, sandbox }, {}), false, `a real payment, settings ${sandbox}`);
    assert.equal(await sandboxOf({ ...SETTINGS, sandbox }, { dry_run: 0 }), false);
    for (const dry_run of [1, "1", true]) assert.equal(await sandboxOf({ ...SETTINGS, sandbox }, { dry_run }), true, `dry_run ${String(dry_run)}, settings ${sandbox}`);
  }
});

test("a checkout says what it asked Xsolla to charge: the price and currency, or the Store item, and its mode", async () => {
  const own = setup({ ...SETTINGS, sandbox: "false" });
  assert.deepEqual((await xsollaProvider.checkout!(own.ctx, order({ USD: 499, JPY: 700 }, {}, { currency: "JPY" }))).asked, { sandbox: false, price: { amount: 700, currency: "JPY" } });
  const sku = setup();
  assert.deepEqual((await xsollaProvider.checkout!(sku.ctx, order(undefined, { sku: "gems_500" }, { country: "US" }))).asked, { sandbox: true, sku: "gems_500" });
});

test("a payment says what Xsolla charged for: from the checkout, or from the combined order with its amounts as text", async () => {
  const chargedOf = async (payload: unknown) => {
    const { ctx } = setup();
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(result.ok && result.events[0]?.type === "paid", JSON.stringify(result));
    return result.events[0].payment.charged;
  };
  // The price asked for, never what the player's payment method paid in its own currency.
  assert.deepEqual(
    await chargedOf(paymentWebhook({ payment_details: { payment: { currency: "EUR", amount: 4.61 } } })),
    { price: { amount: 499, currency: "USD" }, items: null }
  );
  const combined = {
    notification_type: "order_paid",
    items: [{ sku: "gems_500", type: "virtual_good", quantity: 1, amount: "4.99" }],
    order: { id: 641, mode: "default", currency_type: "real", currency: "USD", amount: "4.99", status: "paid" },
    custom_parameters: {},
    billing: { transaction: { id: 1234, external_id: ORDER_ID }, purchase: { total: { currency: "USD", amount: 5.49 } } },
  };
  assert.deepEqual(await chargedOf(combined), { price: { amount: 499, currency: "USD" }, items: [{ sku: "gems_500", quantity: 1 }] });
  // Nothing readable is said as nothing, for the app to keep the payment aside.
  assert.deepEqual(await chargedOf(paymentWebhook({ purchase: { checkout: { currency: "usd", amount: "lots" } } })), { price: null, items: null });
  assert.deepEqual(await chargedOf({ ...combined, order: { ...combined.order, amount: "4.99 USD" }, billing: { transaction: combined.billing.transaction } }), { price: null, items: [{ sku: "gems_500", quantity: 1 }] });
  assert.deepEqual(await chargedOf({ ...combined, items: [{ sku: "gems_500" }] }), { price: { amount: 499, currency: "USD" }, items: null });
});

test("a combined notification names our order in custom_parameters beside billing, where Xsolla documents it", async () => {
  const { ctx } = setup();
  const payload = {
    notification_type: "order_paid",
    order: { id: 641, mode: "default", currency: "USD", amount: "4.99", status: "paid" },
    custom_parameters: { purrnet_order: ORDER_ID },
    billing: { transaction: { id: 1234 } },
  };
  const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
  assert.ok(result.ok && result.events[0]?.type === "paid" && result.events[0].orderId === ORDER_ID, JSON.stringify(result));
});

test("a project's External ID option decides nothing: refused external_id, the checkout is asked again with custom_parameters only", async () => {
  // As Xsolla answered live (2026-11-20): with the option on, external_id is required; with it off, refused.
  const refusal = {
    http_status_code: 422,
    message: "JSON is not valid against json schema",
    extended_message: { global_errors: [], property_errors: { "settings.external_id": ["The parameter settings.external_id is not required. ..."] } },
  };
  const off = setup(SETTINGS, (request) =>
    JSON.parse(String(request.body)).settings.external_id !== undefined ? answer(422, refusal) : answer(200, { token: "tok_off" })
  );
  const started = await xsollaProvider.checkout!(off.ctx, order({ USD: 499 }));
  assert.equal(off.requests.length, 2);
  const retried = JSON.parse(String(off.requests[1]!.body));
  assert.equal(retried.settings.external_id, undefined);
  assert.deepEqual(retried.custom_parameters, { purrnet_order: ORDER_ID });
  assert.deepEqual(started.next, { type: "open_url", url: "https://sandbox-secure.xsolla.com/paystation4/?token=tok_off" });
  // Any other refusal is not asked again.
  const other = setup(SETTINGS, () => answer(422, { ...refusal, extended_message: { property_errors: { "purchase.checkout.amount": ["bad"] } } }));
  await assert.rejects(xsollaProvider.checkout!(other.ctx, order({ USD: 499 })));
  assert.equal(other.requests.length, 1);
});

test("a sku checkout is never asked again without external_id: the order id is its only reference to our order", async () => {
  // The Store's token call carries no custom_parameters, so a payment made after dropping external_id would name no
  // order of ours and never be granted. Refusing the checkout costs the player nothing.
  const refusal = { extended_message: { property_errors: { "settings.external_id": ["not required"] } } };
  const { ctx, requests } = setup(SETTINGS, () => answer(422, refusal));
  const error = await rejects(xsollaProvider.checkout!(ctx, order(undefined, { sku: "gems_500" }, { country: "US" })));
  assert.equal(error.status, 502);
  assert.equal(requests.length, 1);
});

test("a payment names our order in custom_parameters, or as the external id when a project uses that", async () => {
  const { ctx } = setup(SETTINGS);
  const custom = paymentWebhook({ transaction: { id: 7 }, custom_parameters: { purrnet_order: ORDER_ID } });
  let result = await xsollaProvider.webhook!(ctx, signed(custom).body, signed(custom).headers);
  assert.ok(result.ok && result.events[0]?.type === "paid" && result.events[0].orderId === ORDER_ID);
  const external = paymentWebhook({ transaction: { id: 8, external_id: ORDER_ID } });
  result = await xsollaProvider.webhook!(ctx, signed(external).body, signed(external).headers);
  assert.ok(result.ok && result.events[0]?.type === "paid" && result.events[0].orderId === ORDER_ID);
  // Not one of our order ids, in either place: acknowledged, nothing acted on.
  const foreign = paymentWebhook({ transaction: { id: 9 }, custom_parameters: { purrnet_order: "cart-7" } });
  result = await xsollaProvider.webhook!(ctx, signed(foreign).body, signed(foreign).headers);
  assert.ok(result.ok && result.events.length === 0);
});

test("a zero-decimal payment is read back into minor units", async () => {
  const { ctx } = setup();
  const payload = paymentWebhook({ payment_details: { payment: { currency: "JPY", amount: 500 } } });
  const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
  assert.ok(result.ok && result.events[0]?.type === "paid");
  assert.deepEqual(result.events[0].payment.paid, { amount: 500, currency: "JPY" });
});

test("a combined order_paid notification reads as paid from its billing part", async () => {
  const { ctx } = setup({ ...SETTINGS, sandbox: "false" });
  const payload = {
    notification_type: "order_paid",
    items: [
      { sku: "gems_500", type: "virtual_currency", quantity: 1, amount: "4.99", promotions: [], is_pre_order: false },
    ],
    order: { id: 641, mode: "sandbox", currency_type: "real", currency: "USD", amount: "4.99", status: "paid" },
    user: { external_id: PLAYER_ID, email: "" },
    billing: {
      notification_type: "payment",
      settings: { project_id: 44056, merchant_id: 121212 },
      purchase: { total: { currency: "USD", amount: 4.99 } },
      transaction: { id: 1234, external_id: ORDER_ID },
      payment_details: { payment: { currency: "USD", amount: 4.99 } },
    },
  };
  const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
  assert.ok(result.ok);
  assert.equal(result.events.length, 1);
  const event = result.events[0]!;
  assert.ok(event.type === "paid");
  assert.equal(event.orderId, ORDER_ID);
  assert.equal(event.payment.transactionId, "1234");
  assert.equal(event.payment.sandbox, true);
});

test("a Store item's combined order_paid as Xsolla's sandbox really sends it is charged for the item", async () => {
  // A sandbox notification of 2026-12-30, ids and email replaced: no custom_parameters, amounts as text, 4 decimals.
  const { body, headers } = signed({
    items: [{ sku: "gems_500", type: "virtual_good", is_pre_order: false, quantity: 1, amount: "4.9900", promotions: [] }],
    notification_type: "order_paid",
    order: {
      id: 641,
      mode: "sandbox",
      currency_type: "real",
      currency: "USD",
      amount: "4.9900",
      status: "paid",
      platform: "xsolla",
      comment: null,
      invoice_id: "1234",
      promotions: [],
    },
    user: { external_id: PLAYER_ID, email: "player@example.com", country: "US" },
    billing: {
      notification_type: "payment",
      settings: { project_id: 44056, merchant_id: 121212 },
      purchase: { total: { currency: "USD", amount: 4.99 } },
      transaction: { id: 1234, external_id: ORDER_ID, dry_run: 1, payment_method: 1380, payment_method_name: "Bank card" },
      payment_details: { payment: { currency: "USD", amount: 5.39 }, sales_tax: { currency: "USD", amount: 0.4, percent: 8 } },
    },
  });
  const result = await xsollaProvider.webhook!(setup().ctx, body, headers);
  assert.ok(result.ok);
  assert.deepEqual(result.reply, { status: 204 });
  assert.deepEqual(result.events, [
    {
      type: "paid",
      orderId: ORDER_ID,
      payment: {
        transactionId: "1234",
        orderId: ORDER_ID,
        storeProductId: ORDER_ID,
        sandbox: true,
        quantity: 1,
        paid: { amount: 539, currency: "USD" },
        charged: { price: { amount: 499, currency: "USD" }, items: [{ sku: "gems_500", quantity: 1 }] },
      },
    },
  ]);
});

test("a forged or missing signature is refused with the INVALID_SIGNATURE reply Xsolla expects", async () => {
  const { ctx } = setup();
  const forged = signed(paymentWebhook(), "not-the-secret");
  const unsigned = { body: forged.body, headers: new Headers() };
  const wrongScheme = { body: forged.body, headers: new Headers({ authorization: `Basic ${"a".repeat(40)}` }) };
  const tampered = signed(paymentWebhook());
  const tamperedBody = Buffer.from(tampered.body.toString().replace("987654321", "987654322"));
  for (const [body, headers] of [
    [forged.body, forged.headers],
    [unsigned.body, unsigned.headers],
    [wrongScheme.body, wrongScheme.headers],
    [tamperedBody, tampered.headers],
  ] as const) {
    const result = await xsollaProvider.webhook!(ctx, body, headers);
    assert.equal(result.ok, false);
    assert.ok(!result.ok);
    assert.equal(result.status, 400);
    assert.deepEqual(result.reply, {
      status: 400,
      body: { error: { code: "INVALID_SIGNATURE", message: "Invalid signature" } },
    });
    assert.ok(!result.reason.includes(WEBHOOK_SECRET));
  }
});

test("a webhook without a configured secret is refused as ours, so Xsolla retries", async () => {
  const { webhookSecret: _, ...unset } = SETTINGS;
  const { ctx } = setup(unset);
  const { body, headers } = signed(paymentWebhook(), "");
  const result = await xsollaProvider.webhook!(ctx, body, headers);
  assert.ok(!result.ok);
  assert.ok(result.status >= 500);
});

test("user_validation is answered yes for a well-formed player id and INVALID_USER otherwise", async () => {
  const { ctx } = setup();
  for (const id of [PLAYER_ID, "steam:76561198000000000", "purrnet:a.b-c_d"]) {
    const payload = {
      notification_type: "user_validation",
      settings: { project_id: 44056, merchant_id: 121212 },
      user: { id },
    };
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(result.ok);
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.reply, { status: 204 });
  }
  for (const id of ["nobody", "", "UPPER:x", "guest:", ":x", `guest:${"a".repeat(200)}`, 42]) {
    const payload = { notification_type: "user_validation", user: { id } };
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(result.ok);
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.reply, { status: 400, body: { error: { code: "INVALID_USER", message: "Invalid user" } } });
  }
});

test("a refund reads as refunded for Xsolla's transaction id, separate or combined", async () => {
  const { ctx } = setup();
  const refund = {
    notification_type: "refund",
    settings: { project_id: 44056, merchant_id: 121212 },
    user: { id: PLAYER_ID },
    transaction: { id: 987654321, external_id: ORDER_ID, dry_run: 1 },
    refund_details: { code: 9, reason: "Cancellation by the user request", author: "support@xsolla.com" },
  };
  let result = await xsollaProvider.webhook!(ctx, signed(refund).body, signed(refund).headers);
  assert.ok(result.ok);
  assert.deepEqual(result.events, [{ type: "refunded", transactionId: "987654321" }]);
  assert.deepEqual(result.reply, { status: 204 });
  const canceled = {
    notification_type: "order_canceled",
    order: { id: 641, mode: "default", status: "canceled" },
    user: { external_id: PLAYER_ID, email: "" },
    billing: { notification_type: "refund", transaction: { id: 1234, external_id: ORDER_ID } },
  };
  result = await xsollaProvider.webhook!(ctx, signed(canceled).body, signed(canceled).headers);
  assert.ok(result.ok);
  assert.deepEqual(result.events, [{ type: "refunded", transactionId: "1234" }]);
});

test("a notification we do not act on is acknowledged with no events", async () => {
  const { ctx } = setup();
  for (const type of ["partial_refund", "payment_declined", "afs_reject", "something_new"]) {
    const payload = { notification_type: type, user: { id: PLAYER_ID }, transaction: { id: 1, external_id: ORDER_ID } };
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(result.ok);
    assert.deepEqual(result.events, []);
    assert.deepEqual(result.reply, { status: 204 });
  }
});

test("a signed payment that is not one of our orders, or is malformed, grants nothing", async () => {
  const { ctx } = setup();
  const payloads = [
    paymentWebhook({ transaction: { id: 1, external_id: "someone-elses-id" } }),
    paymentWebhook({ transaction: { id: 1 } }),
    paymentWebhook({ transaction: { id: "1; drop", external_id: ORDER_ID } }),
    paymentWebhook({ transaction: { id: -1, external_id: ORDER_ID } }),
    paymentWebhook({ transaction: null }),
    paymentWebhook({ settings: { project_id: 99999, merchant_id: 121212 } }),
  ];
  for (const payload of payloads) {
    const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
    assert.ok(!result.ok || result.events.length === 0, JSON.stringify(payload));
    assert.equal(result.reply?.status, 400);
  }
  for (const raw of ["not json", "[]", "null", "{}"]) {
    const body = Buffer.from(raw);
    const signature = createHash("sha1").update(Buffer.concat([body, Buffer.from(WEBHOOK_SECRET)])).digest("hex");
    const result = await xsollaProvider.webhook!(ctx, body, new Headers({ authorization: `Signature ${signature}` }));
    assert.ok(!result.ok || result.events.length === 0);
    assert.equal(result.reply?.status, 400);
  }
});

test("an oversized notification is refused before it is read", async () => {
  const { ctx } = setup();
  const payload = paymentWebhook({ padding: "x".repeat(70_000) });
  const result = await xsollaProvider.webhook!(ctx, signed(payload).body, signed(payload).headers);
  assert.ok(!result.ok);
  assert.equal(result.status, 413);
});

// ---------------------------------------------------------------------------
// Test button
// ---------------------------------------------------------------------------

test("the Test button reads the merchant's projects and finds this project, without echoing a secret", async () => {
  // Xsolla's answer as it came from a real merchant (2026-11-20): each project is named by `project_id`.
  const { ctx, requests } = setup(SETTINGS, () =>
    answer(200, { total_items_count: 2, has_more: false, items: [{ project_id: 1 }, { project_id: 44056 }] })
  );
  const result = await xsollaProvider.testSettings!(ctx);
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.method, "GET");
  assert.equal(requests[0]!.url, "https://store.xsolla.com/api/v2/merchant/121212/projects?limit=100");
  assert.equal(requests[0]!.headers?.authorization, basic("121212", API_KEY));
  assert.ok(!result.message.includes(API_KEY));
  assert.ok(!result.message.includes(WEBHOOK_SECRET));
});

test("the Test button says what is wrong: a refused key, a foreign project, missing settings", async () => {
  const refused = setup(SETTINGS, () => answer(401, { errorMessage: API_KEY }));
  let result = await xsollaProvider.testSettings!(refused.ctx);
  assert.equal(result.ok, false);
  assert.ok(!result.message.includes(API_KEY));
  const foreign = setup(SETTINGS, () => answer(200, { has_more: false, items: [{ project_id: 1 }] }));
  result = await xsollaProvider.testSettings!(foreign.ctx);
  assert.equal(result.ok, false);
  assert.match(result.message, /44056/);
  const missing = setup({ ...SETTINGS, apiKey: "" });
  result = await xsollaProvider.testSettings!(missing.ctx);
  assert.equal(result.ok, false);
  assert.equal(missing.requests.length, 0);
  const down = setup(SETTINGS, () => {
    throw new Error(API_KEY);
  });
  result = await xsollaProvider.testSettings!(down.ctx);
  assert.equal(result.ok, false);
  assert.ok(!result.message.includes(API_KEY));
});

// ---------------------------------------------------------------------------
// An abandoned checkout
// ---------------------------------------------------------------------------

test("an abandoned checkout's page is closed at Xsolla, unless a payment has begun on it", async () => {
  const { ctx, requests } = setup();
  const started = await xsollaProvider.checkout!(ctx, order({ USD: 499 }));
  assert.equal(started.abandonRef, "tok_abc.DEF-123");
  assert.ok(xsollaProvider.abandon);

  requests.length = 0;
  const closed = setup(SETTINGS, () => answer(200, { token: "tok_abc.DEF-123", status: "expired" }));
  assert.equal(await xsollaProvider.abandon(closed.ctx, "tok_abc.DEF-123"), "ended");
  const sent = closed.requests[0]!;
  assert.deepEqual([sent.method, sent.url], ["POST", "https://api.xsolla.com/merchant/v2/projects/44056/token/tok_abc.DEF-123/expire"]);
  assert.equal(sent.headers?.authorization, basic("121212", API_KEY));
  assert.equal(sent.headers?.["content-type"], "application/json", "Xsolla answers 415 without it");

  const begun = setup(SETTINGS, () => answer(409, { token: "tok_abc.DEF-123", status: "invoice_already_created" }));
  assert.equal(await xsollaProvider.abandon(begun.ctx, "tok_abc.DEF-123"), "open");
});

test("anything but Xsolla's word that the page is closed is a failure, and never names the token or the key", async () => {
  const token = "tok_SECRET";
  for (const reply of [answer(200, { status: "active" }), answer(200, "<html>"), answer(400, {}), answer(403, {}), answer(404, {}), answer(500, {})]) {
    const error = await rejects(xsollaProvider.abandon!(setup(SETTINGS, () => reply).ctx, token));
    assert.equal(error.code, "store_unavailable");
    assert.ok(!error.message.includes(token) && !error.message.includes(API_KEY));
  }
  const strange = setup();
  await rejects(xsollaProvider.abandon!(strange.ctx, "../../merchants/1/token"));
  assert.equal(strange.requests.length, 0, "a token that is not one never reaches a URL");
});
