import assert from "node:assert/strict";
import { test } from "node:test";
import { STEAM_TICKET_IDENTITY, steamOrderId, steamProvider } from "../src/payments/steam.ts";
import {
  PaymentError,
  type CheckoutOrder,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type PaymentProduct,
  type ProviderContext,
  type VerifiedPayment,
} from "../src/payments/types.ts";

// The Steam provider against a fake Steam Web API that answers the way Valve documents ISteamMicroTxn and
// ISteamUserAuth (partner.steam-api.com, JSON by default, `{ response: { result, params, error } }`). The fake keeps
// orders like Steam does: InitTxn makes one in "Init", the player's approval in the overlay (`approve`) moves it to
// "Approved", FinalizeTxn to "Succeeded", and a second FinalizeTxn answers error 6 ("already committed").

const KEY = "0123456789ABCDEF0123456789ABCDEF";
const APP_ID = "480";
const STEAM_ID = "76561198000000001";
const TICKET_STEAM_ID = "76561198000000002";
const TICKET = "14000000ab12cd34ef56";
const OTHER_APP_TICKET = "1400000099887766";
const ORDER_ID = "ord_AAAAAAAAAAAAAAAAAAAAAA";
const OTHER_ORDER_ID = "ord_BBBBBBBBBBBBBBBBBBBBBB";
// Above 2^53: a JSON number this size must be read digit for digit, never through a double.
const TRANS_ID = "9007199254740993123";
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

interface FakeOrder {
  orderid: string;
  steamid: string;
  status: string;
  currency: string;
  itemid: string;
  amount: number;
}

interface FakeOptions {
  currency?: string;
  userStatus?: string;
  /** Answer every call with this instead (an outage, a refused key, garbage). */
  outage?: { status: number; text: string };
  /** Answer InitTxn with Failure. */
  initFails?: boolean;
  /** QueryTxn's `items` instead of the one item InitTxn put in the order (JSON text). */
  items?: (o: FakeOrder) => string;
  /** InitTxn's `steamurl` for a web session instead of Steam's approval page (null: none). */
  steamUrl?: string | null;
}

const STEAM_APPROVAL_URL = `https://store.steampowered.com/checkout/approvetxn/${TRANS_ID}/?returnurl=x`;

