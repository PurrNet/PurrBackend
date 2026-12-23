/**
 * Legacy imports: one player's state from another backend (PlayFab, ...), staged by the studio's migration tool
 * and applied once to the Purr player it belongs to. This file is the bundle's
 * format and its checks of shape and bounds; what the project's configuration says of it (items, stats, entity
 * types) is checked in app.ts, against the configuration as it is when the bundle is staged and again when applied.
 */

import { banExpiry } from "./bans.ts";

/**
 * Where an imported ban's reason is kept: the player's data, under the name the README gives for it. The ban itself
 * (`BanStore`) holds only a hash and its end. It goes with the account; the ban does not.
 */
export const BAN_REASON_KEY = "private.ban";
/** Characters of a ban's reason. */
export const MAX_BAN_REASON = 1000;

/** The source a bundle comes from: `playfab`, or a studio's own name. Lower case, like a sign-in provider. */
export const IMPORT_SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** An id in the source (a PlayFab id, a character id): opaque, no slash, no spaces. */
export const LEGACY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A key or stat name, as player data and stats name them. */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A bundle's body, whole: the largest player the migration carries in one request. */
export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
/** Items (stacks) one bundle grants the player. */
export const MAX_IMPORT_ITEMS = 100;
/** Stats per holder (the player, or one entity). */
export const MAX_IMPORT_STATS = 100;
/** The largest stat value: what a stat holds (`MAX_STAT_VALUE`). */
const MAX_VALUE = Number.MAX_SAFE_INTEGER;

/** What one holder (the player, or one of their entities) brings: values, which of them are public, stats. */
export interface ImportHolder {
  /** Key → JSON text. */
  data: Map<string, string>;
  /** Keys written public (`visibility: "public"`); every other key is written `owner`. */
  public: Set<string>;
  stats: Map<string, number>;
}

export interface ImportEntity extends ImportHolder {
  /** The entity's id in the source (a PlayFab character id): what the import maps to a new `ent_` id. */
  id: string;
  /** The entity type the project's access policy declares (`characters`). */
  type: string;
  name: string;
}

export interface ImportBan {
  /** ISO 8601, or null: banned for good. May be past: the ban then ran out while the bundle waited. */
  expiresAt: string | null;
  reason?: string;
}

export interface ImportBundle {
  player: ImportHolder;
  /** The ban the old account was under, or null. */
  ban: ImportBan | null;
  /** Item → count: stackable items and currencies of the player's own inventory. */
  items: Map<string, number>;
  entities: ImportEntity[];
}

/** A problem with a bundle, named by where it is (`player.data.Admin`, `entities[2].stats.kills`) and why. */
export interface ImportProblem {
  at: string;
  code: string;
  message: string;
}

export type ImportBundleResult = { ok: true; bundle: ImportBundle } | { ok: false; problems: ImportProblem[] };

