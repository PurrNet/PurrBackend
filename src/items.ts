// Item definitions: the project's catalog of what a player, or one of a player's entities, can hold (a sword, a
// potion) and the currencies it is paid with (gold, gems). Holders keep stacks: an item and a count.
//
// Defined here once, as data, like the stat definitions (`stats.ts`): the JSON Schema below is what the service
// publishes (`GET /api/schema/items`), what an editor builds its form from, and what `validateItems` enforces. A
// field that is not in the schema does not exist. Add a field to the schema with a description first, then to the
// validator; `test/inventory.test.ts` fails if the two disagree about which fields exist.
//
// `applyInventory` is the one rule of a change to an inventory: the stores call it inside their atomic step.

import { ENTITY_TYPE_RE } from "./policy.ts";
import { randomBytes } from "node:crypto";
import {
  MAX_INSTANCES_PER_HOLDER,
  SEASON_CLAIM_DAYS,
  type InventoryChange,
  type InventoryGrant,
  type InventoryHistoryOp,
  type InventoryOperation,
  type PurchasePeriod,
} from "./ports.ts";
import { periodOf } from "./stats.ts";
import { PAYMENT_PROVIDERS } from "./payments/registry.ts";
import type { PaymentProvider } from "./payments/types.ts";

export type ItemKind = "item" | "currency";
export type ItemConsumer = "server" | "player";
export type { PurchasePeriod };

/** At most `count` of an item bought by one holder in each `per` period. */
export interface PurchaseLimit {
  count: number;
  per: PurchasePeriod;
}

export interface ItemDefinition {
  name: string;
  kind: ItemKind;
  /** The most of it one holder may have: 1 to 2^53 - 1. */
  maxStack: number;
  /** What one costs, by currency of the catalog kept at the same level; none: it is only ever granted. */
  price?: Record<string, number>;
  /** Who may take it away: the game's server only, or the player's own client too. */
  consume: ItemConsumer;
  /**
   * The entity type it is kept per (a name the access policy declares under `entities`); none: per player.
   * An item is one or the other, never both: a player's inventory never holds an item kept per entity.
   */
  entity?: string;
  description?: string;
  /**
   * A timed item: holding it means "active until `expiresAt`"; each one granted or bought adds this many seconds.
   * Never on a currency or a bundle.
   */
  duration?: number;
  /** A bundle: buying or granting one grants these instead, by item of the same level; a bundle is never held. */
  contents?: Record<string, number>;
  /** Consuming one grants these, by item of the same level, in the same step. */
  consumeGrants?: Record<string, number>;
  /** How many one holder may buy per period; only an item with a price. */
  purchaseLimit?: PurchaseLimit;
  /**
   * Each unit held is an instance with its own id and data (gear with stats). Only ever `true` when set: left out
   * means not instanced. Never on a currency, a timed item or a bundle.
   */
  instanced?: true;
  /** The data a new instance starts with: a JSON object of at most `MAX_INSTANCE_DATA_BYTES`. Instanced items only. */
  data?: Record<string, unknown>;
  /**
   * May be in a trade offer (`trading`). Only ever `true` when set. Never on a timed item, a bundle, a pass item or an
   * item kept per entity (trades are between players).
   */
  tradable?: true;
  /** A currency players buy with real money: a shop shows real-money values for it. Only ever `true` when set. */
  paid?: true;
  /**
   * Left out of the catalog players read, and never bought (`listed` in the schema). Only ever `false` when set: left
   * out means listed. Held, granted, consumed and traded as before.
   */
  listed?: false;
}

/** Whether players read an item in the catalog, and may buy it by its price. */
export function itemListed(definition: ItemDefinition): boolean {
  return definition.listed !== false;
}

/** Who may trade with whom: nobody, mutual friends, or any player of the project and scope. */
export type TradeWith = "none" | "friends" | "anyone";

/** The studio's rules for direct trade offers between players. */
export interface TradingSettings {
  with: TradeWith;
  /** `server`: an accepted trade waits until the game's server approves it (it is re-checked then). */
  approval: "none" | "server";
  /** Seconds an accepted trade waits for approval, from the accept. */
  approvalWindow: number;
  /** Seconds what a player received in a trade cannot be traded on, or consumed or spent by the player. */
  hold: number;
  /** Open offers one player may have sent at a time. */
  maxOpenOffers: number;
  /** Of those, how many to the same other player. */
  maxOffersPerPair: number;
  /** Lines one side of an offer may have. */
  maxLines: number;
  /** Seconds an offer stays open when the sender asks for nothing else, and the longest it may ask for. */
  offerTtl: number;
  /** Per item: the most one player may send in trades per UTC day. Only tradable items. */
  dailyLimit?: Record<string, number>;
  /** Whether currencies may be traded at all (each still needs `tradable`). */
  currencies: boolean;
}

/** One tier of a battle pass: unlocked once the pass's stat reaches `at`; its rewards, by item. */
export interface PassTier {
  at: number;
  /** For every holder who unlocked it. */
  free?: Record<string, number>;
  /** For a holder of the pass. */
  premium?: Record<string, number>;
}

/**
 * A battle pass for one season of the calendar (seasons.ts): a holder's value of `stat` in that season unlocks
 * tiers of rewards; the holders of the `pass` item get the premium ones too. Kept at the level of its pass item (per
 * player, or per entity type); one per season per level.
 */
export interface PassDefinition {
  season: string;
  stat: string;
  pass: string;
  tiers: PassTier[];
}

/**
 * What real money buys: a product sold in one or more stores, each store entry checked by
 * its provider (`PaymentProvider.validateProduct`). Buying one grants `grants` once per unit bought.
 */
export interface ProductDefinition {
  id: string;
  title: string;
  description?: string;
  /** Per-player items of the catalog and amounts: plain items and currencies only (no bundle, timed, instanced or pass item). */
  grants: Record<string, number>;
  /** The product's own prices, by ISO 4217 code, in minor units: what checkout stores that take our price charge. */
  prices?: Record<string, number>;
  /** Purchases per player, ever. */
  limit?: number;
  /** Each store it is sold in, by provider id: that provider's entry. */
  stores: Record<string, Record<string, unknown>>;
}

export interface ItemCatalog {
  version: 1;
  items: ItemDefinition[];
  /** Kept only when given, so a catalog without products reads back as it was written. */
  products?: ProductDefinition[];
  /** Kept only when given (an empty list included), so a catalog without passes reads back as it was written. */
  passes?: PassDefinition[];
  /** Kept only when given, every default filled in; left out, nothing is traded (`tradingOf`). */
  trading?: TradingSettings;
}

export const MAX_ITEMS = 200;
/** Counts, amounts and prices are integers that JSON (a double) carries exactly: 1 to 2^53 - 1. */
export const MAX_ITEM_COUNT = Number.MAX_SAFE_INTEGER;
/** Currencies one price may name. */
export const MAX_PRICE_CURRENCIES = 4;
const MAX_DESCRIPTION = 200;
/** A timed item's `duration`, in seconds: a minute to ten years. Ten years is also the most one holder may have ahead. */
export const MIN_ITEM_DURATION = 60;
export const MAX_ITEM_DURATION = 315_360_000;
/** Items a bundle's `contents`, or an item's `consumeGrants`, may name. */
export const MAX_GRANT_ENTRIES = 10;
/** The highest `purchaseLimit.count`. */
export const MAX_PURCHASE_LIMIT = 1000;
/** An instance's data, and an instanced item's `data`, as JSON text in UTF-8: at most 4 KB. */
export const MAX_INSTANCE_DATA_BYTES = 4096;
/**
 * Instances one request may create, across all its operations (bundles and consumeGrants included), and instance
 * ids it may name; also the most of an instanced item one bundle or one consumed item grants.
 */
export const MAX_INSTANCES_PER_REQUEST = 25;
/** An instance id: `ins_` and 16 random bytes, base64url (as entity ids are `ent_`). */
export const INSTANCE_ID_RE = /^ins_[A-Za-z0-9_-]{22}$/;
/** Battle passes one catalog may define, and tiers one pass may have. */
export const MAX_PASSES = 20;
export const MAX_PASS_TIERS = 100;
/** The trading settings' bounds: a hold of at most 30 days, offers open 5 minutes to 7 days, 1-50 open, 1-10 lines a side. */
export const MAX_TRADE_HOLD = 30 * 86400;
export const MAX_OPEN_OFFERS = 50;
export const MAX_TRADE_LINES = 10;
export const MIN_OFFER_TTL = 300;
export const MAX_OFFER_TTL = 7 * 86400;
/** Products one catalog may define; a product's title, currencies and highest price (minor units). */
export const MAX_PRODUCTS = 50;
export const MAX_PRODUCT_TITLE = 80;
export const MAX_PRODUCT_CURRENCIES = 40;
export const MAX_PRODUCT_PRICE = 1_000_000_000;
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;
const PRODUCT_FIELDS = ["id", "title", "description", "grants", "prices", "limit", "stores"];
const TRADE_WITH: readonly TradeWith[] = ["none", "friends", "anyone"];
const TRADE_APPROVAL: readonly TradingSettings["approval"][] = ["none", "server"];

/** What a catalog without `trading` means: nobody trades. Each field is also the default of a field left out. */
export const DEFAULT_TRADING: Readonly<TradingSettings> = Object.freeze({
  with: "none",
  approval: "none",
  approvalWindow: 3600,
  hold: 0,
  maxOpenOffers: 10,
  maxOffersPerPair: 3,
  maxLines: 10,
  offerTtl: 86400,
  currencies: true,
});

/** A catalog's trading settings, the defaults when it has none (trading off). */
export function tradingOf(catalog: Readonly<ItemCatalog>): Readonly<TradingSettings> {
  return catalog.trading ?? DEFAULT_TRADING;
}

/** A new instance id: 128 random bits, so ids are never guessed and never collide. */
export function newInstanceId(): string {
  return `ins_${randomBytes(16).toString("base64url")}`;
}
/** The service's name rule, as for data keys, file names and stats. */
const ITEM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const KINDS: readonly ItemKind[] = ["item", "currency"];
const CONSUMERS: readonly ItemConsumer[] = ["server", "player"];
const PURCHASE_PERIODS: readonly PurchasePeriod[] = ["ever", "daily", "weekly", "monthly"];

/** The period key of `at` for a purchase limit: the stats' `periodOf`, so a daily limit and a daily stat agree. */
export function purchasePeriodOf(per: PurchasePeriod, at: Date): string {
  return periodOf(per === "ever" ? "never" : per, at);
}

/** What a project has without configuring anything: no items, so every inventory is empty. */
export const DEFAULT_ITEMS: ItemCatalog = { version: 1, items: [] };

/** Each battle pass of a catalog by its pass item's name (an item is the pass of one battle pass at most). */
export function passesOf(catalog: Readonly<ItemCatalog>): Map<string, PassDefinition> {
  return new Map((catalog.passes ?? []).map((pass) => [pass.pass, pass]));
}

/** Whether an item is kept at this level: per player (`undefined`) or per entity of one type. */
export function itemIsOf(definition: ItemDefinition, entityType: string | undefined): boolean {
  return (definition.entity ?? undefined) === entityType;
}