function fakeSteam(options: FakeOptions = {}) {
  const requests: PaymentHttpRequest[] = [];
  const orders = new Map<string, FakeOrder>();
  let interfaceSeen = "";

  const answer = (status: number, text: string): PaymentHttpResponse => ({ status, headers: new Headers(), body: Buffer.from(text) });
  const ok = (params: Record<string, unknown>) => answer(200, JSON.stringify({ response: { result: "OK", params } }));
  const failure = (errorcode: number, errordesc: string) =>
    answer(200, JSON.stringify({ response: { result: "Failure", params: {}, error: { errorcode, errordesc } } }));
  // Steam's uint64 fields, written as bare JSON numbers (the large transid included), so the provider has to read
  // them exactly.
  const txn = (o: FakeOrder) =>
    answer(
      200,
      `{"response":{"result":"OK","params":{"orderid":${o.orderid},"transid":${TRANS_ID},"steamid":${o.steamid},` +
        `"status":"${o.status}","currency":"${o.currency}","time":"2026-11-20T12:00:00Z","country":"US","usstate":"WA",` +
        `"items":${options.items ? options.items(o) : `[{"itemid":${o.itemid},"qty":1,"amount":${o.amount},"vat":${Math.round(o.amount / 10)},"itemstatus":"${o.status}"}]`}}}}`
    );

  const http = async (request: PaymentHttpRequest): Promise<PaymentHttpResponse> => {
    requests.push(request);
    if (options.outage) return answer(options.outage.status, options.outage.text);
    const url = new URL(request.url);
    assert.equal(url.protocol, "https:");
    assert.equal(url.host, "partner.steam-api.com");
    const body = new URLSearchParams(typeof request.body === "string" ? request.body : "");
    const params = request.method === "POST" ? body : url.searchParams;
    // Valve takes the key as a parameter or as the x-webapi-key header; both reach the same check here.
    const key = params.get("key") ?? request.headers?.["x-webapi-key"];
    if (key !== KEY) return answer(403, "<html><body>Forbidden: key " + String(key) + "</body></html>");
    const [, iface, method, version] = url.pathname.split("/");
    if (iface.startsWith("ISteamMicroTxn")) interfaceSeen = iface;

    if (iface === "ISteamUserAuth" && method === "AuthenticateUserTicket" && version === "v1") {
      assert.equal(request.method, "GET");
      if (params.get("identity") !== STEAM_TICKET_IDENTITY) {
        return answer(200, JSON.stringify({ response: { error: { errorcode: 101, errordesc: "Invalid ticket" } } }));
      }
      const ticket = params.get("ticket");
      const owner = ticket === TICKET ? { appid: APP_ID, steamid: TICKET_STEAM_ID } : ticket === OTHER_APP_TICKET ? { appid: "999", steamid: TICKET_STEAM_ID } : null;
      if (!owner || owner.appid !== params.get("appid")) {
        return answer(200, JSON.stringify({ response: { error: { errorcode: 101, errordesc: "Invalid ticket" } } }));
      }
      return answer(
        200,
        JSON.stringify({ response: { params: { result: "OK", steamid: owner.steamid, ownersteamid: owner.steamid, vacbanned: false, publisherbanned: false } } })
      );
    }
    if (iface !== "ISteamMicroTxn" && iface !== "ISteamMicroTxnSandbox") return answer(404, "Not Found");
    if (params.get("appid") !== APP_ID) return failure(3, "Invalid parameter");

    if (method === "GetUserInfo" && version === "v2" && request.method === "GET") {
      return ok({ state: "WA", country: "US", currency: options.currency ?? "USD", status: options.userStatus ?? "Active" });
    }
    if (method === "InitTxn" && version === "v3" && request.method === "POST") {
      assert.equal(request.headers?.["content-type"], "application/x-www-form-urlencoded");
      if (options.initFails) return failure(1001, `Action not allowed for key ${KEY}`);
      const orderid = body.get("orderid") ?? "";
      if (orders.has(orderid)) return failure(2, "The operation failed");
      orders.set(orderid, {
        orderid,
        steamid: body.get("steamid") ?? "",
        status: "Init",
        currency: body.get("currency") ?? "",
        itemid: body.get("itemid[0]") ?? "",
        amount: Number(body.get("amount[0]")),
      });
      const web = body.get("usersession") === "web";
      const steamUrl = options.steamUrl === undefined ? STEAM_APPROVAL_URL : options.steamUrl;
      const extra = web && steamUrl !== null ? `,"steamurl":${JSON.stringify(steamUrl)}` : "";
      return answer(200, `{"response":{"result":"OK","params":{"orderid":${orderid},"transid":${TRANS_ID}${extra}}}}`);
    }
    if (method === "FinalizeTxn" && version === "v2" && request.method === "POST") {
      const o = orders.get(body.get("orderid") ?? "");
      if (!o) return failure(3, "Invalid parameter");
      if (o.status === "Succeeded") return failure(6, "Transaction has already been committed");
      if (o.status !== "Approved") return failure(5, "User has not approved transaction");
      o.status = "Succeeded";
      return answer(200, `{"response":{"result":"OK","params":{"orderid":${o.orderid},"transid":${TRANS_ID}}}}`);
    }
    if (method === "QueryTxn" && version === "v3" && request.method === "GET") {
      const o = orders.get(params.get("orderid") ?? "");
      return o ? txn(o) : failure(3, "Invalid parameter");
    }
    if (method === "GetReport" && version === "v5" && request.method === "GET") {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(params.get("time") ?? "")) return failure(3, "Invalid parameter");
      return ok({ count: 0, orders: [] });
    }
    return answer(405, "Method Not Allowed");
  };

  return {
    http,
    requests,
    orders,
    interfaceSeen: () => interfaceSeen,
    /** The player approves the order in the Steam overlay. */
    approve(orderid: string) {
      const o = orders.get(orderid);
      assert.ok(o, "no such order at Steam");
      o.status = "Approved";
    },
    deny(orderid: string) {
      const o = orders.get(orderid);
      assert.ok(o, "no such order at Steam");
      o.status = "Failed";
    },
  };
}

