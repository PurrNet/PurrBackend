// The access policy: what a PLAYER may do with their own data and files.
// A trusted server (secret key) is never restricted by it; that is the point:
// in a server-authoritative game the server writes the things that matter
// (currency, rank, bans) and the player's client can read them at most.
//
// The policy is defined here, once, as data: the JSON Schema below is what
// the service publishes (`GET /api/schema/policy`), what an editor builds its
// form, completion and help text from, and what `validatePolicy` enforces.
// A field that is not in the schema does not exist: nothing is configured by
// undocumented JSON. When a field is added, add it to the schema with a
// description first, then to the validator; `test/policy.test.ts` fails if
// the two disagree about which fields exist.

export type PlayerAccess = "write" | "read" | "none";

/**
 * Why something may be kept when its player deletes their account. These are
 * the only reasons the app stores accept,
 * and each one has to be disclosed in the game's privacy policy.
 */
export type RetainReason = "legal" | "security" | "fraud_prevention";

export interface AccessRule {
  /** A name, or a prefix ending in `*`. */
  match: string;
  player: PlayerAccess;
  /** Keep what this rule matches when the player deletes their account, for this reason. */
  retain?: RetainReason;
  description?: string;
}

export interface AccessSection {
  /** What a player may do with a name no rule matches. */
  default: PlayerAccess;
  /** Checked in order; the first rule that matches decides. */
  rules: AccessRule[];
}

/**
 * How friends work in a project: two-way (`mutual`: a request, then an answer), one-way (`follow`: no answer
 * needed, nothing reaches the one followed), or both side by side.
 */
export type FriendsMode = "mutual" | "follow" | "both";

export interface FriendsSection {
  mode: FriendsMode;
  /**
   * What a player's own client may do with their friends: "write" (ask, accept, follow, block, end), "read"
   * (list only; only a server changes them), "none" (nothing; only a server sees or changes them).
   */
  player: PlayerAccess;
}

/**
 * A kind of entity a player may have under their account: characters, pets, save
 * slots. Each entity has data, files and stats of its own; an entity never has entities.
 */
export interface EntityType {
  /** How routes and stat definitions name the type: `/api/player/entities/<name>`. */
  name: string;
  /**
   * What a player's own client may do with their entities of this type: "write" (create, rename, delete),
   * "read" (list and read; only a server creates, renames or deletes them), "none" (nothing: to the client
   * the type does not exist).
   */
  player: PlayerAccess;
  /** The most entities of this type one player may have. */
  maxPerPlayer: number;
  /** Whether other signed-in players of the project may look an entity of this type up and read its public values and files. */
  public: boolean;
  /** No two entities of the type (or of its `nameGroup`) hold the same name, compared by `nameKey`. Left out: false. */
  uniqueNames?: boolean;
  /** With `uniqueNames`: the pool shared by every type naming the same group. Left out: the type's own pool. */
  nameGroup?: string;
  /** What a rename costs the player: `amount` of `item`, taken from the player's own inventory. Left out: free. */
  renameCost?: RenameCost;
  /** With `uniqueNames`: seconds a renamed entity's old name stays its player's alone. Left out: freed at once. */
  releaseAfter?: number;
  /** The least seconds between a player's own renames of one entity. Left out: none. */
  renameCooldown?: number;
  description?: string;
}

export interface RenameCost {
  /** An item or currency of the catalog, kept per player: not a bundle, a timed item, an instanced item or a pass. */
  item: string;
  amount: number;
}

/** The pool an entity type's names are kept unique in, or null when the type keeps no names unique. */
export function namePoolOf(type: EntityType): string | null {
  if (!type.uniqueNames) return null;
  return type.nameGroup !== undefined ? `group:${type.nameGroup}` : `type:${type.name}`;
}

/** The service's name rule, as for data keys, file names, stats and items. */
export const ITEM_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The longest `releaseAfter`: 90 days. */
export const MAX_RELEASE_AFTER = 90 * 24 * 60 * 60;
/** The longest `renameCooldown`: 365 days. */
export const MAX_RENAME_COOLDOWN = 365 * 24 * 60 * 60;