/**
 * Whether the stacks held of an item survive its definition being replaced by `after`: only when it keeps its
 * name and what it is kept per. Kept per something else, the old stacks belong to holders that no longer hold it,
 * so they go. The one rule for a replacement and for its check.
 */
export function itemStacksCarryOver(before: ItemDefinition, after: ItemDefinition): boolean {
  // A stack and a timed item's row are not the same thing, a bundle is never held, and a count is not a set of
  // instances: an item that becomes or stops being timed, a bundle, or instanced starts over too.
  return (
    before.name === after.name &&
    before.entity === after.entity &&
    (before.duration === undefined) === (after.duration === undefined) &&
    (before.contents === undefined) === (after.contents === undefined) &&
    (before.instanced === true) === (after.instanced === true)
  );
}

/** The schema of `products`, each provider's product schema under `stores` (published inside the items schema). */
function productsSchema(providers: readonly PaymentProvider[]) {
  return {
    type: "array",
    title: "Products",
    description: `What real money buys: each product is sold in one or more payment stores (the providers under stores, switched on and set up per scope in the payment settings), and each purchase the store confirms grants its grants once, to the player who bought it. A store's payment grants once, ever. At most ${MAX_PRODUCTS}. Every player reads the catalog, products included: put nothing secret in it. Removing a product never touches orders already made.`,
    maxItems: MAX_PRODUCTS,
    items: {
      type: "object",
      additionalProperties: false,
      required: ["id", "title", "grants", "stores"],
      properties: {
        id: {
          type: "string",
          title: "Id",
          description: "How games and orders name the product: 1-64 letters, digits, . _ -, starting with a letter or digit. Each once.",
          pattern: ITEM_NAME_RE.source,
          examples: ["gems_500", "starter"],
        },
        title: {
          type: "string",
          title: "Title",
          description: `What players see in the shop and in a store's checkout page: 1-${MAX_PRODUCT_TITLE} characters, one line.`,
          minLength: 1,
          maxLength: MAX_PRODUCT_TITLE,
        },
        description: {
          type: "string",
          title: "Description",
          description: `Shown with the title: at most ${MAX_DESCRIPTION} characters.`,
          maxLength: MAX_DESCRIPTION,
        },
        grants: {
          type: "object",
          title: "Grants",
          description: `What one purchase grants, as { item: amount }: 1-${MAX_GRANT_ENTRIES} items of this catalog kept per player, each a currency or a plain item (not a bundle, a timed item, an instanced item or a battle pass's pass item), each amount a whole number from 1 to 2^53 - 1. A refund takes back what the player still holds of it.`,
          minProperties: 1,
          maxProperties: MAX_GRANT_ENTRIES,
          propertyNames: { pattern: ITEM_NAME_RE.source },
          additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
          examples: [{ gems: 500 }],
        },
        prices: {
          type: "object",
          title: "Prices",
          description: `The product's own prices, as { currency: amount }: 1-${MAX_PRODUCT_CURRENCIES} ISO 4217 codes in upper case (USD, EUR), each in the currency's minor unit (cents) from 1 to ${MAX_PRODUCT_PRICE}. The checkout stores that take a price from us (the test store, Steam, Stripe, Xsolla) sell at these, so nothing is set up in the store; Apple and Google use the prices set in their own consoles.`,
          minProperties: 1,
          maxProperties: MAX_PRODUCT_CURRENCIES,
          propertyNames: { pattern: CURRENCY_CODE_RE.source },
          additionalProperties: { type: "integer", minimum: 1, maximum: MAX_PRODUCT_PRICE },
          examples: [{ USD: 499, EUR: 459 }],
        },
        limit: {
          type: "integer",
          title: "Purchases per player",
          description: `How many times one player may buy it, ever (a starter pack: 1): 1-${MAX_PURCHASE_LIMIT}. Counted from the player's granted (and refunded) orders of it, in the same step as the grant. Left out: no limit.`,
          minimum: 1,
          maximum: MAX_PURCHASE_LIMIT,
        },
        stores: {
          type: "object",
          title: "Stores",
          description: "Where it is sold: each key a payment provider, its value that provider's entry for the product ({} for a store that sells at the product's own prices). An unknown provider is refused by name.",
          minProperties: 1,
          additionalProperties: false,
          properties: Object.fromEntries(providers.map((p) => [p.id, p.productSchema])),
        },
      },
    },
    examples: [[{ id: "gems_500", title: "500 gems", grants: { gems: 500 }, prices: { USD: 499, EUR: 459 }, stores: { test: {} } }]],
  };
}

