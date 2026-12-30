import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqliteConfigLog,
  createSqliteEntityStore,
  createSqliteFriendStore,
  createSqliteInventoryStore,
  createSqlitePaymentSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
  createSqliteStatsStore,
} from "../src/local/stores.ts";
import { PAYMENT_PROVIDERS } from "../src/payments/registry.ts";
import { testProvider } from "../src/payments/test.ts";
import {
  checkBuyer,
  PaymentError,
  REQUIRE_BUYER_TOKEN_SETTING,
  type CheckoutAsked,
  type PaymentProvider,
  type VerifiedPayment,
  type WebhookEvent,
} from "../src/payments/types.ts";
import type { AnalyticsSink, InventoryStore, ObjectStorage, OpsNotice, OpsNotices, PaymentSales, PaymentSettingsStore } from "../src/ports.ts";

// The payment routes: orders, the test store, a receipt store and a
// store's notifications, with fakes standing in for the real stores. Each real provider has its own test file.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const OTHER_ADMIN = "ak_other";
const SUPPORT = "support_board";
const SUPPORT_OF_PLAYER = "support_player";
const KEY = Buffer.alloc(32, 9);
const API_KEY = "SECRET-VALUE-0123456789";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

/** A notification signed as the fake stores sign them: HMAC-SHA256 of the body with the studio's secret. */
const sign = (body: string, secret = API_KEY) => createHmac("sha256", secret).update(body).digest("hex");
function readEvents(body: Buffer, headers: Headers, secret: string | undefined): WebhookEvent[] | null {
  if (!secret || headers.get("x-signature") !== sign(body.toString(), secret)) return null;
  return (JSON.parse(body.toString()) as { events: WebhookEvent[] }).events;
}
let failNextWebhook = false;
/** What the fake web store answers its own notifications with (Xsolla: 204, no body); left out, the default. */
let webReply: { status: number; body?: unknown } | undefined;
/** The transactions the fake receipt store was told were delivered (`fulfill`), and whether the next one fails. */
const fulfilled: string[] = [];
let failNextFulfill = false;
let stallNextFulfill = false;

/**
 * A receipt store: a receipt is `{ app, tx, product, sandbox?, quantity?, buyer? }`, ours only when `app` is the
 * studio's; `buyer` is the buyer token the game set at purchase, checked as Apple and Google check theirs.
 */
const receiptStore: PaymentProvider = {
  id: "fake-receipt",
  title: "Fake receipt store",
  flow: "receipt",
  platforms: ["ios", "android"],
  buyerToken: "uuid",
  settings: [
    { name: "appId", title: "App id", description: "The app's id.", secret: false, required: true, pattern: "[a-z.]+" },
    { name: "apiKey", title: "API key", description: "The store's key.", secret: true, required: true },
    REQUIRE_BUYER_TOKEN_SETTING,
  ],
  productSchema: { type: "object", additionalProperties: false, required: ["productId"], properties: { productId: { type: "string" } } },
  validateProduct: (entry) => (typeof (entry as { productId?: unknown })?.productId === "string" ? [] : [{ field: "productId", message: "required" }]),
  storeProductId: (entry) => String(entry.productId),
  async redeem(ctx, receipt) {
    const r = receipt as { app?: string; tx?: string; product?: string; sandbox?: boolean; quantity?: number; buyer?: string };
    if (r.app !== ctx.settings.appId) throw new PaymentError(400, "receipt_not_ours", "This receipt is for another app");
    checkBuyer(ctx, r.buyer, "uuid");
    return { transactionId: String(r.tx), storeProductId: r.product, sandbox: r.sandbox === true, quantity: r.quantity ?? 1, paid: { amount: 499, currency: "USD" } };
  },
  async fulfill(_ctx, payment) {
    // The instance stops while the store is being told: the call never returns.
    if (stallNextFulfill) {
      stallNextFulfill = false;
      return new Promise<void>(() => {});
    }
    if (failNextFulfill) {
      failNextFulfill = false;
      throw new Error(`store down ${API_KEY}`);
    }
    fulfilled.push(payment.transactionId);
  },
  async webhook(ctx, body, headers) {
    if (failNextWebhook) {
      failNextWebhook = false;
      throw new PaymentError(502, "store_unavailable", "The store could not be asked about the refund");
    }
    const events = readEvents(body, headers, ctx.settings.apiKey);
    return events ? { ok: true, events, reply: { status: 200, body: { ok: true } } } : { ok: false, status: 401, reason: "bad signature" };
  },
  async testSettings(ctx) {
    return ctx.settings.apiKey === API_KEY ? { ok: true, message: "The key works." } : { ok: false, message: "The store refused the key." };
  },
};

/** What the fake web store answers when told a checkout is over (`abandon`), and the checkouts it was told of. */
let webAbandon: "ended" | "open" | "down" = "ended";
const abandoned: string[] = [];

/** What the fake web store says it asked for at the next checkouts (`CheckoutStarted.asked`); left out, nothing. */
let webAsked: CheckoutAsked | undefined;
/** What the fake web store's next checkouts fail with; left out, they start. */
let webRefusal: PaymentError | undefined;

/** The buyer's address each fake-web checkout was given, in order. */
const webBuyerAddresses: (string | undefined)[] = [];

/** A web checkout store: the player pays on its page, and its notification says so. */
const webStore: PaymentProvider = {
  id: "fake-web",
  title: "Fake web store",
  flow: "checkout",
  platforms: ["web", "desktop"],
  settings: [{ name: "secret", title: "Secret", description: "Signs notifications.", secret: true, required: true }],
  productSchema: { type: "object", additionalProperties: false, properties: {} },
  validateProduct: (_entry, prices) => (prices ? [] : [{ field: "", message: "needs prices" }]),
  async checkout(_ctx, order) {
    webBuyerAddresses.push(order.buyerAddress);
    if (webRefusal) throw webRefusal;
    return { next: { type: "open_url", url: `https://pay.store.test/${order.id}` }, storeRef: `sess_${order.id}`, abandonRef: `page-token-${order.id}`, ...(webAsked ? { asked: webAsked } : {}) };
  },
  async abandon(_ctx, ref) {
    abandoned.push(ref);
    if (webAbandon === "down") throw new Error(`store down ${ref}`);
    return webAbandon;
  },
  async webhook(ctx, body, headers) {
    const events = readEvents(body, headers, ctx.settings.secret);
    return events ? { ok: true, events, ...(webReply ? { reply: webReply } : {}) } : { ok: false, status: 400, reason: "bad signature" };
  },
};

const CATALOG = {
  version: 1,
  items: [
    { name: "gems", kind: "currency" },
    { name: "sword", maxStack: 5 },
  ],
  products: [
    { id: "gems_500", title: "500 gems", grants: { gems: 500 }, prices: { USD: 499 }, stores: { test: {}, "fake-receipt": { productId: "com.x.gems" }, "fake-web": {} } },
    { id: "starter", title: "Starter", grants: { gems: 100, sword: 1 }, limit: 1, prices: { USD: 199 }, stores: { test: {}, "fake-receipt": { productId: "com.x.starter" }, "fake-web": {} } },
  ],
};

function setup(
  options: {
    key?: Buffer | null;
    limits?: Partial<typeof DEFAULT_LIMITS>;
    settings?: PaymentSettingsStore;
    wrapInventory?: (s: InventoryStore) => InventoryStore;
    analytics?: AnalyticsSink;
    now?: () => Date;
    /** While true, every answer of the identity service says the project's backend service lapsed (read-only). */
    lapsed?: { now: boolean };
    /** The website's support grants resolve too (`SUPPORT`, `SUPPORT_OF_PLAYER`). */
    support?: boolean;
    /** Another instance of the same deployment: the database the first one used. */
    db?: ReturnType<typeof openDatabase>;
    /** The operator's switches (`PaymentDeps.sales`). */
    sales?: PaymentSales;
    providers?: PaymentProvider[];
    opsNotices?: OpsNotices;
  } = {}
) {
  const db = options.db ?? openDatabase(":memory:");
  const settings = options.settings ?? createSqlitePaymentSettingsStore(db);
  const identity = createLocalIdentity({
    db,
    projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], [OTHER_ADMIN, "p2"], ["pk_pub_other", "p2"]]),
  });
  const lapsed = options.lapsed;
  const app = createApp({
    ...(options.now ? { now: options.now } : {}),
    ...(options.analytics ? { analytics: options.analytics } : {}),
    identity: options.support
      ? {
          ...identity,
          // The website's support grants: one bound to no player, one bound to some player.
          resolve: async (request, ...rest) => {
            const support = request.apiKey === SUPPORT || request.apiKey === SUPPORT_OF_PLAYER;
            const resolved = await identity.resolve(support ? { ...request, apiKey: SECRET } : request, ...rest);
            if (!support || "status" in resolved) return resolved;
            return { ...resolved, keyType: "support" as const, grantPlayer: request.apiKey === SUPPORT ? null : "someone" };
          },
        }
      : lapsed
      ? {
          ...identity,
          resolve: async (...args) => {
            const resolved = await identity.resolve(...args);
            return lapsed.now && !("status" in resolved) ? { ...resolved, backendLapsed: true as const } : resolved;
          },
        }
      : identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    stats: createSqliteStatsStore(db),
    configLog: createSqliteConfigLog(db),
    entities: createSqliteEntityStore(db),
    friends: createSqliteFriendStore(db),
    inventory: (options.wrapInventory ?? ((s) => s))(createSqliteInventoryStore(db)),
    privacy: createSqlitePrivacyLog(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    payments: {
      key: options.key === undefined ? KEY : options.key,
      http: async () => {
        throw new Error("no network in tests");
      },
      settings,
      providers: options.providers ?? [testProvider, receiptStore, webStore],
      publicUrl: "https://backend.test",
      ...(options.sales ? { sales: options.sales } : {}),
    },
    ...(options.opsNotices ? { opsNotices: options.opsNotices } : {}),
  });
  return { app, settings, db };
}

type Options = { key?: string | null; session?: string; scope?: string; body?: unknown; raw?: string; headers?: Record<string, string> };

async function call(app: App, method: string, path: string, options: Options = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? PUBLIC}`;
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const body = options.raw ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined);
  const response = await app.fetch(new Request(`http://backend.test${path}`, { method, headers, body }), { address: "203.0.113.8" });
  const text = await response.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // An HTML page.
  }
  return { status: response.status, body: parsed, text, headers: response.headers };
}