export interface AccessPolicy {
  version: 1;
  data: AccessSection;
  files: AccessSection;
  /** Left out: `DEFAULT_FRIENDS`. */
  friends?: FriendsSection;
  /** Left out: `DEFAULT_ENTITIES`. Empty: the project has no entity types. */
  entities?: EntityType[];
  /** Players' own display names (standalone sign-in only). Left out: names may repeat. */
  players?: PlayersSection;
}

/**
 * How players' display names are kept: unique in their own pool (`PLAYER_NAME_POOL`), never shared with entities. A
 * player and their characters are different things: no setting puts their names in one pool.
 */
export interface PlayersSection {
  /** Stored only when true. */
  uniqueNames?: boolean;
  /** With `uniqueNames`: seconds an old name stays its player's alone after a rename. */
  releaseAfter?: number;
  /** "server": only the game's server renames a player. "player", or left out: players rename themselves. */
  rename?: "player" | "server";
  /** The least seconds between a player's own renames. Left out: none. */
  renameCooldown?: number;
  /** With `uniqueNames`: players may find each other by exact name. Stored only when true. */
  findByName?: boolean;
}

/**
 * The pool players' display names are claimed in. Their own: an account's name lives with the sign-in, which on a
 * PostgreSQL deployment is not the entities' database, so the two could not be checked in one step.
 */
export const PLAYER_NAME_POOL = "players";

/** The most entity types a project may declare. */
export const MAX_ENTITY_TYPES = 8;
/**
 * The most entities one player may have, of all types together: what bounds a player's storage however many
 * types a project declares (each entity holds as much as the player themselves). No type's own limit passes it.
 */
export const MAX_ENTITIES_PER_PLAYER = 16;
/** A type name: a lowercase path segment, 1-32 characters. */
export const ENTITY_TYPE_RE = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The entity types a project has without saying: characters, three per player, managed by the game's server
 * (server-authoritative by default) and not shown to other players.
 */
export const DEFAULT_ENTITIES: EntityType[] = [{ name: "characters", player: "read", maxPerPlayer: 3, public: false }];

/** The entity types a policy declares: its own, or the default when it has no section. */
export function entityTypesOf(policy: AccessPolicy): EntityType[] {
  return policy.entities ?? DEFAULT_ENTITIES;
}

/** Friends as a project has them without saying: two-way, managed by the players themselves. */
export const DEFAULT_FRIENDS: FriendsSection = { mode: "mutual", player: "write" };
const FRIENDS_MODES: readonly FriendsMode[] = ["mutual", "follow", "both"];

/** The friends section a policy decides on: its own, or the default when it has none. */
export function friendsOf(policy: AccessPolicy): FriendsSection {
  return policy.friends ?? DEFAULT_FRIENDS;
}

export const MAX_RULES = 50;
const MAX_DESCRIPTION = 200;
/** A whole name (the service's name rule), a prefix of one followed by `*`, or `*` alone. */
const MATCH_RE = /^(\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63}\*?)$/;
const ACCESS: readonly PlayerAccess[] = ["write", "read", "none"];
const RETAIN: readonly RetainReason[] = ["legal", "security", "fraud_prevention"];

/**
 * What a project gets without configuring anything. Server authority works
 * out of the box by naming: a key that starts with `server.` is read-only for
 * the player, one that starts with `private.` is invisible to them, and
 * everything else is the player's own.
 */
export const DEFAULT_POLICY: AccessPolicy = {
  version: 1,
  data: {
    default: "write",
    rules: [
      { match: "server.*", player: "read", description: "Written by the game server; the player's client can read it (currency, rank, unlocks)." },
      { match: "private.*", player: "none", description: "Only the game server sees it (anti-cheat notes, bans, hidden rating)." },
    ],
  },
  files: {
    default: "write",
    rules: [
      { match: "server.*", player: "read", description: "Written by the game server; the player's client can download it (an authoritative save, a replay)." },
      { match: "private.*", player: "none", description: "Only the game server sees it." },
    ],
  },
  friends: DEFAULT_FRIENDS,
  entities: DEFAULT_ENTITIES,
};

const accessSchema = {
  enum: ["write", "read", "none"],
  description:
    "What the player's own client may do. \"write\": read, write and delete. \"read\": read only; only a server (secret key) can change it. \"none\": invisible to the player, as if it did not exist; only a server can read or change it.",
};

