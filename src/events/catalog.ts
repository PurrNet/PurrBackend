// Events: what the backend raises after a change it stored, and what a game server sends with
// its secret key (`custom.<name>`). Defined here once as data: the catalog below is published (`GET /api/schema/events`),
// the rules editor offers each type's fields from it, and `validateRules` (rules.ts) refuses a condition on a field the
// type does not have.

import { FUNCTION_NAME_RE } from "../functions/registry.ts";

/** A custom event's name (after `custom.`): like a function's. */
export const CUSTOM_EVENT_NAME_RE = FUNCTION_NAME_RE;
export const CUSTOM_PREFIX = "custom.";
/** The most a custom event's `data` may take, as JSON. */
export const MAX_CUSTOM_EVENT_BYTES = 4 * 1024;

export type EventFieldType = "string" | "number" | "boolean";

type EventField = { type: EventFieldType; nullable?: boolean; description: string };

export interface EventTypeDefinition {
  type: string;
  title: string;
  description: string;
  /** The fields of the event's `data`, and what each holds. `entity.type` is a field of every type that has `entity`. */
  fields: Record<string, EventField>;
  /** Whether events of this type may be about one of the player's entities (`entity`). */
  entity: boolean;
  /** Whether an event of this type comes with a call grant for its player. */
  grant: boolean;
}

/** What both payment events say about the money: enough to chart revenue by currency, without test-store payments. */
const PAYMENT_FIELDS: Record<string, EventField> = {
  quantity: { type: "number", description: "How many of the product were bought." },
  amount: {
    type: "number",
    nullable: true,
    description: "What the store said was paid, in the currency's minor unit (cents for USD: 499 is $4.99); null when the store did not say.",
  },
  currency: { type: "string", nullable: true, description: "The ISO 4217 code of amount (USD, EUR, ...); null with amount." },
  sandbox: { type: "boolean", description: "true for a test or sandbox payment: leave it out of revenue." },
};

export const EVENT_TYPES: readonly EventTypeDefinition[] = [
  {
    type: "stat.changed",
    title: "A stat changed",
    description: "A stat write (a player's or a server's) changed a value, the player's own or one of their entities'. Not raised when the value stayed the same.",
    entity: true,
    grant: true,
    fields: {
      stat: { type: "string", description: "The stat's name." },
      previous: { type: "number", nullable: true, description: "The value before, in the same period; null when there was none." },
      value: { type: "number", description: "The value after." },
      period: { type: "string", description: "The period the value is in (its start, as the stat reports it)." },
    },
  },
  {
    type: "inventory.changed",
    title: "An inventory changed",
    description: "One operation of a grant, purchase, consume or revoke changed a stack: one event per operation and item.",
    entity: true,
    grant: true,
    fields: {
      op: { type: "string", description: "grant, purchase, consume or revoke." },
      item: { type: "string", description: "The item's name." },
      delta: {
        type: "number",
        description: "How much the operation asked for: positive for a grant or purchase, negative for a consume or revoke (a revoke ends one timed item: -1). A bundle's operation names the bundle.",
      },
      count: { type: "number", description: "The stack's count after." },
    },
  },
  {
    type: "payment.paid",
    title: "A payment was paid",
    description: "A real-money order was paid and its items granted.",
    entity: false,
    grant: true,
    fields: {
      provider: { type: "string", description: "The payment provider (test, steam, apple, google-play, stripe, xsolla)." },
      product: { type: "string", description: "The product's name in the catalog." },
      orderId: { type: "string", description: "The order's id." },
      ...PAYMENT_FIELDS,
    },
  },
  {
    type: "payment.stuck",
    title: "A payment could not be granted",
    description:
      "The store took a player's money and the items were not granted: the purchase is kept as paid. Its grant is tried " +
      "again when the player's game reads it; payment.paid follows once it lands. Raised once per purchase.",
    entity: false,
    grant: true,
    fields: {
      provider: { type: "string", description: "The payment provider." },
      product: { type: "string", description: "The product's name in the catalog." },
      orderId: { type: "string", description: "The order's id." },
      reason: {
        type: "string",
        description: "Why: an error code, such as stack_limit, product_limit, product_unavailable, or payment_mismatch (what was paid is not what was asked for: your server accepts or refunds it).",
      },
      ...PAYMENT_FIELDS,
    },
  },
  {
    type: "payment.refunded",
    title: "A payment was refunded",
    description: "A store reported that a paid order was refunded.",
    entity: false,
    grant: true,
    fields: {
      provider: { type: "string", description: "The payment provider." },
      product: { type: "string", description: "The product's name in the catalog." },
      orderId: { type: "string", description: "The order's id." },
      ...PAYMENT_FIELDS,
    },
  },
  {
    type: "trade.done",
    title: "A trade was done",
    description: "A trade was carried out: one event for each of its two players.",
    entity: false,
    grant: true,
    fields: {
      tradeId: { type: "string", description: "The trade's id." },
      with: { type: "string", description: "The other player's id." },
    },
  },
  {
    type: "friend.added",
    title: "Two players became friends",
    description: "Two players became friends: one event for each of them.",
    entity: false,
    grant: true,
    fields: {
      with: { type: "string", description: "The other player's id." },
    },
  },
  {
    type: "player.active",
    title: "A player was active today",
    description:
      "The player's game made its first request of the day (UTC) to this scope, signed in. At most once a day per player and scope (" +
      "a few more when the backend runs on several machines without a shared rate limiter). With analytics, the count of unique players is the daily active players.",
    entity: false,
    grant: true,
    fields: {
      day: { type: "string", description: "The UTC day, YYYY-MM-DD." },
    },
  },
  {
    type: "player.deleted",
    title: "A player's account was deleted",
    description:
      "Raised after the account is gone, so the studio can erase what it keeps about the player elsewhere. The call has the player id but no grant: there is nothing left here to act on.",
    entity: false,
    grant: false,
    fields: {},
  },
];

