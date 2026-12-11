// Analytics: which of a scope's events the backend also sends to the project's Telemetry on
// the website, where the studio builds its own dashboards next to what its game sends with PurrTelemetry.Track. Defined
// here once as data, like rules: the JSON Schema below is published (`GET /api/schema/events/analytics`), an editor
// builds its form from it, and `validateAnalytics` enforces it. Conditions are the rules' own (`checkCondition`).

import { CUSTOM_PREFIX, EVENT_TYPES, eventTypeOf, isCustomType, type EventEnvelope } from "./catalog.ts";
import { checkCondition, conditionHolds, MAX_CONDITIONS, type RuleCondition, type RulesProblem } from "./rules.ts";

export const MAX_TRACKS = 30;
export const MAX_TRACK_DESCRIPTION = 200;
/** Every custom event a game server sends, whatever its name. */
export const ALL_CUSTOM = "custom.*";

export interface AnalyticsTrack {
  event: string;
  when: RuleCondition[];
  enabled: boolean;
  description?: string;
}

export interface AnalyticsSettings {
  version: 1;
  track: AnalyticsTrack[];
}

export const EMPTY_ANALYTICS: AnalyticsSettings = { version: 1, track: [] };

/**
 * Fields of an event's data never sent: another player's id. An event is erased with the player it is about
 * (`player_id`), never with the other player it names, so their id would outlive their account in the studio's
 * Telemetry.
 */
const WITHHELD: Record<string, readonly string[]> = {
  "friend.added": ["with"],
  "trade.done": ["with"],
};

/** Property names the envelope's own fields take; a data field of the same name is sent as `data_<name>`. */
export const ENVELOPE_PROPERTIES = ["player_id", "scope", "event_id", "caused_by", "entity_type", "entity_id"] as const;
/**
 * The names the website's Telemetry reads as whose event it is or which session it belongs to (its user-telemetry.ts
 * PLAYER_KEY_CANDIDATES and SESSION_KEY_CANDIDATES; erasure matches on them). A data field with one of these names is
 * sent as `data_<name>` too, so a server's custom data never ties an event to another player or their session.
 */
export const IDENTITY_PROPERTIES = [
  "eos_id", "eosId", "user_id", "userId", "playerId", "steam_id", "steamId", "device_id", "deviceId",
  "session_id", "sessionId", "session",
] as const;
const RESERVED = new Set<string>([...ENVELOPE_PROPERTIES, ...IDENTITY_PROPERTIES]);

export const ANALYTICS_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://backend.purrnet.dev/api/schema/events/analytics",
  title: "Analytics",
  description:
    "Which of this scope's events the backend also sends to the project's Telemetry on the PurrNet dashboard (the Telemetry service must be on " +
    "for the project), where you chart them next to your game's own PurrTelemetry.Track events. An event is sent once when any enabled entry " +
    `matches it. Nothing is sent until you add an entry. At most ${MAX_TRACKS} entries. Each event is sent with source "backend", its type as the ` +
    "event name, its data fields as properties, and player_id, scope, event_id, caused_by (player, server, backend or rule) and, for an entity, " +
    "entity_type and entity_id. Another player's id (friend.added and trade.done's with) is never sent, and player.deleted is sent without " +
    "player_id, so it counts deletions without naming anyone. Deleting a player's account deletes their events from Telemetry. Event types and " +
    "their fields: GET /api/schema/events.",
  type: "object",
  additionalProperties: false,
  required: ["version", "track"],
  properties: {
    version: { const: 1, title: "Format version", description: "Always 1." },
    track: {
      type: "array",
      title: "Sent events",
      description: `At most ${MAX_TRACKS}. An event matching several is sent once.`,
      maxItems: MAX_TRACKS,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["event"],
        properties: {
          event: {
            type: "string",
            title: "Event",
            description: `An event type of GET /api/schema/events, custom.<name> for one of a game server's own, or ${ALL_CUSTOM} for every one of them.`,
            examples: ["player.active", "payment.paid", "custom.matchFinished", ALL_CUSTOM],
            anyOf: [{ enum: [...EVENT_TYPES.map((t) => t.type), ALL_CUSTOM] }, { pattern: "^custom\\.[A-Za-z][A-Za-z0-9_]{0,63}$" }],
          },
          when: {
            type: "array",
            title: "Conditions",
            description: `0-${MAX_CONDITIONS} conditions on the event's data, as in rules; all must hold. None: every event of the type.`,
            maxItems: MAX_CONDITIONS,
            items: { $ref: "https://backend.purrnet.dev/api/schema/events/rules#/properties/rules/items/properties/when/items" },
          },
          enabled: { type: "boolean", default: true, title: "On", description: "Off: kept, but sends nothing." },
          description: { type: "string", maxLength: MAX_TRACK_DESCRIPTION, title: "Description", description: "A note for whoever reads these next. No effect." },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      track: [
        { event: "player.active", description: "Daily active players: count unique player_id." },
        { event: "payment.paid" },
        { event: "stat.changed", when: [{ field: "stat", op: "in", value: ["kills", "wins"] }] },
        { event: ALL_CUSTOM },
      ],
    },
  ],
};

