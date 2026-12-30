// Steam: a checkout provider over Steam's microtransaction Web API (ISteamMicroTxn, or ISteamMicroTxnSandbox when the
// studio's `sandbox` setting says so), on the partner host with the studio's publisher Web API key.
//
// The flow, as Valve's implementation guide describes it for in-game purchases
// (partner.steamgames.com/doc/features/microtransactions/implementation):
//   1. `checkout`: `GetUserInfo` gives the player's Steam currency (and whether they may buy at all); the product must
//      have a price in it. `InitTxn` starts the order with that price; the Steam client of the player shows the
//      overlay by itself.
//   2. The game gets `MicroTxnAuthorizationResponse_t` and calls `finish`. What the client says there is only a hint
//      for "failed": the payment is read from Steam (`QueryTxn`), and an order Steam says the player approved is
//      captured (`FinalizeTxn`) and read again.
//
// Steam sends no notifications, so there is no webhook. Refunds and chargebacks reach a studio only through
// `GetReport` polling, which is out of scope here: a refund on Steam takes nothing back in the game.
//
// The key goes in the `x-webapi-key` header on a GET and in the form body on a POST (Valve accepts both,
// partner.steamgames.com/doc/webapi_overview/auth), never in a URL, and never in a message.

import { createHash } from "node:crypto";
import { fromStoreAmount, toStoreAmount } from "./currency.ts";
import {
  namedField,
  PaymentError,
  type CheckoutOrder,
  type PaymentHttpRequest,
  type PaymentHttpResponse,
  type PaymentProduct,
  type PaymentProvider,
  type ProductPrices,
  type ProviderContext,
  type ProviderProblem,
  type VerifiedPayment,
} from "./types.ts";

/** Steam counts hundredths of every currency, the yen and the won too (partner.steamgames.com, "Supported Currencies"). */
const STEAM_DECIMALS = 2;
const STEAM_HOST = "https://partner.steam-api.com";

/**
 * The identity string a ticket is made for: the game passes it to `SteamUser.GetAuthTicketForWebApi`, we pass it to
 * `AuthenticateUserTicket`. The same one the PurrNet website's Steam sign-in uses
 * (`AuthService.SteamTicketIdentity` in PurrServices), so the
 * ticket the game already gets for signing in works here too.
 */
export const STEAM_TICKET_IDENTITY = "purrnet";

/** A ticket is a few hundred bytes; the website's sign-in takes the same bound. */
const MAX_TICKET_HEX = 4096;
const TICKET_RE = /^(?:[0-9a-fA-F]{2})+$/;
const STEAM_ID_RE = /^\d{17}$/;
const PLAYER_STEAM_ID_RE = /^steam:(\d{17})$/;
const APP_ID_RE = /^[1-9]\d{0,9}$/;
const MAX_APP_ID = 2 ** 32 - 1;
/** A Steamworks publisher Web API key is 32 hex characters; the website's sign-in accepts that shape only. */
const PUBLISHER_KEY_RE = /^[0-9A-Fa-f]{32}$/;
const UINT64_RE = /^\d{1,20}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
/** InitTxn's `language` names the language of the item description; ours is the catalog's title. */
const DESCRIPTION_LANGUAGE = "en";
/** InitTxn's `description[0]` is at most 128 characters. */
const MAX_DESCRIPTION = 128;
/** InitTxn's `ipaddress` for a web session: "xxx.xxx.xxx.xxx", IPv4 only. */
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
/** The only page a web session's `steamurl` may send a player to: Steam's own, over https. */
const STEAM_APPROVAL_HOSTS = new Set(["store.steampowered.com", "checkout.steampowered.com"]);
/** The window `testSettings` reads a report for: small, so the answer is small. */
const TEST_REPORT_WINDOW_MS = 60_000;