/** The bounds a bundle is checked against: the app's limits for one player's data. */
export interface ImportBounds {
  maxDataKeys: number;
  maxValueBytes: number;
  maxEntities: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads a bundle: `{ data?, public?, stats?, items?, ban?: { expiresAt, reason? }, entities?: [{ id, type, name, data?,
 * public?, stats? }] }`.
 * Every problem is listed (up to 50), not only the first, so a dry run tells the studio everything at once.
 */
export function parseImportBundle(raw: unknown, bounds: ImportBounds): ImportBundleResult {
  const problems: ImportProblem[] = [];
  const problem = (at: string, code: string, message: string) => {
    if (problems.length < 50) problems.push({ at, code, message });
  };
  const fields = (value: Record<string, unknown>, allowed: string[], at: string) => {
    for (const name of Object.keys(value)) {
      if (!allowed.includes(name)) problem(at === "" ? name : `${at}.${name}`, "unknown_field", `"${name}" is not a field of an import`);
    }
  };

  const holder = (value: Record<string, unknown>, at: string): ImportHolder => {
    const data = new Map<string, string>();
    const publicKeys = new Set<string>();
    const stats = new Map<string, number>();
    const where = (part: string) => (at === "" ? part : `${at}.${part}`);
    if (value.data !== undefined) {
      if (!isObject(value.data)) problem(where("data"), "invalid_field", "data must be an object of key → any JSON");
      else {
        const entries = Object.entries(value.data);
        if (entries.length > bounds.maxDataKeys) {
          problem(where("data"), "key_limit", `at most ${bounds.maxDataKeys} keys per holder, the limit of player data`);
        }
        for (const [key, v] of entries) {
          if (!NAME_RE.test(key)) {
            problem(where(`data.${key}`), "invalid_key", "a key is 1-64 characters (letters, digits, . _ -), starting with a letter or digit");
            continue;
          }
          if (v === undefined) continue;
          const text = JSON.stringify(v);
          if (Buffer.byteLength(text) > bounds.maxValueBytes) {
            problem(where(`data.${key}`), "value_too_large", `a value is at most ${bounds.maxValueBytes} bytes of JSON`);
            continue;
          }
          data.set(key, text);
        }
      }
    }
    if (value.public !== undefined) {
      if (!Array.isArray(value.public) || value.public.some((k) => typeof k !== "string")) {
        problem(where("public"), "invalid_field", "public must be a list of the data keys written public");
      } else {
        for (const key of value.public as string[]) {
          if (!data.has(key)) problem(where("public"), "invalid_field", `"${key}" is not one of this holder's data keys`);
          else publicKeys.add(key);
        }
      }
    }
    if (value.stats !== undefined) {
      if (!isObject(value.stats)) problem(where("stats"), "invalid_field", "stats must be an object of stat name → integer");
      else {
        const entries = Object.entries(value.stats);
        if (entries.length > MAX_IMPORT_STATS) problem(where("stats"), "too_many_stats", `at most ${MAX_IMPORT_STATS} stats per holder`);
        for (const [name, v] of entries) {
          if (!NAME_RE.test(name)) problem(where(`stats.${name}`), "invalid_stat", "a stat name is 1-64 characters (letters, digits, . _ -)");
          else if (typeof v !== "number" || !Number.isSafeInteger(v) || Math.abs(v) > MAX_VALUE) {
            problem(where(`stats.${name}`), "invalid_stat_value", "a stat value is an integer within ±(2^53 - 1)");
          } else stats.set(name, v);
        }
      }
    }
    return { data, public: publicKeys, stats };
  };

  if (!isObject(raw)) return { ok: false, problems: [{ at: "", code: "invalid_body", message: "An import is a JSON object" }] };
  fields(raw, ["data", "public", "stats", "items", "ban", "entities"], "");
  const player = holder(raw, "");

  let ban: ImportBan | null = null;
  if (raw.ban !== undefined) {
    if (!isObject(raw.ban)) problem("ban", "invalid_field", "ban must be an object: { expiresAt, reason? }");
    else {
      fields(raw.ban, ["expiresAt", "reason"], "ban");
      const expiresAt = raw.ban.expiresAt === null ? null : banExpiry(raw.ban.expiresAt);
      const { reason } = raw.ban;
      if (expiresAt === undefined) {
        problem("ban.expiresAt", "invalid_ban_expiry", "expiresAt must be null (banned for good) or a time, ISO 8601 such as 2026-12-01T00:00:00Z");
      }
      if (reason !== undefined) {
        if (typeof reason !== "string" || reason.trim() === "" || reason.length > MAX_BAN_REASON) {
          problem("ban.reason", "invalid_ban_reason", `reason is 1-${MAX_BAN_REASON} characters of text, or left out`);
        }
        if (player.data.has(BAN_REASON_KEY)) problem("ban.reason", "duplicate_key", `the reason is kept as "${BAN_REASON_KEY}", which data holds already`);
        else if (player.data.size >= bounds.maxDataKeys) problem("ban.reason", "key_limit", `the reason is one of the player's ${bounds.maxDataKeys} keys, and data holds them all`);
      }
      ban = { expiresAt: expiresAt ?? null, ...(typeof reason === "string" ? { reason } : {}) };
    }
  }

  const items = new Map<string, number>();
  if (raw.items !== undefined) {
    if (!isObject(raw.items)) problem("items", "invalid_field", "items must be an object of item → count");
    else {
      const entries = Object.entries(raw.items);
      if (entries.length > MAX_IMPORT_ITEMS) problem("items", "too_many_items", `at most ${MAX_IMPORT_ITEMS} items`);
      for (const [item, count] of entries) {
        if (!NAME_RE.test(item)) problem(`items.${item}`, "invalid_item", "an item name is 1-64 characters (letters, digits, . _ -)");
        else if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) {
          problem(`items.${item}`, "invalid_amount", "a count is a whole number from 1 to 2^53 - 1");
        } else items.set(item, count);
      }
    }
  }

  const entities: ImportEntity[] = [];
  if (raw.entities !== undefined) {
    if (!Array.isArray(raw.entities)) problem("entities", "invalid_field", "entities must be a list");
    else {
      if (raw.entities.length > bounds.maxEntities) {
        problem("entities", "entity_total_limit", `a player has at most ${bounds.maxEntities} entities`);
      }
      const ids = new Set<string>();
      raw.entities.forEach((value: unknown, index) => {
        const at = `entities[${index}]`;
        if (!isObject(value)) {
          problem(at, "invalid_field", "an entity is an object");
          return;
        }
        fields(value, ["id", "type", "name", "data", "public", "stats"], at);
        const { id, type, name } = value;
        if (typeof id !== "string" || !LEGACY_ID_RE.test(id)) {
          problem(`${at}.id`, "invalid_legacy_id", "id is the entity's id in the source: 1-128 letters, digits, . _ -");
          return;
        }
        if (ids.has(id)) problem(`${at}.id`, "duplicate_entity", `"${id}" appears twice`);
        ids.add(id);
        if (typeof type !== "string" || !NAME_RE.test(type)) problem(`${at}.type`, "invalid_field", "type is an entity type of the access policy");
        if (typeof name !== "string" || name.trim() === "" || name.length > 64) problem(`${at}.name`, "invalid_entity_name", "name is 1-64 characters of plain text");
        entities.push({ id, type: String(type), name: String(name), ...holder(value, at) });
      });
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, bundle: { player, ban, items, entities } };
}

/** A bundle as stored while it waits: the same JSON shape it was read from, normalized. */
export function bundleJson(bundle: ImportBundle): string {
  const holder = (h: ImportHolder) => ({
    data: Object.fromEntries([...h.data].map(([k, v]) => [k, JSON.parse(v) as unknown])),
    public: [...h.public],
    stats: Object.fromEntries(h.stats),
  });
  return JSON.stringify({
    ...holder(bundle.player),
    items: Object.fromEntries(bundle.items),
    ...(bundle.ban ? { ban: bundle.ban } : {}),
    entities: bundle.entities.map((e) => ({ id: e.id, type: e.type, name: e.name, ...holder(e) })),
  });
}
