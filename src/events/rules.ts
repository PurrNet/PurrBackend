// Rules: a project scope's list of "when this event happens, and these conditions hold,
// call that function". Like schedules, defined here once as data: the JSON Schema below is published
// (`GET /api/schema/events/rules`), an editor builds its form from it, and `validateRules` enforces it.
// `test/events.test.ts` fails if the two disagree about which fields exist.

import { FUNCTION_NAME_RE } from "../functions/registry.ts";
import { CUSTOM_EVENT_NAME_RE, eventTypeOf, EVENT_TYPES, isCustomType, type EventEnvelope, type EventFieldType } from "./catalog.ts";

export const MAX_RULES = 50;
export const MAX_CONDITIONS = 8;
export const MAX_IN_VALUES = 20;
/** The most a rule's arguments may take, as JSON (the function's own bound applies too, when it runs). */
export const MAX_RULE_ARGS_BYTES = 16 * 1024;
export const MAX_RULE_DESCRIPTION = 200;
/** A string a condition compares with: at most this long. */
export const MAX_CONDITION_STRING = 200;
export const DEFAULT_PER_PLAYER_PER_MINUTE = 10;
export const MAX_PER_PLAYER_PER_MINUTE = 60;
/** A rule's name: like a function's. */
export const RULE_NAME_RE = FUNCTION_NAME_RE;
/**
 * Deliveries in a row that failed before the backend pauses a rule. Saving the rule changed resumes it, and so does
 * `POST /api/admin/events/rules/<name>/resume`; saved unchanged, it stays paused.
 */
export const PAUSE_RULE_AFTER_FAILURES = 10;

export const CONDITION_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "in", "exists"] as const;
export type ConditionOp = (typeof CONDITION_OPS)[number];
const NUMBER_OPS: readonly ConditionOp[] = ["gt", "gte", "lt", "lte"];

export interface RuleCondition {
  field: string;
  op: ConditionOp;
  /** eq/ne/gt/gte/lt/lte: a string or number (null for eq/ne); in: 1-20 of them; exists: true or false. */
  value: unknown;
}

export interface RuleDefinition {
  name: string;
  event: string;
  when: RuleCondition[];
  function: string;
  /** Sent as the call's arguments (null: none). */
  args: unknown;
  perPlayerPerMinute: number;
  enabled: boolean;
  description?: string;
}

export interface RuleSet {
  version: 1;
  /** Ordered by name. */
  rules: RuleDefinition[];
}