/** QueryTxn statuses (Appendix A) of an order Steam took back or never took: never a payment. */
const UNPAID_STATUSES = new Set([
  "Failed",
  "Refunded",
  "PartialRefund",
  "Chargedback",
  "RefundedSuspectedFraud",
  "RefundedFriendlyFraud",
]);

interface SteamSettings {
  appId: string;
  key: string;
  sandbox: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unavailable(message: string): PaymentError {
  return new PaymentError(502, "store_unavailable", message);
}

/** The studio's settings, checked again on every call: a malformed one never reaches Steam. */
function settingsOf(ctx: ProviderContext): SteamSettings {
  const { appId, publisherKey, sandbox } = ctx.settings;
  if (typeof appId !== "string" || !APP_ID_RE.test(appId) || Number(appId) > MAX_APP_ID) {
    throw unavailable("Steam payments are not set up for this game (app id)");
  }
  if (typeof publisherKey !== "string" || !PUBLISHER_KEY_RE.test(publisherKey)) {
    throw unavailable("Steam payments are not set up for this game (publisher key)");
  }
  if (sandbox !== undefined && sandbox !== "" && sandbox !== "true" && sandbox !== "false") {
    throw unavailable("Steam payments are not set up for this game (sandbox)");
  }
  // Left out, the scope decides: the sandbox everywhere but production.
  const useSandbox = sandbox === "true" || ((sandbox === undefined || sandbox === "") && !ctx.production);
  return { appId, key: publisherKey, sandbox: useSandbox };
}

function microTxn(s: SteamSettings): string {
  return s.sandbox ? "ISteamMicroTxnSandbox" : "ISteamMicroTxn";
}

/**
 * The order id Steam gets for one of ours: Steam wants a unique 64-bit integer, ours is `ord_` and random bytes. The
 * first 63 bits of a SHA-256 of our id (63, so no system along the way reads it as negative), never 0. The same order
 * always gives the same id, so `finish` can check the order it is given is the one Steam knows.
 */
export function steamOrderId(orderId: string): string {
  const digest = createHash("sha256").update(`purrnet-steam-order:${orderId}`).digest();
  const id = digest.readBigUInt64BE(0) & 0x7fffffffffffffffn;
  return (id === 0n ? 1n : id).toString();
}

/** InitTxn's `itemid[0]` is a uint32: the product's id hashed into 1 .. 2^32 - 1, the same every time. */
function steamItemId(productId: string): string {
  const digest = createHash("sha256").update(`purrnet-steam-item:${productId}`).digest();
  return String((digest.readUInt32BE(0) % MAX_APP_ID) + 1);
}

// ---------------------------------------------------------------------------
// Talking to Steam
// ---------------------------------------------------------------------------

async function send(ctx: ProviderContext, request: PaymentHttpRequest): Promise<PaymentHttpResponse> {
  try {
    return await ctx.http(request);
  } catch {
    // The error may name the URL or the transport's details; none of it goes further.
    throw unavailable("Steam could not be reached");
  }
}

/** InitTxn's `steamurl` when it is Steam's own https page, else null: a player is never sent anywhere else. */
function steamApprovalUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && STEAM_APPROVAL_HOSTS.has(url.hostname) && url.username === "" && url.password === "" ? url.href : null;
}

function get(ctx: ProviderContext, s: SteamSettings, path: string, params: Record<string, string>) {
  const url = `${STEAM_HOST}${path}?${new URLSearchParams(params).toString()}`;
  return send(ctx, { method: "GET", url, headers: { "x-webapi-key": s.key } });
}