function context(http: ProviderContext["http"], settings: Record<string, string> = {}): ProviderContext {
  return {
    settings: { appId: APP_ID, publisherKey: KEY, sandbox: "false", ...settings },
    http,
    now: () => new Date(NOW),
    production: false,
    webhookUrl: "https://backend.test/api/webhooks/payments/wh_abc",
    returnUrl: "https://backend.test/payments/done",
  };
}

const product: PaymentProduct = {
  id: "gems_500",
  title: "500 gems",
  description: "A pile of gems",
  prices: { EUR: 459, USD: 499 },
  store: {},
};

function order(playerId = `steam:${STEAM_ID}`, input: Record<string, unknown> = {}, id = ORDER_ID, buyerAddress?: string): CheckoutOrder {
  return { id, product, playerId, input, ...(buyerAddress !== undefined ? { buyerAddress } : {}) };
}

function finishOrder(storeRef: string | null, id = ORDER_ID) {
  return { id, storeRef, product };
}

async function refused(promise: Promise<unknown> | (() => unknown), status: number, code: string): Promise<PaymentError> {
  try {
    if (typeof promise === "function") promise();
    else await promise;
  } catch (error) {
    assert.ok(error instanceof PaymentError, `expected a PaymentError, got ${String(error)}`);
    assert.equal(error.status, status, error.message);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected a refusal ${status} ${code}`);
}

function keyNeverSent(requests: PaymentHttpRequest[]) {
  for (const r of requests) assert.ok(!r.url.includes(KEY), `the publisher key was in a URL: ${r.method} ${new URL(r.url).pathname}`);
}

// ---------------------------------------------------------------------------

test("a Steam player's checkout starts an order for the product's price in their Steam currency", async () => {
  const steam = fakeSteam({ currency: "EUR" });
  const started = await steamProvider.checkout!(context(steam.http), order());
  assert.deepEqual(started.next, { type: "steam_overlay" });
  assert.equal(started.storeRef, steamOrderId(ORDER_ID));
  assert.match(started.storeRef!, /^[1-9]\d{0,18}$/);

  const init = steam.requests.find((r) => r.url.includes("/InitTxn/"))!;
  assert.equal(init.method, "POST");
  const form = new URLSearchParams(init.body as string);
  assert.equal(form.get("key"), KEY, "the key goes in the POST body");
  assert.equal(form.get("orderid"), started.storeRef);
  assert.equal(form.get("steamid"), STEAM_ID);
  assert.equal(form.get("appid"), APP_ID);
  assert.equal(form.get("itemcount"), "1");
  assert.equal(form.get("currency"), "EUR");
  assert.equal(form.get("amount[0]"), "459");
  assert.equal(form.get("qty[0]"), "1");
  assert.equal(form.get("description[0]"), "500 gems");
  assert.match(form.get("itemid[0]")!, /^[1-9]\d*$/);
  assert.ok(Number(form.get("itemid[0]")) < 2 ** 32, "itemid is a uint32");
  assert.equal(form.get("language"), "en");
  assert.equal(form.get("usersession"), null, "an in-game purchase: the overlay of the running Steam client");
  keyNeverSent(steam.requests);
});

test("approveIn web: Steam is asked for a web session with the buyer's address, and the player opens Steam's approval page", async () => {
  const steam = fakeSteam();
  const input = steamProvider.checkoutInput!({ approveIn: "web" });
  const started = await steamProvider.checkout!(context(steam.http), order(undefined, input, ORDER_ID, "203.0.113.7"));
  assert.deepEqual(started.next, { type: "open_url", url: STEAM_APPROVAL_URL });
  assert.equal(started.storeRef, steamOrderId(ORDER_ID));
  const form = new URLSearchParams(steam.requests.find((r) => r.url.includes("/InitTxn/"))!.body as string);
  assert.equal(form.get("usersession"), "web");
  assert.equal(form.get("ipaddress"), "203.0.113.7");
  const userInfo = new URL(steam.requests.find((r) => r.url.includes("/GetUserInfo/"))!.url);
  assert.equal(userInfo.searchParams.get("ipaddress"), "203.0.113.7", "GetUserInfo takes the address for a web session too");
  keyNeverSent(steam.requests);

  // Approved on the page: finish (no field: nothing comes from a callback) finalizes like an overlay purchase.
  steam.approve(started.storeRef!);
  const outcome = await steamProvider.finish!(context(steam.http), finishOrder(started.storeRef!), {});
  assert.equal(typeof outcome, "object");
});

test("approveIn takes overlay (the default) or web, nothing else", async () => {
  assert.deepEqual(steamProvider.checkoutInput!({ approveIn: "overlay" }), {});
  assert.deepEqual(steamProvider.checkoutInput!({ approveIn: "web" }), { approveIn: "web" });
  await refused(() => steamProvider.checkoutInput!({ approveIn: "browser" }), 400, "steam_approve_in_invalid");
  await refused(() => steamProvider.checkoutInput!({ approveIn: true }), 400, "steam_approve_in_invalid");
});

test("a web approval without the buyer's IPv4 address is refused before Steam is asked", async () => {
  for (const address of [undefined, "2001:db8::1", "not an address", "999.1.1.1"]) {
    const steam = fakeSteam();
    await refused(steamProvider.checkout!(context(steam.http), order(undefined, { approveIn: "web" }, ORDER_ID, address)), 400, "steam_web_address");
    assert.equal(steam.requests.filter((r) => r.url.includes("/InitTxn/")).length, 0, `InitTxn was called for ${address}`);
  }
});

test("a web approval page that is not Steam's own https page is never handed to the player", async () => {
  for (const steamUrl of [null, "http://store.steampowered.com/checkout/approvetxn/1/", "https://evil.example/steampowered.com/", "https://store.steampowered.com.evil.example/"]) {
    const steam = fakeSteam({ steamUrl });
    await refused(steamProvider.checkout!(context(steam.http), order(undefined, { approveIn: "web" }, ORDER_ID, "203.0.113.7")), 502, "store_unavailable");
  }
});

test("an overlay checkout sends no address to Steam even when the app knows it", async () => {
  const steam = fakeSteam();
  await steamProvider.checkout!(context(steam.http), order(undefined, {}, ORDER_ID, "203.0.113.7"));
  const form = new URLSearchParams(steam.requests.find((r) => r.url.includes("/InitTxn/"))!.body as string);
  assert.equal(form.get("usersession"), null);
  assert.equal(form.get("ipaddress"), null);
});

test("the order id sent to Steam is a 64-bit integer derived from our order id, the same every time", () => {
  assert.equal(steamOrderId(ORDER_ID), steamOrderId(ORDER_ID));
  assert.notEqual(steamOrderId(ORDER_ID), steamOrderId(OTHER_ORDER_ID));
  const n = BigInt(steamOrderId(ORDER_ID));
  assert.ok(n > 0n && n < 2n ** 63n);
});

test("finish after the player approved in the overlay finalizes the order and reads Steam's transaction", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  const payment = (await steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: true })) as VerifiedPayment;
  assert.deepEqual(payment, {
    transactionId: TRANS_ID,
    orderId: ORDER_ID,
    sandbox: false,
    quantity: 1,
    paid: { amount: 499 + 50, currency: "USD" },
  });
  assert.equal(steam.orders.get(storeRef!)!.status, "Succeeded");
  assert.ok(steam.requests.some((r) => r.url.includes("/FinalizeTxn/v2/") && r.method === "POST"));
  keyNeverSent(steam.requests);
});

test("a Succeeded order that does not hold exactly the one item it was started with is never paid", async () => {
  for (const items of [
    () => "[]",
    (o: FakeOrder) => `[{"itemid":${o.itemid},"qty":1,"amount":${o.amount}},{"itemid":${o.itemid},"qty":1,"amount":${o.amount}}]`,
    (o: FakeOrder) => `[{"itemid":${o.itemid},"qty":2,"amount":${o.amount}}]`,
    (o: FakeOrder) => `[{"itemid":1,"qty":1,"amount":${o.amount}}]`,
  ]) {
    const steam = fakeSteam({ items });
    const ctx = context(steam.http);
    const { storeRef } = await steamProvider.checkout!(ctx, order());
    steam.approve(storeRef!);
    await assert.rejects(steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: true }), (err: unknown) => err instanceof PaymentError && err.status >= 500);
  }
});

test("finishing twice answers the same payment and never finalizes twice", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  const first = await steamProvider.finish!(ctx, finishOrder(storeRef!), {});
  const finalizes = steam.requests.filter((r) => r.url.includes("/FinalizeTxn/")).length;
  const second = await steamProvider.finish!(ctx, finishOrder(storeRef!), {});
  assert.deepEqual(second, first);
  assert.equal(steam.requests.filter((r) => r.url.includes("/FinalizeTxn/")).length, finalizes);
});

test("settle only asks Steam how the order stands: it never finalizes, so it never charges anyone", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  const asked = finishOrder(storeRef!);
  assert.equal(await steamProvider.settle!(ctx, asked), "pending");
  steam.approve(storeRef!);
  assert.equal(await steamProvider.settle!(ctx, asked), "pending", "approved, not captured: still not paid");
  assert.ok(!steam.requests.some((r) => r.url.includes("FinalizeTxn")));
  const paid = await steamProvider.finish!(ctx, asked, {});
  assert.deepEqual(await steamProvider.settle!(ctx, asked), paid, "captured: the same payment finish answers");
  steam.deny(storeRef!);
  assert.equal(await steamProvider.settle!(ctx, asked), "failed");
  assert.equal(await steamProvider.settle!(ctx, finishOrder(null)), "failed", "never started on Steam");
});

test("a FinalizeTxn that Steam already committed (error 6) still reads as paid", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  // Two finishes racing: both read "Approved", both finalize; the second gets error 6 and must not fail.
  const [a, b] = await Promise.all([
    steamProvider.finish!(ctx, finishOrder(storeRef!), {}),
    steamProvider.finish!(ctx, finishOrder(storeRef!), {}),
  ]);
  assert.equal((a as VerifiedPayment).transactionId, TRANS_ID);
  assert.deepEqual(a, b);
});

test("finish before the player answered the overlay is pending; the client's 'not authorized' makes it failed", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  assert.equal(await steamProvider.finish!(ctx, finishOrder(storeRef!), {}), "pending");
  assert.equal(await steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: true }), "pending");
  assert.equal(await steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: false }), "failed");
  assert.ok(!steam.requests.some((r) => r.url.includes("/FinalizeTxn/")), "nothing finalized while unapproved");
});

test("the client's 'authorized' is never trusted: an order Steam has not approved never pays", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.deny(storeRef!);
  assert.equal(await steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: true }), "failed");
});

test("an order Steam approved pays even when the client says it was not authorized", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  const payment = (await steamProvider.finish!(ctx, finishOrder(storeRef!), { authorized: false })) as VerifiedPayment;
  assert.equal(payment.transactionId, TRANS_ID);
});

test("a finish that names another order than Steam answers about is refused", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  // An order id Steam never saw: Steam answers Failure, which is never a payment.
  await refused(steamProvider.finish!(ctx, finishOrder(steamOrderId(OTHER_ORDER_ID), OTHER_ORDER_ID), {}), 502, "store_unavailable");
  // Our order whose storeRef is not what we derived for it: refused before asking Steam.
  await refused(steamProvider.finish!(ctx, finishOrder(storeRef!, OTHER_ORDER_ID), {}), 409, "steam_order_unknown");
  await refused(steamProvider.finish!(ctx, finishOrder(null), {}), 409, "steam_order_unknown");
});

test("a player who is not signed in with Steam buys with a Steam ticket, checked for our app and identity", async () => {
  const steam = fakeSteam();
  await steamProvider.checkout!(context(steam.http), order("usr_abc", { steamTicket: TICKET }));
  const auth = steam.requests.find((r) => r.url.includes("/ISteamUserAuth/AuthenticateUserTicket/v1/"))!;
  const query = new URL(auth.url).searchParams;
  assert.equal(query.get("appid"), APP_ID);
  assert.equal(query.get("ticket"), TICKET);
  assert.equal(query.get("identity"), "purrnet");
  assert.equal(query.get("key"), null, "the key goes in the x-webapi-key header, not the URL");
  assert.equal(auth.headers?.["x-webapi-key"], KEY);
  const form = new URLSearchParams(steam.requests.find((r) => r.url.includes("/InitTxn/"))!.body as string);
  assert.equal(form.get("steamid"), TICKET_STEAM_ID);
});

test("a Steam ticket for another app is refused and no order is started", async () => {
  const steam = fakeSteam();
  await refused(steamProvider.checkout!(context(steam.http), order("usr_abc", { steamTicket: OTHER_APP_TICKET })), 400, "steam_ticket_invalid");
  assert.ok(!steam.requests.some((r) => r.url.includes("/InitTxn/")));
});

test("a player who is not a Steam player and sends no ticket is refused with steam_id_required", async () => {
  const steam = fakeSteam();
  await refused(steamProvider.checkout!(context(steam.http), order("usr_abc")), 400, "steam_id_required");
  // `steam:` with something other than a 64-bit Steam id is not a Steam player either.
  await refused(steamProvider.checkout!(context(steam.http), order("steam:123")), 400, "steam_id_required");
  assert.equal(steam.requests.length, 0);
});

test("a product without a price in the player's Steam currency is refused with currency_unavailable", async () => {
  const steam = fakeSteam({ currency: "JPY" });
  await refused(steamProvider.checkout!(context(steam.http), order()), 409, "currency_unavailable");
  assert.ok(!steam.requests.some((r) => r.url.includes("/InitTxn/")));
});

test("a Steam account locked from purchasing is refused before an order is started", async () => {
  const steam = fakeSteam({ userStatus: "Locked from purchasing" });
  await refused(steamProvider.checkout!(context(steam.http), order()), 409, "steam_purchase_locked");
  assert.ok(!steam.requests.some((r) => r.url.includes("/InitTxn/")));
});

test("Steam's error answers are a 502 store_unavailable that leaks neither Steam's body nor the key", async () => {
  const cases: FakeOptions[] = [
    { outage: { status: 500, text: "internal error, key " + KEY } },
    { outage: { status: 403, text: "<html>Forbidden " + KEY + "</html>" } },
    { outage: { status: 429, text: "slow down" } },
    { outage: { status: 200, text: "not json " + KEY } },
    { outage: { status: 200, text: '{"response":{"result":"OK","params":"what"}}' } },
    { initFails: true },
  ];
  for (const options of cases) {
    const steam = fakeSteam(options);
    const error = await refused(steamProvider.checkout!(context(steam.http), order()), 502, "store_unavailable");
    assert.ok(!error.message.includes(KEY));
    assert.ok(!/internal error|Forbidden|slow down|not json|Action not allowed/.test(error.message), error.message);
  }
  const unreachable = async (): Promise<PaymentHttpResponse> => {
    throw new Error(`connect ECONNREFUSED with key ${KEY}`);
  };
  const error = await refused(steamProvider.checkout!(context(unreachable), order()), 502, "store_unavailable");
  assert.ok(!error.message.includes(KEY) && !error.message.includes("ECONNREFUSED"));
  await refused(steamProvider.finish!(context(unreachable), finishOrder(steamOrderId(ORDER_ID)), {}), 502, "store_unavailable");
});

test("the publisher key never appears in a thrown message or in any URL", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  const attempts: Array<() => Promise<unknown>> = [
    () => steamProvider.checkout!(ctx, order("usr_abc")),
    () => steamProvider.checkout!(ctx, order("usr_abc", { steamTicket: OTHER_APP_TICKET })),
    () => steamProvider.checkout!(context(fakeSteam().http, { publisherKey: "F".repeat(32) }), order()),
    () => steamProvider.checkout!(context(fakeSteam({ currency: "GBP" }).http), order()),
    () => steamProvider.finish!(ctx, finishOrder(steamOrderId(OTHER_ORDER_ID), OTHER_ORDER_ID), {}),
  ];
  for (const attempt of attempts) {
    await assert.rejects(attempt, (error: Error) => !error.message.includes(KEY) && !error.message.includes("F".repeat(32)));
  }
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  await steamProvider.finish!(ctx, finishOrder(storeRef!), {});
  await steamProvider.testSettings!(ctx);
  keyNeverSent(steam.requests);
  for (const r of steam.requests) {
    if (r.method === "GET") assert.equal(r.headers?.["x-webapi-key"], KEY);
  }
});

test("sandbox set: every microtransaction call goes to ISteamMicroTxnSandbox and the payment is a sandbox one", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http, { sandbox: "true" });
  const { storeRef } = await steamProvider.checkout!(ctx, order());
  steam.approve(storeRef!);
  const payment = (await steamProvider.finish!(ctx, finishOrder(storeRef!), {})) as VerifiedPayment;
  assert.equal(payment.sandbox, true);
  const microTxn = steam.requests.filter((r) => r.url.includes("/ISteamMicroTxn"));
  assert.ok(microTxn.length >= 4);
  for (const r of microTxn) assert.ok(r.url.startsWith("https://partner.steam-api.com/ISteamMicroTxnSandbox/"), r.url);
});

test("sandbox unset: the live interface outside sandbox, never the sandbox", async () => {
  const steam = fakeSteam();
  await steamProvider.checkout!(context(steam.http, { sandbox: "false" }), order());
  assert.equal(steam.interfaceSeen(), "ISteamMicroTxn");
});

test("checkout input: only a bounded hex steamTicket is taken", () => {
  assert.deepEqual(steamProvider.checkoutInput!({}), {});
  assert.deepEqual(steamProvider.checkoutInput!({ steamTicket: TICKET }), { steamTicket: TICKET });
  refusedSync(() => steamProvider.checkoutInput!({ steamid: STEAM_ID }), 400, "unknown_field");
  // A field name is the caller's own text: named back only when it is short and plain.
  const odd = `${"x".repeat(300)}\n<script>`;
  assert.throws(() => steamProvider.checkoutInput!({ [odd]: 1 }), (error: Error) => !error.message.includes("<script>") && error.message.length < 200);
  refusedSync(() => steamProvider.checkoutInput!({ steamTicket: 12 }), 400, "steam_ticket_invalid");
  refusedSync(() => steamProvider.checkoutInput!({ steamTicket: "" }), 400, "steam_ticket_invalid");
  refusedSync(() => steamProvider.checkoutInput!({ steamTicket: "abc" }), 400, "steam_ticket_invalid");
  refusedSync(() => steamProvider.checkoutInput!({ steamTicket: "zz" }), 400, "steam_ticket_invalid");
  refusedSync(() => steamProvider.checkoutInput!({ steamTicket: "ab".repeat(2049) }), 400, "steam_ticket_invalid");
  assert.deepEqual(steamProvider.checkoutInput!({ steamTicket: "ab".repeat(2048) }), { steamTicket: "ab".repeat(2048) });
});

test("finish input: only an optional boolean authorized is taken", async () => {
  const steam = fakeSteam();
  const ctx = context(steam.http);
  await refused(steamProvider.finish!(ctx, finishOrder(steamOrderId(ORDER_ID)), { authorized: "yes" }), 400, "invalid_finish");
  await refused(steamProvider.finish!(ctx, finishOrder(steamOrderId(ORDER_ID)), { orderid: "1" }), 400, "unknown_field");
  await assert.rejects(
    steamProvider.finish!(ctx, finishOrder(steamOrderId(ORDER_ID)), { [`${"y".repeat(300)}<b>`]: true }),
    (error: Error) => !error.message.includes("<b>") && error.message.length < 200
  );
  assert.equal(steam.requests.length, 0);
});

test("settings that are missing or malformed never reach Steam", async () => {
  const malformed: Record<string, string>[] = [
    { appId: "" },
    { appId: "48a" },
    { appId: "4294967296" },
    { publisherKey: "" },
    { publisherKey: `${KEY}0` },
    { sandbox: "yes" },
  ];
  for (const settings of malformed) {
    const steam = fakeSteam();
    await refused(steamProvider.checkout!(context(steam.http, settings), order()), 502, "store_unavailable");
    assert.equal(steam.requests.length, 0);
  }
});

test("Test settings reads a one-minute report window and says whether the key and app id work", async () => {
  const steam = fakeSteam();
  const result = await steamProvider.testSettings!(context(steam.http));
  assert.equal(result.ok, true);
  const report = steam.requests[0];
  assert.equal(report.method, "GET");
  assert.ok(report.url.startsWith("https://partner.steam-api.com/ISteamMicroTxn/GetReport/v5/"));
  assert.equal(new URL(report.url).searchParams.get("time"), "2026-11-20T11:59:00Z");
  assert.equal(new URL(report.url).searchParams.get("maxresults"), "1");

  const wrongKey = await steamProvider.testSettings!(context(fakeSteam().http, { publisherKey: "F".repeat(32) }));
  assert.equal(wrongKey.ok, false);
  assert.ok(!wrongKey.message.includes("F".repeat(32)));
  const wrongApp = await steamProvider.testSettings!(context(fakeSteam().http, { appId: "481" }));
  assert.equal(wrongApp.ok, false);
  assert.ok(!wrongApp.message.includes(KEY));
  const missing = await steamProvider.testSettings!(context(fakeSteam().http, { publisherKey: "" }));
  assert.equal(missing.ok, false);
});

test("a product entry takes no fields and needs the product's own prices", () => {
  assert.deepEqual(steamProvider.validateProduct({}, { USD: 499 }), []);
  assert.equal(steamProvider.validateProduct({ itemId: 1 }, { USD: 499 })[0].field, "itemId");
  assert.ok(steamProvider.validateProduct({}, undefined).length > 0);
  assert.ok(steamProvider.validateProduct("steam", { USD: 499 }).length > 0);
});

test("the provider is a checkout provider offered on Steam and desktop with the three settings", () => {
  assert.equal(steamProvider.id, "steam");
  assert.equal(steamProvider.flow, "checkout");
  assert.deepEqual([...steamProvider.platforms], ["steam", "desktop"]);
  const fields = Object.fromEntries(steamProvider.settings.map((f) => [f.name, f]));
  assert.deepEqual(Object.keys(fields).sort(), ["appId", "publisherKey", "sandbox"]);
  assert.equal(fields.publisherKey.secret, true);
  assert.equal(fields.appId.secret, false);
  assert.equal(steamProvider.webhook, undefined, "Steam sends no notifications");
});

function refusedSync(fn: () => unknown, status: number, code: string) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PaymentError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected a refusal ${status} ${code}`);
}