export type AnalyticsValidation = { ok: true; settings: AnalyticsSettings } | { ok: false; problems: RulesProblem[] };

const FIELDS = ["event", "when", "enabled", "description"];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The settings as sent, checked against the schema and the event catalog. */
export function validateAnalytics(input: unknown): AnalyticsValidation {
  const problems: RulesProblem[] = [];
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "must be an object" }] };
  for (const field of Object.keys(input)) if (field !== "version" && field !== "track") problems.push({ path: `/${field}`, message: "is not a field of this format" });
  if (input.version !== 1) problems.push({ path: "/version", message: "must be 1" });

  const track: AnalyticsTrack[] = [];
  if (!Array.isArray(input.track)) {
    problems.push({ path: "/track", message: "must be an array" });
  } else if (input.track.length > MAX_TRACKS) {
    problems.push({ path: "/track", message: `must hold at most ${MAX_TRACKS} entries` });
  } else {
    input.track.forEach((entry: unknown, index: number) => {
      const path = `/track/${index}`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object with an event" });
        return;
      }
      for (const field of Object.keys(entry)) if (!FIELDS.includes(field)) problems.push({ path: `${path}/${field}`, message: "is not a field of this format" });
      const { event } = entry;
      const eventOk = typeof event === "string" && (event === ALL_CUSTOM || eventTypeOf(event) !== null || isCustomType(event));
      if (!eventOk) {
        problems.push({ path: `${path}/event`, message: `must be an event type of GET /api/schema/events, custom.<name> or ${ALL_CUSTOM}` });
        return;
      }
      // custom.* reads any top-level field, exactly like one custom event.
      const conditionsOf = event === ALL_CUSTOM ? `${CUSTOM_PREFIX}any` : (event as string);
      const definition: AnalyticsTrack = { event: event as string, when: [], enabled: true };
      if (entry.when !== undefined) {
        if (!Array.isArray(entry.when) || entry.when.length > MAX_CONDITIONS) {
          problems.push({ path: `${path}/when`, message: `must be a list of at most ${MAX_CONDITIONS} conditions` });
        } else {
          entry.when.forEach((c: unknown, i: number) => {
            const checked = checkCondition(conditionsOf, c, `${path}/when/${i}`, problems);
            if (checked) definition.when.push(checked);
          });
        }
      }
      if (entry.enabled !== undefined) {
        if (typeof entry.enabled !== "boolean") problems.push({ path: `${path}/enabled`, message: "must be true or false" });
        else definition.enabled = entry.enabled;
      }
      if (entry.description !== undefined) {
        if (typeof entry.description !== "string" || entry.description.length > MAX_TRACK_DESCRIPTION) {
          problems.push({ path: `${path}/description`, message: `must be text of at most ${MAX_TRACK_DESCRIPTION} characters` });
        } else definition.description = entry.description;
      }
      track.push(definition);
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, settings: { version: 1, track } };
}

function covers(entry: AnalyticsTrack, type: string): boolean {
  return entry.event === type || (entry.event === ALL_CUSTOM && isCustomType(type));
}

/** Whether any enabled entry sends events of `type` (before conditions): decides whether a source raises it at all. */
export function tracksType(settings: AnalyticsSettings, type: string): boolean {
  return settings.track.some((t) => t.enabled && covers(t, type));
}

/** Whether the event is sent: an enabled entry for its type whose conditions all hold. Admins' tests never are. */
export function isTracked(settings: AnalyticsSettings, event: Pick<EventEnvelope, "type" | "data" | "entity" | "source">): boolean {
  if (event.source === "test") return false;
  return settings.track.some((t) => t.enabled && covers(t, event.type) && t.when.every((c) => conditionHolds(c, event)));
}

/** One event as the website's Telemetry stores it (its `POST /api/internal/backend/telemetry`). */
export interface TelemetryEvent {
  event_name: string;
  properties: Record<string, unknown>;
  occurred_at: string;
}

/** The event as Telemetry gets it: its data flat, the envelope's fields under their own names, another player's id left out. */
export function telemetryEventOf(event: EventEnvelope, scope: string): TelemetryEvent {
  const properties: Record<string, unknown> = {};
  const withheld = WITHHELD[event.type] ?? [];
  for (const [key, value] of Object.entries(event.data)) {
    if (withheld.includes(key)) continue;
    properties[RESERVED.has(key) ? `data_${key}` : key] = value;
  }
  if (event.playerId !== null && event.type !== "player.deleted") properties.player_id = event.playerId;
  properties.scope = scope;
  properties.event_id = event.id;
  properties.caused_by = event.source;
  if (event.entity) {
    properties.entity_type = event.entity.type;
    properties.entity_id = event.entity.id;
  }
  return { event_name: event.type, properties, occurred_at: event.at };
}