const BY_TYPE = new Map(EVENT_TYPES.map((t) => [t.type, t]));

/** The definition of a built-in type, or null (a custom event, or no such type). */
export function eventTypeOf(type: string): EventTypeDefinition | null {
  return BY_TYPE.get(type) ?? null;
}

/** Whether `type` names an event a rule may wait for: a built-in type or `custom.<name>`. */
export function isEventType(type: string): boolean {
  return BY_TYPE.has(type) || isCustomType(type);
}

export function isCustomType(type: string): boolean {
  return type.startsWith(CUSTOM_PREFIX) && CUSTOM_EVENT_NAME_RE.test(type.slice(CUSTOM_PREFIX.length));
}

/** Who caused an event. "rule": a rule's own function wrote it (it sets off no rules); "test": an admin's test. */
export type EventSource = "player" | "server" | "backend" | "rule" | "test";

/** The one shape every event has; handed to a rule's function as `event`. */
export interface EventEnvelope {
  id: string;
  type: string;
  at: string;
  playerId: string | null;
  entity: { type: string; id: string } | null;
  source: EventSource;
  data: Record<string, unknown>;
}

export const EVENTS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://backend.purrnet.dev/api/schema/events",
  title: "Events",
  description:
    "The events rules can wait for and analytics can send: the backend's own, raised after the change they report was stored, and custom ones a game server sends " +
    `(POST /api/server/events, as custom.<name>, data at most ${MAX_CUSTOM_EVENT_BYTES} bytes). Events are not kept here: one no rule wants and analytics does not send ` +
    "is dropped where it is raised; analytics sends its own to the project's Telemetry (GET /api/schema/events/analytics).",
  envelope: {
    id: "evt_...: unique; a function that must run once per event checks it",
    type: "the event's type",
    at: "when it was raised (ISO 8601, UTC)",
    playerId: "the player it is about, or null",
    entity: "{ type, id } when it is about one of the player's entities, else null",
    source: "player, server, backend, rule or test",
    data: "the type's fields",
  },
  types: EVENT_TYPES,
  custom: {
    type: "custom.<name>",
    name: CUSTOM_EVENT_NAME_RE.source,
    description: "Sent by a game server with the secret key. Its data is the server's own JSON object; a rule's condition reads its top-level fields.",
  },
};