/**
 * The three access options in plain words, in the enum's order: a form shows each `title` as the option and its
 * `description` under it. "read" is the one people misread, so every title says who may change the thing.
 */
const accessOptions = (write: [string, string], read: [string, string], none: [string, string]) => ({
  oneOf: [
    { const: "write", title: write[0], description: write[1] },
    { const: "read", title: read[0], description: read[1] },
    { const: "none", title: none[0], description: none[1] },
  ],
});

const savedAccessOptions = (noun: string) =>
  accessOptions(
    ["Player can change it", `The player's game reads, writes and deletes the ${noun}. Fine for settings and anything a cheater gains nothing from.`],
    [
      "Player reads it, only your server changes it",
      `The player's game can read the ${noun}, but only your game server or cloud code (secret key) can change it. Use it for currency, rank, unlocks and anything worth cheating for.`,
    ],
    ["Hidden: only your server sees it", `The player's game cannot see the ${noun} at all; only your game server or cloud code reads or changes it. Use it for anti-cheat notes, bans and hidden ratings.`],
  );

const sectionSchema = (noun: string, example: string) => ({
  type: "object",
  additionalProperties: false,
  required: ["default", "rules"],
  properties: {
    default: {
      ...accessSchema,
      ...savedAccessOptions(noun),
      title: "Default access",
      description: `What a player may do with a ${noun} that no rule below matches. ${accessSchema.description}`,
    },
    rules: {
      type: "array",
      title: "Rules",
      description: `Checked from top to bottom; the first rule whose "match" fits the ${noun} decides, and the rest are ignored. Put specific rules above general ones.`,
      maxItems: MAX_RULES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["match", "player"],
        properties: {
          match: {
            type: "string",
            title: "Match",
            description: `Which ${noun}s the rule covers: an exact name ("${example}"), or a prefix followed by * ("server.*" covers every name that starts with "server."). * alone covers everything.`,
            pattern: MATCH_RE.source,
            examples: [example, "server.*", "*"],
          },
          player: { ...accessSchema, ...savedAccessOptions(noun), title: "Player access" },
          retain: {
            enum: ["legal", "security", "fraud_prevention"],
            title: "Keep after account deletion",
            description:
              "Leave this out and what the rule matches is deleted when the player deletes their account. Set it only for data you must keep: \"legal\" (a law or regulator requires it), \"security\" or \"fraud_prevention\" (for example a ban, so deleting and signing up again does not lift it). App stores allow keeping data for these reasons only, and you must say what you keep and why in your privacy policy. Do not use it for progress, currency or anything else that is the player's.",
          },
          description: {
            type: "string",
            title: "Description",
            description: "A note for whoever reads this policy next. It has no effect.",
            maxLength: MAX_DESCRIPTION,
          },
        },
      },
    },
  },
});