async function signIn(app: App, deviceId: string, scope = "editor") {
  const res = await call(app, "POST", "/api/lobby/auth", { scope, body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const playerId = res.body.playerId as string;
  return { session: res.body.sessionToken as string, playerId, scope, server: `/api/server/players/${encodeURIComponent(playerId)}` };
}
type Player = Awaited<ReturnType<typeof signIn>>;

/** The catalog and every provider switched on, in a scope. */
async function configure(app: App, scope = "editor") {
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, scope, body: CATALOG })).status, 200);
  for (const [provider, settings] of [["test", {}], ["fake-receipt", { appId: "com.x", apiKey: API_KEY }], ["fake-web", { secret: API_KEY }]] as const) {
    const res = await call(app, "PUT", `/api/admin/payments/${provider}`, { key: ADMIN, scope, body: { enabled: true, settings } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
  }
}
const gemsOf = async (app: App, player: Player) =>
  (await call(app, "GET", `${player.server}/inventory`, { key: SECRET, scope: player.scope })).body.items.find((s: any) => s.item === "gems")?.count ?? 0;
const redeem = (app: App, player: Player, receipt: Record<string, unknown>) =>
  call(app, "POST", "/api/player/purchases/redeem", { session: player.session, scope: player.scope, body: { provider: "fake-receipt", receipt: { app: "com.x", product: "com.x.gems", ...receipt } } });
const webhookIdOf = async (app: App, provider: string, scope = "editor") => {
  const res = await call(app, "GET", `/api/admin/payments/${provider}`, { key: ADMIN, scope });
  return String(res.body.webhookUrl).split("/").pop() as string;
};
const notify = (app: App, webhookId: string, events: WebhookEvent[], secret = API_KEY) => {
  const raw = JSON.stringify({ events });
  return call(app, "POST", `/api/webhooks/payments/${webhookId}`, { key: null, raw, headers: { "x-signature": sign(raw, secret) } });
};

test("a paid order reaches analytics with what the store said was paid, its currency, quantity and whether it was a sandbox", async () => {
  const sent: { event_name: string; properties: Record<string, unknown> }[] = [];
  const { app } = setup({ analytics: { send: (_p, _pl, events) => void sent.push(...events), forget: () => {} } });
  await configure(app);
  assert.equal((await call(app, "PUT", "/api/admin/events/analytics", { key: ADMIN, scope: "editor", body: { version: 1, track: [{ event: "payment.paid", when: [{ field: "sandbox", op: "eq", value: false }] }] } })).status, 200);
  const alice = await signIn(app, "alice");
  assert.equal((await redeem(app, alice, { tx: "t-1" })).status, 200);
  assert.equal((await redeem(app, alice, { tx: "t-2", sandbox: true })).status, 200);
  assert.equal(sent.length, 1, "the sandbox payment is left out by the condition");
  const { event_name, properties } = sent[0];
  assert.equal(event_name, "payment.paid");
  assert.deepEqual(
    [properties.product, properties.provider, properties.amount, properties.currency, properties.quantity, properties.sandbox],
    ["gems_500", "fake-receipt", 499, "USD", 1, false]
  );
});

test("the items and payments admin reads and deletes refuse a body or a parameter they do not take, and change nothing", async () => {
  const { app } = setup();
  await configure(app, "production");
  for (const [method, path] of [
    ["GET", "/api/admin/items"],
    ["DELETE", "/api/admin/items"],
    ["GET", "/api/admin/payments"],
    ["GET", "/api/admin/payments/fake-web"],
    ["DELETE", "/api/admin/payments/fake-web"],
  ] as const) {
    const withParameter = await call(app, method, `${path}?keep=all`, { key: ADMIN });
    assert.deepEqual([withParameter.status, withParameter.body.code], [400, "unknown_parameter"], `${method} ${path}?keep`);
    if (method === "DELETE") {
      const withBody = await call(app, method, path, { key: ADMIN, body: { keep: ["gems"] } });
      assert.deepEqual([withBody.status, withBody.body.code], [400, "unknown_field"], `${method} ${path} with a body`);
    }
  }
  // Nothing was removed by the refused deletes.
  assert.equal((await call(app, "GET", "/api/admin/items", { key: ADMIN })).body.isDefault, false);
  assert.equal((await call(app, "GET", "/api/admin/payments/fake-web", { key: ADMIN })).body.enabled, true);
});

test("without the payments key every payment route answers 503 payments_unavailable, and nothing else changes", async () => {
  const { app } = setup({ key: null });
  const alice = await signIn(app, "alice");
  for (const [method, path, key] of [
    ["GET", "/api/payments/options?platform=web", PUBLIC],
    ["GET", "/api/player/purchases", PUBLIC],
    ["POST", "/api/player/purchases/redeem", PUBLIC],
    ["POST", "/api/player/purchases/checkout", PUBLIC],
    ["GET", `${alice.server}/purchases`, SECRET],
    ["GET", "/api/admin/payments", ADMIN],
    ["PUT", "/api/admin/payments/test", ADMIN],
    ["POST", `/api/webhooks/payments/wh_${"A".repeat(22)}`, null],
  ] as const) {
    const res = await call(app, method, path, { key, session: key === PUBLIC ? alice.session : undefined, scope: "editor", body: method === "GET" ? undefined : {} });
    assert.deepEqual([res.status, res.body.code], [503, "payments_unavailable"], `${method} ${path}`);
  }
  // The schema still describes the service; the rest of it still works.
  assert.equal((await call(app, "GET", "/api/schema/payments", { key: ADMIN })).status, 200);
  assert.equal((await call(app, "GET", "/api/player/inventory", { session: alice.session, scope: "editor" })).status, 200);
});

test("while payments are closing nothing new starts, and what was started still finishes, is heard, refunded and read", async () => {
  const open = setup();
  await configure(open.app);
  const alice = await signIn(open.app, "alice");
  const start = (app: App, provider: string) =>
    call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider, product: "gems_500" } });
  const tested = (await start(open.app, "test")).body.order.id as string;
  const web = (await start(open.app, "fake-web")).body.order.id as string;
  const webhookId = await webhookIdOf(open.app, "fake-web");

  const { app } = setup({ db: open.db, sales: { closing: true, providers: null, closedProjects: [] } });
  const refused = await start(app, "test");
  assert.deepEqual([refused.status, refused.body.code], [503, "payments_closed"], refused.text);
  const options = await call(app, "GET", "/api/payments/options?platform=web", { session: alice.session, scope: "editor" });
  assert.deepEqual([options.status, options.body.providers], [200, []]);

  const finished = await call(app, "POST", `/api/player/purchases/${tested}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.equal(finished.body.order.state, "granted", finished.text);
  const payment: VerifiedPayment = { transactionId: "cs_closing", orderId: web, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId: web, payment }])).status, 200);
  assert.equal(await gemsOf(app, alice), 1000);
  // A receipt's store took the money before we ever hear of it: it is still redeemed.
  assert.equal((await redeem(app, alice, { tx: "closing-1" })).status, 200);
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "cs_closing" }])).status, 200);
  assert.equal(await gemsOf(app, alice), 1000);
  assert.equal((await call(app, "GET", "/api/admin/payments", { key: ADMIN, scope: "editor" })).status, 200);
});

test("the operator can close one store or one project: nothing is sold or redeemed there, and paid orders are still heard", async () => {
  const open = setup();
  await configure(open.app);
  const alice = await signIn(open.app, "alice");
  const start = (app: App, provider: string) =>
    call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider, product: "gems_500" } });
  const web = (await start(open.app, "fake-web")).body.order.id as string;
  const webhookId = await webhookIdOf(open.app, "fake-web");
  const payment: VerifiedPayment = { transactionId: "cs_store_closed", orderId: web, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };

  const store = setup({ db: open.db, sales: { closing: false, providers: ["test"], closedProjects: [] } }).app;
  assert.deepEqual([(await start(store, "fake-web")).body.code, (await redeem(store, alice, { tx: "r-1" })).body.code], ["provider_closed", "provider_closed"]);
  assert.equal((await start(store, "test")).status, 200, "the others go on");
  const options = await call(store, "GET", "/api/payments/options?platform=web", { session: alice.session, scope: "editor" });
  assert.deepEqual(options.body.providers.map((p: any) => p.id), ["test"]);
  assert.equal((await notify(store, webhookId, [{ type: "paid", orderId: web, payment }])).status, 200);
  assert.equal(await gemsOf(store, alice), 500);
  // Not switched on anew either; what is on may be switched off.
  const on = await call(store, "PUT", "/api/admin/payments/fake-web", { key: ADMIN, scope: "staging", body: { enabled: true, settings: { secret: API_KEY } } });
  assert.deepEqual([on.status, on.body.code], [409, "provider_closed"], on.text);
  assert.equal((await call(store, "PUT", "/api/admin/payments/fake-web", { key: ADMIN, scope: "staging", body: { settings: { secret: API_KEY } } })).status, 200, "its settings can wait ready");
  const listed = (await call(store, "GET", "/api/admin/payments", { key: ADMIN, scope: "editor" })).body.providers;
  assert.deepEqual(listed.map((p: any) => [p.id, p.available]), [["test", true], ["fake-receipt", false], ["fake-web", false]]);

  const project = setup({ db: open.db, sales: { closing: false, providers: null, closedProjects: ["p1"] } }).app;
  assert.equal((await start(project, "test")).body.code, "project_payments_closed");
  assert.equal((await redeem(project, alice, { tx: "r-2" })).body.code, "project_payments_closed");
});

test("a store nobody has tried yet cannot be switched on until the operator names it", async () => {
  const untried: PaymentProvider = { ...webStore, id: "fake-untried", untried: true };
  const put = (app: App) => call(app, "PUT", "/api/admin/payments/fake-untried", { key: ADMIN, scope: "editor", body: { enabled: true, settings: { secret: API_KEY } } });
  const byDefault = await put(setup({ providers: [untried] }).app);
  assert.deepEqual([byDefault.status, byDefault.body.code], [409, "provider_closed"], byDefault.text);
  assert.equal((await put(setup({ providers: [untried], sales: { closing: false, providers: ["fake-untried"], closedProjects: [] } }).app)).status, 200);
  assert.deepEqual(PAYMENT_PROVIDERS.filter((p) => p.untried).map((p) => p.id), ["apple", "google-play"]);
});

test("the payment schema lists every provider with its settings and product entry", async () => {
  const { app } = setup();
  assert.equal((await call(app, "GET", "/api/schema/payments", { key: null })).status, 404);
  const res = await call(app, "GET", "/api/schema/payments", { key: ADMIN });
  assert.deepEqual(res.body.providers.map((p: any) => [p.id, p.flow]), [["test", "checkout"], ["fake-receipt", "receipt"], ["fake-web", "checkout"]]);
  assert.deepEqual(res.body.providers[1].settings.map((f: any) => [f.name, f.secret]), [["appId", false], ["apiKey", true], ["requireBuyerToken", false]]);
  const items = await call(app, "GET", "/api/schema/items", { key: ADMIN });
  assert.deepEqual(Object.keys(items.body.properties.products.items.properties.stores.properties), ["test", "fake-receipt", "fake-web"]);
});

test("payment secrets are sealed, answered only as set, and never echoed by a route or an error", async () => {
  const { app, settings } = setup();
  const put = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { enabled: true, settings: { appId: "com.x", apiKey: API_KEY } } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual([put.body.enabled, put.body.settings, put.body.secretsSet], [true, { appId: "com.x" }, ["apiKey"]]);
  assert.match(put.body.webhookUrl, /^https:\/\/backend\.test\/api\/webhooks\/payments\/wh_[A-Za-z0-9_-]{22}$/);
  const stored = await settings.get("project:p1:scope:editor", "fake-receipt");
  assert.ok(stored && !stored.secrets.includes(API_KEY) && !JSON.stringify(stored.settings).includes(API_KEY), "sealed at rest");
  const every = [put, await call(app, "GET", "/api/admin/payments", { key: ADMIN, scope: "editor" }), await call(app, "GET", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor" })];
  // A refused value is not echoed either, nor a value in a setting that does not exist.
  every.push(await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { appId: `BAD ${API_KEY}` } } }));
  every.push(await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { nope: API_KEY } } }));
  every.push(await call(app, "POST", "/api/admin/payments/fake-receipt/test", { key: ADMIN, scope: "editor" }));
  for (const res of every) assert.ok(!res.text.includes(API_KEY), res.text);
  assert.deepEqual([every[3].status, every[3].body.code, every[3].body.setting], [400, "invalid_setting", "appId"]);
  assert.deepEqual([every[4].status, every[4].body.code], [400, "unknown_setting"]);
  assert.deepEqual(every[5].body, { ok: true, message: "The key works." });
  // A secret left out stays; null removes it, and then it cannot be switched on.
  const kept = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { appId: "com.y" } } });
  assert.deepEqual([kept.body.settings, kept.body.secretsSet], [{ appId: "com.y" }, ["apiKey"]]);
  const removed = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { apiKey: null } } });
  assert.deepEqual([removed.status, removed.body.code, removed.body.missing], [400, "settings_incomplete", ["apiKey"]]);
  const off = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { enabled: false, settings: { apiKey: null } } });
  assert.deepEqual([off.status, off.body.secretsSet], [200, []]);
  assert.equal((await call(app, "PUT", "/api/admin/payments/nowhere", { key: ADMIN, scope: "editor", body: {} })).body.code, "unknown_provider");
  const log = await call(app, "GET", "/api/admin/config-log", { key: ADMIN, scope: "editor" });
  assert.ok(log.body.records.some((r: any) => r.area === "payments" && r.key === "fake-receipt"));
  assert.ok(!log.text.includes(API_KEY));
});

test("one owner's payment settings are unreadable from another owner, another scope or another key", async () => {
  const { app } = setup();
  await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { enabled: true, settings: { appId: "com.x", apiKey: API_KEY } } });
  const other = await call(app, "GET", "/api/admin/payments/fake-receipt", { key: OTHER_ADMIN, scope: "editor" });
  assert.deepEqual([other.status, other.body.configured, other.body.secretsSet], [200, false, []]);
  assert.equal((await call(app, "GET", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "production" })).body.configured, false);
  for (const key of [SECRET, PUBLIC]) {
    const res = await call(app, "GET", "/api/admin/payments", { key, scope: "editor" });
    assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"]);
  }
});

test("options list what the game can offer here: providers switched on that fit the platform, the test store never in production", async () => {
  const { app } = setup();
  await configure(app, "editor");
  await configure(app, "production");
  const alice = await signIn(app, "alice", "editor");
  const web = await call(app, "GET", "/api/payments/options?platform=web", { session: alice.session, scope: "editor" });
  assert.deepEqual(web.body.providers.map((p: any) => p.id), ["test", "fake-web"]);
  assert.deepEqual(web.body.providers[0].products.map((p: any) => [p.id, p.prices]), [["gems_500", { USD: 499 }], ["starter", { USD: 199 }]]);
  const ios = await call(app, "GET", "/api/payments/options?platform=ios", { session: alice.session, scope: "editor" });
  assert.deepEqual(ios.body.providers.map((p: any) => p.id), ["test", "fake-receipt"]);
  assert.deepEqual(ios.body.providers[1].products.map((p: any) => p.storeProductId), ["com.x.gems", "com.x.starter"]);
  const bob = await signIn(app, "bob", "production");
  const live = await call(app, "GET", "/api/payments/options?platform=web", { session: bob.session, scope: "production" });
  assert.deepEqual(live.body.providers.map((p: any) => p.id), ["fake-web"]);
  assert.equal((await call(app, "GET", "/api/payments/options?platform=toaster", { session: alice.session, scope: "editor" })).body.code, "invalid_platform");
  assert.equal((await call(app, "GET", "/api/payments/options?platform=web", { key: SECRET, scope: "editor" })).body.code, "public_key_required");
});

test("the test store: checkout, then finish approves (granted once) or cancels; another player never sees the order", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500" } });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.deepEqual(started.body.next, { type: "test" });
  assert.deepEqual([started.body.order.state, started.body.order.sandbox, started.body.order.storeRef], ["pending", true, `test_${started.body.order.id}`]);
  const id = started.body.order.id as string;

  const bob = await signIn(app, "bob");
  for (const [method, path] of [["GET", `/api/player/purchases/${id}`], ["POST", `/api/player/purchases/${id}/finish`]] as const) {
    const res = await call(app, method, path, { session: bob.session, scope: "editor", body: method === "POST" ? { approve: true } : undefined });
    assert.deepEqual([res.status, res.body.code], [404, "order_not_found"], `${method} ${path}`);
  }
  assert.deepEqual((await call(app, "GET", "/api/player/purchases", { session: bob.session, scope: "editor" })).body.orders, []);

  const paid = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.deepEqual([paid.body.order.state, paid.body.order.granted], ["granted", [{ item: "gems", amount: 500 }]]);
  const again = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([again.status, again.body.order.state], [200, "granted"]);
  assert.equal(await gemsOf(app, alice), 500, "granted once");
  assert.deepEqual((await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body.orders.map((o: any) => o.id), [id]);

  const second = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500" } });
  const cancelled = await call(app, "POST", `/api/player/purchases/${second.body.order.id}/finish`, { session: alice.session, scope: "editor", body: { approve: false } });
  assert.deepEqual([cancelled.status, cancelled.body.order.state], [200, "failed"]);
  assert.equal(await gemsOf(app, alice), 500);
  const bad = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500", extra: 1 } });
  assert.deepEqual([bad.status, bad.body.code], [400, "unknown_field"]);
  assert.equal((await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "nothing" } })).body.code, "unknown_product");
});

test("nobody is sent to pay for a product they could not receive: its limit is checked at checkout and before the store captures", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const checkout = () => call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "starter" } });
  const first = await checkout();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // One starter pack still waiting fills the limit of one: a second checkout is never started.
  const second = await checkout();
  assert.deepEqual([second.status, second.body.code, second.body.limit], [409, "product_limit", 1]);
  // Bought through another store meanwhile: finishing the waiting one never reaches the store, and the order fails.
  assert.equal((await redeem(app, alice, { tx: "starter-ios", product: "com.x.starter" })).status, 200);
  const finished = await call(app, "POST", `/api/player/purchases/${first.body.order.id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([finished.status, finished.body.code], [409, "product_limit"]);
  const order = await call(app, "GET", `/api/player/purchases/${first.body.order.id}`, { session: alice.session, scope: "editor" });
  assert.equal(order.body.order.state, "failed");
  assert.equal((await checkout()).body.code, "product_limit", "bought once: never again");
});