/** JSON Schema (draft 2020-12) of a project's item catalog. Published as it is. */
export const ITEMS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Items and currencies",
  description:
    "What players, or their entities, can hold: items (a sword, a potion) and currencies (gold, gems), each in stacks of a count, and the battle passes that reward them over a season. Applies to one project and one scope (production, editor, ...). Every player reads this catalog, prices included: put nothing secret in it. Removing an item, or changing what it is kept per, deletes every stack held of it.",
  type: "object",
  additionalProperties: false,
  required: ["version", "items"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    products: productsSchema(PAYMENT_PROVIDERS),
    trading: {
      type: "object",
      title: "Trading",
      description: `How players trade items directly with each other: one player offers some of their tradable items (give) for some of the other's (want, or nothing: a gift), and the other accepts or declines. Nothing is held while an offer is open: accepting checks again, in one step over both players, that each still holds their part, and then swaps them. Left out, nobody trades. Every field has a safe default, so set only what you care about. Trades are between players (never entities), of the same project and scope; a block between the two always refuses.`,
      additionalProperties: false,
      properties: {
        with: {
          enum: ["none", "friends", "anyone"],
          title: "Who trades with whom",
          description: "\"none\" (the default): trading is off. \"friends\": only two players who are friends. \"anyone\": any two players of the project and scope who have not blocked each other.",
          default: "none",
        },
        approval: {
          enum: ["none", "server"],
          title: "Approval",
          description: "\"none\" (the default): an accepted trade is done at once. \"server\": it waits (state pending_approval) until the game's server approves it with the secret key, when everything is checked again, or rejects it. For server-authoritative games, and checks against trading for real money.",
          default: "none",
        },
        approvalWindow: {
          type: "integer",
          title: "Approval window (seconds)",
          description: `With approval "server": how long an accepted trade waits for the game's server, counted from the accept (not from the offer, so one accepted just before it expires still gets the whole window): ${MIN_OFFER_TTL} (5 minutes) to ${MAX_OFFER_TTL} (7 days). Not approved by then, it expires and nothing moves.`,
          minimum: MIN_OFFER_TTL,
          maximum: MAX_OFFER_TTL,
          default: DEFAULT_TRADING.approvalWindow,
        },
        hold: {
          type: "integer",
          title: "Trade hold (seconds)",
          description: `What a player receives in a trade cannot be traded on, consumed or spent by the player for this long (a trade hold, against quick resale of stolen or charged-back items). The game's server can still consume it. 0 (the default) to ${MAX_TRADE_HOLD} (30 days).`,
          minimum: 0,
          maximum: MAX_TRADE_HOLD,
          default: 0,
        },
        maxOpenOffers: {
          type: "integer",
          title: "Open offers per player",
          description: `How many open offers one player may have sent at a time: 1-${MAX_OPEN_OFFERS}. One player sees at most the 20 newest offers they received.`,
          minimum: 1,
          maximum: MAX_OPEN_OFFERS,
          default: DEFAULT_TRADING.maxOpenOffers,
        },
        maxOffersPerPair: {
          type: "integer",
          title: "Open offers to one player",
          description: `How many of those open offers one player may have sent to the same other player at a time: 1-${MAX_OPEN_OFFERS}. Keeps one sender (or a few accounts) from filling the 20 offers another player is shown.`,
          minimum: 1,
          maximum: MAX_OPEN_OFFERS,
          default: DEFAULT_TRADING.maxOffersPerPair,
        },
        maxLines: {
          type: "integer",
          title: "Lines per side",
          description: `How many lines (an amount of an item, or one instance) each side of an offer may have: 1-${MAX_TRADE_LINES}.`,
          minimum: 1,
          maximum: MAX_TRADE_LINES,
          default: DEFAULT_TRADING.maxLines,
        },
        offerTtl: {
          type: "integer",
          title: "Offers open for (seconds)",
          description: `How long an offer stays open when its sender asks for nothing else, and the longest a sender may ask for: ${MIN_OFFER_TTL} (5 minutes) to ${MAX_OFFER_TTL} (7 days). An offer not accepted by then expires.`,
          minimum: MIN_OFFER_TTL,
          maximum: MAX_OFFER_TTL,
          default: DEFAULT_TRADING.offerTtl,
        },
        dailyLimit: {
          type: "object",
          title: "Daily limit per item",
          description: "The most of an item one player may send in trades per UTC day, as { item: amount }: tradable items of this catalog, each a whole number from 1 to 2^53 - 1 (a cap on selling gold). Items not named have none.",
          propertyNames: { pattern: ITEM_NAME_RE.source },
          additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
          examples: [{ gold: 100000 }],
        },
        currencies: {
          type: "boolean",
          title: "Currencies may be traded",
          description: "true (the default): a currency marked tradable may be traded. false: no currency is traded, whatever it says.",
          default: true,
        },
      },
      examples: [{ with: "friends", hold: 86400, dailyLimit: { gold: 100000 } }],
    },
    passes: {
      type: "array",
      title: "Battle passes",
      description: `Battle passes, each for one season of the project's season calendar (/api/schema/seasons): in that season, a stat's value unlocks tiers of rewards, and the holders of the pass item get the premium rewards too. At most ${MAX_PASSES}, at most one per season per level (per player, or per entity type). Players list the passes of seasons that started (until ${SEASON_CLAIM_DAYS} days after their end) with their progress, and claim the tiers they unlocked until ${SEASON_CLAIM_DAYS} days after the season ends; a claim is recorded, so each tier's free and premium rewards are claimed once each (premium ones claimed later, once the pass is bought, are not lost).`,
      maxItems: MAX_PASSES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["season", "stat", "pass", "tiers"],
        properties: {
          season: {
            type: "string",
            title: "Season",
            description: "The name of a season of the season calendar: the pass runs for it, and its claims are recorded under it. The calendar is configured apart from the catalog, so a season it does not name is found when the pass is bought (season_closed) or claimed (season_misconfigured).",
            pattern: ITEM_NAME_RE.source,
            examples: ["s1"],
          },
          stat: {
            type: "string",
            title: "Progress stat",
            description: "The stat whose value in the season is a holder's progress: a tier is unlocked once it reaches the tier's at. It must be a stat with reset \"season\", writes \"server\" (a stat players write is whatever a modified client sends), aggregation \"sum\" or \"max\", kept at the same level as the pass item (per player, or per the same entity type). Progress only grows: a negative write to a sum stat that is a battle pass's progress is refused (stat_only_grows). Stats are defined apart from the catalog, so the rest is checked when a tier is claimed: otherwise the claim is refused (season_misconfigured).",
            pattern: ITEM_NAME_RE.source,
            examples: ["xp"],
          },
          pass: {
            type: "string",
            title: "Pass item",
            description: "The item whose holders get the premium rewards: an item of this catalog (not a currency, a timed item, a bundle or an instanced item, with no maxStack or consumeGrants), the pass of this battle pass only. It is bought or granted like any item, a bundle's contents included, only while its season runs, and held once, until the season ends (moving with the season's end). The battle pass is kept at its level: per player, or per its entity type. Making an item a pass, no longer one, or the pass of another season deletes every stack held of it.",
            pattern: ITEM_NAME_RE.source,
            examples: ["s1.pass"],
          },
          tiers: {
            type: "array",
            title: "Tiers",
            description: `1-${MAX_PASS_TIERS} tiers, numbered from 1 in this order, each unlocked once the stat reaches its at.`,
            minItems: 1,
            maxItems: MAX_PASS_TIERS,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["at"],
              properties: {
                at: {
                  type: "integer",
                  title: "Unlocked at",
                  description: "The stat value that unlocks the tier: 0 to 2^53 - 1, each tier's higher than the one before.",
                  minimum: 0,
                  maximum: MAX_ITEM_COUNT,
                },
                free: {
                  type: "object",
                  title: "Free rewards",
                  description: `What every holder who unlocked the tier claims, as { item: amount }: 1-${MAX_GRANT_ENTRIES} items of this catalog kept at the pass's level, never a bundle or a pass, each amount a whole number from 1 to 2^53 - 1. A tier has free rewards, premium rewards or both; together they create at most ${MAX_INSTANCES_PER_REQUEST} instances.`,
                  minProperties: 1,
                  maxProperties: MAX_GRANT_ENTRIES,
                  propertyNames: { pattern: ITEM_NAME_RE.source },
                  additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
                  examples: [{ gold: 50 }],
                },
                premium: {
                  type: "object",
                  title: "Premium rewards",
                  description: `What a holder of the pass claims too, as { item: amount }, by the same rules as the free rewards. Claimed without the pass, a tier's free rewards are claimed and its premium ones wait: buying the pass later lets them be claimed.`,
                  minProperties: 1,
                  maxProperties: MAX_GRANT_ENTRIES,
                  propertyNames: { pattern: ITEM_NAME_RE.source },
                  additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
                  examples: [{ "s1.skin": 1 }],
                },
              },
            },
          },
        },
      },
    },
    items: {
      type: "array",
      title: "Items",
      description: `Each item once, by name. At most ${MAX_ITEMS}.`,
      maxItems: MAX_ITEMS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "How games refer to the item: 1-64 letters, digits, . _ -, starting with a letter or digit.",
            pattern: ITEM_NAME_RE.source,
            examples: ["gold", "potion", "sword.iron"],
          },
          kind: {
            enum: ["item", "currency"],
            title: "Kind",
            description:
              "\"item\" (the default): something held, like a sword or a potion. \"currency\": something items are paid with, like gold or gems. Only a currency can be named in a price.",
            default: "item",
          },
          maxStack: {
            type: "integer",
            title: "Most one holder may have",
            description:
              "The highest count one player (or entity) may hold. A change that would leave a stack higher than this, and higher than it was, is refused with nothing of its request changed. Left out: 1 for an item, 2^53 - 1 for a currency. Lowering it does not cut stacks already held; it holds from the next change that adds to them.",
            minimum: 1,
            maximum: MAX_ITEM_COUNT,
          },
          price: {
            type: "object",
            title: "Price",
            description: `What one costs, as { currency: amount }: 1-${MAX_PRICE_CURRENCIES} currencies of this catalog kept at the same level as the item (per player, or per the same entity type), each a whole number from 1 to 2^53 - 1. Given: a player's client, or the game's server, can buy it, paying the price times the amount from the same holder in the same step. Left out: it is only ever granted, by the game's server. A currency is never priced in itself.`,
            minProperties: 1,
            maxProperties: MAX_PRICE_CURRENCIES,
            propertyNames: { pattern: ITEM_NAME_RE.source },
            additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
            examples: [{ gold: 50 }],
          },
          consume: {
            enum: ["server", "player"],
            title: "Who may take it away",
            description:
              "\"server\" (the default): only the game's server (secret key) consumes it. \"player\": the player's own game client may consume it too. Anything a game client sends can be made up by a player with a modified client: let players consume only what it does not matter if they waste. Granting is always the server's alone.",
            default: "server",
          },
          entity: {
            type: "string",
            title: "Kept per",
            description:
              "Left out (the default): held by players, through the player's inventory. Set to an entity type the access policy declares (for example \"characters\"): held by each entity of that type, through that entity's inventory. An item is one or the other. While the type is not declared, or is closed to players' clients, its items do not exist for players. Changing it deletes every stack held of the item.",
            pattern: ENTITY_TYPE_RE.source,
            examples: ["characters"],
          },
          description: {
            type: "string",
            title: "Description",
            description: "A note on the item. It has no effect. Every player sees it: it is in the catalog players read.",
            maxLength: MAX_DESCRIPTION,
          },
          duration: {
            type: "integer",
            title: "Lasts (seconds)",
            description: `Makes it a timed item, such as a membership or a boost: holding it means "active until expiresAt". Each one granted or bought adds this many seconds, counted from when it runs out, or from now when it is not active. One holder may have at most ${MAX_ITEM_DURATION} seconds (ten years) ahead; more is refused. It is never consumed: it runs out, or the game's server revokes it. Not on a currency or a bundle, and not with maxStack or consumeGrants. Adding or removing it deletes every stack held of the item.`,
            minimum: MIN_ITEM_DURATION,
            maximum: MAX_ITEM_DURATION,
            examples: [2592000, 3600],
          },
          contents: {
            type: "object",
            title: "Bundle contents",
            description: `Makes it a bundle, such as a starter pack: buying or granting one grants these instead, as { item: amount } (1-${MAX_GRANT_ENTRIES} items of this catalog kept at the same level, never another bundle or itself, each amount a whole number from 1 to 2^53 - 1). Its price is paid once per bundle. A bundle is never held: not a currency, and no duration, maxStack or consumeGrants. Adding or removing it deletes every stack held of the item.`,
            minProperties: 1,
            maxProperties: MAX_GRANT_ENTRIES,
            propertyNames: { pattern: ITEM_NAME_RE.source },
            additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
            examples: [{ potion: 3, gold: 100 }],
          },
          consumeGrants: {
            type: "object",
            title: "Consuming one grants",
            description: `Consuming one grants these in the same step, as { item: amount } per one consumed (1-${MAX_GRANT_ENTRIES} items of this catalog kept at the same level, never a bundle or itself, each amount a whole number from 1 to 2^53 - 1): a chest that is opened, a bond that becomes membership. Consuming never leads back to the item it started from. Not on a timed item or a bundle, which are never consumed.`,
            minProperties: 1,
            maxProperties: MAX_GRANT_ENTRIES,
            propertyNames: { pattern: ITEM_NAME_RE.source },
            additionalProperties: { type: "integer", minimum: 1, maximum: MAX_ITEM_COUNT },
            examples: [{ membership: 1 }],
          },
          purchaseLimit: {
            type: "object",
            title: "Purchase limit",
            description:
              "How many one holder (a player, or one entity) may buy: { count, per }. Counted when bought, in the same step as the purchase, so two purchases at once never pass it together. Grants by the game's server do not count. Periods are UTC, as for stats: a day, an ISO week from Monday, a calendar month, or ever. Only on an item with a price.",
            additionalProperties: false,
            required: ["count", "per"],
            properties: {
              count: { type: "integer", title: "How many", description: `The most bought per period: 1-${MAX_PURCHASE_LIMIT}.`, minimum: 1, maximum: MAX_PURCHASE_LIMIT },
              per: {
                enum: ["ever", "daily", "weekly", "monthly"],
                title: "Per",
                description: "\"ever\": once counted, never again. \"daily\", \"weekly\" (ISO weeks, from Monday) and \"monthly\" start over at 00:00 UTC.",
              },
            },
            examples: [{ count: 1, per: "ever" }, { count: 1, per: "daily" }],
          },
          instanced: {
            type: "boolean",
            title: "Each one has its own data",
            description: `Makes it an instanced item, such as gear with its own stats: each unit held is an instance with its own id (ins_...) and data, and the count is how many instances are held. Each one granted or bought is a new instance starting with this item's data (a game's server may grant one with other data). Only the game's server changes an instance's data, or marks one bound (never tradable); a player's client only reads it, and consumes instances by id when consume is "player". One holder has at most ${MAX_INSTANCES_PER_HOLDER} instances of all items together, so maxStack is at most ${MAX_INSTANCES_PER_HOLDER}; one request creates at most ${MAX_INSTANCES_PER_REQUEST}, so a bundle's contents or consumeGrants give at most ${MAX_INSTANCES_PER_REQUEST} of it. Not on a currency, a timed item or a bundle. Turning it on or off deletes every stack held of the item.`,
            default: false,
          },
          data: {
            type: "object",
            title: "Data of a new instance",
            description: `What each new instance of this item starts with: any JSON object of at most ${MAX_INSTANCE_DATA_BYTES} bytes as JSON (UTF-8), the game's own (the service never reads it). Only on an instanced item; left out, a new instance starts with {}. Changing it changes only instances created after. Every player sees it: it is in the catalog players read.`,
            examples: [{ level: 1, durability: 100 }],
          },
          paid: {
            type: "boolean",
            title: "Bought with money",
            description: "Only on a currency: players buy it with real money (a product grants it). It changes nothing in how it is held or spent; it tells a shop to show what an item priced in it costs in real money, as the EU's consumer authorities ask of currencies sold for money. false (the default): earned in play.",
            default: false,
          },
          tradable: {
            type: "boolean",
            title: "Tradable",
            description: "Players may trade it with each other, by the catalog's trading settings. false (the default): it is never in an offer. An instance the game's server marked bound is never traded, whatever its item says. Not on a timed item, a bundle, a battle pass's pass item, or an item kept per entity (trades are between players).",
            default: false,
          },
          listed: {
            type: "boolean",
            title: "Listed",
            description: "true (the default): it is in the catalog players read (GET /api/catalog), and bought by its price. false: it is left out of that catalog and nobody buys it, the game's server included (not_listed): for an item retired from the shop, or one only ever granted or found. It is otherwise what it was: still in its holders' inventories (each such stack carries the item's definition, so a game can show it), granted by the game's server, consumed and traded by its other rules, and granted by a listed bundle or a battle pass that names it. Players can still learn of it from what they hold, so it hides nothing secret.",
            default: true,
          },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      items: [
        { name: "gold", kind: "currency" },
        { name: "gems", kind: "currency", maxStack: 100000 },
        { name: "potion", maxStack: 20, price: { gold: 50 }, consume: "player" },
        { name: "sword.iron", price: { gold: 300 }, entity: "characters" },
        { name: "membership", duration: 2592000, price: { gems: 500 } },
        { name: "starter.pack", price: { gems: 100 }, contents: { gold: 1000, potion: 5 }, purchaseLimit: { count: 1, per: "ever" } },
        { name: "chest", consumeGrants: { gold: 250 }, consume: "player" },
        { name: "sword.rune", instanced: true, maxStack: 10, price: { gems: 50 }, data: { level: 1, durability: 100 } },
      ],
    },
  ],
} as const;