function post(ctx: ProviderContext, s: SteamSettings, path: string, params: Record<string, string>) {
  const body = new URLSearchParams({ key: s.key, ...params }).toString();
  return send(ctx, {
    method: "POST",
    url: `${STEAM_HOST}${path}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

/**
 * Steam's answer as JSON, its `response` object. Integers are kept as their digits: Steam's order and transaction
 * ids are 64-bit and lose digits as JavaScript numbers. Anything else (another status, not JSON) is a 502 that says
 * nothing of what Steam sent.
 */
function readResponse(response: PaymentHttpResponse): Record<string, unknown> {
  if (response.status !== 200) throw unavailable("Steam did not accept the request");
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.body.toString("utf8"), (_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && typeof context?.source === "string" && /^-?\d+$/.test(context.source)
        ? context.source
        : value
    );
  } catch {
    throw unavailable("Steam answered something unexpected");
  }
  if (!isObject(parsed) || !isObject(parsed.response)) throw unavailable("Steam answered something unexpected");
  return parsed.response;
}

type MicroTxnAnswer = { ok: true; params: Record<string, unknown> } | { ok: false; errorcode: number | null };

/** An ISteamMicroTxn answer: `{ result: "OK", params }` or `{ result: "Failure", error: { errorcode, errordesc } }`. */
function readMicroTxn(response: PaymentHttpResponse): MicroTxnAnswer {
  const body = readResponse(response);
  if (body.result === "OK" && isObject(body.params)) return { ok: true, params: body.params };
  if (body.result === "Failure") {
    const code = isObject(body.error) ? Number(body.error.errorcode) : NaN;
    return { ok: false, errorcode: Number.isSafeInteger(code) ? code : null };
  }
  throw unavailable("Steam answered something unexpected");
}

function uint64(value: unknown): string | null {
  const text = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== "string" || !UINT64_RE.test(text)) return null;
  const n = BigInt(text);
  return n < 2n ** 64n ? n.toString() : null;
}

function nonNegativeInt(value: unknown): number | null {
  const n = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------
// The steps
// ---------------------------------------------------------------------------

/** The buyer's Steam id: the player's own when they signed in with Steam, otherwise the ticket's, asked of Steam. */
async function steamIdOf(ctx: ProviderContext, s: SteamSettings, order: CheckoutOrder): Promise<string> {
  const own = PLAYER_STEAM_ID_RE.exec(order.playerId);
  if (own) return own[1];
  const ticket = order.input.steamTicket;
  if (ticket === undefined) {
    throw new PaymentError(400, "steam_id_required", "Buying on Steam needs a Steam sign-in or a steamTicket");
  }
  if (!isTicket(ticket)) throw new PaymentError(400, "steam_ticket_invalid", "steamTicket is not a hex Steam ticket");
  // The ticket is checked for this studio's app id: Steam refuses a ticket made for another app.
  const response = await get(ctx, s, "/ISteamUserAuth/AuthenticateUserTicket/v1/", {
    appid: s.appId,
    ticket,
    identity: STEAM_TICKET_IDENTITY,
  });
  const body = readResponse(response);
  const params = body.params;
  if (isObject(params) && params.result === "OK") {
    const steamId = uint64(params.steamid);
    if (steamId && STEAM_ID_RE.test(steamId)) return steamId;
    throw unavailable("Steam answered something unexpected");
  }
  if (isObject(body.error)) {
    throw new PaymentError(400, "steam_ticket_invalid", "Steam did not accept the steamTicket for this game");
  }
  throw unavailable("Steam answered something unexpected");
}

function isTicket(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_TICKET_HEX && TICKET_RE.test(value);
}

async function queryTxn(ctx: ProviderContext, s: SteamSettings, orderId: string): Promise<Record<string, unknown>> {
  const answer = readMicroTxn(await get(ctx, s, `/${microTxn(s)}/QueryTxn/v3/`, { appid: s.appId, orderid: orderId }));
  if (!answer.ok) throw unavailable("Steam could not find the order");
  if (uint64(answer.params.orderid) !== orderId) throw unavailable("Steam answered about another order");
  return answer.params;
}

/** A Succeeded order as a payment: Steam's transaction id, what it says was paid (amount plus VAT). */
function paymentOf(params: Record<string, unknown>, product: PaymentProduct, orderId: string, s: SteamSettings): VerifiedPayment {
  const transactionId = uint64(params.transid);
  if (!transactionId || transactionId === "0") throw unavailable("Steam answered something unexpected");
  const items = Array.isArray(params.items) ? params.items.filter(isObject) : [];
  // The order holds exactly the one item InitTxn put in it, once; an order that holds anything else (no item, more
  // items, more of it, another item) is not this purchase, and is never granted. The amount is not compared: the
  // product's price may have changed since the checkout, and what the player paid then is what they bought.
  const itemId = steamItemId(product.id);
  if (items.length !== 1 || uint64(items[0].itemid) !== itemId || Number(items[0].qty) !== 1 || (params.items as unknown[]).length !== 1) {
    throw unavailable("Steam answered about another item");
  }
  let amount = 0;
  for (const item of items) {
    const paid = nonNegativeInt(item.amount);
    const vat = nonNegativeInt(item.vat ?? 0);
    if (paid === null || vat === null) {
      amount = -1;
      break;
    }
    amount += paid + vat;
  }
  const currency = typeof params.currency === "string" && CURRENCY_RE.test(params.currency) ? params.currency : null;
  const payment: VerifiedPayment = { transactionId, orderId, sandbox: s.sandbox, quantity: 1 };
  if (items.length > 0 && amount >= 0 && currency) payment.paid = { amount: fromStoreAmount(amount, currency, STEAM_DECIMALS), currency };
  return payment;
}

/** How Steam says an order stands: paid, still open (Init, or Approved: FinalizeTxn did not take), or never to be paid. */
function standingOf(params: Record<string, unknown>, product: PaymentProduct, orderId: string, s: SteamSettings): VerifiedPayment | "pending" | "failed" {
  if (params.status === "Succeeded") return paymentOf(params, product, orderId, s);
  if (params.status === "Init" || params.status === "Approved") return "pending";
  // An order of ours that Steam failed or already took back is never granted.
  if (typeof params.status === "string" && UNPAID_STATUSES.has(params.status)) return "failed";
  throw unavailable("Steam answered something unexpected");
}

// ---------------------------------------------------------------------------

export const steamProvider: PaymentProvider = {
  id: "steam",
  title: "Steam",
  flow: "checkout",
  platforms: ["steam", "desktop"],
  settings: [
    {
      name: "appId",
      title: "App ID",
      description: "The game's Steam App ID (Steamworks, App Admin).",
      secret: false,
      required: true,
      pattern: "[1-9][0-9]{0,9}",
      maxLength: 10,
      example: "480",
    },
    {
      name: "publisherKey",
      title: "Publisher Web API key",
      description:
        "A Steamworks publisher Web API key (Users & Permissions, Manage Groups) of a group that has the game and Microtransaction permissions. Never shipped in the game.",
      secret: true,
      required: true,
      pattern: "[0-9A-Fa-f]{32}",
      maxLength: 32,
    },
    {
      name: "sandbox",
      title: "Sandbox",
      description:
        "true: purchases go through ISteamMicroTxnSandbox (no money moves; never granted in production). false: live purchases. Left out: the sandbox everywhere but the production scope.",
      secret: false,
      required: false,
      pattern: "true|false",
      maxLength: 5,
      example: "true",
    },
  ],
  productSchema: {
    type: "object",
    title: "Steam",
    description:
      "Offered on Steam at the product's own prices (prices is required), in the player's Steam currency: a player whose Steam currency the product has no price in cannot buy it there. Nothing is set up on Steam. Takes no fields: {}.",
    additionalProperties: false,
    properties: {},
  },
  validateProduct(entry: unknown, prices: ProductPrices | undefined): ProviderProblem[] {
    if (!isObject(entry)) return [{ field: "", message: "Must be an object: {} offers the product on Steam." }];
    const problems: ProviderProblem[] = [];
    for (const field of Object.keys(entry)) problems.push({ field, message: "Unknown field: Steam takes none ({})." });
    if (!prices || Object.keys(prices).length === 0) {
      problems.push({ field: "", message: "Steam sells at the product's own prices: give the product prices." });
    }
    return problems;
  },
  checkoutInput(input) {
    for (const field of Object.keys(input)) {
      if (field !== "steamTicket" && field !== "approveIn") {
        throw new PaymentError(400, "unknown_field", `Steam's checkout does not take ${namedField(field)}`);
      }
    }
    const accepted: Record<string, unknown> = {};
    if (input.approveIn !== undefined && input.approveIn !== "overlay" && input.approveIn !== "web") {
      throw new PaymentError(400, "steam_approve_in_invalid", 'approveIn is "overlay" (the default: the running Steam client) or "web" (Steam\'s page in a browser)');
    }
    if (input.approveIn === "web") accepted.approveIn = "web";
    if (input.steamTicket !== undefined) {
      if (!isTicket(input.steamTicket)) {
        throw new PaymentError(400, "steam_ticket_invalid", `steamTicket must be hex, at most ${MAX_TICKET_HEX} characters`);
      }
      accepted.steamTicket = input.steamTicket;
    }
    return accepted;
  },
  async checkout(ctx, order) {
    const s = settingsOf(ctx);
    // A web session: the player approves on Steam's page in a browser instead of the running client's overlay (no
    // overlay in the Editor or a build Steam did not start). Steam wants the buyer's own IPv4 address for it, which
    // only a player's request carries; checked before anything is asked of Steam.
    const web = order.input.approveIn === "web";
    if (web && (order.buyerAddress === undefined || !IPV4_RE.test(order.buyerAddress))) {
      throw new PaymentError(400, "steam_web_address", "Approving on Steam's web page needs the player's own IPv4 address: buy from the player's device over IPv4, or approve in the overlay");
    }
    const session: Record<string, string> = web ? { usersession: "web", ipaddress: order.buyerAddress! } : {};
    const steamId = await steamIdOf(ctx, s, order);

    const user = readMicroTxn(
      await get(ctx, s, `/${microTxn(s)}/GetUserInfo/v2/`, { appid: s.appId, steamid: steamId, ...(web ? { ipaddress: session.ipaddress } : {}) })
    );
    if (!user.ok) throw unavailable("Steam could not read the player's account");
    if (typeof user.params.status === "string" && user.params.status.startsWith("Locked")) {
      throw new PaymentError(409, "steam_purchase_locked", "This Steam account cannot make purchases");
    }
    const currency = user.params.currency;
    if (typeof currency !== "string" || !CURRENCY_RE.test(currency)) throw unavailable("Steam answered something unexpected");
    const price = order.product.prices?.[currency];
    if (typeof price !== "number" || !Number.isSafeInteger(price) || price <= 0) {
      throw new PaymentError(409, "currency_unavailable", `The product has no price in ${currency}, the player's Steam currency`);
    }

    const amount = toStoreAmount(price, currency, STEAM_DECIMALS);
    if (amount === null) throw new PaymentError(409, "currency_unavailable", `Steam cannot charge the product's price in ${currency} exactly: it takes hundredths`);

    const orderId = steamOrderId(order.id);
    const started = readMicroTxn(
      await post(ctx, s, `/${microTxn(s)}/InitTxn/v3/`, {
        orderid: orderId,
        steamid: steamId,
        appid: s.appId,
        itemcount: "1",
        language: DESCRIPTION_LANGUAGE,
        currency,
        "itemid[0]": steamItemId(order.product.id),
        "qty[0]": "1",
        "amount[0]": String(amount),
        "description[0]": order.product.title.slice(0, MAX_DESCRIPTION),
        ...session,
      })
    );
    if (!started.ok) throw unavailable("Steam did not start the order");
    if (uint64(started.params.orderid) !== orderId) throw unavailable("Steam answered about another order");
    if (!web) return { next: { type: "steam_overlay" }, storeRef: orderId };
    const url = steamApprovalUrl(started.params.steamurl);
    if (!url) throw unavailable("Steam gave no approval page of its own for the web session");
    return { next: { type: "open_url", url }, storeRef: orderId };
  },
  async finish(ctx, order, input) {
    for (const field of Object.keys(input)) {
      if (field !== "authorized") throw new PaymentError(400, "unknown_field", `Steam's finish does not take ${namedField(field)}`);
    }
    if (input.authorized !== undefined && typeof input.authorized !== "boolean") {
      throw new PaymentError(400, "invalid_finish", "authorized is MicroTxnAuthorizationResponse_t's m_bAuthorized: true or false");
    }
    const orderId = steamOrderId(order.id);
    if (order.storeRef !== orderId) throw new PaymentError(409, "steam_order_unknown", "The order was not started on Steam");
    const s = settingsOf(ctx);

    let params = await queryTxn(ctx, s, orderId);
    if (params.status === "Approved") {
      // Captures the payment. Two finishes at once both see Approved; the second gets "already committed", and
      // both read the result again, so finishing twice answers the same payment. Whatever FinalizeTxn answers
      // (OK, error 6 "already committed", or a refusal such as 101 "time limit exceeded"), only QueryTxn decides.
      readMicroTxn(await post(ctx, s, `/${microTxn(s)}/FinalizeTxn/v2/`, { orderid: orderId, appid: s.appId }));
      params = await queryTxn(ctx, s, orderId);
    }
    // Not answered yet. The client's "not authorized" (the player closed the overlay) ends it; its "authorized"
    // changes nothing, since Steam says it is not approved.
    if (params.status === "Init" && input.authorized === false) return "failed";
    return standingOf(params, order.product, order.id, s);
  },
  // QueryTxn alone: it never captures, so an order Steam did not charge stays uncharged.
  async settle(ctx, order) {
    const s = settingsOf(ctx);
    const orderId = steamOrderId(order.id);
    if (order.storeRef !== orderId) return "failed";
    return standingOf(await queryTxn(ctx, s, orderId), order.product, order.id, s);
  },
  async testSettings(ctx) {
    let s: SteamSettings;
    try {
      s = settingsOf(ctx);
    } catch {
      return { ok: false, message: "Fill in the App ID (digits) and the publisher Web API key (32 hex characters)." };
    }
    // A report of the last minute: a read that needs the key's Microtransaction permission for this app and
    // changes nothing on Steam.
    const time = new Date(ctx.now().getTime() - TEST_REPORT_WINDOW_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
    const where = `app ${s.appId}, ${s.sandbox ? "sandbox" : "live"}`;
    let response: PaymentHttpResponse;
    try {
      response = await ctx.http({
        method: "GET",
        url: `${STEAM_HOST}/${microTxn(s)}/GetReport/v5/?${new URLSearchParams({ appid: s.appId, type: "GAMESALES", time, maxresults: "1" })}`,
        headers: { "x-webapi-key": s.key },
      });
    } catch {
      return { ok: false, message: "Steam could not be reached; try again." };
    }
    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        message: `Steam refused the publisher key (${where}): it must be a publisher Web API key of a group with this app and Microtransaction permissions.`,
      };
    }
    let answer: MicroTxnAnswer;
    try {
      answer = readMicroTxn(response);
    } catch {
      return { ok: false, message: `Steam answered HTTP ${response.status}, not a report (${where}); try again.` };
    }
    if (answer.ok) return { ok: true, message: `Steam accepted the publisher key for ${where}.` };
    const code = answer.errorcode === null ? "" : ` (error ${answer.errorcode})`;
    return { ok: false, message: `Steam refused to read a report for ${where}${code}: check the App ID and the key's permissions.` };
  },
};