test("Steam is asked in hundredths of every currency, whatever its own smallest unit, and what was paid reads back in ours", async () => {
  // Our prices are in the currency's own smallest unit: 1000 is 1000 yen, 1500 is 1.500 dinars.
  for (const [currency, price, sent, paid] of [["JPY", 1000, "100000", 1100], ["KRW", 15000, "1500000", 16500], ["KWD", 1500, "150", 1650], ["EUR", 459, "459", 505]] as const) {
    const steam = fakeSteam({ currency });
    const sold = { ...product, prices: { [currency]: price } };
    const started = await steamProvider.checkout!(context(steam.http), { ...order(), product: sold });
    const init = steam.requests.find((r) => r.url.includes("/InitTxn/"))!;
    assert.equal(new URLSearchParams(String(init.body)).get("amount[0]"), sent, currency);
    steam.approve(started.storeRef!);
    const payment = await steamProvider.finish!(context(steam.http), { ...finishOrder(started.storeRef!), product: sold }, {});
    assert.ok(typeof payment === "object");
    assert.deepEqual(payment.paid, { amount: paid, currency });
  }
});

test("a price Steam cannot charge exactly is refused before an order is started", async () => {
  const steam = fakeSteam({ currency: "KWD" });
  await refused(steamProvider.checkout!(context(steam.http), { ...order(), product: { ...product, prices: { KWD: 1505 } } }), 409, "currency_unavailable");
  assert.ok(!steam.requests.some((r) => r.url.includes("/InitTxn/")));
});