/** The items schema with `providers`' product schemas under `stores` (the app's own list; `ITEMS_SCHEMA` is the registry's). */
export function itemsSchemaFor(providers: readonly PaymentProvider[]) {
  return providers === PAYMENT_PROVIDERS ? ITEMS_SCHEMA : { ...ITEMS_SCHEMA, properties: { ...ITEMS_SCHEMA.properties, products: productsSchema(providers) } };
}

/**
 * How `validateItems` judges a catalog's products: against these providers (the registry by default). `refuse` (a
 * catalog sent to be stored): a store that is no provider, or an entry its provider refuses, is a problem. `drop` (a
 * stored catalog being read): such an entry is dropped, so a provider removed from this build, or made stricter,
 * never makes the whole catalog unreadable; the product is just not offered there.
 */
export interface ItemsValidationOptions {
  providers?: readonly PaymentProvider[];
  stores?: "refuse" | "drop";
}

export interface ItemsProblem {
  /** Where: a JSON pointer such as `/items/2/price/gold`. */
  path: string;
  message: string;
}

export type ItemsValidation = { ok: true; catalog: ItemCatalog } | { ok: false; problems: ItemsProblem[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ITEM_FIELDS = [
  "name",
  "kind",
  "maxStack",
  "price",
  "consume",
  "entity",
  "description",
  "duration",
  "contents",
  "consumeGrants",
  "purchaseLimit",
  "instanced",
  "data",
  "tradable",
  "paid",
  "listed",
];
const TRADING_FIELDS = ["with", "approval", "approvalWindow", "hold", "maxOpenOffers", "maxOffersPerPair", "maxLines", "offerTtl", "dailyLimit", "currencies"];

/** The bytes of a value as JSON text in UTF-8: what the 4 KB bound of instance data is measured in. */
export function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
const GRANT_FIELDS = ["contents", "consumeGrants"] as const;

/**
 * Checks an item catalog and returns it rebuilt from known fields only, with every default filled in. Every
 * problem says where it is and what is allowed there. A price is checked against the whole catalog: it names
 * only currencies of it, kept at the same level, never the item itself.
 */
export function validateItems(input: unknown, options: ItemsValidationOptions = {}): ItemsValidation {
  const problems: ItemsProblem[] = [];
  const problem = (path: string, message: string) => void problems.push({ path, message });
  const unknownFields = (value: Record<string, unknown>, known: string[], path: string) => {
    for (const field of Object.keys(value)) {
      if (!known.includes(field)) problem(`${path}/${field}`, `Unknown field. Allowed here: ${known.join(", ")}.`);
    }
  };
  function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T, path: string): T {
    if (value === undefined) return fallback;
    if (allowed.includes(value as T)) return value as T;
    problem(path, `Must be one of ${allowed.map((a) => `"${a}"`).join(", ")}, or left out for "${fallback}".`);
    return fallback;
  }
  const wholeNumber = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: `Must be an object with "version" and "items".` }] };
  unknownFields(input, ["version", "items", "passes", "trading", "products"], "");
  if (input.version !== 1) problem("/version", "Must be 1.");
  const catalog: ItemCatalog = { version: 1, items: [] };
  if (!Array.isArray(input.items)) {
    problem("/items", "Must be a list of items (it may be empty).");
    return { ok: false, problems };
  }
  if (input.items.length > MAX_ITEMS) problem("/items", `At most ${MAX_ITEMS} items.`);
  const seen = new Set<string>();
  /** Prices as given, checked once every item is known. */
  const prices: { at: string; item: ItemDefinition; price: Record<string, unknown> }[] = [];
  /** Contents and consumeGrants as given, checked once every item is known. */
  const grants: { at: string; item: ItemDefinition; field: (typeof GRANT_FIELDS)[number]; value: Record<string, unknown> }[] = [];
  /** Every item given contents (valid or not): a bundle, never named by another's contents or consumeGrants. */
  const bundles = new Set<string>();
  /** Where each item is, for a problem found once every item is known. */
  const indexOf = new Map<string, number>();
  input.items.slice(0, MAX_ITEMS).forEach((raw, i) => {
    const at = `/items/${i}`;
    if (!isObject(raw)) return problem(at, `Must be an object with "name".`);
    unknownFields(raw, ITEM_FIELDS, at);
    const name = raw.name;
    if (typeof name !== "string" || !ITEM_NAME_RE.test(name)) {
      problem(`${at}/name`, "Must be 1-64 letters, digits, . _ -, starting with a letter or digit.");
    } else if (seen.has(name)) {
      problem(`${at}/name`, `"${name}" is defined twice.`);
    } else {
      seen.add(name);
      indexOf.set(name, i);
    }
    const kind = oneOf(raw.kind, KINDS, "item", `${at}/kind`);
    const built: ItemDefinition = {
      name: typeof name === "string" ? name : "",
      kind,
      maxStack: kind === "currency" ? MAX_ITEM_COUNT : 1,
      consume: oneOf(raw.consume, CONSUMERS, "server", `${at}/consume`),
    };
    if (raw.maxStack !== undefined) {
      if (!wholeNumber(raw.maxStack)) problem(`${at}/maxStack`, `Must be a whole number from 1 to ${MAX_ITEM_COUNT}, or left out for the default.`);
      else built.maxStack = raw.maxStack as number;
    }
    if (raw.price !== undefined) {
      if (!isObject(raw.price)) problem(`${at}/price`, "Must be an object of { currency: amount }, or left out for an item that is only granted.");
      else prices.push({ at: `${at}/price`, item: built, price: raw.price });
    }
    if (raw.entity !== undefined) {
      if (typeof raw.entity !== "string" || !ENTITY_TYPE_RE.test(raw.entity)) {
        problem(`${at}/entity`, "Must be the name of an entity type (1-32 lowercase letters, digits or -, starting with a letter), or left out for an item per player.");
      } else {
        built.entity = raw.entity;
      }
    }
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION) {
        problem(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
      } else {
        built.description = raw.description;
      }
    }
    if (raw.duration !== undefined) {
      const duration = raw.duration;
      if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration < MIN_ITEM_DURATION || duration > MAX_ITEM_DURATION) {
        problem(`${at}/duration`, `Must be a whole number of seconds from ${MIN_ITEM_DURATION} to ${MAX_ITEM_DURATION} (ten years), or left out for an item that does not run out.`);
      } else if (kind === "currency") {
        problem(`${at}/duration`, "A currency is never timed.");
      } else if (raw.contents !== undefined) {
        problem(`${at}/duration`, "A bundle is never held, so it is never timed.");
      } else {
        built.duration = duration;
      }
      // Held once, until it runs out, and never consumed: a cap and what consuming grants mean nothing for it. The
      // default, 1, is what a stored catalog carries, so it is accepted.
      if (raw.maxStack !== undefined && raw.maxStack !== 1) problem(`${at}/maxStack`, "A timed item is held once, until it runs out: leave maxStack out (it is 1).");
      if (raw.consumeGrants !== undefined) problem(`${at}/consumeGrants`, "A timed item is never consumed (it runs out): leave consumeGrants out.");
    }
    for (const field of GRANT_FIELDS) {
      const value = raw[field];
      if (value === undefined) continue;
      if (field === "contents") bundles.add(built.name);
      if (!isObject(value)) problem(`${at}/${field}`, `Must be an object of { item: amount } naming 1-${MAX_GRANT_ENTRIES} items, or left out.`);
      else grants.push({ at: `${at}/${field}`, item: built, field, value });
    }
    if (raw.contents !== undefined) {
      if (kind === "currency") problem(`${at}/contents`, "A currency is never a bundle.");
      // A bundle is never held: nothing caps it and nothing consumes it.
      if (raw.maxStack !== undefined && raw.maxStack !== 1) problem(`${at}/maxStack`, "A bundle is never held: leave maxStack out (it is 1).");
      if (raw.consumeGrants !== undefined) problem(`${at}/consumeGrants`, "A bundle is never held, so it is never consumed: leave consumeGrants out.");
    }
    if (raw.purchaseLimit !== undefined) {
      const limit = raw.purchaseLimit;
      const where = `${at}/purchaseLimit`;
      if (!isObject(limit)) {
        problem(where, `Must be { "count": 1-${MAX_PURCHASE_LIMIT}, "per": "ever" | "daily" | "weekly" | "monthly" }, or left out.`);
      } else {
        unknownFields(limit, ["count", "per"], where);
        const count = limit.count;
        const countValid = typeof count === "number" && Number.isSafeInteger(count) && count >= 1 && count <= MAX_PURCHASE_LIMIT;
        if (!countValid) problem(`${where}/count`, `Must be a whole number from 1 to ${MAX_PURCHASE_LIMIT}.`);
        const perValid = PURCHASE_PERIODS.includes(limit.per as PurchasePeriod);
        if (!perValid) problem(`${where}/per`, `Must be one of ${PURCHASE_PERIODS.map((p) => `"${p}"`).join(", ")}.`);
        if (raw.price === undefined) problem(where, "Only an item with a price is bought: give it a price, or leave this out.");
        else if (countValid && perValid) built.purchaseLimit = { count: count as number, per: limit.per as PurchasePeriod };
      }
    }
    if (raw.instanced !== undefined) {
      if (typeof raw.instanced !== "boolean") {
        problem(`${at}/instanced`, "Must be true or false, or left out (false).");
      } else if (raw.instanced) {
        if (kind === "currency") problem(`${at}/instanced`, "A currency is a count, never instances.");
        else if (raw.duration !== undefined) problem(`${at}/instanced`, "A timed item is held once, until it runs out: it is never instanced.");
        else if (raw.contents !== undefined) problem(`${at}/instanced`, "A bundle is never held, so it is never instanced.");
        else built.instanced = true;
        if (wholeNumber(raw.maxStack) && (raw.maxStack as number) > MAX_INSTANCES_PER_HOLDER) {
          problem(`${at}/maxStack`, `One holder has at most ${MAX_INSTANCES_PER_HOLDER} instances in all: an instanced item's maxStack is at most ${MAX_INSTANCES_PER_HOLDER}.`);
        }
      }
    }
    if (raw.data !== undefined) {
      const rule = `Must be a JSON object of at most ${MAX_INSTANCE_DATA_BYTES} bytes as JSON (UTF-8), or left out ({}).`;
      if (!isObject(raw.data)) problem(`${at}/data`, rule);
      else if (raw.instanced !== true) problem(`${at}/data`, "Only an instanced item has data: set instanced to true, or leave this out.");
      else if (jsonBytes(raw.data) > MAX_INSTANCE_DATA_BYTES) problem(`${at}/data`, rule);
      // A copy, as JSON keeps it: nothing the caller holds is shared with the stored catalog.
      else if (built.instanced) built.data = JSON.parse(JSON.stringify(raw.data)) as Record<string, unknown>;
    }
    if (raw.tradable !== undefined) {
      if (typeof raw.tradable !== "boolean") {
        problem(`${at}/tradable`, "Must be true or false, or left out (false).");
      } else if (raw.tradable) {
        // A timed row is the holder's time, a bundle is never held, and trades are between players.
        if (raw.duration !== undefined) problem(`${at}/tradable`, "A timed item runs out for its holder: it is never traded.");
        else if (raw.contents !== undefined) problem(`${at}/tradable`, "A bundle is never held, so it is never traded.");
        else if (raw.entity !== undefined) problem(`${at}/tradable`, "Only items kept per player are traded: leave entity out, or tradable.");
        else built.tradable = true;
      }
    }
    if (raw.paid !== undefined) {
      if (typeof raw.paid !== "boolean") problem(`${at}/paid`, "Must be true or false, or left out (false).");
      else if (raw.paid && raw.kind !== "currency") problem(`${at}/paid`, "Only a currency is bought with money: set kind to \"currency\", or leave paid out.");
      else if (raw.paid) built.paid = true;
    }
    if (raw.listed !== undefined) {
      if (typeof raw.listed !== "boolean") problem(`${at}/listed`, "Must be true or false, or left out (true).");
      // Kept only when false: left out is listed, so a catalog that never says reads back as written.
      else if (!raw.listed) built.listed = false;
    }
    catalog.items.push(built);
  });
  const byName = new Map(catalog.items.map((item) => [item.name, item]));
  for (const { at, item, price } of prices) {
    const currencies = Object.keys(price);
    if (currencies.length < 1 || currencies.length > MAX_PRICE_CURRENCIES) {
      problem(at, `Must name 1-${MAX_PRICE_CURRENCIES} currencies.`);
      continue;
    }
    const built: Record<string, number> = {};
    let valid = true;
    for (const currency of currencies) {
      const where = ITEM_NAME_RE.test(currency) ? `${at}/${currency}` : at;
      const of = byName.get(currency);
      const fail = (message: string) => {
        valid = false;
        problem(where, message);
      };
      if (currency === item.name) fail("An item is never priced in itself.");
      else if (!of || of.kind !== "currency") fail(`Must name a currency of this catalog (an item with kind "currency").`);
      else if (of.entity !== item.entity) {
        fail(item.entity === undefined ? "Must name a currency kept per player, as this item is." : `Must name a currency kept per "${item.entity}", as this item is.`);
      } else if (!wholeNumber(price[currency])) fail(`Must be a whole number from 1 to ${MAX_ITEM_COUNT}.`);
      else built[currency] = price[currency] as number;
    }
    if (valid) item.price = built;
  }
  for (const { at, item, field, value } of grants) {
    const names = Object.keys(value);
    if (names.length < 1 || names.length > MAX_GRANT_ENTRIES) {
      problem(at, `Must name 1-${MAX_GRANT_ENTRIES} items.`);
      continue;
    }
    const built: Record<string, number> = {};
    let valid = true;
    for (const name of names) {
      const where = ITEM_NAME_RE.test(name) ? `${at}/${name}` : at;
      const of = byName.get(name);
      const fail = (message: string) => {
        valid = false;
        problem(where, message);
      };
      if (name === item.name) fail("An item never grants itself.");
      else if (!of) fail("Must name an item of this catalog.");
      else if (bundles.has(name)) fail("Must not name a bundle (an item with contents): name what it contains instead.");
      else if (of.entity !== item.entity) {
        fail(item.entity === undefined ? "Must name an item kept per player, as this item is." : `Must name an item kept per "${item.entity}", as this item is.`);
      } else if (!wholeNumber(value[name])) fail(`Must be a whole number from 1 to ${MAX_ITEM_COUNT}.`);
      else if (of.instanced && (value[name] as number) > MAX_INSTANCES_PER_REQUEST) {
        fail(`"${name}" is instanced, and one request creates at most ${MAX_INSTANCES_PER_REQUEST} instances: at most ${MAX_INSTANCES_PER_REQUEST} of it here.`);
      } else built[name] = value[name] as number;
    }
    if (valid) item[field] = built;
  }
  // No cycles: consuming an item never leads, through what consuming grants, back to it. (Contents never name a
  // bundle and a bundle grants nothing when consumed, so only consumeGrants can lead anywhere.)
  const reported = new Set<string>();
  for (const start of catalog.items) {
    if (!start.consumeGrants || reported.has(start.name)) continue;
    const path = cycleFrom(start.name, byName);
    if (!path) continue;
    for (const name of path) reported.add(name);
    problem(`/items/${indexOf.get(start.name) ?? 0}/consumeGrants`, `Consuming it leads back to it: ${[...path, start.name].join(" -> ")}. Break the cycle.`);
  }
  if (input.passes !== undefined) {
    const passes = validatePasses(input.passes, byName, bundles, problem, unknownFields);
    if (passes) catalog.passes = passes;
    // A pass is held once: a bundle or a consumed item that grants one grants exactly one.
    const items = new Set((passes ?? []).map((p) => p.pass));
    for (const { at, value } of grants) {
      for (const name of Object.keys(value)) {
        if (items.has(name) && value[name] !== 1) problem(`${at}/${name}`, `"${name}" is a battle pass's pass item, which is held once: grant exactly 1 of it.`);
      }
    }
  }
  if (input.trading !== undefined) {
    const trading = validateTrading(input.trading, byName, problem, unknownFields);
    if (trading) catalog.trading = trading;
  }
  if (input.products !== undefined) {
    // Every item named as a pass, valid passes or not: a product never grants one.
    const passItems = new Set(Array.isArray(input.passes) ? input.passes.flatMap((p: unknown) => (isObject(p) && typeof p.pass === "string" ? [p.pass] : [])) : []);
    const products = validateProducts(input.products, byName, bundles, passItems, options, problem, unknownFields);
    if (products) catalog.products = products;
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, catalog };
}