test("a store is given the buyer's address only from the player's own request, never a game server's", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  webBuyerAddresses.length = 0;
  const own = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  assert.equal(own.status, 200, JSON.stringify(own.body));
  const byServer = await call(app, "POST", `${alice.server}/purchases/checkout`, { key: SECRET, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  assert.equal(byServer.status, 200, JSON.stringify(byServer.body));
  assert.deepEqual(webBuyerAddresses, ["203.0.113.8", undefined], "the server's address is not the buyer's");
  const order = await call(app, "GET", `/api/player/purchases/${own.body.order.id}`, { session: alice.session, scope: "editor" });
  assert.ok(!JSON.stringify(order.body).includes("203.0.113.8"), "the address is never kept on the order");
});

test("a store's reply with no body (Xsolla's 204) is sent as it is, and the payment is granted", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  const orderId = started.body.order.id as string;
  const webhookId = await webhookIdOf(app, "fake-web");
  const payment: VerifiedPayment = { transactionId: "xs_1", orderId, sandbox: false, quantity: 1 };
  webReply = { status: 204 };
  try {
    const paid = await notify(app, webhookId, [{ type: "paid", orderId, payment }]);
    assert.equal(paid.status, 204);
    // A notification about nothing of ours (Xsolla's user check) is answered the same way.
    assert.equal((await notify(app, webhookId, [])).status, 204);
  } finally {
    webReply = undefined;
  }
  assert.equal(await gemsOf(app, alice), 500);
});

test("a sandbox payment in production is refused: the test store is not offered there, and a sandbox receipt grants nothing", async () => {
  const { app } = setup();
  await configure(app, "production");
  const alice = await signIn(app, "alice", "production");
  const checkout = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "production", body: { provider: "test", product: "gems_500" } });
  assert.deepEqual([checkout.status, checkout.body.code], [409, "provider_unavailable"]);
  const sandbox = await redeem(app, alice, { tx: "sandbox-1", sandbox: true });
  assert.deepEqual([sandbox.status, sandbox.body.code], [409, "sandbox_payment"]);
  assert.equal(await gemsOf(app, alice), 0);
  assert.deepEqual((await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "production" })).body.orders, []);
  // A real one does.
  assert.equal((await redeem(app, alice, { tx: "live-1" })).status, 200);
  assert.equal(await gemsOf(app, alice), 500);
});

test("a receipt grants once: sent again by the same player it answers the same order, by anyone else 409 receipt_used", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const first = await redeem(app, alice, { tx: "tx-1" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual([first.body.order.state, first.body.order.transactionId, first.body.order.product], ["granted", "tx-1", "gems_500"]);
  const again = await redeem(app, alice, { tx: "tx-1" });
  assert.deepEqual([again.status, again.body.order], [200, first.body.order]);
  const stolen = await redeem(app, bob, { tx: "tx-1" });
  assert.deepEqual([stolen.status, stolen.body.code, stolen.body.order], [409, "receipt_used", undefined], "never the other player's order");
  assert.deepEqual([await gemsOf(app, alice), await gemsOf(app, bob)], [500, 0]);
  const foreign = await redeem(app, bob, { tx: "tx-2", app: "com.other" });
  assert.deepEqual([foreign.status, foreign.body.code], [400, "receipt_not_ours"]);
  // A limit of one: the second starter pack is refused, and the receipt is not used up by it.
  assert.equal((await redeem(app, alice, { tx: "s-1", product: "com.x.starter" })).status, 200);
  const twice = await redeem(app, alice, { tx: "s-2", product: "com.x.starter" });
  assert.deepEqual([twice.status, twice.body.code, twice.body.limit], [409, "product_limit", 1]);
  assert.equal((await redeem(app, bob, { tx: "s-2", product: "com.x.starter" })).status, 200);
  const unknown = await redeem(app, alice, { tx: "u-1", product: "com.x.unknown" });
  assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_product"]);
  // A store that says it was paid but not for what answered something unexpected: ours, never the player's.
  const unnamed = await redeem(app, alice, { tx: "n-1", product: undefined });
  assert.deepEqual([unnamed.status, unnamed.body.code], [502, "store_unavailable"]);
});

test("a receipt grants once in all the scopes of a project: another scope answers 409 receipt_used and never says where", async () => {
  const { app } = setup();
  await configure(app, "editor");
  await configure(app, "staging");
  const alice = await signIn(app, "alice", "editor");
  const first = await redeem(app, alice, { tx: "tx-scoped" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  for (const name of ["alice", "bob"]) {
    const elsewhere = await signIn(app, name, "staging");
    const res = await redeem(app, elsewhere, { tx: "tx-scoped" });
    assert.deepEqual([res.status, res.body.code, res.body.order], [409, "receipt_used", undefined], name);
    assert.ok(!res.text.includes("editor") && !res.text.includes(first.body.order.id), "never the scope or the order");
    assert.equal(await gemsOf(app, elsewhere), 0);
  }
  // In its own scope, the same player's retry still answers the order.
  const again = await redeem(app, alice, { tx: "tx-scoped" });
  assert.deepEqual([again.status, again.body.order], [200, first.body.order]);
  assert.equal(await gemsOf(app, alice), 500);
});

test("options hand each player their own buyer token, and a receipt bought with another player's is refused: receipt_other_buyer", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const tokenOf = async (player: Player) => {
    const res = await call(app, "GET", "/api/payments/options?platform=ios", { session: player.session, scope: player.scope });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.providers.find((p: any) => p.id === "test").buyerToken, null, "a store without one gets none");
    return res.body.providers.find((p: any) => p.id === "fake-receipt").buyerToken as string;
  };
  const aliceToken = await tokenOf(alice);
  const bobToken = await tokenOf(bob);
  assert.match(aliceToken, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(aliceToken, bobToken);
  assert.equal(await tokenOf(alice), aliceToken, "the same every time");
  assert.ok(!aliceToken.replaceAll("-", "").includes(alice.playerId.replaceAll("-", "").toLowerCase()), "never the player id");

  // Bob presents Alice's receipt first: refused, nothing granted, and the receipt is still Alice's to redeem.
  const stolen = await redeem(app, bob, { tx: "tx-bound", buyer: aliceToken });
  assert.deepEqual([stolen.status, stolen.body.code], [400, "receipt_other_buyer"]);
  assert.ok(!stolen.text.includes(aliceToken) && !stolen.text.includes(bobToken));
  assert.equal(await gemsOf(app, bob), 0);
  assert.equal((await redeem(app, alice, { tx: "tx-bound", buyer: aliceToken })).status, 200);
  // A game server redeeming for a player is held to that player's token.
  const forBob = (buyer: string, tx: string) =>
    call(app, "POST", `${bob.server}/purchases/redeem`, { key: SECRET, scope: bob.scope, body: { provider: "fake-receipt", receipt: { app: "com.x", product: "com.x.gems", tx, buyer } } });
  assert.deepEqual([(await forBob(aliceToken, "tx-server")).body.code], ["receipt_other_buyer"]);
  assert.equal((await forBob(bobToken, "tx-server")).status, 200);
  // A purchase made without a token (a game built before it set one) is still accepted...
  assert.equal((await redeem(app, alice, { tx: "tx-untokened" })).status, 200);
  // ...unless the studio requires the token.
  const required = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { requireBuyerToken: "true" } } });
  assert.equal(required.status, 200, JSON.stringify(required.body));
  const missing = await redeem(app, alice, { tx: "tx-untokened-2" });
  assert.deepEqual([missing.status, missing.body.code], [400, "receipt_buyer_missing"]);
  assert.equal((await redeem(app, alice, { tx: "tx-untokened-2", buyer: aliceToken })).status, 200);
  const invalid = await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { settings: { requireBuyerToken: "yes" } } });
  assert.deepEqual([invalid.status, invalid.body.code], [400, "invalid_setting"]);
});