export const RULES_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://backend.purrnet.dev/api/schema/events/rules",
  title: "Rules",
  description:
    "When an event happens and the conditions hold, the backend calls one of the scope's functions as the project's server, for the event's player " +
    `(with a call grant for that player, except player.deleted). At most ${MAX_RULES} rules. Each call counts as a function call. ` +
    `A rule whose deliveries fail ${PAUSE_RULE_AFTER_FAILURES} times in a row is paused. Saving the rules keeps the counts and pause of ` +
    "each rule that is exactly as it was; a changed rule (its description too) starts over, which resumes it. " +
    "POST /api/admin/events/rules/<name>/resume resumes a paused rule without changing it. " +
    "Writes a rule's own function makes set off no rules. Event types and their fields: GET /api/schema/events.",
  type: "object",
  additionalProperties: false,
  required: ["version", "rules"],
  properties: {
    version: { const: 1, title: "Format version", description: "Always 1." },
    rules: {
      type: "array",
      title: "Rules",
      description: `At most ${MAX_RULES}, each once by name.`,
      maxItems: MAX_RULES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "event", "function"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "This rule's name: 1-64 letters, digits and _, starting with a letter.",
            pattern: RULE_NAME_RE.source,
            examples: ["slayerBadge"],
          },
          event: {
            type: "string",
            title: "Event",
            description: "The event type it waits for: one of GET /api/schema/events, or custom.<name> for a game server's own.",
            examples: ["stat.changed", "custom.matchFinished"],
            anyOf: [{ enum: EVENT_TYPES.map((t) => t.type) }, { pattern: `^custom\\.${CUSTOM_EVENT_NAME_RE.source.slice(1)}` }],
          },
          when: {
            type: "array",
            title: "Conditions",
            description: `0-${MAX_CONDITIONS} conditions on the event's data; all must hold. None: every event of the type.`,
            maxItems: MAX_CONDITIONS,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["field", "op"],
              properties: {
                field: {
                  type: "string",
                  title: "Field",
                  description: "One of the event type's data fields, or entity.type. For a custom event: a top-level field of its data.",
                },
                op: {
                  enum: CONDITION_OPS,
                  title: "Operator",
                  description: "eq, ne; gt, gte, lt, lte (numbers only); in (one of 1-20 values); exists (true: the field is there and not null).",
                },
                value: {
                  title: "Value",
                  description: `A string (at most ${MAX_CONDITION_STRING} characters), number, or true/false (a boolean field) to compare with; for in, a list of them; for exists, true or false.`,
                },
              },
            },
          },
          function: {
            type: "string",
            title: "Function",
            description: "The function it calls. Its callers must be servers or any: a rule's call is the project's server calling, for the event's player.",
            pattern: FUNCTION_NAME_RE.source,
          },
          args: { title: "Arguments", description: `Sent to the function as its arguments, as JSON (at most ${MAX_RULE_ARGS_BYTES} bytes). Left out: null. The event itself is sent as event.` },
          perPlayerPerMinute: {
            type: "integer",
            title: "Calls per player per minute",
            description: `How many of this rule's calls one player's events may set off in a minute (1-${MAX_PER_PLAYER_PER_MINUTE}); past it, the event is dropped for this rule and counted.`,
            minimum: 1,
            maximum: MAX_PER_PLAYER_PER_MINUTE,
            default: DEFAULT_PER_PLAYER_PER_MINUTE,
          },
          enabled: { type: "boolean", default: true, title: "On", description: "Off: kept, but waits for nothing (Test still works)." },
          description: { type: "string", maxLength: MAX_RULE_DESCRIPTION, title: "Description", description: "A note for whoever reads these next. No effect." },
        },
      },
    },
  },
  examples: [
    {
      version: 1,
      rules: [
        {
          name: "slayerBadge",
          event: "stat.changed",
          when: [
            { field: "stat", op: "eq", value: "kills" },
            { field: "value", op: "gte", value: 100 },
            { field: "previous", op: "lt", value: 100 },
          ],
          function: "grantSlayerBadge",
        },
        { name: "forgetPlayer", event: "player.deleted", function: "eraseElsewhere" },
      ],
    },
  ],
};

export interface RulesProblem {
  path: string;
  message: string;
}

export type RulesValidation = { ok: true; rules: RuleSet } | { ok: false; problems: RulesProblem[] };

const FIELDS = ["name", "event", "when", "function", "args", "perPlayerPerMinute", "enabled", "description"] as const;
const CONDITION_FIELDS = ["field", "op", "value"];
/** A custom event's field a condition reads: a name by the naming rule. */
const CUSTOM_FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scalarProblem(value: unknown, type: EventFieldType | null): string | null {
  if (typeof value === "string") {
    if (value.length > MAX_CONDITION_STRING) return `must be at most ${MAX_CONDITION_STRING} characters`;
    if (type === "number") return "must be a number: the field holds numbers";
    if (type === "boolean") return "must be true or false: the field holds true or false";
    return null;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "must be a finite number";
    if (type === "string") return "must be text: the field holds text";
    if (type === "boolean") return "must be true or false: the field holds true or false";
    return null;
  }
  if (typeof value === "boolean") {
    if (type === "string" || type === "number") return `must be ${type === "string" ? "text" : "a number"}: the field holds ${type === "string" ? "text" : "numbers"}`;
    return null;
  }
  return type === "boolean" ? "must be true or false" : "must be a string or a number";
}

/** The field's type for this event type: null for any custom field; undefined when the type has no such field. */
function fieldTypeOf(event: string, field: string): { type: EventFieldType | null; nullable: boolean } | undefined {
  if (isCustomType(event)) return CUSTOM_FIELD_RE.test(field) ? { type: null, nullable: true } : undefined;
  const definition = eventTypeOf(event);
  if (!definition) return undefined;
  if (field === "entity.type") return definition.entity ? { type: "string", nullable: true } : undefined;
  // Own fields only: "constructor" or "toString" is no field of any event.
  const known = Object.hasOwn(definition.fields, field) ? definition.fields[field] : undefined;
  return known ? { type: known.type, nullable: known.nullable === true } : undefined;
}