/**
 * The catalog's products, checked against its items and the providers (`options`); every problem goes to `problem`.
 * Null when the list itself is not one.
 */
function validateProducts(
  input: unknown,
  byName: ReadonlyMap<string, ItemDefinition>,
  bundles: ReadonlySet<string>,
  passItems: ReadonlySet<string>,
  options: ItemsValidationOptions,
  problem: (path: string, message: string) => void,
  unknownFields: (value: Record<string, unknown>, known: string[], path: string) => void
): ProductDefinition[] | null {
  if (!Array.isArray(input)) {
    problem("/products", `Must be a list of at most ${MAX_PRODUCTS} products, or left out.`);
    return null;
  }
  if (input.length > MAX_PRODUCTS) problem("/products", `At most ${MAX_PRODUCTS} products.`);
  const providers = new Map((options.providers ?? PAYMENT_PROVIDERS).map((p) => [p.id, p]));
  const drop = options.stores === "drop";
  const whole = (value: unknown, max: number) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
  const seen = new Set<string>();
  const built: ProductDefinition[] = [];
  input.slice(0, MAX_PRODUCTS).forEach((raw, i) => {
    const at = `/products/${i}`;
    if (!isObject(raw)) return problem(at, `Must be an object with "id", "title", "grants" and "stores".`);
    unknownFields(raw, PRODUCT_FIELDS, at);
    const product: ProductDefinition = { id: "", title: "", grants: {}, stores: {} };
    if (typeof raw.id !== "string" || !ITEM_NAME_RE.test(raw.id)) problem(`${at}/id`, "Must be 1-64 letters, digits, . _ -, starting with a letter or digit.");
    else if (seen.has(raw.id)) problem(`${at}/id`, `"${raw.id}" is defined twice.`);
    else {
      seen.add(raw.id);
      product.id = raw.id;
    }
    const title = raw.title;
    if (typeof title !== "string" || title.length < 1 || title.length > MAX_PRODUCT_TITLE || /[\u0000-\u001f\u007f]/.test(title)) {
      problem(`${at}/title`, `Must be one line of 1-${MAX_PRODUCT_TITLE} characters.`);
    } else product.title = title;
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string" || raw.description.length > MAX_DESCRIPTION) problem(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
      else product.description = raw.description;
    }
    const grants = raw.grants;
    const grantNames = isObject(grants) ? Object.keys(grants) : [];
    if (!isObject(grants) || grantNames.length < 1 || grantNames.length > MAX_GRANT_ENTRIES) {
      problem(`${at}/grants`, `Must be an object of { item: amount } naming 1-${MAX_GRANT_ENTRIES} items.`);
    } else {
      for (const name of grantNames) {
        const where = ITEM_NAME_RE.test(name) ? `${at}/grants/${name}` : `${at}/grants`;
        const of = byName.get(name);
        const why =
          !of ? "Must name an item of this catalog."
          : of.entity !== undefined ? "Must name an item kept per player: a product grants to the player who bought it."
          : bundles.has(name) ? "Must not name a bundle: name what it contains instead."
          : of.duration !== undefined ? "Must not name a timed item: a refund could not take it back."
          : of.instanced ? "Must not name an instanced item: a refund could not tell which instances to take back."
          : passItems.has(name) ? "Must not name a battle pass's pass item."
          : !whole(grants[name], MAX_ITEM_COUNT) ? `Must be a whole number from 1 to ${MAX_ITEM_COUNT}.`
          : null;
        if (why) problem(where, why);
        else product.grants[name] = grants[name] as number;
      }
    }
    if (raw.prices !== undefined) {
      const prices = raw.prices;
      const codes = isObject(prices) ? Object.keys(prices) : [];
      if (!isObject(prices) || codes.length < 1 || codes.length > MAX_PRODUCT_CURRENCIES || codes.some((c) => !CURRENCY_CODE_RE.test(c))) {
        problem(`${at}/prices`, `Must be an object of { currency: amount } naming 1-${MAX_PRODUCT_CURRENCIES} ISO 4217 codes in upper case (USD, EUR).`);
      } else {
        const built: Record<string, number> = {};
        let valid = true;
        for (const code of codes) {
          if (whole(prices[code], MAX_PRODUCT_PRICE)) built[code] = prices[code] as number;
          else {
            valid = false;
            problem(`${at}/prices/${code}`, `Must be a whole number of the currency's minor unit (cents), from 1 to ${MAX_PRODUCT_PRICE}.`);
          }
        }
        if (valid) product.prices = built;
      }
    }
    if (raw.limit !== undefined) {
      if (whole(raw.limit, MAX_PURCHASE_LIMIT)) product.limit = raw.limit as number;
      else problem(`${at}/limit`, `Must be a whole number from 1 to ${MAX_PURCHASE_LIMIT}, or left out for no limit.`);
    }
    const stores = raw.stores;
    if (!isObject(stores) || (!drop && Object.keys(stores).length === 0)) {
      problem(`${at}/stores`, "Must be an object naming at least one payment provider, each with its entry for the product.");
    } else {
      for (const [id, entry] of Object.entries(stores)) {
        const where = ITEM_NAME_RE.test(id) ? `${at}/stores/${id}` : `${at}/stores`;
        const provider = providers.get(id);
        if (!provider) {
          if (!drop) problem(where, `Not a payment provider of this service: one of ${[...providers.keys()].join(", ")}.`);
          continue;
        }
        // Prices given but refused above: the entry is not judged against them (one problem, where it is).
        const found = raw.prices !== undefined && product.prices === undefined ? [] : provider.validateProduct(entry, product.prices);
        if (found.length > 0) {
          if (!drop) for (const p of found) problem(p.field && /^[A-Za-z0-9_]{1,64}$/.test(p.field) ? `${where}/${p.field}` : where, p.message);
          continue;
        }
        // A copy, as JSON keeps it: nothing the caller holds is shared with the stored catalog.
        product.stores[id] = JSON.parse(JSON.stringify(entry)) as Record<string, unknown>;
      }
    }
    built.push(product);
  });
  return built;
}

