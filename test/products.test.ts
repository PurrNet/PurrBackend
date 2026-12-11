import assert from "node:assert/strict";
import { test } from "node:test";
import { createCatalogReader, ITEMS_SCHEMA, itemsSchemaFor, MAX_PRODUCTS, validateItems } from "../src/items.ts";
import { testProvider } from "../src/payments/test.ts";
import type { PaymentProvider } from "../src/payments/types.ts";

// Products: what real money buys, beside the items in the catalog.

const ITEMS = [
  { name: "gems", kind: "currency" },
  { name: "gold", kind: "currency" },
  { name: "sword", maxStack: 5 },
  { name: "pack", contents: { gold: 10 } },
  { name: "boost", duration: 3600 },
  { name: "rune", instanced: true, maxStack: 10 },
  { name: "relic", entity: "characters" },
];
const GEMS = { id: "gems_500", title: "500 gems", grants: { gems: 500 }, prices: { USD: 499, EUR: 459 }, stores: { test: {} } };
const catalog = (...products: unknown[]) => ({ version: 1, items: ITEMS, products });
/** A receipt store whose entry names the store's product id, as Apple and Google do. */
const receiptStore: PaymentProvider = {
  ...testProvider,
  id: "fake-receipt",
  flow: "receipt",
  sandboxOnly: undefined,
  productSchema: { type: "object", additionalProperties: false, required: ["productId"], properties: { productId: { type: "string" } } },
  validateProduct: (entry) =>
    typeof entry === "object" && entry !== null && typeof (entry as { productId?: unknown }).productId === "string" ? [] : [{ field: "productId", message: "required" }],
  storeProductId: (entry) => String(entry.productId),
  redeem: async () => {
    throw new Error("not called");
  },
};
const providers = [testProvider, receiptStore];
const problemsOf = (input: unknown, options = {}) => {
  const checked = validateItems(input, options);
  return checked.ok ? [] : checked.problems.map((p) => p.path);
};

test("a currency bought with money is marked paid, so a shop can show an item's real-money value; only a currency", () => {
  const items = (patch: Record<string, unknown>) => [{ name: "gems", kind: "currency", ...patch }, { name: "sword", maxStack: 5 }];
  const ok = validateItems({ version: 1, items: items({ paid: true }) });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal(ok.catalog.items[0].paid, true);
  const plain = validateItems({ version: 1, items: items({}) });
  assert.ok(plain.ok && plain.catalog.items[0].paid === undefined, "left out: not paid, and not written back");
  const onItem = validateItems({ version: 1, items: [{ name: "sword", maxStack: 5, paid: true }] });
  assert.ok(!onItem.ok && onItem.problems.some((p) => p.path === "/items/0/paid"));
  const notBool = validateItems({ version: 1, items: items({ paid: "yes" }) });
  assert.ok(!notBool.ok && notBool.problems.some((p) => p.path === "/items/0/paid"));
  const schemaItem = (ITEMS_SCHEMA as any).properties.items.items.properties;
  assert.equal(schemaItem.paid.type, "boolean");
});

test("the catalog schema publishes products, with every provider's product schema under stores", () => {
  const products = ITEMS_SCHEMA.properties.products;
  assert.equal(products.maxItems, MAX_PRODUCTS);
  assert.deepEqual(Object.keys(products.items.properties).sort(), ["description", "grants", "id", "limit", "prices", "stores", "title"]);
  for (const field of Object.values(products.items.properties) as { title?: string; description?: string }[]) {
    assert.ok(field.title && field.description, "every field has a title and a description");
  }
  assert.deepEqual(products.items.properties.stores.properties.test, testProvider.productSchema);
  const withReceipt = itemsSchemaFor(providers).properties.products.items.properties.stores.properties;
  assert.deepEqual(Object.keys(withReceipt).sort(), ["fake-receipt", "test"]);
});

test("a valid product is kept with only the fields it was given; a catalog without products reads back without them", () => {
  const checked = validateItems(catalog(GEMS, { id: "starter", title: "Starter", description: "d", grants: { gems: 100, sword: 1 }, limit: 1, prices: { USD: 199 }, stores: { test: {} } }));
  assert.ok(checked.ok, JSON.stringify(checked));
  assert.deepEqual(checked.catalog.products?.[0], GEMS);
  assert.equal(checked.catalog.products?.[1].limit, 1);
  const none = validateItems({ version: 1, items: ITEMS });
  assert.ok(none.ok);
  assert.equal("products" in none.catalog, false);
});

