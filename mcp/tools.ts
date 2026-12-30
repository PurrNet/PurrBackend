// The MCP server's tools: the Admin API, one tool per thing a studio does with its configuration. Each tool
// reaches only `/api/admin/...` (and the two public schemas), so the MCP can do exactly what the admin key can:
// change configuration, never touch a player's data, account or session.
//
// Production is what live games read. A change there is made in two calls: the first changes nothing and
// answers what would change; the second, with `confirm: true`, makes it. The same goes, in every scope, for a
// change that deletes leaderboard values for good.

import { DEFAULT_SCOPE, normalizeScope } from "../src/scope.ts";
import type { BackendClient } from "./backend-client.ts";
import { toolAnswer, type ArgumentSchema, type PropertySchema, type Tool, type ToolResult } from "./protocol.ts";

/** The server's version, as in `mcp/package.json` (a test holds the two together). */
export const MCP_VERSION = "0.1.0";

export const MCP_INSTRUCTIONS = [
  "PurrNet Backend configuration for one project, through its Admin API: the access policy (who may read and",
  "write which player data and files, friends, entity types), stat definitions (leaderboards), the item catalog",
  "(items and currencies players hold, with prices, and the products real money buys), the payment providers'",
  "settings (secrets are written, never read back), the cloud code functions (the endpoint and the functions",
  "games may call; signing keys are listed and removed, never made or read here), publisher data (values every",
  "game of the studio reads, separate in each scope), and the configuration and privacy logs. It",
  "cannot read or change any player's data. Changes are recorded in the configuration history under whoever this",
  "server acts for: the admin key's label, or, when the website hosts it, the project owner who made the token.",
  "",
  "Every tool takes a scope. \"production\" is what live games use; other scopes (such as the one editor builds",
  "use) are separate copies. When the user did not say which scope, call list_scopes and ask which one.",
  "",
  "A write to production, and any write that deletes leaderboard values or inventory stacks, is made in two calls.",
  "Call it without `confirm` first: nothing changes and the answer lists what would. Show that to the user, and",
  "call again with `confirm: true` only after the user agrees. Never pass `confirm: true` on the first call.",
  "",
  "Before writing a policy, stat definitions or the item catalog, read the current one and the schema",
  "(get_policy_schema, get_stats_schema, get_items_schema): a set replaces the whole document.",
].join("\n");

const MAX_CHANGES_SHOWN = 100;
const MAX_LOG_PAGE = 200;

const SCOPE: PropertySchema = {
  type: "string",
  maxLength: 64,
  description:
    'The scope to act in (sent as X-Purr-Scope). "production" is what live games use; each scope has its own configuration.',
};
const CONFIRM: PropertySchema = {
  type: "boolean",
  description: "Leave out on the first call: you get a preview and nothing changes. true only after the user has seen the preview and agreed.",
};
const PUBLISHER_KEY: PropertySchema = {
  type: "string",
  maxLength: 128,
  description: 'The value\'s name, like a player data key ("news", "minVersion"). Names under "private." are read only by game servers.',
};
const PROJECT_KEY: PropertySchema = {
  type: "string",
  maxLength: 128,
  description: 'The value\'s name ("xpBoost", "eventEndsAt"). Names under "private." are read only by game servers, never by players.',
};
const PROVIDER: PropertySchema = {
  type: "string",
  maxLength: 32,
  description: 'A payment provider\'s id, as get_payments_schema lists them ("test", "steam", "stripe", ...).',
};
const IF_VERSION: PropertySchema = {
  type: "integer",
  minimum: 0,
  description: "Change it only if it is still at this version (from a read or a preview); otherwise nothing changes (version_conflict).",
};

function schema(properties: Record<string, PropertySchema>, required: string[]): ArgumentSchema {
  return { type: "object", properties, required, additionalProperties: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- previews -------------------------------------------------------------------

interface Change {
  path: string;
  before?: unknown;
  after?: unknown;
}

/** Where two JSON documents differ, as JSON-pointer-like paths; at most MAX_CHANGES_SHOWN of them. */
export function jsonChanges(before: unknown, after: unknown, path = "", out: Change[] = []): Change[] {
  if (out.length >= MAX_CHANGES_SHOWN) return out;
  if (JSON.stringify(before) === JSON.stringify(after)) return out;
  const bothObjects = isRecord(before) && isRecord(after);
  const bothArrays = Array.isArray(before) && Array.isArray(after);
  if (bothObjects) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) jsonChanges(before[key], after[key], `${path}/${key}`, out);
    return out;
  }
  if (bothArrays) {
    const length = Math.max(before.length, after.length);
    for (let i = 0; i < length; i++) jsonChanges(before[i], after[i], `${path}/${i}`, out);
    return out;
  }
  const change: Change = { path: path || "/" };
  if (before !== undefined) change.before = before;
  if (after !== undefined) change.after = after;
  out.push(change);
  return out;
}

function preview(scope: string, details: Record<string, unknown>, why: string): ToolResult {
  // A preview of a change the backend would refuse says so: there is nothing to confirm until it is fixed.
  const refused = details.valid === false;
  return toolAnswer({
    changed: false,
    needsConfirm: !refused,
    scope,
    ...details,
    message: refused
      ? "Nothing was changed. The backend would refuse this: fix the problems listed and preview again."
      : `Nothing was changed. ${why} Show this to the user; call again with confirm: true only once they agree.`,
  });
}

/** A check's verdict for a preview: `valid`, and the problems when it is not. */
function verdict(check: Record<string, unknown>): Record<string, unknown> {
  return check.valid === true ? { valid: true } : { valid: false, problems: check.problems };
}

const PRODUCTION_WHY = "This is production: live games read it right away.";

/** A write's answer: the backend's, marked as done, the counterpart of a preview's `changed: false`. */
function written(body: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { changed: true, ...extra, ...body };
}

/** What a publisher data preview says about the value as it is now. */
function publisherNow(current: Record<string, unknown> | null): Record<string, unknown> {
  return { exists: current !== null, version: current?.version ?? null, current };
}

// --- calls -----------------------------------------------------------------------

class ToolError extends Error {
  readonly body: Record<string, unknown>;
  constructor(body: Record<string, unknown>) {
    super(String(body.message));
    this.body = body;
  }
}

/** The scope as the backend will read it (trimmed, lower case), or a tool error. */
function scopeOf(args: Record<string, unknown>): string {
  const scope = normalizeScope(String(args.scope));
  if (String(args.scope).trim() === "" || scope === null) {
    throw new ToolError({ message: 'scope must be letters, digits, ".", "_" or "-", like "production".' });
  }
  return scope;
}

function isProduction(scope: string): boolean {
  return scope === DEFAULT_SCOPE;
}