/**
 * The catalog's trading settings, every default filled in, checked against its items (`byName`): `dailyLimit` names
 * tradable items only. Null when the settings are not an object at all.
 */
function validateTrading(
  input: unknown,
  byName: ReadonlyMap<string, ItemDefinition>,
  problem: (path: string, message: string) => void,
  unknownFields: (value: Record<string, unknown>, known: string[], path: string) => void
): TradingSettings | null {
  if (!isObject(input)) {
    problem("/trading", "Must be an object of trading settings, or left out (nobody trades).");
    return null;
  }
  unknownFields(input, TRADING_FIELDS, "/trading");
  const settings: TradingSettings = { ...DEFAULT_TRADING };
  const choice = <T extends string>(field: "with" | "approval", allowed: readonly T[]): void => {
    const value = input[field];
    if (value === undefined) return;
    if (allowed.includes(value as T)) (settings as unknown as Record<string, unknown>)[field] = value;
    else problem(`/trading/${field}`, `Must be one of ${allowed.map((a) => `"${a}"`).join(", ")}, or left out for "${DEFAULT_TRADING[field]}".`);
  };
  choice("with", TRADE_WITH);
  choice("approval", TRADE_APPROVAL);
  type Bounded = "approvalWindow" | "hold" | "maxOpenOffers" | "maxOffersPerPair" | "maxLines" | "offerTtl";
  const bounded = (field: Bounded, min: number, max: number, unit: string): void => {
    const value = input[field];
    if (value === undefined) return;
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max) settings[field] = value;
    else problem(`/trading/${field}`, `Must be a whole number from ${min} to ${max}${unit}, or left out for ${DEFAULT_TRADING[field]}.`);
  };
  bounded("approvalWindow", MIN_OFFER_TTL, MAX_OFFER_TTL, " seconds (7 days)");
  bounded("hold", 0, MAX_TRADE_HOLD, " seconds (30 days)");
  bounded("maxOpenOffers", 1, MAX_OPEN_OFFERS, "");
  bounded("maxOffersPerPair", 1, MAX_OPEN_OFFERS, "");
  bounded("maxLines", 1, MAX_TRADE_LINES, "");
  bounded("offerTtl", MIN_OFFER_TTL, MAX_OFFER_TTL, " seconds (7 days)");
  if (input.currencies !== undefined) {
    if (typeof input.currencies === "boolean") settings.currencies = input.currencies;
    else problem("/trading/currencies", "Must be true or false, or left out (true).");
  }
  const limits = input.dailyLimit;
  if (limits !== undefined) {
    if (!isObject(limits)) {
      problem("/trading/dailyLimit", "Must be an object of { item: amount } naming tradable items, or left out.");
    } else {
      const built: Record<string, number> = {};
      let valid = true;
      for (const [name, amount] of Object.entries(limits)) {
        const where = ITEM_NAME_RE.test(name) ? `/trading/dailyLimit/${name}` : "/trading/dailyLimit";
        const fail = (message: string) => {
          valid = false;
          problem(where, message);
        };
        if (!byName.get(name)?.tradable) fail("Must name a tradable item of this catalog (tradable: true).");
        else if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) fail(`Must be a whole number from 1 to ${MAX_ITEM_COUNT}.`);
        else built[name] = amount;
      }
      if (valid) settings.dailyLimit = built;
    }
  }
  return settings;
}

/**
 * The catalog's battle passes, checked against its items (`byName`, `bundles`): every problem goes to `problem`;
 * the passes rebuilt from known fields only, or null when the list itself is not one. A pass is kept at its pass
 * item's level, and its rewards are items of that level. Its season and stat are not checked here: the calendar and
 * the stats are configured apart from the catalog, so a purchase (`season_closed`) and a claim
 * (`season_misconfigured`) check them.
 */
function validatePasses(
  input: unknown,
  byName: ReadonlyMap<string, ItemDefinition>,
  bundles: ReadonlySet<string>,
  problem: (path: string, message: string) => void,
  unknownFields: (value: Record<string, unknown>, known: string[], path: string) => void
): PassDefinition[] | null {
  if (!Array.isArray(input)) {
    problem("/passes", `Must be a list of at most ${MAX_PASSES} battle passes, or left out.`);
    return null;
  }
  if (input.length > MAX_PASSES) problem("/passes", `At most ${MAX_PASSES} battle passes.`);
  const list = input.slice(0, MAX_PASSES);
  // Every pass item first, so no pass's rewards name another's.
  const passItems = new Set(list.flatMap((raw) => (isObject(raw) && typeof raw.pass === "string" ? [raw.pass] : [])));
  /** Each season and level that has a pass: `season` and the level, one per pair. */
  const seasonLevels = new Set<string>();
  const passOwners = new Set<string>();
  const built: PassDefinition[] = [];
  list.forEach((raw, i) => {
    const at = `/passes/${i}`;
    if (!isObject(raw)) return problem(at, `Must be an object with "season", "stat", "pass" and "tiers".`);
    unknownFields(raw, ["season", "stat", "pass", "tiers"], at);
    const season: PassDefinition = { season: "", stat: "", pass: "", tiers: [] };
    if (typeof raw.season !== "string" || !ITEM_NAME_RE.test(raw.season)) {
      problem(`${at}/season`, "Must be the name of a season: 1-64 letters, digits, . _ -, starting with a letter or digit.");
    } else {
      season.season = raw.season;
    }
    if (typeof raw.stat !== "string" || !ITEM_NAME_RE.test(raw.stat)) {
      problem(`${at}/stat`, "Must be the name of a stat: 1-64 letters, digits, . _ -, starting with a letter or digit.");
    } else {
      season.stat = raw.stat;
    }
    // The pass item: held once, until the season ends; never consumed, never more than one battle pass's.
    let level: string | undefined;
    let levelKnown = false;
    const pass = typeof raw.pass === "string" ? byName.get(raw.pass) : undefined;
    if (typeof raw.pass !== "string" || !pass) {
      problem(`${at}/pass`, "Must name an item of this catalog.");
    } else {
      const why =
        pass.kind === "currency" ? "a currency is a count, never a pass"
        : pass.duration !== undefined ? "a timed item runs for its own duration; a pass runs until the season ends: leave its duration out"
        : bundles.has(pass.name) ? "a bundle is never held"
        : pass.instanced ? "an instanced item is held as instances, a pass once"
        : pass.consumeGrants !== undefined ? "a pass runs out and is never consumed: leave its consumeGrants out"
        : pass.maxStack !== 1 ? "a pass is held once: leave its maxStack out (it is 1)"
        : pass.tradable ? "a pass is held until its season ends and is never traded: leave its tradable out"
        : passOwners.has(pass.name) ? "it is the pass item of another battle pass already: each has its own"
        : null;
      if (why) problem(`${at}/pass`, `"${pass.name}" cannot be a pass: ${why}.`);
      passOwners.add(pass.name);
      season.pass = pass.name;
      level = pass.entity;
      levelKnown = true;
      if (season.season !== "") {
        const key = `${season.season}\n${level ?? ""}`;
        if (seasonLevels.has(key)) {
          const kept = level === undefined ? "per player" : `per "${level}"`;
          problem(`${at}/season`, `"${season.season}" has a battle pass kept ${kept} already: one per season per level.`);
        }
        seasonLevels.add(key);
      }
    }
    if (!Array.isArray(raw.tiers) || raw.tiers.length < 1 || raw.tiers.length > MAX_PASS_TIERS) {
      problem(`${at}/tiers`, `Must be a list of 1-${MAX_PASS_TIERS} tiers.`);
    } else {
      let previous = -1;
      raw.tiers.forEach((tierRaw: unknown, t: number) => {
        const where = `${at}/tiers/${t}`;
        if (!isObject(tierRaw)) return problem(where, `Must be an object with "at", and "free", "premium" or both.`);
        unknownFields(tierRaw, ["at", "free", "premium"], where);
        const tier: PassTier = { at: 0 };
        const value = tierRaw.at;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
          problem(`${where}/at`, `Must be a whole number from 0 to ${MAX_ITEM_COUNT}.`);
        } else if (value <= previous) {
          problem(`${where}/at`, `Must be higher than the tier before's (${previous}).`);
        } else {
          tier.at = value;
        }
        if (typeof value === "number" && Number.isSafeInteger(value)) previous = Math.max(previous, value);
        if (tierRaw.free === undefined && tierRaw.premium === undefined) problem(where, `A tier has "free" rewards, "premium" rewards or both.`);
        let instances = 0;
        for (const track of ["free", "premium"] as const) {
          const rewards = tierRaw[track];
          if (rewards === undefined) continue;
          const path = `${where}/${track}`;
          const items = isObject(rewards) ? Object.keys(rewards) : [];
          if (!isObject(rewards) || items.length < 1 || items.length > MAX_GRANT_ENTRIES) {
            problem(path, `Must be an object of { item: amount } naming 1-${MAX_GRANT_ENTRIES} items, or left out.`);
            continue;
          }
          const kept: Record<string, number> = {};
          let valid = true;
          for (const name of items) {
            const fail = (message: string) => {
              valid = false;
              problem(ITEM_NAME_RE.test(name) ? `${path}/${name}` : path, message);
            };
            const of = byName.get(name);
            const amount = rewards[name];
            if (!of) fail("Must name an item of this catalog.");
            else if (bundles.has(name)) fail("Must not name a bundle (an item with contents): name what it contains instead.");
            else if (passItems.has(name)) fail("Must not name a pass item: a pass is bought or granted, never a reward.");
            else if (levelKnown && of.entity !== level) {
              fail(level === undefined ? "Must name an item kept per player, as the pass item is." : `Must name an item kept per "${level}", as the pass item is.`);
            } else if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) fail(`Must be a whole number from 1 to ${MAX_ITEM_COUNT}.`);
            else {
              if (of.instanced) instances += amount;
              kept[name] = amount;
            }
          }
          if (valid) tier[track] = kept;
        }
        if (instances > MAX_INSTANCES_PER_REQUEST) {
          problem(where, `Its rewards create ${instances} instances, and one claim creates at most ${MAX_INSTANCES_PER_REQUEST}: at most ${MAX_INSTANCES_PER_REQUEST} instanced items in one tier.`);
        }
        season.tiers.push(tier);
      });
    }
    built.push(season);
  });
  return built;
}