test("a player's buyer token is the project's: another project's differs for the same player id", async () => {
  const { app } = setup();
  await configure(app);
  for (const [provider, settings] of [["fake-receipt", { appId: "com.x", apiKey: API_KEY }]] as const) {
    assert.equal((await call(app, "PUT", `/api/admin/payments/${provider}`, { key: OTHER_ADMIN, scope: "editor", body: { enabled: true, settings } })).status, 200);
  }
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: OTHER_ADMIN, scope: "editor", body: CATALOG })).status, 200);
  const here = await signIn(app, "alice");
  const res = await call(app, "POST", "/api/lobby/auth", { key: "pk_pub_other", scope: "editor", body: { provider: "system-uuid", credentials: { deviceId: "alice", displayName: "alice" } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const tokenIn = async (key: string, session: string) =>
    (await call(app, "GET", "/api/payments/options?platform=ios", { key, session, scope: "editor" })).body.providers.find((p: any) => p.id === "fake-receipt").buyerToken;
  assert.notEqual(await tokenIn(PUBLIC, here.session), await tokenIn("pk_pub_other", res.body.sessionToken));
});

test("a receipt is reported delivered only after its grant; a refused grant leaves it to the store, a failed report keeps the grant", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  fulfilled.length = 0;
  assert.equal((await redeem(app, alice, { tx: "f-1" })).status, 200);
  assert.deepEqual(fulfilled, ["f-1"]);
  // Refused grants deliver nothing: the store keeps the purchase open and refunds it (Google after three days).
  await redeem(app, alice, { tx: "f-2", product: "com.x.starter" });
  assert.equal((await redeem(app, alice, { tx: "f-3", product: "com.x.starter" })).body.code, "product_limit");
  assert.equal((await redeem(app, bob, { tx: "f-1" })).body.code, "receipt_used");
  assert.deepEqual(fulfilled, ["f-1", "f-2"]);
  // The report fails: the grant stands and the answer is a success; nothing of the failure is shown.
  failNextFulfill = true;
  const kept = await redeem(app, alice, { tx: "f-4" });
  assert.deepEqual([kept.status, kept.body.order.state], [200, "granted"]);
  assert.ok(!kept.text.includes(API_KEY));
  assert.equal(await gemsOf(app, alice), 1100);
  // The same receipt again answers the order and reports it again, granting nothing more.
  const again = await redeem(app, alice, { tx: "f-4" });
  assert.deepEqual([again.status, again.body.order.id], [200, kept.body.order.id]);
  assert.deepEqual(fulfilled, ["f-1", "f-2", "f-4"]);
  assert.equal(await gemsOf(app, alice), 1100);
});

test("a store that could not be told of a delivery is told again by the sweep, until it hears, without the client", async () => {
  // A failed consume used to be only logged, and retried only if the client redeemed again; Google Play
  // refunds a purchase left unacknowledged for three days while the player keeps what it granted.
  let clock = Date.UTC(2026, 11, 2, 12);
  const { app } = setup({ now: () => new Date(clock) });
  await configure(app);
  const alice = await signIn(app, "alice");
  fulfilled.length = 0;
  failNextFulfill = true;
  const kept = await redeem(app, alice, { tx: "sweep-1" });
  assert.deepEqual([kept.status, kept.body.order.state], [200, "granted"]);
  assert.deepEqual(fulfilled, [], "the store was not told");
  const gems = await gemsOf(app, alice);
  assert.equal(await app.retryFulfillments(), 0, "not due yet");
  clock += 60 * 60 * 1000;
  failNextFulfill = true;
  assert.equal(await app.retryFulfillments(), 1, "tried, and failed again");
  assert.deepEqual(fulfilled, []);
  clock += 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 1);
  assert.deepEqual(fulfilled, ["sweep-1"], "told once it answers");
  clock += 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 0, "and never again");
  assert.equal(await gemsOf(app, alice), gems, "granted once");

  // One owed past the store's three days is given up: told now, it would not keep the money anyway.
  failNextFulfill = true;
  await redeem(app, alice, { tx: "sweep-2" });
  clock += 4 * 24 * 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 1);
  assert.deepEqual(fulfilled, ["sweep-1"], "not tried after the store's window");
  assert.equal(await app.retryFulfillments(), 0);
});

test("a granted receipt owes its store word from the grant's own step: an instance that stops before telling it leaves it to the sweep", async () => {
  // What Google Play was owed used to be written only after its consume failed, so an instance stopping
  // between the grant and the consume left the player the items and Play refunding the purchase after three days.
  let clock = Date.UTC(2026, 11, 10, 12);
  const now = () => new Date(clock);
  const first = setup({ now });
  await configure(first.app);
  const alice = await signIn(first.app, "alice");
  fulfilled.length = 0;
  stallNextFulfill = true;
  // The first instance grants, starts telling the store, and stops: its answer never comes.
  let reached = false;
  void redeem(first.app, alice, { tx: "stopped-1" }).finally(() => (reached = true));
  for (let i = 0; i < 100 && (await gemsOf(first.app, alice)) === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await gemsOf(first.app, alice), 500, "granted");
  assert.equal(reached, false);
  // Another instance of the deployment (or the same one restarted) finds it owed, once the request's own try is over.
  const second = setup({ now, db: first.db });
  assert.equal(await second.app.retryFulfillments(), 0, "the request's own try comes first");
  clock += 60 * 60 * 1000;
  assert.equal(await second.app.retryFulfillments(), 1);
  assert.deepEqual(fulfilled, ["stopped-1"], "the store is told");
  clock += 60 * 60 * 1000;
  assert.equal(await second.app.retryFulfillments(), 0, "and only once");
});

test("a store told at once owes nothing more: the sweep never tells it again", async () => {
  let clock = Date.UTC(2026, 11, 10, 12);
  const { app } = setup({ now: () => new Date(clock) });
  await configure(app);
  const alice = await signIn(app, "alice");
  fulfilled.length = 0;
  assert.equal((await redeem(app, alice, { tx: "told-1" })).status, 200);
  assert.deepEqual(fulfilled, ["told-1"]);
  clock += 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 0);
  assert.deepEqual(fulfilled, ["told-1"]);
});

test("what a store is owed goes with the account: a deleted player's purchases are never reported after", async () => {
  let clock = Date.UTC(2026, 11, 2, 12);
  const { app } = setup({ now: () => new Date(clock) });
  await configure(app);
  const alice = await signIn(app, "alice");
  fulfilled.length = 0;
  failNextFulfill = true;
  assert.equal((await redeem(app, alice, { tx: "gone-1" })).status, 200);
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session, scope: "editor" })).status, 200);
  clock += 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 0);
  assert.deepEqual(fulfilled, []);
});

test("a checkout the store refuses for what the player sent leaves no order; one that failed on the store's side is kept as failed", async (t) => {
  t.after(() => (webRefusal = undefined));
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const start = () => call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  const states = async () => (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body.orders.map((o: any) => o.state);
  webRefusal = new PaymentError(400, "currency_unavailable", "No price in that currency");
  for (let i = 0; i < 3; i++) assert.deepEqual([(await start()).body.code, await states()], ["currency_unavailable", []]);
  webRefusal = new PaymentError(502, "store_unavailable", "The store did not answer");
  assert.deepEqual([(await start()).body.code, await states()], ["store_unavailable", ["failed"]]);
  webRefusal = undefined;
  assert.deepEqual([(await start()).status, await states()], [200, ["pending", "failed"]]);
});

test("a project's checkouts have a budget all its players share, and another project's is its own", async () => {
  const { app } = setup({ limits: { checkoutsPerProjectPerMinute: 2 } });
  await configure(app);
  await configure(app, "staging");
  const start = async (device: string, scope = "editor") => {
    const player = await signIn(app, device, scope);
    return call(app, "POST", "/api/player/purchases/checkout", { session: player.session, scope, body: { provider: "fake-web", product: "gems_500" } });
  };
  assert.deepEqual([(await start("alice")).status, (await start("bob")).status], [200, 200]);
  const refused = await start("carol", "staging");
  assert.deepEqual([refused.status, refused.body.code], [429, "rate_limited"]);
  assert.match(refused.body.error, /checkouts started in this project/);
  // A receipt is money taken already: it is never held back by it.
  assert.equal((await redeem(app, await signIn(app, "dave"), { tx: "a" })).status, 200);
});

test("purchases have a budget of their own on top of the player's", async () => {
  const { app } = setup({ limits: { purchasesPerMinute: 2 } });
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await redeem(app, alice, { tx: "a" })).status, 200);
  assert.equal((await redeem(app, alice, { tx: "b" })).status, 200);
  assert.deepEqual([(await redeem(app, alice, { tx: "c" })).status], [429]);
  assert.equal((await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).status, 200, "reading is not a purchase");
});

test("a store's notifications have budgets of their own: one project's flood never stops another's, and past one the store is told to send again", async () => {
  const { app } = setup({ limits: { networkPerMinute: 14, webhooksPerMinute: 3, unknownWebhooksPerMinute: 4 } });
  await configure(app);
  const alice = await signIn(app, "alice");
  const [receipts, web] = [await webhookIdOf(app, "fake-receipt"), await webhookIdOf(app, "fake-web")];
  const order = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  // The address's own budget is used up by other requests: the store that shares it is still heard.
  let last = 200;
  for (let i = 0; i < 20 && last !== 429; i++) last = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).status;
  assert.equal(last, 429);
  const flood = [];
  for (let i = 0; i < 5; i++) flood.push(await notify(app, receipts, []));
  assert.deepEqual(flood.map((r) => r.status), [200, 200, 200, 503, 503]);
  assert.equal(flood[4].body.code, "webhook_retry");
  assert.ok(Number(flood[4].headers.get("retry-after")) > 0, "a store does not send a 4xx again, so it is a 503");
  const payment: VerifiedPayment = { transactionId: "cs_flood", orderId: order, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };
  assert.equal((await notify(app, web, [{ type: "paid", orderId: order, payment }])).status, 200);
  // Guessing ids has the smallest budget, and never touches a known store's.
  const guesses = [];
  for (let i = 0; i < 4; i++) guesses.push((await notify(app, `wh_${String(i).padStart(22, "x")}`, [])).status);
  assert.deepEqual(guesses, [404, 404, 503, 503]);
  assert.equal((await notify(app, web, [])).status, 200);
});

test("a webhook with a bad signature acts on nothing; a signed one pays an order once, and a retry changes nothing", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  assert.deepEqual(started.body.next, { type: "open_url", url: `https://pay.store.test/${started.body.order.id}` });
  const orderId = started.body.order.id as string;
  const webhookId = await webhookIdOf(app, "fake-web");
  const payment: VerifiedPayment = { transactionId: "cs_1", orderId, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };
  const forged = await notify(app, webhookId, [{ type: "paid", orderId, payment }], "not-the-secret");
  assert.deepEqual([forged.status, forged.body.code], [400, "webhook_invalid"]);
  assert.equal(await gemsOf(app, alice), 0, "a forged notification acts on nothing");
  assert.equal((await notify(app, `wh_${"B".repeat(22)}`, [{ type: "paid", orderId, payment }])).status, 404);
  const paid = await notify(app, webhookId, [{ type: "paid", orderId, payment }]);
  assert.deepEqual([paid.status, paid.body], [200, { received: true }]);
  assert.equal(await gemsOf(app, alice), 500);
  // The store sends it again (Xsolla sends one payment twice, Stripe retries): received, nothing more granted.
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal(await gemsOf(app, alice), 500);
  const [order] = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body.orders;
  assert.deepEqual([order.state, order.transactionId, order.storeRef], ["granted", "cs_1", `sess_${orderId}`]);
  // A notification about another provider's order is none of this one's.
  const testOrder = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500" } });
  await notify(app, webhookId, [{ type: "paid", orderId: testOrder.body.order.id, payment: { ...payment, transactionId: "cs_2", orderId: testOrder.body.order.id } }]);
  assert.equal(await gemsOf(app, alice), 500);
});

test("a refund heard before its payment is kept: the payment heard after never grants, and the checkout fails", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  const orderId = started.body.order.id as string;
  const webhookId = await webhookIdOf(app, "fake-web");
  // Stripe does not promise an order: the refund arrives while the order has no transaction yet.
  const early = await notify(app, webhookId, [{ type: "refunded", transactionId: "cs_early" }]);
  assert.equal(early.status, 200);
  const payment: VerifiedPayment = { transactionId: "cs_early", orderId, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal(await gemsOf(app, alice), 0, "a refunded payment grants nothing");
  const [order] = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body.orders;
  assert.deepEqual([order.id, order.state, order.granted], [orderId, "failed", []]);
  // A receipt store's refund heard before the receipt is redeemed: the receipt never grants either.
  const receiptHook = await webhookIdOf(app, "fake-receipt");
  assert.equal((await notify(app, receiptHook, [{ type: "refunded", transactionId: "r-early" }])).status, 200);
  const redeemed = await redeem(app, alice, { tx: "r-early" });
  assert.deepEqual([redeemed.status, redeemed.body.code], [409, "receipt_used"]);
  assert.equal(await gemsOf(app, alice), 0);
  // A refund of a transaction never paid is no reason to refuse another one.
  assert.equal((await redeem(app, alice, { tx: "r-other" })).status, 200);
});