/** JSON Schema (draft 2020-12) of an access policy. Published as it is. */
export const POLICY_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Player access policy",
  description:
    "What a player's own game client may do with that player's data and files. A server using the project's secret key is never restricted by this policy. It applies to one project and one scope (production, editor, ...).",
  type: "object",
  additionalProperties: false,
  required: ["version", "data", "files"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    data: {
      ...sectionSchema("key", "coins"),
      title: "Player data",
      description: "The values your game saves for each player (coins, settings, progress), by key.",
    },
    files: {
      ...sectionSchema("file name", "slot1.sav"),
      title: "Player files",
      description: "The files your game saves for each player (save games, replays), by file name.",
    },
    friends: {
      type: "object",
      title: "Friends",
      description:
        "How friends work in this project, under /api/player/friends. Leave it out for two-way friends that players manage themselves.",
      additionalProperties: false,
      required: ["mode", "player"],
      properties: {
        mode: {
          enum: ["mutual", "follow", "both"],
          title: "Mode",
          description:
            "\"mutual\": two-way, like Steam. A player asks, the other accepts, and only then are they friends. Nobody is on a list without agreeing, so it can unlock invites, chat or seeing someone online. \"follow\": one-way, like PlayFab or RuneScape. A player adds anyone at once, nothing reaches the one followed, and they never need to answer. Good for large games and following well-known players; it should only unlock what needs no consent. \"both\": players can do either.",
        },
        player: {
          ...accessSchema,
          ...accessOptions(
            ["Players manage their friends", "The player's game asks, accepts, follows, blocks and ends friendships."],
            ["Players see their lists, only your server changes them", "The player's game sees its lists; only your game server or cloud code (secret key) changes them, for a server-authoritative game."],
            ["Hidden: only your server sees them", "The player's game sees nothing; only your game server or cloud code sees or changes friends."],
          ),
          title: "Player access",
          description:
            "What the player's own client may do with their friends. \"write\": ask, accept, follow, block and end. \"read\": see their lists only; only a server (secret key) changes them, for a server-authoritative game. \"none\": the client sees nothing; only a server sees or changes them.",
        },
      },
    },
    entities: {
      type: "array",
      title: "Player entities",
      description: `The kinds of things a player may have under their account, each with data, files and stats of its own: characters, pets, save slots. They live under /api/player/entities/<name>. An entity never has entities of its own. Leave the section out for one type, "characters": three per player, created and deleted by the game's server only. An empty list means the project has none. At most ${MAX_ENTITY_TYPES} types, and a player never has more than ${MAX_ENTITIES_PER_PLAYER} entities of all types together. Removing a type hides its entities (they are still deleted and exported with their player); adding it back shows them again.`,
      maxItems: MAX_ENTITY_TYPES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "player", "maxPerPlayer"],
        properties: {
          name: {
            type: "string",
            title: "Name",
            description: "How routes and stat definitions refer to the type: 1-32 lowercase letters, digits or -, starting with a letter. Each name once.",
            pattern: ENTITY_TYPE_RE.source,
            examples: ["characters", "pets", "save-slots"],
          },
          player: {
            ...accessSchema,
            ...accessOptions(
              ["Players create, rename and delete them", "The player's game creates, renames and deletes its entities of this type."],
              ["Players see them, only your server creates or changes them", "The player's game lists and reads them; only your game server or cloud code (secret key) creates, renames or deletes them."],
              ["Hidden: only your server sees them", "The player's game sees none; only your game server or cloud code sees or changes them."],
            ),
            title: "Player access",
            description:
              "What the player's own client may do with their entities of this type. \"write\": create, rename and delete them. \"read\": list and read them; only a server (secret key) creates, renames or deletes them, for a server-authoritative game. \"none\": the client sees none; only a server sees or changes them. This is about the entities themselves: the values and files an entity holds follow the data and files rules above, exactly like the player's own. Deleting an entity deletes everything it holds; a player's own delete is refused while the entity holds something a rule keeps after account deletion.",
          },
          maxPerPlayer: {
            type: "integer",
            title: "Most per player",
            description: `The most entities of this type one player may have, from 1 to ${MAX_ENTITIES_PER_PLAYER}. Each entity holds as much data and as many files as the player themselves, so this multiplies what one player can store. Lowering it removes nothing: a player over the new limit keeps what they have and cannot create more.`,
            minimum: 1,
            maximum: MAX_ENTITIES_PER_PLAYER,
          },
          public: {
            type: "boolean",
            title: "Visible to other players",
            description:
              "false (the default): other players cannot look an entity of this type up or read anything it holds; to them it does not exist. true: any signed-in player of the project can look one up by its id (its type, name and player) and read the values and files its owner or the server made public. Either way, a leaderboard of a stat of this type lists its entities to every player, with their names only when this is true.",
            default: false,
          },
          uniqueNames: {
            type: "boolean",
            title: "Unique names",
            description:
              "true: no two entities of this type hold the same name in this project and scope (with \"Name group\": of any type in the group). Names are compared ignoring case, look-alike forms (full-width letters) and invisible characters; each keeps the spelling its player typed. A name already taken is refused with name_taken. Renaming frees the old name at once (or after \"Release after\"), and so does deleting the entity or the player's account. Turning it on keeps the duplicates there are; only names given from then on are checked. false (the default): names may repeat.",
            default: false,
          },
          nameGroup: {
            type: "string",
            title: "Name group",
            description:
              "With \"Unique names\" only: types naming the same group share one pool of names, so a pet cannot take a character's name. Left out, the type has a pool of its own. 1-32 lowercase letters, digits or -, starting with a letter.",
            pattern: ENTITY_TYPE_RE.source,
            examples: ["heroes"],
          },
          renameCost: {
            type: "object",
            title: "Rename cost",
            description:
              "What renaming one entity of this type costs: an item or currency of the item catalog, taken from the player's own inventory in the same step as the rename. A player without it is refused with rename_item_required, and nothing changes. Naming an entity when it is created is free, and so is a rename by your game's server unless it asks to charge. Hand the item out by grant, purchase or season reward. The item must be in the catalog, kept per player, and not a bundle, a timed item, an instanced item or a battle pass's pass item. Left out: renames are free.",
            additionalProperties: false,
            required: ["item", "amount"],
            properties: {
              item: { type: "string", title: "Item", description: "The catalog item or currency a rename takes.", pattern: ITEM_NAME_RE.source, examples: ["name-change-token"] },
              amount: { type: "integer", title: "Amount", description: "How many one rename takes: a whole number from 1 to 2^53 - 1.", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
            },
          },
          releaseAfter: {
            type: "integer",
            title: "Release after (seconds)",
            description: `With "Unique names" only: how long a renamed entity's old name stays its player's alone, so they can change their mind and nobody snaps it up meanwhile; then anyone may take it. From 1 to ${MAX_RELEASE_AFTER} (90 days). Deleting the entity or the account frees its names at once. Left out: an old name is free the moment it is renamed.`,
            minimum: 1,
            maximum: MAX_RELEASE_AFTER,
          },
          renameCooldown: {
            type: "integer",
            title: "Rename cooldown (seconds)",
            description: `The least time between a player's own renames of one entity of this type, from 1 to ${MAX_RENAME_COOLDOWN} (365 days): a rename sooner is refused with rename_cooldown, saying when the next one is allowed. Naming it when it is created starts no cooldown. A rename by your game's server does not wait and does not restart it, unless it asks to charge the player. Left out: renames may follow each other at once.`,
            minimum: 1,
            maximum: MAX_RENAME_COOLDOWN,
          },
          description: {
            type: "string",
            title: "Description",
            description: "A note for whoever reads this policy next. It has no effect.",
            maxLength: MAX_DESCRIPTION,
          },
        },
      },
    },
    players: {
      type: "object",
      title: "Player names",
      description:
        "How players' own display names are kept. Only on a backend with its own sign-in (standalone): with PurrNet sign-in, names are the PurrNet website's. Player names are never in one pool with entity names: a player and their characters are different things. In a game where players play characters, the character's name is usually the one others see, and the player's name can stay a plain label. Leave the section out for names that may repeat and that players change themselves.",
      additionalProperties: false,
      properties: {
        uniqueNames: {
          type: "boolean",
          title: "Unique names",
          description:
            "true: no two players of this project and scope hold the same display name. Names are compared ignoring case, look-alike forms (full-width letters) and invisible characters; each keeps the spelling its player typed. A rename to a taken name is refused with name_taken. A sign-in never fails over a name: a new account whose name is taken gets it with a short suffix (\"Ash #1f3a\"), an existing one keeps its own. Renaming frees the old name at once (or after \"Release after\"), and so does deleting the account. Turning it on keeps the duplicates there are; only names given from then on are checked. false (the default): names may repeat.",
          default: false,
        },
        releaseAfter: {
          type: "integer",
          title: "Release after (seconds)",
          description: `With "Unique names" only: how long a player's old name stays theirs alone after a rename; then anyone may take it. From 1 to ${MAX_RELEASE_AFTER} (90 days). Deleting the account frees it at once. Left out: an old name is free the moment it is renamed.`,
          minimum: 1,
          maximum: MAX_RELEASE_AFTER,
        },
        rename: {
          type: "string",
          title: "Who renames a player",
          description:
            "\"player\" (the default): players change their own name, from the game or by signing in under a new one. \"server\": only your game's server or functions rename a player (PATCH /api/server/players/<id>), so your code decides what a rename costs or whether a name is allowed; a player's own rename is refused with server_only, and a sign-in under another name keeps the one they have.",
          enum: ["player", "server"],
          default: "player",
        },
        renameCooldown: {
          type: "integer",
          title: "Rename cooldown (seconds)",
          description: `The least time between a player's own renames, from 1 to ${MAX_RENAME_COOLDOWN} (365 days): a rename sooner is refused with rename_cooldown, saying when the next one is allowed, and a sign-in under another name keeps the old one. The name a new account starts with starts no cooldown. A rename by your game's server does not wait and does not restart it, unless it asks to charge the player. Left out: renames may follow each other at once.`,
          minimum: 1,
          maximum: MAX_RENAME_COOLDOWN,
        },
        findByName: {
          type: "boolean",
          title: "Find players by name",
          description:
            "With \"Unique names\" only. true: a signed-in player can find another by their exact name (GET /api/players/by-name/<name>, compared like unique names) and get their player id, to add them as a friend or invite them. Anyone who can guess a name then learns that the player exists. false (the default): players find each other only by friend code.",
          default: false,
        },
      },
    },
  },
  examples: [DEFAULT_POLICY],
} as const;