/** One condition on `event` (a type of the catalog or `custom.<name>`), as sent; null when it is not one. Analytics reads the same. */
export function checkCondition(event: string, entry: unknown, path: string, problems: RulesProblem[]): RuleCondition | null {
  if (!isObject(entry)) {
    problems.push({ path, message: "must be an object with a field and an op" });
    return null;
  }
  for (const key of Object.keys(entry)) if (!CONDITION_FIELDS.includes(key)) problems.push({ path: `${path}/${key}`, message: "is not a field of this format" });
  const { field, op, value } = entry;
  if (typeof field !== "string") {
    problems.push({ path: `${path}/field`, message: "must be a field's name" });
    return null;
  }
  const type = fieldTypeOf(event, field);
  if (!type) {
    problems.push({ path: `${path}/field`, message: `"${field.slice(0, 64)}" is not a field of ${event} (see GET /api/schema/events)` });
    return null;
  }
  if (typeof op !== "string" || !(CONDITION_OPS as readonly string[]).includes(op)) {
    problems.push({ path: `${path}/op`, message: `must be one of ${CONDITION_OPS.join(", ")}` });
    return null;
  }
  const condition = { field, op: op as ConditionOp, value };
  if (op === "exists") {
    if (typeof value !== "boolean") problems.push({ path: `${path}/value`, message: "must be true or false for exists" });
    return condition;
  }
  if (op === "in") {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IN_VALUES) {
      problems.push({ path: `${path}/value`, message: `must be a list of 1-${MAX_IN_VALUES} values for in` });
      return condition;
    }
    value.forEach((v, i) => {
      const why = scalarProblem(v, type.type);
      if (why) problems.push({ path: `${path}/value/${i}`, message: why });
    });
    return condition;
  }
  if (NUMBER_OPS.includes(op as ConditionOp)) {
    if (type.type === "string" || type.type === "boolean") {
      problems.push({ path: `${path}/op`, message: `${op} compares numbers, and ${field} holds ${type.type === "string" ? "text" : "true or false"}` });
    }
    else if (typeof value !== "number" || !Number.isFinite(value)) problems.push({ path: `${path}/value`, message: `must be a number for ${op}` });
    return condition;
  }
  // eq, ne: null only where the field may be null.
  if (value === null) {
    if (!type.nullable) problems.push({ path: `${path}/value`, message: `${field} is never null` });
    return condition;
  }
  const why = scalarProblem(value, type.type);
  if (why) problems.push({ path: `${path}/value`, message: why });
  return condition;
}