test("a refund notification takes back what is held, records the rest as owed, and a repeat changes nothing", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bought = await redeem(app, alice, { tx: "r-1" });
  await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "consume", item: "gems", amount: 200 }] } });
  const webhookId = await webhookIdOf(app, "fake-receipt");
  // A store that fails while reading it: a 5xx, so the store sends it again; nothing done.
  failNextWebhook = true;
  const failed = await notify(app, webhookId, [{ type: "refunded", transactionId: "r-1" }]);
  assert.deepEqual([failed.status, failed.body.code], [502, "store_unavailable"]);
  assert.equal(await gemsOf(app, alice), 300);
  const refunded = await notify(app, webhookId, [{ type: "refunded", transactionId: "r-1" }]);
  assert.deepEqual([refunded.status, refunded.body], [200, { ok: true }], "the provider's own reply");
  assert.equal(await gemsOf(app, alice), 0);
  const [order] = (await call(app, "GET", `${alice.server}/purchases`, { key: SECRET, scope: "editor" })).body.orders;
  assert.deepEqual([order.id, order.state, order.owed], [bought.body.order.id, "refunded", [{ item: "gems", amount: 200 }]]);
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "r-1" }])).status, 200);
  // A server records a refund made elsewhere; a player never refunds.
  const second = await redeem(app, alice, { tx: "r-2" });
  const own = await call(app, "POST", `/api/player/purchases/${second.body.order.id}/refund`, { session: alice.session, scope: "editor" });
  assert.deepEqual([own.status, own.body.code], [403, "server_only"]);
  const byServer = await call(app, "POST", `${alice.server}/purchases/${second.body.order.id}/refund`, { key: SECRET, scope: "editor" });
  assert.deepEqual([byServer.status, byServer.body.order.state], [200, "refunded"]);
});

test("a refund that could not be made for now (the catalog kept changing) is answered as a failure, so the store sends it again", async () => {
  let busy = false;
  const { app } = setup({
    wrapInventory: (s) => ({
      ...s,
      apply: async (...args) => (busy && args[3].refundOrder ? { ok: false, reason: "definitions_changed" } as never : s.apply(...args)),
    }),
  });
  await configure(app);
  const alice = await signIn(app, "alice");
  await redeem(app, alice, { tx: "r-busy" });
  const webhookId = await webhookIdOf(app, "fake-receipt");
  busy = true;
  const first = await notify(app, webhookId, [{ type: "refunded", transactionId: "r-busy" }]);
  assert.ok(first.status >= 500, `${first.status} ${first.text}`);
  assert.equal(await gemsOf(app, alice), 500, "nothing was taken yet");
  busy = false;
  const again = await notify(app, webhookId, [{ type: "refunded", transactionId: "r-busy" }]);
  assert.equal(again.status, 200);
  assert.equal(await gemsOf(app, alice), 0, "the store's retry refunded it");
});

test("a checkout the store took the money for is still granted when finished after it reads failed (older than a day)", async () => {
  let at = Date.parse("2026-11-25T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500" } });
  assert.equal(started.status, 200, started.text);
  const id = started.body.order.id as string;
  at += 25 * 60 * 60 * 1000;
  const read = await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" });
  assert.equal(read.body.order.state, "failed", "an old checkout reads failed");
  // Asked again, the store says it was paid (Steam: FinalizeTxn took the money just before a failure of ours).
  const finished = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([finished.status, finished.body.order?.state], [200, "granted"], finished.text);
  assert.equal(await gemsOf(app, alice), 500);
});

test("a checkout that reads failed and the store never took the money for stays failed", async () => {
  let at = Date.parse("2026-11-25T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "gems_500" } });
  const id = started.body.order.id as string;
  at += 25 * 60 * 60 * 1000;
  const finished = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: false } });
  assert.equal(finished.body.order?.state ?? finished.body.state, "failed", finished.text);
  assert.equal(await gemsOf(app, alice), 0);
});

test("two saves at once of a store whose setup replaces its webhook endpoint never leave a deleted endpoint's secret stored", async () => {
  // Like Stripe: each setup creates an endpoint (a new secret), and retiring it deletes every other one.
  const live = new Set<string>();
  let made = 0;
  let firstSetupHeld: (() => void) | null = null;
  let firstSetupReached!: () => void;
  const reached = new Promise<void>((resolve) => (firstSetupReached = resolve));
  const setupStore: PaymentProvider = {
    ...webStore,
    id: "fake-setup",
    title: "Fake store with setup",
    settings: [
      { name: "apiKey", title: "API key", description: "The store's key.", secret: true, required: true },
      { name: "webhookSecret", title: "Webhook secret", description: "Made by setup.", secret: true, required: false },
    ],
    async setup() {
      const secret = `whsec_${++made}`;
      if (made === 1) {
        // The first save's setup is held until the second save has finished.
        await new Promise<void>((resolve) => {
          firstSetupHeld = resolve;
          firstSetupReached();
        });
      }
      live.add(secret);
      const retire = async () => {
        live.clear();
        live.add(secret);
      };
      return { settings: { webhookSecret: secret }, retire };
    },
    // The Test button says whether the stored secret is a live endpoint's.
    async testSettings(ctx) {
      return live.has(ctx.settings.webhookSecret ?? "") ? { ok: true, message: "live" } : { ok: false, message: "deleted endpoint" };
    },
  };
  const db = openDatabase(":memory:");
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    payments: { key: KEY, http: async () => { throw new Error("no network"); }, settings: createSqlitePaymentSettingsStore(db), providers: [setupStore], publicUrl: "https://backend.test" },
  });
  const save = () => call(app, "PUT", "/api/admin/payments/fake-setup", { key: ADMIN, scope: "editor", body: { enabled: true, settings: { apiKey: "k" } } });
  const first = save();
  await reached;
  const second = await save();
  assert.equal(second.status, 200, second.text);
  (firstSetupHeld as unknown as () => void)();
  const firstDone = await first;
  assert.ok([200, 409].includes(firstDone.status), firstDone.text);
  // Whatever each answered, the secret stored is one of an endpoint that still exists.
  const tested = await call(app, "POST", "/api/admin/payments/fake-setup/test", { key: ADMIN, scope: "editor" });
  assert.deepEqual([tested.status, tested.body.message], [200, "live"], tested.text);
});

test("a save that fails after the store's setup leaves the endpoint in use working; the next save retires the extra one", async () => {
  // Stripe's old endpoint used to be deleted before the new secret was stored, so a failed save left
  // payments and refunds arriving signed with a secret the backend never kept.
  const live = new Set<string>();
  let made = 0;
  const setupStore: PaymentProvider = {
    ...webStore,
    id: "fake-setup",
    title: "Fake store with setup",
    settings: [
      { name: "apiKey", title: "API key", description: "The store's key.", secret: true, required: true },
      { name: "webhookSecret", title: "Webhook secret", description: "Made by setup.", secret: true, required: false },
    ],
    async setup() {
      const secret = `whsec_${++made}`;
      live.add(secret);
      return { settings: { webhookSecret: secret }, retire: async () => { live.clear(); live.add(secret); } };
    },
    async testSettings(ctx) {
      return live.has(ctx.settings.webhookSecret ?? "") ? { ok: true, message: "live" } : { ok: false, message: "deleted endpoint" };
    },
  };
  const db = openDatabase(":memory:");
  const stored = createSqlitePaymentSettingsStore(db);
  const failing = { next: false };
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    payments: {
      key: KEY,
      http: async () => { throw new Error("no network"); },
      settings: {
        ...stored,
        async put(...args: Parameters<typeof stored.put>) {
          if (failing.next) {
            failing.next = false;
            throw new Error("the database went away");
          }
          return stored.put(...args);
        },
      },
      providers: [setupStore],
      publicUrl: "https://backend.test",
    },
  });
  const save = () => call(app, "PUT", "/api/admin/payments/fake-setup", { key: ADMIN, scope: "editor", body: { enabled: true, settings: { apiKey: "k" } } });
  const check = () => call(app, "POST", "/api/admin/payments/fake-setup/test", { key: ADMIN, scope: "editor" });
  assert.equal((await save()).status, 200);
  failing.next = true;
  assert.equal((await save()).status, 500);
  assert.deepEqual((await check()).body.message, "live", "the stored secret's endpoint was not deleted");
  assert.equal((await save()).status, 200);
  assert.deepEqual([...live], ["whsec_3"], "the next save retired the failed save's endpoint and the old one");
  assert.equal((await check()).body.message, "live");
});

test("a provider switched off still takes its store's refund notices, and sells nothing more", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  await redeem(app, alice, { tx: "off-1" });
  const webhookId = await webhookIdOf(app, "fake-receipt");
  assert.equal((await call(app, "PUT", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor", body: { enabled: false } })).status, 200);
  assert.equal((await redeem(app, alice, { tx: "off-2" })).body.code, "provider_unavailable");
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "off-1" }])).status, 200);
  assert.equal(await gemsOf(app, alice), 0);
});