/** A path segment from a value's name; never one URL parsing would turn into a step up or sideways. */
function segment(name: unknown): string {
  const text = String(name);
  if (text === "" || text === "." || text === ".." || /[\/\\\x00-\x1f\x7f%?#]/.test(text)) {
    throw new ToolError({ message: `"${text}" is not a valid name.` });
  }
  return encodeURIComponent(text);
}

/** A schedule as get_schedules lists it, without its run state: what set_schedules takes. */
function definitionOf(listed: Record<string, unknown>): Record<string, unknown> {
  const { nextRunAt: _next, failures: _failures, pausedAt: _paused, ...definition } = listed;
  return definition;
}

/** A rule as get_rules lists it, without its state and counts: what set_rules takes. */
function ruleDefinitionOf(listed: Record<string, unknown>): Record<string, unknown> {
  const { failures: _failures, pausedAt: _paused, counts: _counts, ...definition } = listed;
  return definition;
}

export function createAdminTools(client: BackendClient): Tool[] {
  /** The backend's JSON answer on success; a ToolError carrying its error body (code, message, problems) otherwise. */
  async function call(method: string, path: string, options: { scope?: string; body?: unknown; withKey?: boolean } = {}) {
    let answer;
    try {
      answer = await client.call(method, path, options);
    } catch {
      // The failure's own text is not passed on: it could hold anything the request held.
      throw new ToolError({
        message: client.unreachableMessage ?? `Could not reach the PurrNet Backend at ${client.baseUrl}. Is it running, and is PURR_BACKEND_URL right?`,
      });
    }
    const body = isRecord(answer.body) ? answer.body : {};
    if (answer.status >= 200 && answer.status < 300) return body;
    if (answer.status >= 300 && answer.status < 400) {
      throw new ToolError({ status: answer.status, message: "The backend answered with a redirect, which this server does not follow." });
    }
    const message = typeof body.message === "string" ? body.message : `The backend answered ${answer.status}.`;
    throw new ToolError({ status: answer.status, ...body, message });
  }

  /** The value at a publisher (or, with `area` "project", project) data name, or null when it does not exist. */
  async function publisherEntry(scope: string, key: string, area: "publisher" | "project" = "publisher"): Promise<Record<string, unknown> | null> {
    try {
      return await call("GET", `/api/admin/${area}/data/${key}`, { scope });
    } catch (error) {
      if (error instanceof ToolError && error.body.status === 404) return null;
      throw error;
    }
  }

  function tool(
    name: string,
    title: string,
    description: string,
    inputSchema: ArgumentSchema,
    kind: "read" | "write" | "destructive",
    run: (args: Record<string, unknown>) => Promise<ToolResult | Record<string, unknown>>,
  ): Tool {
    return {
      name,
      title,
      description,
      inputSchema,
      annotations: {
        readOnlyHint: kind === "read",
        ...(kind === "read" ? {} : { destructiveHint: kind === "destructive" }),
        openWorldHint: false,
      },
      async run(args) {
        try {
          const result = await run(args);
          return "content" in result && Array.isArray(result.content) ? (result as ToolResult) : toolAnswer(result as Record<string, unknown>);
        } catch (error) {
          if (error instanceof ToolError) return toolAnswer(error.body, true);
          throw error;
        }
      },
    };
  }

  return [
    tool("list_scopes", "List the project's scopes",
      "The project's scopes: \"production\" always, and every scope where its configuration was ever changed (a reset " +
        "counts, so a scope stays listed after one). A scope that only ever had players, never configuration, is not " +
        "listed. more is true when there were over 100.",
      schema({}, []), "read",
      async () => call("GET", "/api/admin/scopes")),

    // --- access policy ---
    tool("get_policy", "Read the access policy",
      "The project's access policy in a scope: who may read and write which player data keys and files, friends, " +
        "entity types. isDefault is true when the project never set one. To go back to the default, use " +
        "reset_policy: writing the same content back with set_policy stores it as the project's own (isDefault false).",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/policy", { scope: scopeOf(args) })),

    tool("get_policy_schema", "Read the access policy's JSON Schema",
      "The JSON Schema of the access policy, with a title and description for every field. Read it before writing one.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/policy")),

    tool("set_policy", "Replace the access policy",
      "Replaces the whole access policy of a scope; the backend checks it against the schema and changes nothing if " +
        "it is invalid (invalid_policy, with every problem). In production the first call only previews.",
      schema({ scope: SCOPE, policy: { type: "object", description: "The complete new policy (see get_policy_schema)." }, confirm: CONFIRM },
        ["scope", "policy"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/policy", { scope });
          const check = await call("POST", "/api/admin/policy/check", { scope, body: args.policy });
          return preview(scope, { ...verdict(check), changes: jsonChanges(current.policy, args.policy) }, PRODUCTION_WHY);
        }
        return written(await call("PUT", "/api/admin/policy", { scope, body: args.policy }));
      }),

    tool("check_policy", "Check an access policy without saving it",
      "Judges a complete policy exactly as set_policy would and saves nothing: { valid: true, policy } as it would be " +
        "stored, or { valid: false, problems: [{ path, message }] }. Use it while drafting, in any scope.",
      schema({ scope: SCOPE, policy: { type: "object", description: "The complete policy to check." } }, ["scope", "policy"]), "read",
      async (args) => call("POST", "/api/admin/policy/check", { scope: scopeOf(args), body: args.policy })),

    tool("reset_policy", "Reset the access policy to the default",
      "Removes the project's own policy in a scope, so the default applies again. In production the first call only previews.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/policy", { scope });
          return preview(scope, { current: current.policy, isDefault: current.isDefault, after: "the default policy" }, PRODUCTION_WHY);
        }
        return written(await call("DELETE", "/api/admin/policy", { scope }));
      }),

    // --- stats ---
    tool("get_stats", "Read the stat definitions",
      "The project's stat definitions (each one a leaderboard) in a scope. isDefault is true when the project never " +
        "set any. To go back to the default, use reset_stats.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/stats", { scope: scopeOf(args) })),

    tool("get_stats_schema", "Read the stat definitions' JSON Schema",
      "The JSON Schema of the stat definitions. Read it before writing them.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/stats")),

    tool("set_stats", "Replace the stat definitions",
      "Replaces every stat definition of a scope. A stat that is removed, or whose reset or entity changes, loses all " +
        "its values for good. The first call only previews when that would happen, or in production.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete new definitions (see get_stats_schema)." }, confirm: CONFIRM },
        ["scope", "definitions"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          // The backend says which values would go, by the same rule its replacement follows.
          const check = await call("POST", "/api/admin/stats/check", { scope, body: args.definitions });
          const valuesDeleted = Array.isArray(check.valuesDeleted) ? check.valuesDeleted : [];
          if (check.valid !== true || isProduction(scope) || valuesDeleted.length > 0) {
            const current = await call("GET", "/api/admin/stats", { scope });
            const why = valuesDeleted.length > 0
              ? "These stats would lose every value, on every leaderboard, for good."
              : PRODUCTION_WHY;
            return preview(scope, { ...verdict(check), changes: jsonChanges(current.definitions, check.definitions ?? args.definitions), valuesDeleted }, why);
          }
        }
        return written(await call("PUT", "/api/admin/stats", { scope, body: args.definitions }));
      }),

    tool("check_stats", "Check stat definitions without saving them",
      "Judges complete stat definitions exactly as set_stats would, against the ones stored in the scope, and saves " +
        "nothing: { valid: true, definitions, valuesDeleted } (the stats that would lose every value) or " +
        "{ valid: false, problems }.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete definitions to check." } }, ["scope", "definitions"]), "read",
      async (args) => call("POST", "/api/admin/stats/check", { scope: scopeOf(args), body: args.definitions })),

    tool("reset_stats", "Remove every stat definition",
      "Removes every stat of a scope and deletes all their values. Always previews first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const check = await call("POST", "/api/admin/stats/check", { scope, body: { version: 1, stats: [] } });
          return preview(scope, { valuesDeleted: check.valuesDeleted }, "Every value of these stats would be deleted for good.");
        }
        return written(await call("DELETE", "/api/admin/stats", { scope }));
      }),

    // --- seasons ---
    tool("get_seasons", "Read the season calendar",
      "The project's season calendar in a scope: seasons one after another, each with a name, start and end. Stats " +
        "with reset \"season\" start over on it, and battle passes (passes in the item catalog) run for its seasons. " +
        "isDefault is true when the project never set one.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/seasons", { scope: scopeOf(args) })),

    tool("get_seasons_schema", "Read the season calendar's JSON Schema",
      "The JSON Schema of the season calendar. Read it before writing one.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/seasons")),

    tool("set_seasons", "Replace the season calendar",
      "Replaces the season calendar of a scope. A season that has started keeps its name and start; a running " +
        "season's end moves only to a moment ahead (every pass of it held moves with it), and an ended one never " +
        "changes. An ended season is removed only once its battle pass claims have closed (7 days after its end), and " +
        "then every player's claims of it are deleted. The first call only previews when it changes or removes a " +
        "season that has started, when the stored calendar cannot be read, or in production.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete new calendar (see get_seasons_schema)." }, confirm: CONFIRM },
        ["scope", "definitions"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          // The backend says which started seasons would change or go, by the same rule its replacement follows.
          const check = await call("POST", "/api/admin/seasons/check", { scope, body: args.definitions });
          const startedChanged = Array.isArray(check.startedChanged) ? check.startedChanged : [];
          const prunedSeasons = Array.isArray(check.prunedSeasons) ? check.prunedSeasons : [];
          // Anything but a plain false is treated as unreadable: an unknown answer never skips the preview.
          const storedUnreadable = check.valid === true && check.storedUnreadable !== false;
          if (check.valid !== true || isProduction(scope) || startedChanged.length > 0 || prunedSeasons.length > 0 || storedUnreadable) {
            const current = await call("GET", "/api/admin/seasons", { scope });
            const why = storedUnreadable
              ? "The stored calendar cannot be read, so which of its seasons started is unknown: none of them is protected, and this replaces it whole."
              : prunedSeasons.length > 0 ? "These seasons ended and their claims closed: they would be removed, and every player's claims of them deleted for good."
              : startedChanged.length > 0 ? "These seasons have started: players' seasonal stats, passes and claims are counted in them."
              : PRODUCTION_WHY;
            return preview(scope, {
              ...verdict(check),
              changes: jsonChanges(current.definitions, check.definitions ?? args.definitions),
              startedChanged,
              prunedSeasons,
              ...(storedUnreadable ? { storedUnreadable: true } : {}),
            }, why);
          }
        }
        // Confirmed after a preview: a stored calendar that cannot be read is replaced too (the preview said so).
        return written(await call("PUT", `/api/admin/seasons${args.confirm === true ? "?confirm=true" : ""}`, { scope, body: args.definitions }));
      }),

    tool("check_seasons", "Check a season calendar without saving it",
      "Judges a complete season calendar exactly as set_seasons would, now, against the one stored in the scope, and " +
        "saves nothing: { valid: true, definitions, startedChanged, prunedSeasons, storedUnreadable } (the seasons that " +
        "started whose end or description it changes; the ended seasons it removes, with every claim of them; true when " +
        "the stored calendar cannot be read) or { valid: false, problems }.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete calendar to check." } }, ["scope", "definitions"]), "read",
      async (args) => call("POST", "/api/admin/seasons/check", { scope: scopeOf(args), body: args.definitions })),

    tool("reset_seasons", "Remove the season calendar",
      "Removes every season of a scope; refused while any season that started has claims open (until 7 days after " +
        "its end). Always previews first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const check = await call("POST", "/api/admin/seasons/check", { scope, body: { version: 1, seasons: [] } });
          const storedUnreadable = check.valid === true && check.storedUnreadable !== false;
          return preview(scope, { ...verdict(check), ...(storedUnreadable ? { storedUnreadable: true } : {}) },
            storedUnreadable
              ? "The stored calendar cannot be read: it would be removed whole, whatever started in it."
              : "Every season would be removed; stats kept per season would take no more writes, and every claim of an ended season would be deleted.");
        }
        return written(await call("DELETE", "/api/admin/seasons?confirm=true", { scope }));
      }),

    // --- items ---
    tool("get_items", "Read the item catalog",
      "The project's item catalog in a scope: items and currencies players (or their entities) hold in stacks, with " +
        "prices, caps and who may consume them. isDefault is true when the project never set one. To go back to the " +
        "default, use reset_items.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/items", { scope: scopeOf(args) })),

    tool("get_items_schema", "Read the item catalog's JSON Schema",
      "The JSON Schema of the item catalog. Read it before writing one.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/items")),

    tool("set_items", "Replace the item catalog",
      "Replaces the whole item catalog of a scope, battle passes (passes) and the trading settings (trading, and " +
        "tradable per item) included. An item that is removed, whose " +
        "entity changes, or that becomes or stops being timed (duration), a bundle (contents), instanced, or a battle " +
        "pass's pass item (or the pass item of another season) loses every stack every player holds of it " +
        "(instances and their data included), and its purchase counts, for good. Every player reads the catalog, " +
        "prices and instance data included: put nothing secret in it. " +
        "The first call only previews when stacks would be deleted, when the stored catalog cannot be read, or in production.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete new catalog (see get_items_schema)." }, confirm: CONFIRM },
        ["scope", "definitions"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          // The backend says which items would lose their stacks, by the same rule its replacement follows.
          const check = await call("POST", "/api/admin/items/check", { scope, body: args.definitions });
          const stacksDeleted = Array.isArray(check.stacksDeleted) ? check.stacksDeleted : [];
          // Anything but a plain false is treated as unreadable: an unknown answer never skips the preview.
          const storedUnreadable = check.valid === true && check.storedUnreadable !== false;
          if (check.valid !== true || isProduction(scope) || stacksDeleted.length > 0 || storedUnreadable) {
            const current = await call("GET", "/api/admin/items", { scope });
            const why = storedUnreadable
              ? "The stored catalog cannot be read, so which stacks go cannot be named: every player's stacks of every item this catalog does not name would be deleted for good."
              : stacksDeleted.length > 0 ? "Every player's stacks of these items would be deleted for good." : PRODUCTION_WHY;
            return preview(scope, {
              ...verdict(check),
              changes: jsonChanges(current.definitions, check.definitions ?? args.definitions),
              stacksDeleted,
              ...(storedUnreadable ? { storedUnreadable: true } : {}),
            }, why);
          }
        }
        return written(await call("PUT", "/api/admin/items", { scope, body: args.definitions }));
      }),

    tool("check_items", "Check an item catalog without saving it",
      "Judges a complete item catalog exactly as set_items would, against the one stored in the scope, and saves " +
        "nothing: { valid: true, definitions, stacksDeleted, storedUnreadable } (the items whose stacks would be " +
        "deleted; storedUnreadable true: the stored catalog cannot be read, so the stacks of every item this one does " +
        "not name would be deleted, unnamed) or { valid: false, problems }.",
      schema({ scope: SCOPE, definitions: { type: "object", description: "The complete catalog to check." } }, ["scope", "definitions"]), "read",
      async (args) => call("POST", "/api/admin/items/check", { scope: scopeOf(args), body: args.definitions })),

    tool("get_items_player_view", "Read what players see of the item catalog",
      "Exactly what players read of the item catalog in a scope (GET /api/catalog: items and trading), decided by the " +
        "same rule, and leftOut: each item they do not see, with why: \"unlisted\" (listed: false: not in the catalog " +
        "and never bought, though still held, granted and used), \"entity_hidden\" (kept per an entity type closed to " +
        "players) or \"entity_undeclared\" (kept per an entity type the access policy does not declare).",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/items/player-view", { scope: scopeOf(args) })),

    tool("reset_items", "Remove the whole item catalog",
      "Removes every item of a scope and deletes every stack every player holds. Always previews first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const check = await call("POST", "/api/admin/items/check", { scope, body: { version: 1, items: [] } });
          return preview(scope, { stacksDeleted: check.stacksDeleted }, "Every player's stacks of these items would be deleted for good.");
        }
        return written(await call("DELETE", "/api/admin/items", { scope }));
      }),

    // --- payments ---
    tool("get_payments_schema", "Read the payment providers' schema",
      "Every payment provider this backend offers: id, title, flow (receipt or checkout), platforms, the settings each " +
        "takes (which are secret) and the JSON Schema of a product's entry for it (products[].stores.<id> in the item " +
        "catalog). Read it before set_payment_provider.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/payments")),

    tool("list_payment_providers", "List the payment providers' settings",
      "Each payment provider in a scope: whether it is configured and enabled, its settings that are not secret, the " +
        "names of the secrets that are set (never their values) and the webhook URL to give the store.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/payments", { scope: scopeOf(args) })),

    tool("get_payment_provider", "Read one payment provider's settings",
      "One payment provider in a scope, as list_payment_providers answers it. Secrets are named, never shown.",
      schema({ scope: SCOPE, provider: PROVIDER }, ["scope", "provider"]), "read",
      async (args) => call("GET", `/api/admin/payments/${segment(args.provider)}`, { scope: scopeOf(args) })),

    tool("set_payment_provider", "Change a payment provider's settings",
      "Switches a payment provider on or off in a scope and sets its settings: a setting left out stays, null removes " +
        "it, a secret is sealed and never shown again. Switching on needs every required setting, and runs the " +
        "provider's own setup (Stripe: its webhook endpoint). In production the first call only previews; the preview " +
        "names the settings that would change and never repeats a secret's value.",
      schema({
        scope: SCOPE,
        provider: PROVIDER,
        enabled: { type: "boolean", description: "Switch it on (true) or off (false); left out, as it is." },
        settings: { type: "object", description: "{ name: value or null } of the provider's settings (see get_payments_schema)." },
        confirm: CONFIRM,
      }, ["scope", "provider"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const provider = segment(args.provider);
        const body: Record<string, unknown> = {};
        if (args.enabled !== undefined) body.enabled = args.enabled;
        if (args.settings !== undefined) body.settings = args.settings;
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", `/api/admin/payments/${provider}`, { scope });
          const known = await call("GET", "/api/schema/payments");
          const fields = (Array.isArray(known.providers) ? known.providers : []).find((p: Record<string, unknown>) => p.id === args.provider)?.settings;
          const secret = new Set((Array.isArray(fields) ? fields : []).filter((f: Record<string, unknown>) => f.secret === true).map((f: Record<string, unknown>) => f.name));
          // A secret's value never comes back in a tool result: only that it would be set or removed.
          const settings = isRecord(args.settings) ? args.settings : {};
          const changes = Object.entries(settings).map(([name, value]) =>
            value === null ? { setting: name, change: "removed" } : secret.has(name) ? { setting: name, change: "set (secret, not shown)" } : { setting: name, change: "set", value }
          );
          return preview(scope, { provider: args.provider, current, enabled: args.enabled ?? current.enabled, changes }, PRODUCTION_WHY);
        }
        return written(await call("PUT", `/api/admin/payments/${provider}`, { scope, body }));
      }),

    tool("delete_payment_provider", "Remove a payment provider's settings",
      "Removes a payment provider's settings and secrets from a scope: games there can no longer buy through it, and " +
        "the secrets must be pasted again to switch it back on. Orders already made stay. Refused (purchases_open) while a " +
        "purchase there is still open: its payment could never be granted. Always previews first, in every scope.",
      schema({
        scope: SCOPE,
        provider: PROVIDER,
        force: { type: "boolean", description: "Remove it although a purchase is open: a player who pays then gets nothing. Only when the user says so." },
        confirm: CONFIRM,
      }, ["scope", "provider"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        const provider = segment(args.provider);
        if (args.confirm !== true) {
          const current = await call("GET", `/api/admin/payments/${provider}`, { scope });
          return preview(scope, { provider: args.provider, current }, "Its settings and secrets would be removed for good; purchases through it stop.");
        }
        return written(await call("DELETE", `/api/admin/payments/${provider}${args.force === true ? "?force=true" : ""}`, { scope }));
      }),

    tool("test_payment_provider", "Check a payment provider's settings with its store",
      "Asks the store whether the scope's settings for this provider work (the dashboard's Test button), changing " +
        "nothing: { ok, message }. The message never holds a secret.",
      schema({ scope: SCOPE, provider: PROVIDER }, ["scope", "provider"]), "read",
      async (args) => call("POST", `/api/admin/payments/${segment(args.provider)}/test`, { scope: scopeOf(args) })),

    // --- cloud code functions ---
    // No tool makes a signing key: its secret is answered once, and an AI client's context and transcript are no place
    // for it. A studio makes keys with the Admin API (POST /api/admin/functions/signing-keys) straight into the secret
    // store of the host that runs its functions; these tools read, point the registry at a key, and remove keys.
    tool("get_functions_schema", "Read the cloud code functions' schema",
      "The JSON Schema of a scope's function registry: the endpoint (url, signingKeyId) and each function's name, who " +
        "may call it (callers: players, servers or any) and bounds (timeoutMs, argsMaxBytes, resultMaxBytes, " +
        "callsPerPlayerPerMinute). Read it before set_functions.",
      schema({}, []), "read",
      async () => call("GET", "/api/schema/functions")),

    tool("get_functions", "Read the cloud code functions",
      "A scope's function registry (or null) and its signing keys by id and date, with which one is in use. Never a " +
        "signing key's secret.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions", { scope: scopeOf(args) })),

    tool("get_functions_usage", "Read this month's cloud code calls",
      "The project's answered function calls this UTC month (every scope together). Cloud code is free under fair use: " +
        "included is the plan's fair-use line, allowed is the safety limit (10 times it), and for a free project the " +
        "calls its account's free projects share count too. Nothing is billed. Past allowed, games get " +
        "function_quota_exceeded until resetsAt. usage is null when this backend has no plans (local development: calls " +
        "are not limited).",
      schema({}, []), "read",
      async () => call("GET", "/api/admin/functions/usage")),

    tool("set_functions", "Replace the cloud code functions",
      "Replaces a scope's function registry: the endpoint the backend calls and the functions games may call. The " +
        "backend first sends the endpoint a signed ping and saves only if it answers, so the endpoint must already " +
        "be deployed with the named signing key's secret. Usually the studio's deploy does this, not a person. In " +
        "production the first call only previews.",
      schema({
        scope: SCOPE,
        registry: { type: "object", description: "The whole registry: { version: 1, endpoint: { url, signingKeyId }, functions: [{ name, ... }] }." },
        confirm: CONFIRM,
      }, ["scope", "registry"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions", { scope });
          return preview(scope, { changes: jsonChanges(current.registry ?? null, args.registry) }, PRODUCTION_WHY);
        }
        return written(await call("PUT", "/api/admin/functions", { scope, body: args.registry }));
      }),

    tool("delete_functions", "Remove the cloud code functions",
      "Removes a scope's function registry: games there can no longer call any function. The signing keys stay. " +
        "Always previews first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions", { scope });
          return preview(scope, { current: current.registry ?? null }, "Every function of this scope would stop answering games.");
        }
        return written(await call("DELETE", "/api/admin/functions", { scope }));
      }),

    tool("delete_signing_key", "Remove a cloud code signing key",
      "Removes a signing key the registry does not use (the one in use is refused: point the registry at another key " +
        "first). Once removed, nothing is signed with it again. Always previews first, in every scope.",
      schema({
        scope: SCOPE,
        id: { type: "string", maxLength: 32, description: "The signing key's id (fk_...), as get_functions lists it." },
        confirm: CONFIRM,
      }, ["scope", "id"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        const id = segment(args.id);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions", { scope });
          const key = (Array.isArray(current.signingKeys) ? current.signingKeys : []).find((k: Record<string, unknown>) => k.id === args.id) ?? null;
          return preview(scope, { key }, "The signing key would be removed for good.");
        }
        return written(await call("DELETE", `/api/admin/functions/signing-keys/${id}`, { scope }));
      }),

    // No tool sets a secret: its value would pass through the AI client's context and transcript, as a signing key's
    // would. A studio sets secrets with the Admin API (PUT /api/admin/functions/secrets/<name>) or the dashboard.
    tool("list_function_secrets", "List the cloud code secrets",
      "The names of a scope's secrets for its PurrNet-hosted functions, with when each was last set, and how many a " +
        "scope may hold. Never a value: values are write-only, sent only inside each hosted call.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions/secrets", { scope: scopeOf(args) })),

    tool("delete_function_secret", "Remove a cloud code secret",
      "Removes one of a scope's secrets: hosted functions stop getting it from their next call. Always previews first, " +
        "in every scope.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The secret's name, as list_function_secrets lists it." },
        confirm: CONFIRM,
      }, ["scope", "name"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        const name = segment(args.name);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/secrets", { scope });
          const secret = (Array.isArray(current.secrets) ? current.secrets : []).find((s: Record<string, unknown>) => s.name === args.name) ?? null;
          return preview(scope, { secret }, "Hosted functions of this scope would no longer get this secret.");
        }
        return written(await call("DELETE", `/api/admin/functions/secrets/${name}`, { scope }));
      }),

    tool("get_schedules", "Read the scheduled functions",
      "A scope's schedules: which function the backend calls by itself, with what arguments, and when (cron in UTC, " +
        "every N minutes, or once at a time), with each one's nextRunAt, failures in a row and pausedAt. A run is the " +
        "scope's server calling for no player. Schema: GET /api/schema/functions/schedules.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions/schedules", { scope: scopeOf(args) })),

    tool("set_schedules", "Replace the scheduled functions",
      "Replaces all of a scope's schedules: { version: 1, schedules: [{ name, function, args?, cron | everyMinutes | at, " +
        "enabled?, description? }] }. Each must name a function of the scope whose callers are servers or any; at most 25, " +
        "none more often than every 5 minutes. A schedule whose timing is unchanged keeps its next run; saving also " +
        "resumes paused ones. In production the first call only previews.",
      schema({
        scope: SCOPE,
        schedules: { type: "object", description: "The whole set: { version: 1, schedules: [...] }." },
        confirm: CONFIRM,
      }, ["scope", "schedules"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/schedules", { scope });
          const now = { version: 1, schedules: (Array.isArray(current.schedules) ? current.schedules : []).map(definitionOf) };
          return preview(scope, { changes: jsonChanges(now, args.schedules) }, PRODUCTION_WHY);
        }
        return written(await call("PUT", "/api/admin/functions/schedules", { scope, body: args.schedules }));
      }),

    tool("delete_schedules", "Remove the scheduled functions",
      "Removes every schedule of a scope and their run history; nothing runs by itself there any more. Always previews " +
        "first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/schedules", { scope });
          return preview(scope, { current: current.schedules ?? [] }, "Every schedule of this scope would stop, and its run history go.");
        }
        return written(await call("DELETE", "/api/admin/functions/schedules", { scope }));
      }),

    tool("run_schedule", "Run a scheduled function now",
      "Runs one schedule now, by hand (an off one too), and answers how the run went: ok, function_error with the " +
        "studio's code, or the failure's code. Its next run does not move. In production the first call only previews.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The schedule's name, as get_schedules lists it." },
        confirm: CONFIRM,
      }, ["scope", "name"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const name = segment(args.name);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/schedules", { scope });
          const schedule = (Array.isArray(current.schedules) ? current.schedules : []).find((s: Record<string, unknown>) => s.name === args.name) ?? null;
          return preview(scope, { schedule }, "The function would run now, against live data.");
        }
        return written(await call("POST", `/api/admin/functions/schedules/${name}/run`, { scope }));
      }),

    tool("get_schedule_runs", "Read a scheduled function's recent runs",
      "A schedule's last 50 runs, newest first: when, by the schedule or by hand, the outcome (ok, function_error with " +
        "the studio's code, or a failure's code) and how long it took. Never the arguments or the result.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The schedule's name." },
      }, ["scope", "name"]), "read",
      async (args) => call("GET", `/api/admin/functions/schedules/${segment(args.name)}/runs`, { scope: scopeOf(args) })),

    tool("get_events_schema", "Read the events and the rules' schema",
      "The event types rules can wait for and analytics can send (stat.changed, inventory.changed, payment.paid, " +
        "payment.stuck, payment.refunded, trade.done, friend.added, player.active, player.deleted, and a game server's custom.<name>), " +
        "each with its data fields, and the JSON Schema of a scope's rules. Read it before set_rules or set_analytics.",
      schema({}, []), "read",
      async () => ({
        events: await call("GET", "/api/schema/events"),
        rules: await call("GET", "/api/schema/events/rules"),
      })),

    tool("get_rules", "Read the rules",
      "A scope's rules: for each, the event it waits for, its conditions (when), the function it calls with what " +
        "arguments, its per-player cap, whether it is on, and how it has gone since saved (failures in a row, pausedAt, " +
        "counts of delivered, failed and dropped events).",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/events/rules", { scope: scopeOf(args) })),

    tool("check_rules", "Check rules without saving them",
      "Judges a complete set of rules exactly as set_rules would (the event catalog, and that each names a function of " +
        "the scope for servers) and saves nothing: { valid: true, rules } or { valid: false, problems }.",
      schema({ scope: SCOPE, rules: { type: "object", description: "The whole set: { version: 1, rules: [...] }." } }, ["scope", "rules"]), "read",
      async (args) => call("POST", "/api/admin/events/rules/check", { scope: scopeOf(args), body: args.rules })),

    tool("set_rules", "Replace the rules",
      "Replaces all of a scope's rules: { version: 1, rules: [{ name, event, when?: [{ field, op, value }], function, " +
        "args?, perPlayerPerMinute?, enabled?, description? }] }. Each must name a function of the scope whose callers " +
        "are servers or any; at most 50. A rule exactly as it was keeps its counts and its pause; a changed or new one " +
        "starts its counts over (a paused one resumes; resume_rule resumes one without changing it); deliveries waiting " +
        "for a rule that is removed are dropped. In production the first call only previews.",
      schema({
        scope: SCOPE,
        rules: { type: "object", description: "The whole set: { version: 1, rules: [...] }." },
        confirm: CONFIRM,
      }, ["scope", "rules"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/rules", { scope });
          const now = { version: 1, rules: (Array.isArray(current.rules) ? current.rules : []).map(ruleDefinitionOf) };
          return preview(scope, { changes: jsonChanges(now, args.rules) }, PRODUCTION_WHY);
        }
        return written(await call("PUT", "/api/admin/events/rules", { scope, body: args.rules }));
      }),

    tool("delete_rules", "Remove the rules",
      "Removes every rule of a scope, their history, and every event waiting to be delivered; no function is called " +
        "about events there any more. Always previews first, in every scope.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/rules", { scope });
          return preview(scope, { current: current.rules ?? [] }, "Every rule of this scope would stop, its history go, and its waiting events be dropped.");
        }
        return written(await call("DELETE", "/api/admin/events/rules", { scope }));
      }),

    tool("test_rule", "Send a made-up event to a rule's function",
      "Delivers one made-up event of the rule's type to its function now (source test, no grant for the player) and " +
        "answers how it went: ok, function_error with the studio's code, or a failure's code. In production the first " +
        "call only previews.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The rule's name, as get_rules lists it." },
        playerId: { type: "string", maxLength: 200, description: "Optional: the player the made-up event names." },
        data: { type: "object", description: "Optional: the event's data, at most 4 KB as JSON." },
        confirm: CONFIRM,
      }, ["scope", "name"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const name = segment(args.name);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/rules", { scope });
          const rule = (Array.isArray(current.rules) ? current.rules : []).find((r: Record<string, unknown>) => r.name === args.name) ?? null;
          return preview(scope, { rule }, "The rule's function would run now, against live data.");
        }
        const body = { ...(args.playerId !== undefined ? { playerId: args.playerId } : {}), ...(args.data !== undefined ? { data: args.data } : {}) };
        return written(await call("POST", `/api/admin/events/rules/${name}/test`, { scope, body }));
      }),

    tool("resume_rule", "Resume a paused rule",
      "Resumes a rule the backend paused after too many failed deliveries in a row: its pause and failures in a row are " +
        "cleared and its counts kept; events raised from now on reach its function again (none were queued while it was " +
        "paused). The rules are not saved again. Fix what made its function fail first. In production the first call " +
        "only previews.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The rule's name, as get_rules lists it." },
        confirm: CONFIRM,
      }, ["scope", "name"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const name = segment(args.name);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/rules", { scope });
          const rule = (Array.isArray(current.rules) ? current.rules : []).find((r: Record<string, unknown>) => r.name === args.name) ?? null;
          return preview(scope, { rule }, "The rule's function would be called again for live events.");
        }
        return written(await call("POST", `/api/admin/events/rules/${name}/resume`, { scope }));
      }),

    tool("get_rule_runs", "Read a rule's recent deliveries",
      "A rule's last 50 deliveries and tests, newest first: when, which try, the outcome (ok, function_error with the " +
        "studio's code, or a failure's code) and how long it took, with the rule's counts. Never the player or the event.",
      schema({
        scope: SCOPE,
        name: { type: "string", maxLength: 64, description: "The rule's name." },
      }, ["scope", "name"]), "read",
      async (args) => call("GET", `/api/admin/events/rules/${segment(args.name)}/runs`, { scope: scopeOf(args) })),

    tool("get_analytics", "Read which events go to the project's Telemetry",
      "A scope's analytics settings: which of its events (by type, with conditions as in rules) the backend also sends " +
        "to the project's Telemetry on the PurrNet dashboard, where the studio charts them next to PurrTelemetry.Track " +
        "events. delivery is telemetry, or off when this backend has no website to send to. With the JSON Schema of " +
        "the settings. Example: player.active and a unique count of player_id is daily active players.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => ({
        settings: await call("GET", "/api/admin/events/analytics", { scope: scopeOf(args) }),
        schema: await call("GET", "/api/schema/events/analytics"),
      })),

    tool("set_analytics", "Choose which events go to the project's Telemetry",
      "Replaces a scope's analytics settings: { version: 1, track: [{ event, when?: [{ field, op, value }], enabled?, " +
        "description? }] }, at most 30. event is a type of get_events_schema, custom.<name>, or custom.* for every " +
        "custom event. Each event is sent once with its data fields as properties plus player_id, scope, event_id and " +
        "caused_by; another player's id is never sent. Needs the Telemetry service on for the project. In production " +
        "the first call only previews.",
      schema({
        scope: SCOPE,
        settings: { type: "object", description: "The whole settings: { version: 1, track: [...] }." },
        confirm: CONFIRM,
      }, ["scope", "settings"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/analytics", { scope });
          const now = { version: 1, track: Array.isArray(current.track) ? current.track : [] };
          return preview(scope, { changes: jsonChanges(now, args.settings) }, "The live game's events would start or stop reaching Telemetry.");
        }
        return written(await call("PUT", "/api/admin/events/analytics", { scope, body: args.settings }));
      }),

    tool("delete_analytics", "Stop sending events to the project's Telemetry",
      "Removes a scope's analytics settings: no more of its events are sent. Events already in Telemetry stay there " +
        "(delete them on the Telemetry page). In production the first call only previews.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await call("GET", "/api/admin/events/analytics", { scope });
          return preview(scope, { current: current.track ?? [] }, "The live game's events would stop reaching Telemetry.");
        }
        return written(await call("DELETE", "/api/admin/events/analytics", { scope }));
      }),

    tool("get_deploy_trust", "Read which GitHub workflows may deploy the functions",
      "The GitHub repositories (by name and numeric id) and exact refs (and environments) whose workflows may replace " +
        "this scope's functions with GitHub's OIDC token, or null. Such a deploy can read and replace the functions and nothing else.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions/github", { scope: scopeOf(args) })),

    tool("set_deploy_trust", "Set which GitHub workflows may deploy the functions",
      "Replaces the deploy trust: { version: 1, repositories: [{ repository: \"owner/name\", repositoryId: \"<numeric id>\", " +
        "ref: \"refs/heads/main\", environment? }] }, at most 5. The repository id is GitHub's (gh api repos/<owner>/<name> --jq .id): " +
        "a repository re-created under the same name has another id and is not trusted. Always previews first, in every scope: " +
        "it decides who can change what live games call.",
      schema({
        scope: SCOPE,
        trust: { type: "object", description: "The whole trust document (see GET /api/schema/functions/github)." },
        confirm: CONFIRM,
      }, ["scope", "trust"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/github", { scope });
          return preview(scope, { changes: jsonChanges(current.trust ?? null, args.trust) },
            "Whoever can push to these refs could then replace the functions games call.");
        }
        return written(await call("PUT", "/api/admin/functions/github", { scope, body: args.trust }));
      }),

    tool("delete_deploy_trust", "Stop GitHub workflows from deploying the functions",
      "Removes the deploy trust: no workflow can deploy with GitHub's token any more (the functions themselves stay). " +
        "Always previews first.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/github", { scope });
          return preview(scope, { current: current.trust ?? null }, "Deploys from these repositories would be refused from now on.");
        }
        return written(await call("DELETE", "/api/admin/functions/github", { scope }));
      }),

    tool("get_hosting", "Read whether PurrNet hosts the functions",
      "Whether PurrNet hosts this scope's functions and who may deploy them (deployFrom: editor, github or both), the live " +
        "version and the kept ones with their functions, or hosting: null when it is off. Logs are not here: they can " +
        "hold players' data. A member reads them in the editor or on the site, or gives this assistant's token the cloud " +
        "code deploy permission there, which adds a tool for them.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions/hosting", { scope: scopeOf(args) })),

    tool("set_hosting", "Turn on PurrNet hosting of the functions, or change who may deploy",
      "Sets { deployFrom: \"editor\" | \"github\" | \"both\" }. Turning it on lets the next deploy replace the scope's " +
        "functions (and a studio endpoint, if one is set) with code PurrNet hosts. Always previews first, in every scope: " +
        "it decides who can change what live games call.",
      schema({
        scope: SCOPE,
        deployFrom: { type: "string", description: "Who may deploy: \"editor\" (a member from the Unity editor), \"github\" (a trusted GitHub workflow) or \"both\"." },
        confirm: CONFIRM,
      }, ["scope", "deployFrom"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/hosting", { scope });
          return preview(scope, { current: current.hosting ?? null, next: { deployFrom: args.deployFrom } },
            "Whoever may deploy could then replace the functions games call.");
        }
        return written(await call("PUT", "/api/admin/functions/hosting", { scope, body: { deployFrom: args.deployFrom } }));
      }),

    tool("set_rollback_floor", "Set the version hosted functions never roll back past",
      "Marks a kept version as the rollback floor (\"never roll back past this\"), for example the one that fixed an exploit: " +
        "neither a member's rollback nor PurrNet's own rollback after a broken deploy makes an older version live again. " +
        "version is one of the kept versions get_hosting lists, or null to clear the floor. Hosting must be on. Always " +
        "previews first.",
      schema({
        scope: SCOPE,
        version: { description: "A kept version's number as a string (\"7\"), as get_hosting lists them, or null for no floor." },
        confirm: CONFIRM,
      }, ["scope", "version"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/hosting", { scope });
          return preview(scope, { current: current.rollbackFloor ?? null, next: args.version ?? null, live: current.live ?? null },
            "Rollbacks to versions older than the floor would be refused, PurrNet's own after a broken deploy included.");
        }
        return written(await call("PUT", "/api/admin/functions/hosting", { scope, body: { rollbackFloor: args.version ?? null } }));
      }),

    tool("get_allowed_hosts", "List the outside hosts hosted functions may reach",
      "The hosts this scope's PurrNet-hosted functions may call besides the backend (a game server provider's API, for " +
        "example), and how many a scope may allow. Only functions whose callers are servers reach them.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/functions/hosts", { scope: scopeOf(args) })),

    tool("set_allowed_hosts", "Set the outside hosts hosted functions may reach",
      "Replaces the whole list: exact host names in lower case ([\"api.example.com\"]), no https://, port, path or *, or [] " +
        "for none. Only functions whose callers are servers reach them, over https. Hosting must be on. Always previews " +
        "first: code the studio deploys can send these hosts whatever it holds, its secrets included.",
      schema({
        scope: SCOPE,
        hosts: { type: "array", items: { type: "string" }, description: "Every host to allow, e.g. [\"api.example.com\"]. Hosts left out are removed." },
        confirm: CONFIRM,
      }, ["scope", "hosts"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/hosts", { scope });
          return preview(scope, { current: current.hosts ?? [], next: args.hosts }, "Hosted functions only servers may call could reach exactly these hosts from their next call.");
        }
        return written(await call("PUT", "/api/admin/functions/hosts", { scope, body: { hosts: args.hosts } }));
      }),

    tool("delete_hosting", "Stop deploys of PurrNet-hosted functions",
      "Turns hosting off for new deploys and rollbacks; the live version keeps answering until the functions are replaced " +
        "or removed. Always previews first.",
      schema({ scope: SCOPE, confirm: CONFIRM }, ["scope"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        if (args.confirm !== true) {
          const current = await call("GET", "/api/admin/functions/hosting", { scope });
          return preview(scope, { current: current.hosting ?? null, live: current.live ?? null }, "Deploys and rollbacks would be refused from now on.");
        }
        return written(await call("DELETE", "/api/admin/functions/hosting", { scope }));
      }),

    // --- publisher data ---
    tool("list_publisher_data", "List publisher data",
      "Every publisher data value in a scope: values all of the studio's games read (news, a minimum version, a " +
        "catalogue). Shared across the studio's games, but separate in each scope: a value in \"editor\" is not in \"production\".",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/publisher/data", { scope: scopeOf(args) })),

    tool("get_publisher_data", "Read one publisher data value",
      "One publisher data value with its version.",
      schema({ scope: SCOPE, key: PUBLISHER_KEY }, ["scope", "key"]), "read",
      async (args) => call("GET", `/api/admin/publisher/data/${segment(args.key)}`, { scope: scopeOf(args) })),

    tool("set_publisher_data", "Write one publisher data value",
      "Creates or replaces one publisher data value (any JSON, up to 64 KiB). Every game of the studio reads it: never " +
        "put anything about a player in it. In production the first call only previews.",
      schema({ scope: SCOPE, key: PUBLISHER_KEY, value: { description: "The new value: any JSON." }, ifVersion: IF_VERSION, confirm: CONFIRM },
        ["scope", "key", "value"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const key = segment(args.key);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await publisherEntry(scope, key);
          return preview(scope, { key: args.key, ...publisherNow(current), proposed: args.value }, PRODUCTION_WHY);
        }
        const body: Record<string, unknown> = { value: args.value };
        if (args.ifVersion !== undefined) body.ifVersion = args.ifVersion;
        return written(await call("PUT", `/api/admin/publisher/data/${key}`, { scope, body }));
      }),

    tool("delete_publisher_data", "Delete one publisher data value",
      "Deletes one publisher data value for good. Always previews first, in every scope.",
      schema({ scope: SCOPE, key: PUBLISHER_KEY, ifVersion: IF_VERSION, confirm: CONFIRM }, ["scope", "key"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        const key = segment(args.key);
        if (args.confirm !== true) {
          const current = await publisherEntry(scope, key);
          const why = isProduction(scope) ? PRODUCTION_WHY : "The value would be deleted for good.";
          return preview(scope, { key: args.key, ...publisherNow(current) }, why);
        }
        const query = args.ifVersion === undefined ? "" : `?ifVersion=${encodeURIComponent(String(args.ifVersion))}`;
        return written(await call("DELETE", `/api/admin/publisher/data/${key}${query}`, { scope }), { key: args.key });
      }),

    // --- project data ---
    tool("list_project_data", "List project data",
      "Every project data value in a scope: this game's shared state (PlayFab's title data), such as a global XP " +
        "boost or an event's end. Players read the values not under \"private.\"; the game's servers read and write all " +
        "of them while the game runs, so a value may change between two calls. Separate in each scope.",
      schema({ scope: SCOPE }, ["scope"]), "read",
      async (args) => call("GET", "/api/admin/project/data", { scope: scopeOf(args) })),

    tool("get_project_data", "Read one project data value",
      "One project data value with its version.",
      schema({ scope: SCOPE, key: PROJECT_KEY }, ["scope", "key"]), "read",
      async (args) => call("GET", `/api/admin/project/data/${segment(args.key)}`, { scope: scopeOf(args) })),

    tool("set_project_data", "Write one project data value",
      "Creates or replaces one project data value (any JSON, up to 64 KiB). Every player of the game reads it unless " +
        "its name starts with \"private.\": never put a secret or anything about one player in a readable name. Game " +
        "servers may change it too: pass ifVersion from a read so a server's change is never overwritten unseen. In " +
        "production the first call only previews.",
      schema({ scope: SCOPE, key: PROJECT_KEY, value: { description: "The new value: any JSON." }, ifVersion: IF_VERSION, confirm: CONFIRM },
        ["scope", "key", "value"]), "write",
      async (args) => {
        const scope = scopeOf(args);
        const key = segment(args.key);
        if (isProduction(scope) && args.confirm !== true) {
          const current = await publisherEntry(scope, key, "project");
          return preview(scope, { key: args.key, ...publisherNow(current), proposed: args.value }, PRODUCTION_WHY);
        }
        const body: Record<string, unknown> = { value: args.value };
        if (args.ifVersion !== undefined) body.ifVersion = args.ifVersion;
        return written(await call("PUT", `/api/admin/project/data/${key}`, { scope, body }));
      }),

    tool("delete_project_data", "Delete one project data value",
      "Deletes one project data value for good. Always previews first, in every scope.",
      schema({ scope: SCOPE, key: PROJECT_KEY, ifVersion: IF_VERSION, confirm: CONFIRM }, ["scope", "key"]), "destructive",
      async (args) => {
        const scope = scopeOf(args);
        const key = segment(args.key);
        if (args.confirm !== true) {
          const current = await publisherEntry(scope, key, "project");
          const why = isProduction(scope) ? PRODUCTION_WHY : "The value would be deleted for good.";
          return preview(scope, { key: args.key, ...publisherNow(current) }, why);
        }
        const query = args.ifVersion === undefined ? "" : `?ifVersion=${encodeURIComponent(String(args.ifVersion))}`;
        return written(await call("DELETE", `/api/admin/project/data/${key}${query}`, { scope }), { key: args.key });
      }),

    // --- logs ---
    tool("get_config_log", "Read the configuration history",
      "Who changed the policy, stats or publisher data, newest first: area, action, the name changed (never a value), " +
        "who (dashboard user or admin key label) and when. Publisher data is shared by the studio's games, so its " +
        "records include changes made from the studio's other projects: fromThisProject is false for those. Record ids " +
        "are shared by every project and scope, so they skip. Pass `next` as `before` for the next page.",
      schema({
        scope: SCOPE,
        limit: { type: "integer", minimum: 1, maximum: MAX_LOG_PAGE, description: "Records per page (default 50)." },
        before: { type: "string", maxLength: 18, description: "The `next` of the previous page." },
      }, ["scope"]), "read",
      async (args) => call("GET", `/api/admin/config-log${logQuery(args)}`, { scope: scopeOf(args) })),

    tool("get_privacy_log", "Read the privacy log",
      "That account deletions and data exports happened in this project and scope, newest first. Records hold no " +
        "player data. Give playerId to answer \"was this player deleted?\".",
      schema({
        scope: SCOPE,
        // The backend's MAX_PLAYER_ID_LENGTH: a shorter limit here left some players' records unreachable.
        playerId: { type: "string", maxLength: 256, description: "Only this player's records." },
        limit: { type: "integer", minimum: 1, maximum: MAX_LOG_PAGE, description: "Records per page (default 50)." },
        before: { type: "string", maxLength: 18, description: "The `next` of the previous page." },
      }, ["scope"]), "read",
      async (args) => call("GET", `/api/admin/privacy-log${logQuery(args)}`, { scope: scopeOf(args) })),
  ];
}

function logQuery(args: Record<string, unknown>): string {
  const query = new URLSearchParams();
  if (args.playerId !== undefined) query.set("playerId", String(args.playerId));
  if (args.limit !== undefined) query.set("limit", String(args.limit));
  if (args.before !== undefined) query.set("before", String(args.before));
  const text = query.toString();
  return text ? `?${text}` : "";
}