/** The rules as sent, checked against the schema and the event catalog. */
export function validateRules(input: unknown): RulesValidation {
  const problems: RulesProblem[] = [];
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "must be an object" }] };
  for (const field of Object.keys(input)) if (field !== "version" && field !== "rules") problems.push({ path: `/${field}`, message: "is not a field of this format" });
  if (input.version !== 1) problems.push({ path: "/version", message: "must be 1" });

  const rules: RuleDefinition[] = [];
  if (!Array.isArray(input.rules)) {
    problems.push({ path: "/rules", message: "must be an array" });
  } else if (input.rules.length > MAX_RULES) {
    problems.push({ path: "/rules", message: `must hold at most ${MAX_RULES} rules` });
  } else {
    const seen = new Set<string>();
    input.rules.forEach((entry: unknown, index: number) => {
      const path = `/rules/${index}`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object with a name, an event and a function" });
        return;
      }
      for (const field of Object.keys(entry)) {
        if (!(FIELDS as readonly string[]).includes(field)) problems.push({ path: `${path}/${field}`, message: "is not a field of this format" });
      }
      const { name, event, function: fn } = entry;
      if (typeof name !== "string" || !RULE_NAME_RE.test(name)) {
        problems.push({ path: `${path}/name`, message: "must be 1-64 letters, digits and _, starting with a letter" });
        return;
      }
      if (seen.has(name)) problems.push({ path: `${path}/name`, message: `"${name}" is named twice` });
      seen.add(name);
      if (typeof fn !== "string" || !FUNCTION_NAME_RE.test(fn)) problems.push({ path: `${path}/function`, message: "must be a function's name" });
      const eventOk = typeof event === "string" && (eventTypeOf(event) !== null || isCustomType(event));
      if (!eventOk) problems.push({ path: `${path}/event`, message: "must be an event type of GET /api/schema/events, or custom.<name>" });

      const when: RuleCondition[] = [];
      if (entry.when !== undefined) {
        if (!Array.isArray(entry.when) || entry.when.length > MAX_CONDITIONS) {
          problems.push({ path: `${path}/when`, message: `must be a list of at most ${MAX_CONDITIONS} conditions` });
        } else if (eventOk) {
          entry.when.forEach((c: unknown, i: number) => {
            const checked = checkCondition(event as string, c, `${path}/when/${i}`, problems);
            if (checked) when.push(checked);
          });
        }
      }

      const args = entry.args === undefined ? null : entry.args;
      if (Buffer.byteLength(JSON.stringify(args)) > MAX_RULE_ARGS_BYTES) {
        problems.push({ path: `${path}/args`, message: `must be at most ${MAX_RULE_ARGS_BYTES} bytes as JSON` });
      }
      const definition: RuleDefinition = {
        name,
        event: typeof event === "string" ? event : "",
        when,
        function: typeof fn === "string" ? fn : "",
        args,
        perPlayerPerMinute: DEFAULT_PER_PLAYER_PER_MINUTE,
        enabled: true,
      };
      if (entry.perPlayerPerMinute !== undefined) {
        const n = entry.perPlayerPerMinute;
        if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_PER_PLAYER_PER_MINUTE) {
          problems.push({ path: `${path}/perPlayerPerMinute`, message: `must be a whole number from 1 to ${MAX_PER_PLAYER_PER_MINUTE}` });
        } else definition.perPlayerPerMinute = n;
      }
      if (entry.enabled !== undefined) {
        if (typeof entry.enabled !== "boolean") problems.push({ path: `${path}/enabled`, message: "must be true or false" });
        else definition.enabled = entry.enabled;
      }
      if (entry.description !== undefined) {
        if (typeof entry.description !== "string" || entry.description.length > MAX_RULE_DESCRIPTION) {
          problems.push({ path: `${path}/description`, message: `must be text of at most ${MAX_RULE_DESCRIPTION} characters` });
        } else definition.description = entry.description;
      }
      rules.push(definition);
    });
  }

  if (problems.length > 0) return { ok: false, problems };
  rules.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { ok: true, rules: { version: 1, rules } };
}

function fieldValue(event: Pick<EventEnvelope, "data" | "entity">, field: string): unknown {
  if (field === "entity.type") return event.entity?.type ?? null;
  return Object.prototype.hasOwnProperty.call(event.data, field) ? event.data[field] : undefined;
}

function equal(a: unknown, b: unknown): boolean {
  return (typeof a === "string" || typeof a === "number" || typeof a === "boolean" || a === null) && a === b;
}

/** Whether one condition holds for the event. A field missing, or of another type than the value, never matches (but `ne`). */
export function conditionHolds(condition: RuleCondition, event: Pick<EventEnvelope, "data" | "entity">): boolean {
  const actual = fieldValue(event, condition.field);
  const { op, value } = condition;
  switch (op) {
    case "exists":
      return (actual !== undefined && actual !== null) === value;
    case "eq":
      return equal(actual, value);
    case "ne":
      return !equal(actual, value);
    case "in":
      return Array.isArray(value) && value.some((v) => equal(actual, v));
    default: {
      if (typeof actual !== "number" || typeof value !== "number") return false;
      if (op === "gt") return actual > value;
      if (op === "gte") return actual >= value;
      if (op === "lt") return actual < value;
      return actual <= value;
    }
  }
}

/** The enabled rules of `set` the event sets off: its type, and every condition holding. */
export function rulesFor(set: RuleSet, event: Pick<EventEnvelope, "type" | "data" | "entity">): RuleDefinition[] {
  return set.rules.filter((r) => r.enabled && r.event === event.type && r.when.every((c) => conditionHolds(c, event)));
}