/** The items from `start` back to it through consumeGrants, when consuming it can lead back to it; otherwise null. */
function cycleFrom(start: string, byName: ReadonlyMap<string, ItemDefinition>): string[] | null {
  const done = new Set<string>();
  const walk = (name: string, path: string[]): string[] | null => {
    for (const next of Object.keys(byName.get(name)?.consumeGrants ?? {})) {
      if (next === start) return path;
      if (done.has(next)) continue;
      done.add(next);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(start, [start]);
}

/** A stored catalog as read: valid, or not (unreadable JSON, or a catalog this validator refuses). */
export type StoredCatalog = { ok: true; catalog: Readonly<ItemCatalog> } | { ok: false };

/** Stored catalogs one process remembers, by exact text: a few owners' at a time. */
export const CATALOG_CACHE_SIZE = 64;

/**
 * Reads a stored catalog's text into a validated catalog, remembering the last `capacity` texts, so a busy project
 * is not parsed and validated on every request. Keyed by the exact text: the text is still read for every request
 * and compared in the store's step, so the catalog a change is decided under is never stale. The results are
 * frozen, as they are shared by every request that reads the same text.
 */
export function createCatalogReader(
  capacity = CATALOG_CACHE_SIZE,
  providers: readonly PaymentProvider[] = PAYMENT_PROVIDERS
): (text: string) => StoredCatalog {
  const remembered = new Map<string, StoredCatalog>();
  return (text) => {
    const known = remembered.get(text);
    if (known) {
      // Most recently used last: the first entry is the one to go.
      remembered.delete(text);
      remembered.set(text, known);
      return known;
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Unreadable is invalid.
    }
    // Stored: an entry for a provider this build no longer has (or now refuses) is dropped, never the catalog.
    const checked = validateItems(parsed, { providers, stores: "drop" });
    const result: StoredCatalog = checked.ok ? { ok: true, catalog: freezeCatalog(checked.catalog) } : { ok: false };
    remembered.set(text, Object.freeze(result));
    if (remembered.size > capacity) remembered.delete(remembered.keys().next().value as string);
    return result;
  };
}

function freezeCatalog(catalog: ItemCatalog): Readonly<ItemCatalog> {
  for (const item of catalog.items) {
    for (const part of [item.price, item.contents, item.consumeGrants, item.purchaseLimit]) if (part) Object.freeze(part);
    if (item.data) deepFreeze(item.data);
    Object.freeze(item);
  }
  Object.freeze(catalog.items);
  if (catalog.passes) deepFreeze(catalog.passes);
  if (catalog.trading) deepFreeze(catalog.trading);
  if (catalog.products) deepFreeze(catalog.products);
  return Object.freeze(catalog);
}

/** Freezes a JSON value all the way down (an item's data: objects and arrays only, as JSON makes them). */
function deepFreeze(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const inner of Object.values(value)) deepFreeze(inner);
  Object.freeze(value);
}

/** What a holder holds of one item as stored: a count, and a timed item's time (null: not timed). */
export interface HeldStack {
  count: number;
  expiresAt: string | null;
  /** Units of `count` received in a trade and held until `heldUntil` (`TradingSettings.hold`); none when left out. */
  held?: number;
  heldUntil?: string | null;
}

/** What one change did to one item of a holder: the count before (as the change saw it) and after. */
export interface InventoryCount {
  item: string;
  before: number;
  after: number;
  /** A timed item's: when it runs out after the change; null when it is not timed, or no longer active. */
  expiresAt: string | null;
  /** Whether the change altered what is stored: the count, or a timed item's time. */
  changed: boolean;
  /** What of `after` is still held from a trade: what was held, never more than is left (a server takes held units). */
  held: number;
}

/** One history entry a change writes, before the store gives it an id, a time and an actor. */
export interface InventoryHistoryDraft {
  op: InventoryHistoryOp;
  item: string;
  delta: number;
  /** The one instance it is about, or null. */
  instance: string | null;
  /** What the holder has of the item after the whole change. */
  count: number;
  expiresAt: string | null;
  ref: string | null;
}

/** A holder's purchases of a limited item in one period, after the change. */
export interface PurchaseTally {
  item: string;
  period: string;
  count: number;
}

export type InventoryRefusal =
  /** `item` would end below 0: it, or the currency a purchase pays with. `index`: the last operation that took from it. */
  | { refused: "insufficient_items"; index: number; item: string }
  /** `item` would end above its `maxStack`, and above what it held. `index`: the last operation that added to it. */
  | { refused: "stack_limit"; index: number; item: string; maxStack: number }
  /**
   * A price times an amount would pass 2^53 - 1 at operation `index` (`item`: the currency), or `item` would end
   * above it (`index`: the last operation that added to it).
   */
  | { refused: "out_of_range"; index: number; item: string }
  /** A timed item would run out more than `max` seconds from now, at operation `index`. */
  | { refused: "duration_limit"; index: number; item: string; max: number }
  /** Operation `index` would take the holder past `limit` purchases of `item` in the current `per` period. */
  | { refused: "purchase_limit"; index: number; item: string; limit: number; per: PurchasePeriod }
  /** Operation `index` names an instance the holder does not hold (of that item, for a consume), or names it twice. */
  | { refused: "not_found"; index: number; instance: string }
  /** Update `index` asked for another version than the stored `version`. */
  | { refused: "version_conflict"; index: number; instance: string; version: number }
  /** The holder would end with more than `limit` instances, and more than it held; `index` created some last. */
  | { refused: "instance_limit"; index: number; limit: number }
  /** A player's change would take held units of `item` (or the held `instance`); `index` took from it last. */
  | { refused: "item_held"; index: number; item: string; instance?: string };

/** The instances a change names that the holder holds (of its generation), and how many it holds in all. */
export interface HeldInstances {
  /** `heldUntil`: received in a trade and held until then (`TradingSettings.hold`). */
  found: ReadonlyMap<string, { item: string; version: number; heldUntil?: string | null }>;
  count: number;
}

/** What a change does to instances, for the store to write. */
export interface InstanceChanges {
  created: { id: string; item: string; data: string }[];
  consumed: string[];
  updated: { id: string; data?: string; bound?: boolean; version: number }[];
  /** Every instanced item the change touched: its stack lists its instances in the answer. */
  items: string[];
  /** The items of the instances updated: their stacks are changed by the write, though not their counts. */
  updatedItems: string[];
}

const MAX_ITEM_COUNT_EXACT = BigInt(MAX_ITEM_COUNT);
const MAX_DURATION_MS = BigInt(MAX_ITEM_DURATION) * 1000n;

/** Whether a stored stack is held at `atMs`: a timed one only until it runs out. */
function heldAt(stack: HeldStack | undefined, atMs: number): stack is HeldStack {
  return stack !== undefined && (stack.expiresAt === null || Date.parse(stack.expiresAt) > atMs);
}

/**
 * Every item a change may touch: the operations' own, the currencies they pay with and everything they grant. An
 * update names an instance, not an item: the store adds the items of the instances it finds.
 */
export function itemsTouchedBy(operations: InventoryChange[]): string[] {
  return [
    ...new Set(
      operations.flatMap((o) => o.op === "update" ? [] : [
        o.item,
        ...(o.price ?? []).map((p) => p.currency),
        ...(o.contents ?? []).map((g) => g.item),
        ...(o.consumeGrants ?? []).map((g) => g.item),
      ])
    ),
  ];
}

/** The instance ids a change names (consumed or updated), each once, and whether it creates any. */
export function instancesNamedBy(operations: InventoryChange[]): { ids: string[]; creates: boolean } {
  const ids = new Set<string>();
  let creates = false;
  for (const o of operations) {
    if (o.op === "update") {
      ids.add(o.instance);
      continue;
    }
    for (const id of o.instances ?? []) ids.add(id);
    const grants = [...(o.contents ?? []), ...(o.op === "consume" ? o.consumeGrants ?? [] : [])];
    if ((o.instanced && o.op !== "consume" && !o.contents) || grants.some((g) => g.instanced)) creates = true;
  }
  return { ids: [...ids], creates };
}

/** Each item at most once among the operations on items (updates name instances); the caller checks it first. */
export function checkDistinctItems(operations: InventoryChange[]): void {
  const items = operations.flatMap((o) => (o.op === "update" ? [] : [o.item]));
  if (new Set(items).size !== items.length) throw new Error("apply needs each item at most once");
}

/**
 * What a change makes of a holder's stacks at `at` (`held`: what is stored; absent: nothing; a timed row whose time
 * has passed counts as nothing), or why it is refused. The operations are applied in order to exact running totals
 * (BigInt, so no total is ever rounded): a purchase adds its item and pays its price from the same holder, a bundle
 * adds its contents instead of itself (its price paid once per bundle), consuming adds what it grants, a timed item
 * runs until a later time (from when it runs out, or from `at` when it is not active) and a revoke ends it at `at` (a
 * row that ran out already, kept for the claim days, is removed by it: it no longer proves a season's pass was held).
 * Then only the final counts are judged, so the order of the operations never decides whether a change fits:
 * nothing above 2^53 - 1, nothing below 0, nothing above its `maxStack` that was not already (a lowered cap holds
 * from the next change that adds). A price or a grant times an amount past 2^53 - 1, a timed item more than ten
 * years ahead, and a purchase past its limit (`bought`: what the holder bought of each limited item, in the period
 * stored) are refused where they are asked for. Every item touched is in the answer, in the order it was first
 * touched, prices paid included, with one history entry per item each operation moved. Stores call this inside
 * their atomic step, so two purchases at once never spend the same gold nor pass a limit together.
 *
 * Instances: each unit of an instanced item added is a new instance (`newId`), with one history entry each; a
 * consume takes exactly the instances it names, which must be in `instances.found` (the holder's own, of this
 * generation) and of that item, else `not_found`; an update changes one found instance (`ifVersion`, when given,
 * must be its version). The holder's instances (`instances.count`) never end above `MAX_INSTANCES_PER_HOLDER`
 * when the change adds to them.
 *
 * Trade holds: a player's change (`options.player`) never takes units received in a trade that are still held (a
 * consume, or a price paid, would leave fewer than are held), nor a held instance: `item_held`. A server's change
 * takes them; what stays held is never more than what is left.
 */
export function applyInventory(
  operations: InventoryChange[],
  held: ReadonlyMap<string, HeldStack>,
  at: string,
  bought: ReadonlyMap<string, { period: string; count: number }> = new Map(),
  instances: HeldInstances = { found: new Map(), count: 0 },
  newId: () => string = newInstanceId,
  options: { player?: boolean } = {}
): { ok: true; counts: InventoryCount[]; history: InventoryHistoryDraft[]; purchases: PurchaseTally[]; instances: InstanceChanges } | InventoryRefusal {
  const atMs = Date.parse(at);
  const now = BigInt(atMs);
  /** `dropped`: a revoke took a timed row that had run out already (it still proved a season's pass was held). */
  type Total = { before: number; after: bigint; timed: boolean; wasUntil: bigint | null; until: bigint; held: number; dropped: boolean };
  const totals = new Map<string, Total>();
  const tookFrom = new Map<string, number>();
  const addedTo = new Map<string, { index: number; maxStack: number }>();
  const moves: { op: InventoryHistoryOp; item: string; delta: number; ref: string | null; instance: string | null }[] = [];
  const purchases: PurchaseTally[] = [];
  const changes: InstanceChanges = { created: [], consumed: [], updated: [], items: [], updatedItems: [] };
  const instancedItems = new Set<string>();
  const updatedItems = new Set<string>();
  /** Every instance id this change already took or updated: naming one again is naming one no longer there. */
  const named = new Set<string>();
  let createdLastAt = 0;
  const touch = (item: string, timed: boolean) => {
    let total = totals.get(item);
    if (!total) {
      const stack = held.get(item);
      const active = heldAt(stack, atMs);
      const before = active ? stack.count : 0;
      const wasUntil = active && stack.expiresAt !== null ? BigInt(Date.parse(stack.expiresAt)) : null;
      const heldNow = active && stack.held && stack.heldUntil && Date.parse(stack.heldUntil) > atMs ? Math.min(stack.held, before) : 0;
      total = { before, after: BigInt(before), timed, wasUntil, until: wasUntil ?? now, held: heldNow, dropped: false };
      totals.set(item, total);
    }
    return total;
  };
  /** Adds `amount` of a grant; a refusal when it cannot be added at all. */
  const add = (grant: Omit<InventoryGrant, "amount">, amount: bigint, index: number, op: InventoryHistoryOp, ref: string | null): InventoryRefusal | null => {
    if (amount > MAX_ITEM_COUNT_EXACT) return { refused: "out_of_range", index, item: grant.item };
    const total = touch(grant.item, grant.duration !== undefined || grant.until !== undefined);
    if (grant.until !== undefined) {
      // A season's pass: held once, until the season ends. Held until then already, there is nothing to add.
      const until = BigInt(Date.parse(grant.until));
      if (amount !== 1n || total.until >= until) return { refused: "stack_limit", index, item: grant.item, maxStack: 1 };
      moves.push({ op, item: grant.item, delta: Number((until - total.until) / 1000n), ref, instance: null });
      total.until = until;
      return null;
    }
    if (grant.duration !== undefined) {
      const seconds = amount * BigInt(grant.duration);
      total.until += seconds * 1000n;
      if (total.until - now > MAX_DURATION_MS) return { refused: "duration_limit", index, item: grant.item, max: MAX_ITEM_DURATION };
      moves.push({ op, item: grant.item, delta: Number(seconds), ref, instance: null });
      return null;
    }
    total.after += amount;
    addedTo.set(grant.item, { index, maxStack: grant.maxStack });
    if (!grant.instanced) {
      moves.push({ op, item: grant.item, delta: Number(amount), ref, instance: null });
      return null;
    }
    // The app bounds what one request creates (`MAX_INSTANCES_PER_REQUEST`) before any work; never more here.
    if (amount > BigInt(MAX_INSTANCES_PER_REQUEST - changes.created.length)) throw new Error("one change creates at most 25 instances");
    instancedItems.add(grant.item);
    createdLastAt = index;
    for (let n = 0n; n < amount; n++) {
      const id = newId();
      changes.created.push({ id, item: grant.item, data: grant.instanced.data });
      moves.push({ op, item: grant.item, delta: 1, ref, instance: id });
    }
    return null;
  };
  const take = (item: string, amount: bigint, index: number, op: InventoryHistoryOp, ref: string | null) => {
    touch(item, false).after -= amount;
    tookFrom.set(item, index);
    moves.push({ op, item, delta: -Number(amount), ref, instance: null });
  };

  for (const [index, operation] of operations.entries()) {
    if (operation.op === "update") {
      const { instance } = operation;
      const found = instances.found.get(instance);
      if (!found || named.has(instance)) return { refused: "not_found", index, instance };
      if (operation.ifVersion !== undefined && operation.ifVersion !== found.version) {
        return { refused: "version_conflict", index, instance, version: found.version };
      }
      named.add(instance);
      touch(found.item, false);
      instancedItems.add(found.item);
      updatedItems.add(found.item);
      const updated: InstanceChanges["updated"][number] = { id: instance, version: found.version + 1 };
      if (operation.data !== undefined) updated.data = operation.data;
      if (operation.bound !== undefined) updated.bound = operation.bound;
      changes.updated.push(updated);
      moves.push({ op: "update", item: found.item, delta: 0, ref: null, instance });
      continue;
    }
    const { item } = operation;
    const amount = BigInt(operation.amount);
    let refused: InventoryRefusal | null = null;
    if (operation.op === "reclaim") {
      // A refund takes back what is still held, never below 0: what was spent already is the order's `owed`.
      const total = touch(item, false);
      const held = total.after > 0n ? total.after : 0n;
      const taken = held < amount ? held : amount;
      if (taken > 0n) take(item, taken, index, "reclaim", operation.ref ?? null);
      continue;
    }
    if (operation.op === "revoke") {
      const total = touch(item, true);
      if (total.until > now) {
        moves.push({ op: "revoke", item, delta: -Number((total.until - now) / 1000n), ref: null, instance: null });
        total.until = now;
      } else if (held.get(item)?.expiresAt) {
        // Run out already, the row still stays for the claim days, proving a season's pass was held at its end: a
        // revoke (a refund after the end) takes that too, so no premium reward is claimed on it.
        total.dropped = true;
        moves.push({ op: "revoke", item, delta: 0, ref: null, instance: null });
      }
      continue;
    }
    if (operation.op === "consume") {
      // The app refuses this first (`not_consumable`); a timed row has no count to take from.
      if (operation.duration !== undefined || operation.contents !== undefined) throw new Error("a timed item or a bundle is never consumed");
      if (operation.instances) {
        // Exactly these, of this item and this holder; any other is absent, whoever else holds it.
        if (BigInt(operation.instances.length) !== amount) throw new Error("a consume by id takes as many as it names");
        for (const instance of operation.instances) {
          const found = instances.found.get(instance);
          if (!found || found.item !== item || named.has(instance)) return { refused: "not_found", index, instance };
          if (options.player && found.heldUntil && Date.parse(found.heldUntil) > atMs) return { refused: "item_held", index, item, instance };
          named.add(instance);
          changes.consumed.push(instance);
          moves.push({ op: "consume", item, delta: -1, ref: null, instance });
        }
        touch(item, false).after -= amount;
        tookFrom.set(item, index);
        instancedItems.add(item);
      } else {
        take(item, amount, index, "consume", null);
      }
      for (const grant of operation.consumeGrants ?? []) {
        refused ??= add(grant, BigInt(grant.amount) * amount, index, "use", item);
      }
      if (refused) return refused;
      continue;
    }
    if (operation.op === "purchase" && operation.purchaseLimit) {
      const { count, per, period } = operation.purchaseLimit;
      const before = bought.get(item);
      const so = (before && before.period === period ? before.count : 0) + operation.amount;
      if (so > count) return { refused: "purchase_limit", index, item, limit: count, per };
      purchases.push({ item, period, count: so });
    }
    if (operation.contents) {
      for (const grant of operation.contents) refused ??= add(grant, BigInt(grant.amount) * amount, index, "bundle", item);
    } else {
      refused = add(operation, amount, index, operation.op, operation.op === "claim" || operation.op === "grant" ? (operation.ref ?? null) : null);
    }
    if (refused) return refused;
    if (operation.op !== "purchase") continue;
    for (const { currency, amount: cost } of operation.price ?? []) {
      const paid = BigInt(cost) * amount;
      if (paid > MAX_ITEM_COUNT_EXACT) return { refused: "out_of_range", index, item: currency };
      take(currency, paid, index, "pay", item);
    }
  }
  for (const [item, total] of totals) {
    if (!total.timed && total.after > MAX_ITEM_COUNT_EXACT) return { refused: "out_of_range", index: addedTo.get(item)?.index ?? 0, item };
  }
  for (const [item, total] of totals) {
    if (!total.timed && total.after < 0n) return { refused: "insufficient_items", index: tookFrom.get(item) ?? 0, item };
  }
  // A player's change leaves what is held: only what was not received in a trade, or whose hold is over, is theirs to use.
  if (options.player) {
    for (const [item, total] of totals) {
      if (tookFrom.has(item) && total.after < BigInt(total.held)) return { refused: "item_held", index: tookFrom.get(item) ?? 0, item };
    }
  }
  // Every count is now within 0 to 2^53 - 1: exact as a number. A timed item counts 1 while it is active.
  const counts = [...totals].map(([item, total]): InventoryCount => {
    if (!total.timed) {
      const after = Number(total.after);
      return { item, before: total.before, after, expiresAt: null, changed: after !== total.before, held: Math.min(total.held, after) };
    }
    const active = total.until > now;
    return {
      item,
      before: total.before,
      after: active ? 1 : 0,
      expiresAt: active ? new Date(Number(total.until)).toISOString() : null,
      changed: total.until !== (total.wasUntil ?? now) || total.dropped,
      held: 0,
    };
  });
  for (const count of counts) {
    const added = addedTo.get(count.item);
    if (added && count.after > added.maxStack && count.after > count.before) {
      return { refused: "stack_limit", index: added.index, item: count.item, maxStack: added.maxStack };
    }
  }
  // All items together: a holder never ends above its instance limit, unless it already was and only takes away.
  const instanceTotal = instances.count + changes.created.length - changes.consumed.length;
  if (changes.created.length > 0 && instanceTotal > MAX_INSTANCES_PER_HOLDER && instanceTotal > instances.count) {
    return { refused: "instance_limit", index: createdLastAt, limit: MAX_INSTANCES_PER_HOLDER };
  }
  const final = new Map(counts.map((c) => [c.item, c]));
  const history = moves.map((move): InventoryHistoryDraft => {
    const count = final.get(move.item) as InventoryCount;
    return { ...move, count: count.after, expiresAt: count.expiresAt };
  });
  changes.items = [...instancedItems];
  changes.updatedItems = [...updatedItems];
  return { ok: true, counts, history, purchases, instances: changes };
}

/** The history entry of a stack a catalog change removed: what it held, now gone. A timed one's delta is in seconds. */
export function removedEntry(stack: HeldStack & { item: string }, at: string): InventoryHistoryDraft | null {
  const atMs = Date.parse(at);
  if (!heldAt(stack, atMs)) return null;
  const delta = stack.expiresAt === null ? -stack.count : -Number((BigInt(Date.parse(stack.expiresAt)) - BigInt(atMs)) / 1000n);
  return { op: "removed", item: stack.item, delta, instance: null, count: 0, expiresAt: null, ref: null };
}

/** How far back a holder's history reaches from `at`: entries older are pruned. */
export function historyCutoff(at: string, days: number): string {
  return new Date(Date.parse(at) - days * 86_400_000).toISOString();
}

/**
 * A write at `at` removes its holder's timed rows that ran out at or before this: rows run out for
 * `SEASON_CLAIM_DAYS`. Until then a run-out row stays, read as absent, so a pass that ran out at its season's end
 * still shows it was held for the premium rewards claimed in the days after.
 */
export function runOutCutoff(at: string): string {
  return historyCutoff(at, SEASON_CLAIM_DAYS);
}