test("a product's fields are bounded and named in each problem", () => {
  const bad = (patch: Record<string, unknown>) => problemsOf(catalog({ ...GEMS, ...patch }));
  assert.deepEqual(bad({ id: "no spaces" }), ["/products/0/id"]);
  assert.deepEqual(bad({ title: "" }), ["/products/0/title"]);
  assert.deepEqual(bad({ title: "x".repeat(81) }), ["/products/0/title"]);
  assert.deepEqual(bad({ title: "line\nbreak" }), ["/products/0/title"]);
  assert.deepEqual(bad({ description: "x".repeat(201) }), ["/products/0/description"]);
  assert.deepEqual(bad({ grants: {} }), ["/products/0/grants"]);
  assert.deepEqual(bad({ grants: { gems: 0 } }), ["/products/0/grants/gems"]);
  assert.deepEqual(bad({ grants: { nope: 1 } }), ["/products/0/grants/nope"]);
  assert.deepEqual(bad({ prices: { usd: 1 } }), ["/products/0/prices"]);
  assert.deepEqual(bad({ prices: { USD: 0 } }), ["/products/0/prices/USD"]);
  assert.deepEqual(bad({ prices: { USD: 1_000_000_001 } }), ["/products/0/prices/USD"]);
  assert.deepEqual(bad({ prices: { USD: 1.5 } }), ["/products/0/prices/USD"]);
  assert.deepEqual(bad({ limit: 0 }), ["/products/0/limit"]);
  assert.deepEqual(bad({ limit: 1001 }), ["/products/0/limit"]);
  assert.deepEqual(bad({ stores: {} }), ["/products/0/stores"]);
  assert.deepEqual(bad({ extra: 1 }), ["/products/0/extra"]);
  const tooManyGrants = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`c${i}`, 1]));
  assert.deepEqual(problemsOf({ version: 1, items: Object.keys(tooManyGrants).map((name) => ({ name, kind: "currency" })), products: [{ ...GEMS, grants: tooManyGrants }] }), ["/products/0/grants"]);
  const prices = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`A${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, 1]));
  assert.deepEqual(bad({ prices }), ["/products/0/prices"]);
  assert.deepEqual(problemsOf(catalog(GEMS, GEMS)), ["/products/1/id"], "each id once");
  assert.deepEqual(problemsOf(catalog(...Array.from({ length: MAX_PRODUCTS + 1 }, (_, i) => ({ ...GEMS, id: `p${i}` })))), ["/products"]);
  assert.deepEqual(problemsOf({ version: 1, items: ITEMS, products: {} }), ["/products"]);
});

test("a product grants plain per-player items only: never a bundle, a timed, instanced, per-entity or pass item", () => {
  for (const item of ["pack", "boost", "rune", "relic"]) {
    assert.deepEqual(problemsOf(catalog({ ...GEMS, grants: { [item]: 1 } })), [`/products/0/grants/${item}`], item);
  }
  const withPass = { version: 1, items: [...ITEMS, { name: "s1.pass" }, { name: "xp" }], passes: [{ season: "s1", stat: "xp", pass: "s1.pass", tiers: [{ at: 1, free: { gold: 1 } }] }], products: [{ ...GEMS, grants: { "s1.pass": 1 } }] };
  assert.deepEqual(problemsOf(withPass), ["/products/0/grants/s1.pass"]);
});

test("a store is a provider of the registry, refused by name otherwise, and each entry is judged by its provider", () => {
  assert.deepEqual(problemsOf(catalog({ ...GEMS, stores: { nowhere: {} } })), ["/products/0/stores/nowhere"]);
  // The test store sells at the product's own prices: without them, its entry is refused.
  const { prices: _, ...noPrices } = GEMS;
  assert.deepEqual(problemsOf(catalog(noPrices)), ["/products/0/stores/test"]);
  assert.deepEqual(problemsOf(catalog({ ...GEMS, stores: { test: { sku: "x" } } })), ["/products/0/stores/test/sku"]);
  // A receipt store names its own product id; it needs no price of ours.
  assert.deepEqual(problemsOf(catalog({ ...noPrices, stores: { "fake-receipt": { productId: "com.x.gems" } } }), { providers }), []);
  assert.deepEqual(problemsOf(catalog({ ...noPrices, stores: { "fake-receipt": {} } }), { providers }), ["/products/0/stores/fake-receipt/productId"]);
});

test("a stored catalog naming a provider this build no longer has still reads, without that store", () => {
  const stored = JSON.stringify(catalog({ ...GEMS, stores: { test: {}, "fake-receipt": { productId: "com.x.gems" } } }));
  const withBoth = createCatalogReader(4, providers)(stored);
  assert.ok(withBoth.ok);
  assert.deepEqual(Object.keys(withBoth.catalog.products?.[0].stores ?? {}).sort(), ["fake-receipt", "test"]);
  // The receipt provider's code is gone: its entry is dropped, and the items and the rest of the product stay usable.
  const testOnly = createCatalogReader(4, [testProvider])(stored);
  assert.ok(testOnly.ok);
  assert.deepEqual(Object.keys(testOnly.catalog.products?.[0].stores ?? {}), ["test"]);
  assert.equal(testOnly.catalog.items.length, ITEMS.length);
  // A replacement naming it is refused by name: nothing silently ignored on the way in.
  assert.deepEqual(problemsOf(JSON.parse(stored), { providers: [testProvider] }), ["/products/0/stores/fake-receipt"]);
});