test("a payment the inventory refuses stays recorded as paid and is granted once when retried", async () => {
  const { app } = setup();
  await configure(app);
  const fillSwords = async (player: Player) =>
    assert.equal((await call(app, "POST", `${player.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "grant", item: "sword", amount: 5 }] } })).status, 200);
  const dropSword = (player: Player) =>
    call(app, "POST", `${player.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "consume", item: "sword", amount: 1 }] } });

  // The client finishes: the store says paid, the stack is at its cap. Kept as paid, never lost.
  const alice = await signIn(app, "alice");
  await fillSwords(alice);
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "starter" } });
  const id = started.body.order.id as string;
  const finished = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.equal(finished.status, 200, JSON.stringify(finished.body));
  assert.deepEqual([finished.body.order.state, finished.body.order.transactionId, finished.body.grantRefused.code], ["paid", `test_${id}`, "stack_limit"]);
  assert.equal(await gemsOf(app, alice), 0);
  // Still full: reading it tries again, and it stays paid.
  assert.equal((await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" })).body.order.state, "paid");
  await dropSword(alice);
  const granted = await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" });
  assert.deepEqual([granted.body.order.state, granted.body.grantRefused], ["granted", undefined]);
  for (const again of [
    call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" }),
    call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } }),
    call(app, "POST", `${alice.server}/purchases/${id}/grant`, { key: SECRET, scope: "editor" }),
  ]) assert.equal((await again).body.order.state, "granted");
  assert.equal(await gemsOf(app, alice), 100, "granted once");
  assert.deepEqual((await call(app, "POST", `/api/player/purchases/${id}/grant`, { session: alice.session, scope: "editor" })).body.code, "server_only");

  // The store's notice: answered as received once recorded as paid, so the store stops; a server's grant retries it.
  const bob = await signIn(app, "bob");
  await fillSwords(bob);
  const web = await call(app, "POST", "/api/player/purchases/checkout", { session: bob.session, scope: "editor", body: { provider: "fake-web", product: "starter" } });
  const orderId = web.body.order.id as string;
  const webhookId = await webhookIdOf(app, "fake-web");
  const payment: VerifiedPayment = { transactionId: "cs_paid", orderId, sandbox: false, quantity: 1 };
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200, "a retry while still refused");
  assert.equal((await call(app, "GET", `${bob.server}/purchases/${orderId}`, { key: SECRET, scope: "editor" })).body.order.state, "paid");
  await dropSword(bob);
  const retried = await call(app, "POST", `${bob.server}/purchases/${orderId}/grant`, { key: SECRET, scope: "editor" });
  assert.deepEqual([retried.status, retried.body.order.state], [200, "granted"]);
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal(await gemsOf(app, bob), 100, "granted once");

  // A refund of a paid order takes nothing back: it never granted.
  const carol = await signIn(app, "carol");
  await fillSwords(carol);
  await call(app, "POST", `${carol.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "grant", item: "gems", amount: 7 }] } });
  const third = await call(app, "POST", "/api/player/purchases/checkout", { session: carol.session, scope: "editor", body: { provider: "fake-web", product: "starter" } });
  await notify(app, webhookId, [{ type: "paid", orderId: third.body.order.id, payment: { ...payment, transactionId: "cs_third", orderId: third.body.order.id } }]);
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "cs_third" }])).status, 200);
  const refunded = (await call(app, "GET", `${carol.server}/purchases/${third.body.order.id}`, { key: SECRET, scope: "editor" })).body.order;
  assert.deepEqual([refunded.state, refunded.granted, refunded.owed], ["refunded", [], []]);
  assert.equal(await gemsOf(app, carol), 7);
  assert.equal((await call(app, "POST", `${carol.server}/purchases/${third.body.order.id}/grant`, { key: SECRET, scope: "editor" })).body.code, "order_closed");
});

test("while the backend service is lapsed, reading a paid order answers it as stored and grants nothing", async () => {
  // A lapsed project is read-only, so reading a paid order must not try its grant again, a write.
  const lapsed = { now: false };
  const { app } = setup({ lapsed });
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "grant", item: "sword", amount: 5 }] } })).status, 200);
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "starter" } });
  const id = started.body.order.id as string;
  const finished = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([finished.body.order.state, finished.body.grantRefused?.code], ["paid", "stack_limit"]);
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "consume", item: "sword", amount: 1 }] } })).status, 200);

  lapsed.now = true;
  for (const [path, options] of [
    [`/api/player/purchases/${id}`, { session: alice.session, scope: "editor" }],
    [`${alice.server}/purchases/${id}`, { key: SECRET, scope: "editor" }],
  ] as const) {
    const read = await call(app, "GET", path, options);
    assert.deepEqual([read.status, read.body.order.state, read.body.order.granted], [200, "paid", []], `${path}: ${JSON.stringify(read.body)}`);
  }
  assert.equal(await gemsOf(app, alice), 0, "nothing granted while lapsed");

  // Renewed: the next read grants it, once.
  lapsed.now = false;
  assert.equal((await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" })).body.order.state, "granted");
  assert.equal(await gemsOf(app, alice), 100);
});

// A store's notification is not a request of the project's but money that moved. A
// player who paid while the project was lapsed still gets what they paid for, and a refund is still heard and taken
// back, so the one write a lapse lets through on purpose is the store's own word on a payment.
test("while the backend service is lapsed a store's paid notification still grants what the player paid for, and a refund still takes it back", async () => {
  const lapsed = { now: false };
  const { app } = setup({ lapsed });
  await configure(app);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  const orderId = started.body.order.id as string;
  const webhookId = await webhookIdOf(app, "fake-web");
  lapsed.now = true;
  const refused = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  assert.equal(refused.body.code, "backend_service_lapsed", "no new checkout while lapsed");
  const payment: VerifiedPayment = { transactionId: "cs_lapsed", orderId, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } };
  const paid = await notify(app, webhookId, [{ type: "paid", orderId, payment }]);
  assert.deepEqual([paid.status, paid.body], [200, { received: true }]);
  assert.equal(await gemsOf(app, alice), 500, "the player who paid gets what they paid for");
  const [order] = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body.orders;
  assert.equal(order.state, "granted");
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "cs_lapsed" }])).status, 200);
  assert.equal(await gemsOf(app, alice), 0, "a refund is still heard");
});

test("a paid order keeps its place in the product's limit: no other checkout or receipt takes it, and its own grant lands", async () => {
  // A paid order whose grant was refused still counts toward its limit; otherwise a second checkout could charge the
  // player for the last one, and the first, paid, could then never be granted.
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "grant", item: "sword", amount: 5 }] } })).status, 200);
  const checkout = (provider: string) =>
    call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider, product: "starter" } });
  const first = await checkout("test");
  const id = first.body.order.id as string;
  const finished = await call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([finished.body.order.state, finished.body.grantRefused?.code], ["paid", "stack_limit"]);
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "consume", item: "sword", amount: 1 }] } })).status, 200);

  // The one starter pack is paid for: no second checkout starts, and no receipt is granted it.
  const second = await checkout("fake-web");
  assert.deepEqual([second.status, second.body.code, second.body.limit], [409, "product_limit", 1], JSON.stringify(second.body));
  const receipt = await redeem(app, alice, { tx: "starter-ios", product: "com.x.starter" });
  assert.deepEqual([receipt.status, receipt.body.code], [409, "product_limit"], JSON.stringify(receipt.body));
  // Its own grant, tried again, is not counted against itself.
  const granted = await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" });
  assert.deepEqual([granted.body.order.state, granted.body.grantRefused], ["granted", undefined], JSON.stringify(granted.body));
  assert.equal(await gemsOf(app, alice), 100);
});

test("a checkout the store confirms on its own keeps its place in the product's limit until the store says, however late", async () => {
  // The hold used to lapse after a day on our clock, so a second checkout could take the
  // last place while the first was paid at the store and its notice was still on the way (Stripe retries for days); the
  // first, paid, could then never be granted.
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const checkout = (provider: string) =>
    call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider, product: "starter" } });
  const first = await checkout("fake-web");
  assert.equal(first.status, 200, first.text);
  const firstId = first.body.order.id as string;

  at += 25 * 60 * 60 * 1000;
  // Older than a day, still open at the store: neither store takes its place.
  const second = await checkout("fake-web");
  assert.deepEqual([second.status, second.body.code], [409, "product_limit"], second.text);
  const third = await checkout("test");
  assert.deepEqual([third.status, third.body.code], [409, "product_limit"], third.text);

  // Its late notice grants what was paid for.
  at += 2 * 24 * 60 * 60 * 1000;
  const payment: VerifiedPayment = { transactionId: "cs_late", orderId: firstId, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } };
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId: firstId, payment }])).status, 200);
  const granted = await call(app, "GET", `/api/player/purchases/${firstId}`, { session: alice.session, scope: "editor" });
  assert.equal(granted.body.order.state, "granted", granted.text);
  assert.equal(await gemsOf(app, alice), 100);
});

test("a checkout the store confirms on its own frees its place when the store says it ended unpaid, however late", async () => {
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const checkout = () => call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } });
  const firstId = (await checkout()).body.order.id as string;
  at += 3 * 24 * 60 * 60 * 1000;
  assert.equal((await checkout()).body.code, "product_limit");
  // Its expiry, heard days late (a store retrying while we were down): the place is free again.
  assert.equal((await notify(app, webhookId, [{ type: "failed", orderId: firstId }])).status, 200);
  const read = await call(app, "GET", `/api/player/purchases/${firstId}`, { session: alice.session, scope: "editor" });
  assert.equal(read.body.order.state, "failed", read.text);
  const again = await checkout();
  assert.equal(again.status, 200, again.text);
});

test("a payment heard after its order ended is still granted, or kept as paid when the grant is refused", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const checkout = async () =>
    (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } })).body.order.id as string;
  const pay = (orderId: string, transactionId: string) =>
    notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId, orderId, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } } }]);
  const read = async (id: string) => (await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" })).body;

  // The store said it ended, then that it was paid: the money was taken, so the player gets it.
  const first = await checkout();
  assert.equal((await notify(app, webhookId, [{ type: "failed", orderId: first }])).status, 200);
  assert.equal((await read(first)).order.state, "failed");
  assert.equal((await pay(first, "cs_after_end")).status, 200);
  assert.deepEqual([(await read(first)).order.state, await gemsOf(app, alice)], ["granted", 100]);
  // Heard again: once.
  assert.equal((await pay(first, "cs_after_end")).status, 200);
  assert.equal(await gemsOf(app, alice), 100);
});

test("a late payment whose place was taken meanwhile is kept as paid with its transaction, for the studio to refund", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const checkout = async () =>
    (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } })).body.order.id as string;
  const pay = (orderId: string, transactionId: string) =>
    notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId, orderId, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } } }]);
  const first = await checkout();
  assert.equal((await notify(app, webhookId, [{ type: "failed", orderId: first }])).status, 200);
  const second = await checkout();
  assert.equal((await pay(second, "cs_second")).status, 200);
  assert.equal((await pay(first, "cs_first")).status, 200);
  const late = (await call(app, "GET", `/api/player/purchases/${first}`, { session: alice.session, scope: "editor" })).body;
  assert.deepEqual([late.order.state, late.order.transactionId, late.grantRefused?.code], ["paid", "cs_first", "product_limit"], JSON.stringify(late));
  assert.equal(await gemsOf(app, alice), 100);
  // Its refund at the store is recorded on it.
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "cs_first" }])).status, 200);
  assert.equal((await call(app, "GET", `/api/player/purchases/${first}`, { session: alice.session, scope: "editor" })).body.order.state, "refunded");
});

test("a second payment on one checkout is an order of its own: granted, and never dropped", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const { body } = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } });
  const orderId = body.order.id as string;
  const pay = (transactionId: string) =>
    notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId, orderId, sandbox: false, quantity: 1, paid: { amount: 499, currency: "USD" } } }]);
  for (const tx of ["cs_a", "cs_b", "cs_b", "cs_a"]) assert.equal((await pay(tx)).status, 200);
  const { orders } = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body;
  assert.deepEqual(orders.map((o: any) => [o.transactionId, o.state]).sort(), [["cs_a", "granted"], ["cs_b", "granted"]]);
  assert.equal(await gemsOf(app, alice), 1000);
});

test("a payment that is not what its checkout asked for is kept as paid and never granted by itself; the game's server may accept it", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup({ limits: { purchasesPerMinute: 100 } });
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  let paidWith = 0;
  const buy = async (asked: CheckoutAsked, charged: VerifiedPayment["charged"]) => {
    webAsked = asked;
    const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
    const payment: VerifiedPayment = { transactionId: `tx_${++paidWith}`, orderId, sandbox: false, quantity: 1, paid: { amount: 1, currency: "USD" }, ...(charged ? { charged } : {}) };
    const pay = () => notify(app, webhookId, [{ type: "paid", orderId, payment }]);
    assert.equal((await pay()).status, 200);
    const read = (await call(app, "GET", `/api/player/purchases/${orderId}`, { session: alice.session, scope: "editor" })).body;
    return { orderId, pay, read, transactionId: payment.transactionId };
  };
  const price: CheckoutAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const sku: CheckoutAsked = { sandbox: false, sku: "gems" };
  // What was asked for, however else the store describes it.
  assert.equal((await buy(price, { price: { amount: 499, currency: "USD" }, items: null })).read.order.state, "granted");
  assert.equal((await buy(sku, { price: { amount: 5, currency: "BRL" }, items: [{ sku: "gems", quantity: 1 }] })).read.order.state, "granted");
  assert.equal(await gemsOf(app, alice), 1000);
  // Anything else, or a store that does not say.
  for (const [asked, charged] of [
    [price, { price: { amount: 1, currency: "USD" }, items: null }],
    [price, { price: { amount: 499, currency: "VND" }, items: null }],
    [price, { price: null, items: null }],
    [price, undefined],
    [sku, { price: { amount: 499, currency: "USD" }, items: [{ sku: "cheap", quantity: 1 }] }],
    [sku, { price: null, items: [{ sku: "gems", quantity: 2 }] }],
    [sku, { price: null, items: [{ sku: "gems", quantity: 1 }, { sku: "cheap", quantity: 1 }] }],
    [sku, { price: null, items: null }],
  ] as const) {
    const { read, pay, orderId } = await buy(asked, charged as VerifiedPayment["charged"]);
    assert.deepEqual([read.order.state, read.grantRefused?.code, "asked" in read.order], ["paid", "payment_mismatch", false], JSON.stringify([asked, charged, read]));
    assert.equal((await pay()).status, 200, "heard again: the same");
    assert.equal((await call(app, "GET", `/api/player/purchases/${orderId}`, { session: alice.session, scope: "editor" })).body.order.state, "paid");
  }
  assert.equal(await gemsOf(app, alice), 1000, "none of them granted");

  const { orderId, pay } = await buy(price, { price: { amount: 1, currency: "USD" }, items: null });
  const grant = (body?: unknown) => call(app, "POST", `${alice.server}/purchases/${orderId}/grant`, { key: SECRET, scope: "editor", body });
  assert.deepEqual([(await grant()).body.order.state, (await grant({})).body.grantRefused.code], ["paid", "payment_mismatch"]);
  assert.deepEqual((await grant({ acceptAmount: "yes" })).body.code, "invalid_body");
  assert.deepEqual((await grant({ accept: true })).body.code, "unknown_field");
  assert.equal((await grant({ acceptAmount: true })).body.order.state, "granted");
  assert.equal(await gemsOf(app, alice), 1500);
  // The store says it again after the server accepted it: once.
  assert.equal((await pay()).status, 200);
  assert.deepEqual([(await grant({ acceptAmount: true })).body.order.state, await gemsOf(app, alice)], ["granted", 1500]);

  // One the studio does not accept is refunded at the store, and nothing is taken back.
  const refused = await buy(price, { price: { amount: 1, currency: "USD" }, items: null });
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: refused.transactionId }])).status, 200);
  assert.equal((await call(app, "GET", `/api/player/purchases/${refused.orderId}`, { session: alice.session, scope: "editor" })).body.order.state, "refunded");
  assert.equal(await gemsOf(app, alice), 1500);
});

test("a second payment on one checkout is held to what the checkout asked for too", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  webAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  const pay = (transactionId: string, amount: number) =>
    notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId, orderId, sandbox: false, quantity: 1, charged: { price: { amount, currency: "USD" }, items: null } } }]);
  for (const [tx, amount] of [["a", 499], ["b", 1], ["b", 1], ["c", 499]] as const) assert.equal((await pay(tx, amount)).status, 200);
  const { orders } = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body;
  assert.deepEqual(orders.map((o: any) => [o.transactionId, o.state]).sort(), [["a", "granted"], ["b", "paid"], ["c", "granted"]]);
  assert.equal(await gemsOf(app, alice), 1000);
});

test("a right payment after a wrong one on the same checkout is granted, not dropped", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  webAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  for (const [transactionId, amount] of [["wrong", 1], ["right", 499], ["right", 499]] as const) {
    const payment = { transactionId, orderId, sandbox: false, quantity: 1, charged: { price: { amount, currency: "USD" }, items: null } };
    assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment }])).status, 200);
  }
  const { orders } = (await call(app, "GET", "/api/player/purchases", { session: alice.session, scope: "editor" })).body;
  assert.deepEqual(orders.map((o: any) => [o.transactionId, o.state]).sort(), [["right", "granted"], ["wrong", "paid"]]);
  assert.equal(await gemsOf(app, alice), 500);
});

test("a checkout opened in a store's sandbox never grants in production, whatever its notice or the settings say later", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup();
  await configure(app, "production");
  const alice = await signIn(app, "alice", "production");
  webAsked = { sandbox: true, price: { amount: 499, currency: "USD" } };
  const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  const payment: VerifiedPayment = { transactionId: "tx", orderId, sandbox: false, quantity: 1, charged: { price: { amount: 499, currency: "USD" }, items: null } };
  assert.equal((await notify(app, await webhookIdOf(app, "fake-web", "production"), [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal((await call(app, "GET", `/api/player/purchases/${orderId}`, { session: alice.session })).body.order.state, "failed");
  assert.equal(await gemsOf(app, alice), 0);
});

test("the game's server lists the project's purchases across its players: by state, store, transaction or order, in pages", async (t) => {
  t.after(() => (webAsked = undefined));
  let at = Date.UTC(2026, 11, 1);
  const { app } = setup({ now: () => new Date((at += 1000)) });
  await configure(app);
  await configure(app, "staging");
  const [alice, bob] = [await signIn(app, "alice"), await signIn(app, "bob")];
  webAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const started = async (player: Player) =>
    (await call(app, "POST", "/api/player/purchases/checkout", { session: player.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  const wrong = await started(alice);
  const payment: VerifiedPayment = { transactionId: "tx_wrong", orderId: wrong, sandbox: false, quantity: 1, charged: { price: { amount: 1, currency: "USD" }, items: null } };
  assert.equal((await notify(app, await webhookIdOf(app, "fake-web"), [{ type: "paid", orderId: wrong, payment }])).status, 200);
  const granted = (await redeem(app, bob, { tx: "rcpt" })).body.order.id as string;
  const open = await started(bob);
  assert.equal((await redeem(app, await signIn(app, "alice", "staging"), { tx: "elsewhere" })).status, 200);

  const list = async (query = "", options: Options = {}) => call(app, "GET", `/api/server/purchases${query}`, { key: SECRET, scope: "editor", ...options });
  const ids = async (query = "") => (await list(query)).body.orders.map((o: any) => o.id);
  const all = await list();
  assert.deepEqual([all.status, all.body.next], [200, null], JSON.stringify(all.body));
  assert.deepEqual(all.body.orders.map((o: any) => [o.id, o.playerId, o.state, o.problem]), [
    [open, bob.playerId, "pending", null],
    [granted, bob.playerId, "granted", null],
    [wrong, alice.playerId, "paid", "payment_mismatch"],
  ]);
  assert.deepEqual(all.body.orders[2].asked, webAsked);
  assert.deepEqual(await ids("?state=paid"), [wrong]);
  assert.deepEqual(await ids("?provider=fake-receipt"), [granted]);
  assert.deepEqual(await ids("?transactionId=tx_wrong"), [wrong], "found without naming its store");
  assert.deepEqual(await ids("?transactionId=elsewhere"), [], "another scope's");
  assert.deepEqual([await ids(`?id=${open}`), await ids(`?id=ord_${"A".repeat(22)}`)], [[open], []]);

  const first = await list("?limit=2");
  assert.deepEqual(first.body.orders.map((o: any) => o.id), [open, granted]);
  const second = await list(`?limit=2&before=${encodeURIComponent(first.body.next)}`);
  assert.deepEqual([second.body.orders.map((o: any) => o.id), second.body.next], [[wrong], null]);
  for (const [query, code] of [
    ["?limit=0", "invalid_limit"], ["?limit=101", "invalid_limit"], ["?state=lost", "invalid_state"], ["?before=yesterday", "invalid_before"],
    ["?id=1", "invalid_order_id"], ["?transactionId=%0a", "invalid_transaction_id"], ["?player=x", "unknown_parameter"],
  ] as const) {
    const refused = await list(query);
    assert.deepEqual([refused.status, refused.body.code], [400, code], `${query} ${JSON.stringify(refused.body)}`);
  }
  assert.deepEqual((await list("?provider=nobody")).body.code, "unknown_provider");
  assert.equal((await list("", { key: PUBLIC, session: alice.session })).body.code, "secret_key_required");
  assert.equal((await call(app, "POST", "/api/server/purchases", { key: SECRET, scope: "editor", body: {} })).status, 405);
});

test("the dashboard lists purchases without saying whose they are, and can do nothing else with them", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup({ support: true });
  await configure(app);
  const alice = await signIn(app, "alice");
  const { order } = (await redeem(app, alice, { tx: "rcpt" })).body;
  const list = (key: string, query = "") => call(app, "GET", `/api/support/purchases${query}`, { key, scope: "editor" });
  const shown = await list(SUPPORT);
  assert.equal(shown.status, 200, shown.text);
  assert.deepEqual(shown.body.orders, [{ ...order, problem: null, asked: null }]);
  assert.ok(!shown.text.includes(alice.playerId) && !shown.text.includes("playerId"));
  assert.deepEqual((await list(SUPPORT, "?state=paid")).body.orders, []);
  assert.equal((await list(SUPPORT, `?id=${order.id}`)).body.orders.length, 1);
  // A grant made for one player's view, or any key, opens nothing here; and the grant opens no other purchase route.
  assert.equal((await list(SUPPORT_OF_PLAYER)).body.code, "grant_other_player");
  for (const key of [PUBLIC, SECRET, ADMIN]) assert.equal((await list(key)).body.code, "support_grant_required");
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call(app, method, "/api/support/purchases", { key: SUPPORT, scope: "editor", body: {} })).status, 405, method);
  assert.equal((await call(app, "GET", `/api/support/purchases/${order.id}`, { key: SUPPORT, scope: "editor" })).status, 404);
  for (const [method, path] of [["GET", "/api/server/purchases"], ["GET", `${alice.server}/purchases`], ["POST", `${alice.server}/purchases/${order.id}/refund`], ["POST", `${alice.server}/purchases/${order.id}/grant`]] as const) {
    assert.equal((await call(app, method, path, { key: SUPPORT, scope: "editor", body: method === "POST" ? {} : undefined })).body.code, "secret_key_required", path);
  }
});

test("a payment kept as paid because its grant was refused raises payment.stuck once, with why", async () => {
  const sent: { event_name: string; properties: Record<string, unknown> }[] = [];
  const { app } = setup({ analytics: { send: (_p, _pl, events) => void sent.push(...events), forget: () => {} } });
  await configure(app);
  const tracked = await call(app, "PUT", "/api/admin/events/analytics", { key: ADMIN, scope: "editor", body: { version: 1, track: [{ event: "payment.stuck" }, { event: "payment.paid" }] } });
  assert.equal(tracked.status, 200, tracked.text);
  const alice = await signIn(app, "alice");
  assert.equal((await call(app, "POST", `${alice.server}/inventory`, { key: SECRET, scope: "editor", body: { operations: [{ op: "grant", item: "sword", amount: 5 }] } })).status, 200);
  const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } })).body.order.id as string;
  const payment: VerifiedPayment = { transactionId: "cs", orderId, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } };
  for (let i = 0; i < 2; i++) assert.equal((await notify(app, await webhookIdOf(app, "fake-web"), [{ type: "paid", orderId, payment }])).status, 200);
  assert.equal((await call(app, "GET", `/api/player/purchases/${orderId}`, { session: alice.session, scope: "editor" })).body.order.state, "paid");
  assert.deepEqual(sent.map((e) => e.event_name), ["payment.stuck"]);
  const { product, provider, reason, amount, currency, sandbox } = sent[0].properties;
  assert.deepEqual([product, provider, reason, amount, currency, sandbox, sent[0].properties.order_id ?? sent[0].properties.orderId], ["starter", "fake-web", "stack_limit", 199, "USD", false, orderId]);
});

test("the operators are told once a day when payments go wrong in a way a studio cannot see: what, where and at which store, and nothing else", async (t) => {
  t.after(() => ((webAsked = undefined), (webRefusal = undefined)));
  const sent: OpsNotice[] = [];
  let taken = true;
  let at = Date.UTC(2026, 11, 1, 10);
  const { app } = setup({ now: () => new Date(at), limits: { purchasesPerMinute: 1000 }, opsNotices: { send: async (notice) => (sent.push(notice), taken) } });
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const start = async () => (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order?.id as string;
  const settle = () => new Promise((done) => setImmediate(done));
  const told = async () => (await settle(), sent.splice(0));
  const notice = (problem: string): unknown => ({ kind: "payments", projectId: "p1", provider: "fake-web", problem });

  // One payment that is not what was asked for: the first is enough, and one the website did not take is told again.
  webAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const mismatch = async (transactionId: string) => {
    const orderId = await start();
    await notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId, orderId, sandbox: false, quantity: 1 } }]);
  };
  taken = false;
  await mismatch("a");
  assert.deepEqual(await told(), [notice("mismatch")]);
  taken = true;
  await mismatch("b");
  await mismatch("c");
  assert.deepEqual(await told(), [notice("mismatch")]);
  webAsked = undefined;

  // A store that fails, or notifications that do not check out: a few are nothing, five in a day are told.
  webRefusal = new PaymentError(502, "store_unavailable", "down");
  for (let i = 0; i < 4; i++) await start();
  assert.deepEqual(await told(), []);
  for (let i = 0; i < 4; i++) await start();
  assert.deepEqual(await told(), [notice("store_failing")]);
  webRefusal = new PaymentError(400, "currency_unavailable", "the player's own");
  for (let i = 0; i < 6; i++) await start();
  webRefusal = undefined;
  for (let i = 0; i < 6; i++) await notify(app, webhookId, [], "another-secret");
  assert.deepEqual(await told(), [notice("notifications_refused")]);

  // The next day counts anew.
  at += 24 * 60 * 60_000;
  await notify(app, webhookId, [], "another-secret");
  assert.deepEqual(await told(), []);
  for (let i = 0; i < 4; i++) await notify(app, webhookId, [], "another-secret");
  assert.deepEqual(await told(), [notice("notifications_refused")]);
});

test("the operators are told when a store's notifications cannot be acted on", async () => {
  const sent: OpsNotice[] = [];
  let broken = false;
  const { app } = setup({
    opsNotices: { send: async (notice) => (sent.push(notice), true) },
    wrapInventory: (store) => ({
      ...store,
      findOrder: async (...args) => {
        if (broken) throw new Error("the database is away");
        return store.findOrder(...args);
      },
    }),
  });
  await configure(app);
  const webhookId = await webhookIdOf(app, "fake-web");
  broken = true;
  for (let i = 0; i < 5; i++) assert.equal((await notify(app, webhookId, [{ type: "failed", orderId: `ord_${"A".repeat(22)}` }])).status, 500);
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(sent, [{ kind: "payments", projectId: "p1", provider: "fake-web", problem: "notifications_failing" }]);
});

test("a store's settings are not removed while a purchase there is open, since its payment could never be granted, unless forced", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const start = async () => (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  const remove = (query = "") => call(app, "DELETE", `/api/admin/payments/fake-web${query}`, { key: ADMIN, scope: "editor" });
  const orderId = await start();
  const refused = await remove();
  assert.deepEqual([refused.status, refused.body.code], [409, "purchases_open"], refused.text);
  // Still there: the payment is heard and granted, and then nothing is open any more.
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId, payment: { transactionId: "t", orderId, sandbox: false, quantity: 1 } }])).status, 200);
  assert.equal(await gemsOf(app, alice), 500);
  // Another provider's open purchase is no reason.
  assert.equal((await call(app, "DELETE", "/api/admin/payments/fake-receipt", { key: ADMIN, scope: "editor" })).body.deleted, true);
  await start();
  assert.equal((await remove("?force=yes")).body.code, "invalid_parameter");
  assert.equal((await remove("?force=true")).body.deleted, true);
});

test("an account's export says what each purchase asked for and why one still waits", async (t) => {
  t.after(() => (webAsked = undefined));
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  webAsked = { sandbox: false, price: { amount: 499, currency: "USD" } };
  const orderId = (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "gems_500" } })).body.order.id as string;
  assert.equal((await notify(app, await webhookIdOf(app, "fake-web"), [{ type: "paid", orderId, payment: { transactionId: "t", orderId, sandbox: false, quantity: 1 } }])).status, 200);
  const exported = await call(app, "GET", `${alice.server}/export`, { key: SECRET, scope: "editor" });
  const [found] = exported.body.orders ?? exported.body.purchases ?? [];
  assert.deepEqual([found?.id, found?.asked, found?.problem], [orderId, webAsked, "payment_mismatch"], exported.text.slice(0, 400));
});

test("an abandoned web checkout gives its place back once the store has closed its page, and never before", async () => {
  // A store that says nothing of a page the player just closed (Xsolla) held a limited product's place for good.
  abandoned.length = 0;
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app, db } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const checkout = () => call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } });
  const first = await checkout();
  const firstId = first.body.order.id as string;
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM player_orders").all()).includes("page-token"), "the page's token is kept sealed");

  at += 23 * 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 0, "a player may still be paying");
  assert.equal((await checkout()).body.code, "product_limit");

  try {
    // The store cannot be asked, then says a payment has begun: the place stays held both times.
    at += 2 * 60 * 60 * 1000;
    webAbandon = "down";
    assert.equal(await app.retryFulfillments(), 1);
    assert.equal((await checkout()).body.code, "product_limit", "an unheard store frees nothing");
    webAbandon = "open";
    at += 2 * 60 * 60 * 1000;
    assert.equal(await app.retryFulfillments(), 1);
    assert.equal((await checkout()).body.code, "product_limit", "a payment begun keeps its place");

    // Closed at the store: nobody can pay on that page any more.
    webAbandon = "ended";
    at += 25 * 60 * 60 * 1000;
    assert.equal(await app.retryFulfillments(), 1);
  } finally {
    webAbandon = "ended";
  }
  assert.deepEqual(abandoned, Array(3).fill(`page-token-${firstId}`));
  const read = await call(app, "GET", `/api/player/purchases/${firstId}`, { session: alice.session, scope: "editor" });
  assert.equal(read.body.order.state, "failed", read.text);
  const again = await checkout();
  assert.equal(again.status, 200, again.text);
});

test("a checkout that can never be closed is given up on: its store's settings are gone, or its page is long dead", async () => {
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const checkout = async () => (await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } })).body;
  await checkout();
  try {
    webAbandon = "down";
    let asked = 0;
    for (let day = 0; day < 20; day++) {
      at += 24 * 60 * 60 * 1000;
      asked += await app.retryFulfillments();
    }
    assert.ok(asked >= 10 && asked <= 16, `asked about once a day, then no more: ${asked}`);
    assert.equal((await checkout()).order?.state, "pending", "its place is free again");
  } finally {
    webAbandon = "ended";
  }
});

/**
 * A store that takes the money when we ask it to (Steam): `finish` captures, `settle` only looks. `capture` decides
 * what the store does; what it took is in `captured`.
 */
const captured = new Map<string, string>();
let captureThen: "answer" | "die" = "answer";
const captureStore: PaymentProvider = {
  id: "fake-capture",
  title: "Fake capture store",
  flow: "checkout",
  platforms: ["desktop"],
  settings: [],
  productSchema: { type: "object", additionalProperties: false, properties: {} },
  validateProduct: () => [],
  async checkout(_ctx, order) {
    return { next: { type: "steam_overlay" }, storeRef: `cap_${order.id}` };
  },
  async finish(ctx, order) {
    captured.set(order.id, `tx_${order.id}`);
    if (captureThen === "die") throw new Error("the connection broke after the store took the money");
    return this.settle!(ctx, order);
  },
  async settle(_ctx, order) {
    const transactionId = captured.get(order.id);
    return transactionId ? { transactionId, orderId: order.id, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } } : "pending";
  },
};
async function captureSetup(options: Parameters<typeof setup>[0] = {}) {
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const made = setup({ ...options, now: () => new Date(at), providers: [captureStore] });
  const { app } = made;
  const catalog = { ...CATALOG, products: CATALOG.products.map((p) => ({ ...p, stores: { "fake-capture": {} } })) };
  assert.equal((await call(app, "PUT", "/api/admin/items", { key: ADMIN, scope: "editor", body: catalog })).status, 200);
  assert.equal((await call(app, "PUT", "/api/admin/payments/fake-capture", { key: ADMIN, scope: "editor", body: { enabled: true } })).status, 200);
  const alice = await signIn(app, "alice");
  const started = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-capture", product: "starter" } });
  assert.equal(started.status, 200, started.text);
  const id = started.body.order.id as string;
  return {
    ...made,
    alice,
    id,
    later: (ms: number) => void (at += ms),
    finish: () => call(app, "POST", `/api/player/purchases/${id}/finish`, { session: alice.session, scope: "editor", body: {} }),
    state: async () => (await call(app, "GET", `${alice.server}/purchases`, { key: SECRET, scope: "editor" })).body.orders.find((o: any) => o.id === id)?.state,
  };
}

test("money a store took just before we failed is granted by the sweep, once, without the client", async () => {
  for (const failure of ["the store's answer is lost", "our database is down"] as const) {
    captured.clear();
    let down = false;
    const s = await captureSetup({
      wrapInventory: (store) => ({
        ...store,
        apply: async (...args) => {
          if (down && args[3].completeOrder) throw new Error("the database went away");
          return store.apply(...args);
        },
      }),
    });
    captureThen = failure === "the store's answer is lost" ? "die" : "answer";
    down = failure === "our database is down";
    assert.ok((await s.finish()).status >= 500, failure);
    captureThen = "answer";
    down = false;
    assert.equal(await s.state(), "pending");
    assert.equal(await s.app.retryFulfillments(), 0, "the request's own try comes first");
    s.later(6 * 60_000);
    assert.equal(await s.app.retryFulfillments(), 1, failure);
    assert.deepEqual([await s.state(), await gemsOf(s.app, s.alice)], ["granted", 100], failure);
    s.later(60 * 60_000);
    assert.equal(await s.app.retryFulfillments(), 0, "and never again");
  }
});

test("a finish that went through owes the sweep nothing, and one the store never charged is left as it is", async () => {
  captured.clear();
  const done = await captureSetup();
  assert.equal((await done.finish()).body.order.state, "granted");
  done.later(6 * 60_000);
  assert.equal(await done.app.retryFulfillments(), 0);

  const lost = await captureSetup();
  captureThen = "die";
  assert.ok((await lost.finish()).status >= 500);
  captureThen = "answer";
  captured.clear();
  let asked = 0;
  for (let i = 0; i < 10; i++) {
    lost.later(12 * 60 * 60_000);
    asked += await lost.app.retryFulfillments();
  }
  assert.ok(asked >= 1 && asked <= 6, `given up on after a few days: ${asked}`);
  assert.deepEqual([await lost.state(), await gemsOf(lost.app, lost.alice)], ["failed", 0]);
});

test("money taken by a store for an account deleted meanwhile grants nothing to the id's next account", async () => {
  captured.clear();
  const s = await captureSetup();
  captureThen = "die";
  await s.finish();
  captureThen = "answer";
  assert.equal((await call(s.app, "DELETE", "/api/player", { session: s.alice.session, scope: "editor" })).status, 200);
  const again = await signIn(s.app, "alice");
  s.later(6 * 60_000);
  assert.equal(await s.app.retryFulfillments(), 0);
  assert.equal(await gemsOf(s.app, again), 0);
});

test("a web checkout that was paid is never closed at the store", async () => {
  abandoned.length = 0;
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const webhookId = await webhookIdOf(app, "fake-web");
  const { body } = await call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "fake-web", product: "starter" } });
  const id = body.order.id as string;
  const payment: VerifiedPayment = { transactionId: "cs_paid", orderId: id, sandbox: false, quantity: 1, paid: { amount: 199, currency: "USD" } };
  assert.equal((await notify(app, webhookId, [{ type: "paid", orderId: id, payment }])).status, 200);
  at += 25 * 60 * 60 * 1000;
  assert.equal(await app.retryFulfillments(), 1);
  assert.equal(await app.retryFulfillments(), 0, "looked at once, and forgotten");
  assert.deepEqual(abandoned, []);
  const read = await call(app, "GET", `/api/player/purchases/${id}`, { session: alice.session, scope: "editor" });
  assert.equal(read.body.order.state, "granted", read.text);
});

test("a checkout finished through us (the store captures only when we ask) still lapses after a day: we check the limit before capturing", async () => {
  let at = Date.parse("2026-12-10T12:00:00.000Z");
  const { app } = setup({ now: () => new Date(at) });
  await configure(app);
  const alice = await signIn(app, "alice");
  const checkout = () => call(app, "POST", "/api/player/purchases/checkout", { session: alice.session, scope: "editor", body: { provider: "test", product: "starter" } });
  const firstId = (await checkout()).body.order.id as string;
  assert.equal((await checkout()).body.code, "product_limit");
  at += 25 * 60 * 60 * 1000;
  const second = await checkout();
  assert.equal(second.status, 200, second.text);
  const secondId = second.body.order.id as string;
  assert.equal((await call(app, "POST", `/api/player/purchases/${secondId}/finish`, { session: alice.session, scope: "editor", body: { approve: true } })).body.order.state, "granted");
  // The old one finished now: refused before the store is asked to capture anything.
  const late = await call(app, "POST", `/api/player/purchases/${firstId}/finish`, { session: alice.session, scope: "editor", body: { approve: true } });
  assert.deepEqual([late.status, late.body.code], [409, "product_limit"], late.text);
  assert.equal(await gemsOf(app, alice), 100);
});

test("a deleted account's orders are gone and its export listed them before", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  const bought = await redeem(app, alice, { tx: "d-1" });
  const exported = await call(app, "GET", "/api/player/export", { session: alice.session, scope: "editor" });
  assert.deepEqual(exported.body.orders.map((o: any) => o.id), [bought.body.order.id]);
  assert.equal((await call(app, "DELETE", alice.server, { key: SECRET, scope: "editor" })).status, 200);
  assert.deepEqual((await call(app, "GET", `${alice.server}/purchases`, { key: SECRET, scope: "editor" })).body.orders, []);
  // Nothing of the deleted account is left to answer a refund of it.
  const webhookId = await webhookIdOf(app, "fake-receipt");
  assert.equal((await notify(app, webhookId, [{ type: "refunded", transactionId: "d-1" }])).status, 200);
});

test("a receipt redeemed before its account was deleted never grants again: not to another account, not to the same id signed in again", async () => {
  const { app } = setup();
  await configure(app);
  const alice = await signIn(app, "alice");
  assert.equal((await redeem(app, alice, { tx: "replay-1" })).status, 200);
  assert.equal((await call(app, "DELETE", alice.server, { key: SECRET, scope: "editor" })).status, 200);
  const bob = await signIn(app, "bob");
  const onBob = await redeem(app, bob, { tx: "replay-1" });
  assert.deepEqual([onBob.status, onBob.body.code, onBob.body.order], [409, "receipt_used", undefined]);
  const aliceAgain = await signIn(app, "alice");
  const onAlice = await redeem(app, aliceAgain, { tx: "replay-1" });
  assert.deepEqual([onAlice.status, onAlice.body.code], [409, "receipt_used"]);
  assert.deepEqual([await gemsOf(app, bob), await gemsOf(app, aliceAgain)], [0, 0]);
});

test("a purchase still in flight when its account is deleted lands nothing: no order, no grant", async () => {
  let hold: Promise<void> | null = null;
  let reached: () => void = () => {};
  const atStore = new Promise<void>((resolve) => (reached = resolve));
  const { app } = setup({
    wrapInventory: (s) => ({
      ...s,
      apply: async (...args) => {
        if (args[3].order && hold) {
          reached();
          await hold;
        }
        return s.apply(...args);
      },
    }),
  });
  await configure(app);
  const alice = await signIn(app, "alice");
  let release: () => void = () => {};
  hold = new Promise((resolve) => (release = resolve));
  const inFlight = redeem(app, alice, { tx: "late-1" });
  await atStore;
  assert.equal((await call(app, "DELETE", alice.server, { key: SECRET, scope: "editor" })).status, 200);
  release();
  const late = await inFlight;
  assert.ok([409, 410].includes(late.status), JSON.stringify(late.body));
  assert.deepEqual((await call(app, "GET", `${alice.server}/purchases`, { key: SECRET, scope: "editor" })).body.orders, []);
  assert.equal(await gemsOf(app, alice), 0);
});

test("the return page of a web checkout is static, and says nothing of the request", async () => {
  const { app } = setup();
  const res = await call(app, "GET", "/payments/done?session=<script>", { key: null });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.ok(res.text.includes("return to the game") && !res.text.includes("<script>"));
  // A store sends a player who cancelled here too.
  assert.doesNotMatch(res.text, /done|thank|success|complete/i);
});