export interface PolicyProblem {
  /** Where: a JSON pointer such as `/data/rules/2/player`. */
  path: string;
  message: string;
}

export type PolicyValidation = { ok: true; policy: AccessPolicy } | { ok: false; problems: PolicyProblem[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks a policy and returns it rebuilt from known fields only. Every
 * problem is reported with where it is and what is allowed there, so an
 * author never has to guess.
 */
export function validatePolicy(input: unknown): PolicyValidation {
  const problems: PolicyProblem[] = [];
  const problem = (path: string, message: string) => void problems.push({ path, message });
  const unknownFields = (value: Record<string, unknown>, known: string[], path: string) => {
    for (const field of Object.keys(value)) {
      if (!known.includes(field)) problem(`${path}/${field}`, `Unknown field. Allowed here: ${known.join(", ")}.`);
    }
  };
  const access = (value: unknown, path: string): PlayerAccess => {
    if (ACCESS.includes(value as PlayerAccess)) return value as PlayerAccess;
    problem(path, `Must be one of "write", "read" or "none".`);
    return "none";
  };

  function section(value: unknown, path: string): AccessSection {
    const result: AccessSection = { default: "none", rules: [] };
    if (!isObject(value)) {
      problem(path, `Must be an object with "default" and "rules".`);
      return result;
    }
    unknownFields(value, ["default", "rules"], path);
    result.default = access(value.default, `${path}/default`);
    if (!Array.isArray(value.rules)) {
      problem(`${path}/rules`, "Must be a list of rules (it may be empty).");
      return result;
    }
    if (value.rules.length > MAX_RULES) problem(`${path}/rules`, `At most ${MAX_RULES} rules.`);
    const seen = new Set<string>();
    value.rules.slice(0, MAX_RULES).forEach((rule, i) => {
      const at = `${path}/rules/${i}`;
      if (!isObject(rule)) return problem(at, `Must be an object with "match" and "player".`);
      unknownFields(rule, ["match", "player", "retain", "description"], at);
      const match = rule.match;
      if (typeof match !== "string" || !MATCH_RE.test(match)) {
        problem(`${at}/match`, `Must be a name (letters, digits, . _ -, starting with a letter or digit), optionally ending in *, or * alone.`);
      } else if (seen.has(match)) {
        problem(`${at}/match`, `"${match}" is matched by an earlier rule already; this one would never apply.`);
      } else {
        seen.add(match);
      }
      const built: AccessRule = { match: typeof match === "string" ? match : "", player: access(rule.player, `${at}/player`) };
      if (rule.retain !== undefined) {
        if (RETAIN.includes(rule.retain as RetainReason)) built.retain = rule.retain as RetainReason;
        else problem(`${at}/retain`, `Must be one of "legal", "security" or "fraud_prevention", or left out.`);
      }
      if (rule.description !== undefined) {
        if (typeof rule.description !== "string" || rule.description.length > MAX_DESCRIPTION) {
          problem(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
        } else {
          built.description = rule.description;
        }
      }
      result.rules.push(built);
    });
    return result;
  }

  function friendsSection(value: unknown, path: string): FriendsSection {
    // Anything wrong here is reported; what is built from it is never used then. Unknown is the closed choice.
    const result: FriendsSection = { mode: "mutual", player: "none" };
    if (!isObject(value)) {
      problem(path, `Must be an object with "mode" and "player", or left out.`);
      return result;
    }
    unknownFields(value, ["mode", "player"], path);
    if (FRIENDS_MODES.includes(value.mode as FriendsMode)) result.mode = value.mode as FriendsMode;
    else problem(`${path}/mode`, `Must be one of "mutual", "follow" or "both".`);
    result.player = access(value.player, `${path}/player`);
    return result;
  }

  function entityTypes(value: unknown, path: string): EntityType[] {
    // Anything wrong here is reported; what is built from it is never used then.
    const result: EntityType[] = [];
    if (!Array.isArray(value)) {
      problem(path, "Must be a list of entity types (it may be empty), or left out.");
      return result;
    }
    if (value.length > MAX_ENTITY_TYPES) problem(path, `At most ${MAX_ENTITY_TYPES} entity types.`);
    const seen = new Set<string>();
    value.slice(0, MAX_ENTITY_TYPES).forEach((type, i) => {
      const at = `${path}/${i}`;
      if (!isObject(type)) return problem(at, `Must be an object with "name", "player" and "maxPerPlayer".`);
      unknownFields(type, ["name", "player", "maxPerPlayer", "public", "uniqueNames", "nameGroup", "renameCost", "releaseAfter", "renameCooldown", "description"], at);
      const name = type.name;
      if (typeof name !== "string" || !ENTITY_TYPE_RE.test(name)) {
        problem(`${at}/name`, "Must be 1-32 lowercase letters, digits or -, starting with a letter.");
      } else if (seen.has(name)) {
        problem(`${at}/name`, `"${name}" is declared twice.`);
      } else {
        seen.add(name);
      }
      // Unknown is the closed choice: no client access, one entity, not public.
      const built: EntityType = { name: typeof name === "string" ? name : "", player: access(type.player, `${at}/player`), maxPerPlayer: 1, public: false };
      const max = type.maxPerPlayer;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_ENTITIES_PER_PLAYER) {
        problem(`${at}/maxPerPlayer`, `Must be a whole number from 1 to ${MAX_ENTITIES_PER_PLAYER}.`);
      } else {
        built.maxPerPlayer = max;
      }
      if (type.public !== undefined) {
        if (typeof type.public === "boolean") built.public = type.public;
        else problem(`${at}/public`, "Must be true or false, or left out for false.");
      }
      if (type.uniqueNames !== undefined) {
        if (typeof type.uniqueNames === "boolean") {
          if (type.uniqueNames) built.uniqueNames = true;
        } else {
          problem(`${at}/uniqueNames`, "Must be true or false, or left out for false.");
        }
      }
      if (type.nameGroup !== undefined) {
        if (typeof type.nameGroup !== "string" || !ENTITY_TYPE_RE.test(type.nameGroup)) {
          problem(`${at}/nameGroup`, "Must be 1-32 lowercase letters, digits or -, starting with a letter.");
        } else if (type.uniqueNames !== true) {
          problem(`${at}/nameGroup`, 'Only with "uniqueNames": true: a group is a pool of unique names.');
        } else {
          built.nameGroup = type.nameGroup;
        }
      }
      if (type.renameCost !== undefined) {
        const cost = type.renameCost;
        if (!isObject(cost)) {
          problem(`${at}/renameCost`, 'Must be an object with "item" and "amount", or left out for free renames.');
        } else {
          unknownFields(cost, ["item", "amount"], `${at}/renameCost`);
          const okItem = typeof cost.item === "string" && ITEM_NAME_RE.test(cost.item);
          if (!okItem) problem(`${at}/renameCost/item`, "Must be an item name: 1-64 letters, digits, . _ -, starting with a letter or digit.");
          const okAmount = typeof cost.amount === "number" && Number.isSafeInteger(cost.amount) && cost.amount >= 1;
          if (!okAmount) problem(`${at}/renameCost/amount`, "Must be a whole number from 1 to 2^53 - 1.");
          if (okItem && okAmount) built.renameCost = { item: cost.item as string, amount: cost.amount as number };
        }
      }
      if (type.releaseAfter !== undefined) {
        const after = type.releaseAfter;
        if (typeof after !== "number" || !Number.isInteger(after) || after < 1 || after > MAX_RELEASE_AFTER) {
          problem(`${at}/releaseAfter`, `Must be a whole number of seconds from 1 to ${MAX_RELEASE_AFTER}, or left out.`);
        } else if (type.uniqueNames !== true) {
          problem(`${at}/releaseAfter`, 'Only with "uniqueNames": true: without it no name is held.');
        } else {
          built.releaseAfter = after;
        }
      }
      const cooldown = renameCooldownOf(type.renameCooldown, `${at}/renameCooldown`);
      if (cooldown !== undefined) built.renameCooldown = cooldown;
      if (type.description !== undefined) {
        if (typeof type.description !== "string" || type.description.length > MAX_DESCRIPTION) {
          problem(`${at}/description`, `Must be text of at most ${MAX_DESCRIPTION} characters.`);
        } else {
          built.description = type.description;
        }
      }
      result.push(built);
    });
    return result;
  }

  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: `Must be an object with "version", "data" and "files".` }] };
  /** A `renameCooldown`: whole seconds from 1 to a year, or undefined when left out (or refused, with its problem). */
  function renameCooldownOf(value: unknown, at: string): number | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RENAME_COOLDOWN) {
      problem(at, `Must be a whole number of seconds from 1 to ${MAX_RENAME_COOLDOWN} (365 days), or left out for none.`);
      return undefined;
    }
    return value;
  }

  function playersSection(value: unknown, at: string): PlayersSection {
    const built: PlayersSection = {};
    if (!isObject(value)) {
      problem(at, 'Must be an object, e.g. { "uniqueNames": true }.');
      return built;
    }
    unknownFields(value, ["uniqueNames", "releaseAfter", "rename", "renameCooldown", "findByName"], at);
    if (value.uniqueNames !== undefined) {
      if (typeof value.uniqueNames !== "boolean") problem(`${at}/uniqueNames`, "Must be true or false, or left out for false.");
      else if (value.uniqueNames) built.uniqueNames = true;
    }
    if (value.rename !== undefined) {
      if (value.rename !== "player" && value.rename !== "server") problem(`${at}/rename`, 'Must be "player" or "server", or left out for "player".');
      else built.rename = value.rename;
    }
    const cooldown = renameCooldownOf(value.renameCooldown, `${at}/renameCooldown`);
    if (cooldown !== undefined) built.renameCooldown = cooldown;
    if (value.findByName !== undefined) {
      if (typeof value.findByName !== "boolean") {
        problem(`${at}/findByName`, "Must be true or false, or left out for false.");
      } else if (value.findByName && value.uniqueNames !== true) {
        problem(`${at}/findByName`, 'Only with "uniqueNames": true: a name finds one player only when no two hold it.');
      } else if (value.findByName) {
        built.findByName = true;
      }
    }
    if (value.releaseAfter !== undefined) {
      const after = value.releaseAfter;
      if (typeof after !== "number" || !Number.isInteger(after) || after < 1 || after > MAX_RELEASE_AFTER) {
        problem(`${at}/releaseAfter`, `Must be a whole number of seconds from 1 to ${MAX_RELEASE_AFTER}, or left out.`);
      } else if (value.uniqueNames !== true) {
        problem(`${at}/releaseAfter`, 'Only with "uniqueNames": true: without it no name is held.');
      } else {
        built.releaseAfter = after;
      }
    }
    return built;
  }

  unknownFields(input, ["version", "data", "files", "friends", "entities", "players"], "");
  if (input.version !== 1) problem("/version", "Must be 1.");
  const policy: AccessPolicy = { version: 1, data: section(input.data, "/data"), files: section(input.files, "/files") };
  if (input.friends !== undefined) policy.friends = friendsSection(input.friends, "/friends");
  if (input.entities !== undefined) policy.entities = entityTypes(input.entities, "/entities");
  if (input.players !== undefined) policy.players = playersSection(input.players, "/players");
  return problems.length > 0 ? { ok: false, problems } : { ok: true, policy };
}

function ruleFor(section: AccessSection, name: string): AccessRule | null {
  for (const rule of section.rules) {
    if (rule.match === "*" || rule.match === name) return rule;
    if (rule.match.endsWith("*") && name.startsWith(rule.match.slice(0, -1))) return rule;
  }
  return null;
}

/** What a player may do with `name` under `section`: the first matching rule, else the default. */
export function playerAccess(section: AccessSection, name: string): PlayerAccess {
  return ruleFor(section, name)?.player ?? section.default;
}

/** Why `name` is kept when its player deletes their account, or null: it is deleted. */
export function retainReason(section: AccessSection, name: string): RetainReason | null {
  return ruleFor(section, name)?.retain ?? null;
}
