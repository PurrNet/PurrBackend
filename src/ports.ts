// Every external dependency of the backend sits behind one of these
// interfaces. `src/local/` implements all of them with nothing but this
// machine (SQLite file, a folder, memory); production implementations
// (Postgres, S3, Valkey, the website's identity layer) plug in at `main.ts`
// without touching a route. `test/contracts.ts` is what an implementation
// must pass.

export type Failure = { error: string; status: number; /** Machine-readable reason, when there is one. */ code?: string };

export function isFailure(value: unknown): value is Failure {
  return typeof value === "object" && value !== null && "error" in value && "status" in value;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** The project and runtime scope a request belongs to (the website's "lobby owner"). */
export interface ProjectContext {
  projectId: string;
  /** `production`, `editor`, ... from `X-Purr-Scope`. */
  scope: string;
  /** `project:<projectId>:scope:<scope>`: the namespace every player row is keyed by. */
  ownerId: string;
  /**
   * The account that owns the project (the studio; PlayFab's "publisher"):
   * what publisher data is shared by. Null or absent when the identity
   * service does not say, and then the project has no publisher data at all.
   */
  publisherId?: string | null;
}

export interface Player {
  /** Provider-prefixed: `system-uuid:abc`, `steam:123`. */
  playerId: string;
  displayName: string;
  provider: string;
  /** ISO 8601; when the session that identified the player ends. */
  expiresAt?: string;
}

export interface Session extends Player {
  sessionToken: string;
  expiresAt: string;
}

export interface ResolveRequest {
  /** The project's key from `Authorization: Bearer`. */
  apiKey: string;
  /** Already normalized. */
  scope: string;
  /** `X-Player-Session`, or null when the caller sent none. */
  sessionToken: string | null;
}

/**
 * What a project key is allowed to do. Three keys, three jobs, and no key
 * does another's:
 * - A public key ships inside every game build, so it only ever acts for the
 *   player whose session comes with it.
 * - A secret key belongs to a trusted server (a dedicated server, the
 *   studio's own backend) and may act on any player of its project. It
 *   cannot change configuration: a game server that is broken into must not
 *   be able to rewrite the rules it runs under.
 * - An admin key belongs to the studio's own tooling (a deploy script, CI)
 *   and changes the project's configuration. It touches no player: no data,
 *   no files, no sign-in.
 * - "support" is no key a studio holds: it is a short-lived grant the website
 *   mints for the project's owner on the dashboard, to look at one player's
 *   saved data when helping them. It reads; it never writes, deletes, signs
 *   in or configures, and every look is recorded in the privacy log.
 * - "erasure" is no key a studio holds either: a grant the website mints for
 *   the project's owner for one request, when they delete a player on the
 *   dashboard. It deletes that one player (`DELETE /api/erasure/players/<id>`)
 *   exactly as the player's own deletion does, and does nothing else.
 * - "hosting" is no key a studio holds either: a grant the website mints for a
 *   signed-in member of the project, for one request and one operation of the
 *   scope's hosted functions (`grantOperation`): deploy, roll back, list the
 *   versions or read the logs (`/api/hosting/...`), and nothing else.
 */
export type KeyType = "public" | "secret" | "admin" | "support" | "erasure" | "hosting";

/** What one hosting grant may do: exactly one of these, on its own route. */
export type HostingOperation = "deploy" | "rollback" | "versions" | "logs";

/**
 * Who made a change: a person on the website's dashboard (`dashboard`), an admin key, the website's hosted MCP server
 * acting for the owner, a trusted GitHub workflow, or a member deploying from the Unity editor through the website
 * (`editor`, a hosting grant).
 */
export type AdminActorKind = "dashboard" | "admin_key" | "mcp" | "github_actions" | "editor";

/**
 * Who made an admin call, for the configuration history only: a person's
 * name on the website, or which admin key (its label and the prefix the
 * website already shows). It never decides what a call may do.
 */
export interface AdminActor {
  kind: AdminActorKind;
  label: string;
}

export interface Resolved {
  project: ProjectContext;
  /** Anything an identity service is not sure about is "public", the key with the least power. */
  keyType: KeyType;
  /** Null when no token was sent, or the token is unknown or expired. */
  player: Player | null;
  /** For an admin key or a hosting grant: who is behind it, when the identity service says. */
  actor?: AdminActor | null;
  /** For a hosting grant: the one operation it was minted for. Absent on a hosting grant is never "any". */
  grantOperation?: HostingOperation;
  /**
   * Set only by the local identity, for a standalone hosting key (`akh_` in `PURR_BACKEND_LOCAL_PROJECTS`): the
   * operator's own key for a deployment without the website, which does all four hosting operations of its project.
   * The website's answers never carry it (`src/website/identity.ts` copies named fields only).
   */
  standaloneHosting?: true;
  /**
   * For a support or erasure grant: the one player it was minted for, as the website binds it (base64url SHA-256 of
   * `purrnet-grant-player-v1\n<playerId>`, `backend-dashboard-grant.ts`), or null for a support grant minted for
   * the leaderboard view, which names no player. A route that names a player takes the grant only for that player;
   * absent is never read as "any player" or "none".
   */
  grantPlayer?: string | null;
  /**
   * The project's `backend` service lapsed on the website (paused, canceled or past its expiry): the project is
   * read-only (403 `backend_service_lapsed` on every write but a player's deletion) until the studio renews it, and
   * is erased 90 days into the lapse by the website's teardown. Absent for a live service, and from a local identity.
   */
  backendLapsed?: true;
}

/**
 * Who is calling. The one sign-in a player has is the website's player
 * session (`POST /api/lobby/auth`), so in production this asks the website;
 * locally it is a self-contained copy of the same contract.
 */
export interface IdentityService {
  describe(): string;
  /**
   * `fresh`: ask the source itself, never a cache. For the check whether a session still resolves after its
   * account was deleted: a deletion clears only the cache of the instance that ran it.
   */
  resolve(request: ResolveRequest, options?: { fresh?: boolean }): Promise<Resolved | Failure>;
  /**
   * Present only when this service owns the accounts (the local one). When
   * absent, players sign in and manage their account at the website.
   */
  accounts?: AccountOperations;
  /**
   * Deletes a player's account: the record, its credentials and every
   * session. True when there was one. With `sessionToken` it is the player
   * deleting themselves; without, a trusted server (secret key) naming
   * `playerId`. The identity service checks that again itself. Absent when
   * the identity service cannot delete accounts. `startedAt` is when the
   * deletion that asks began (ISO 8601): an account created after it is
   * another one, which this deletion is not about.
   */
  deleteAccount?(request: ResolveRequest & { playerId: string; deletionId?: string; startedAt?: string }): Promise<boolean | Failure>;
  /**
   * The player's copy of their events in the project's Telemetry, which the website holds (a data access request
   * covers it): asked for with the same credentials and the same rule as `deleteAccount` (the session's own player,
   * or the one a secret key names; the identity service checks that again). Built by a website job, so the first
   * answer is usually "preparing"; asking again later gives the download link. Absent when there is no Telemetry
   * (local identity).
   */
  exportTelemetry?(request: ResolveRequest & { playerId: string }): Promise<TelemetryExport | Failure>;
}

/**
 * A player's Telemetry export as the website answers it. `download` is an absolute link that works without a key,
 * until `expiresAt`: give it only to whoever asked for the player's export.
 */
export type TelemetryExport =
  | { status: "preparing"; requestedAt: string }
  | { status: "ready"; requestedAt: string; readyAt: string; expiresAt: string; events: number; bytes: number; download: string }
  | { status: "busy" }
  /** No export can be made now (the website has no object storage, or could not be asked): ask again later. */
  | { status: "unavailable" };

/** One way into an account. The first is the sign-in the account was created with; it cannot be unlinked. */
export interface LinkedIdentity {
  identityId: string;
  provider: string;
  primary: boolean;
  /** ISO 8601; null for the primary identity. */
  linkedAt: string | null;
}

export interface AccountOperations {
  providers(): string[];
  /**
   * `admit` is asked about the proven player id before any session is made (a ban, `BanStore`); when it throws,
   * nothing is stored and the error is the answer. `names`, the project's rules for display names: with `unique`, the
   * claim a name would take (`PLAYER_NAME_POOL`). A sign-in never fails over a name: a name another player holds is not
   * taken; an existing account keeps its own, a new one gets the name with a short suffix made from its id. An existing
   * account's sign-in under another name is the player's own rename: kept to its old name when `selfRename` is false
   * or the cooldown has not run out.
   */
  signIn(
    project: ProjectContext,
    provider: string,
    credentials: Record<string, unknown>,
    options?: { admit?: (playerId: string) => Promise<void>; names?: PlayerNaming }
  ): Promise<Session | Failure>;
  /**
   * Account links, as on the website (its player-auth/identities.ts): several
   * sign-in methods, one player. An identity is linked only after it was
   * proven to its provider in the same call; one that already has an account
   * or a link elsewhere is refused (409 `identity_in_use`): links never merge
   * or move accounts.
   */
  listLinks(project: ProjectContext, playerId: string): Promise<LinkedIdentity[]>;
  link(project: ProjectContext, playerId: string, provider: string, credentials: Record<string, unknown>): Promise<boolean | Failure>;
  unlink(project: ProjectContext, playerId: string, identityId: string): Promise<boolean | Failure>;
  /**
   * Renames the account; false when there is none. With `names.unique`, the account takes the name's claim in the same
   * step (its old one released or reserved), or throws `NameTakenError` and changes nothing. A name with the same key as
   * the account's own keeps its claim. With `own` (the player's own rename, or a server's that charges), it waits out
   * `names.cooldownMs` since the last own rename (`RenameCooldownError`) and restarts it.
   */
  rename(project: ProjectContext, playerId: string, displayName: string, names?: PlayerNaming, own?: boolean): Promise<boolean>;
  /**
   * Who holds the display name `key` at `at` (`EntityStore.nameHolder` for `PLAYER_NAME_POOL`), with the name the
   * account goes by now; null for none. A read across one project scope's players, by one exact key.
   */
  nameHolder(project: ProjectContext, key: string, at: string): Promise<(NameHolder & { displayName: string }) | null>;
  /** Frees the display name `key` when it is a reservation of the player's; false when it is not. */
  releaseReservation(project: ProjectContext, playerId: string, key: string): Promise<boolean>;
  /** For an export: when the player last renamed themselves (null: never) and the display names they claim or keep. */
  nameRecord(project: ProjectContext, playerId: string): Promise<{ renamedAt: string | null; names: NameClaim[] }>;
  /** Removes the account, its credentials, every session and its name's claims. */
  deleteAccount(project: ProjectContext, playerId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Entities: what data, files and stats belong to
// ---------------------------------------------------------------------------

/**
 * The entity id of a player's own rows. Every data, file and stat row is
 * addressed by its owner (project and scope), its root (the player id) and
 * the entity under that root it belongs to: the player itself, or one of the
 * player's entities (`ent_...`, registered in the `EntityStore`). Rows that
 * existed before entities are the player's own. Deleting a root deletes every
 * entity under it, so nothing a player owns can outlive their account.
 */
export const PLAYER_ENTITY = "";

/** One of a player's entities, as the registry holds it: what it is, never what it holds. */
export interface EntityRecord {
  /** `ent_` and 16 random bytes, base64url. Opaque: the type is on this row, never in the id. */
  entityId: string;
  /** The entity type the project's access policy declared when it was created (`characters`, ...). */
  type: string;
  name: string;
  createdAt: string;
  /** When its player last renamed it (or a server that charged them), for the rename cooldown; left out: never. */
  renamedAt?: string;
}

export type EntityCreateResult =
  | { ok: true; entity: EntityRecord }
  /** `type_limit`: the player has `maxOfType` of this type. `total_limit`: `maxTotal` entities of any type. */
  | { ok: false; reason: "type_limit" | "total_limit" };

/**
 * How an entity's name is claimed in its pool of unique names (`name_claims`), in the same atomic step as the create
 * or rename that gives it. A pool is a project scope's (its owner id) `type:<type>` or `group:<nameGroup>`.
 *
 * A claim is held by one entity. It is live while that entity is registered, or while it is a reservation
 * (`releaseAfterMs`) that has not run out; anything else is stale and taken over. A live claim of another holder
 * refuses the name (`NameTakenError`); a reservation is no bar to its own player. Giving a name releases every other
 * claim the entity held (or reserves it, with `releaseAfterMs`), whatever pool: one entity, one name.
 */
export interface EntityNaming {
  /** The pool; null: the type keeps no names unique: nothing is claimed, the entity's claims are only released. */
  pool: string | null;
  /** The name's key (`nameKey` in names.ts). */
  key: string;
  /** Now, as the request decided it: when the claim is made and a reservation's end is counted from. */
  at: string;
  /** How long a released name stays reserved for its player; 0: freed at once. */
  releaseAfterMs: number;
  /**
   * Set on a rename that is the player's own (theirs, or a server's that charges): it waits out the cooldown since
   * the last such rename (`RenameCooldownError`), checked and recorded in the rename's own step. Left out (a server's
   * rename): neither held to the cooldown nor restarting it. Only renames read it.
   */
  playerRename?: { cooldownMs: number };
}

/**
 * How a project keeps players' display names (the policy's `players`), for the sign-in and a rename, counted from
 * `at`. With `unique`, names are claimed in `PLAYER_NAME_POOL`; a player's claim's entity id is `PLAYER_ENTITY`.
 */
export interface PlayerNaming {
  /** The key of a name (`nameKey`), or null when nothing of it is left to compare. */
  keyOf(displayName: string): string | null;
  /** Whether names are kept unique (`players.uniqueNames`). */
  unique: boolean;
  at: string;
  releaseAfterMs: number;
  /** Whether a player's own client and sign-in may change the name (`players.rename` "player"). */
  selfRename: boolean;
  /** The least time between a player's own renames (`players.renameCooldown`); 0: none. */
  cooldownMs: number;
}

/** A rename refused in its own atomic step: the player's last own rename is less than the cooldown ago. */
export class RenameCooldownError extends Error {
  /** When the next rename of the player's own is allowed (ISO time). */
  until: string;
  constructor(until: string) {
    super("the cooldown since the last rename has not run out; nothing was written");
    this.name = "RenameCooldownError";
    this.until = until;
  }
}

/** Whether a rename at `at` waits for the last one at `renamedAt`: when it may happen, else null. */
export function cooldownUntil(renamedAt: string | null, at: string, cooldownMs: number): string | null {
  if (renamedAt === null || cooldownMs <= 0) return null;
  const until = Date.parse(renamedAt) + cooldownMs;
  return until > Date.parse(at) ? new Date(until).toISOString() : null;
}

/** A name claimed (or reserved) by one of the player's entities, for an export. */
export interface NameClaim {
  pool: string;
  key: string;
  entityId: string;
  claimedAt: string;
  /** Set on a name kept for the player after a rename: until when. */
  reservedUntil: string | null;
}

/** A create or rename refused in its own atomic step: another holder has the name in the pool; nothing was written. */
export class NameTakenError extends Error {
  constructor() {
    super("the name is taken in its pool; nothing was written");
    this.name = "NameTakenError";
  }
}

/**
 * The registry of a player's entities: which exist under a root, of which type, under which name. Data, files
 * and stats of an entity live in their own stores, addressed by the same owner, root and entity id; a write to
 * one checks in its own atomic step that the row here still exists (`WriteFence.registered`), so nothing lands
 * under an entity that was deleted. Every method takes the owner and the root player.
 *
 * The exceptions are `find`: looking an entity up by its id alone, within one owner. It is read-only, takes
 * an exact id (never a prefix or a name), and hands back only the row. And `nameHolder`: who holds one exact name
 * key of one pool within one owner, read-only, for a player's check of a name (answered as free or not, nothing of
 * the holder) and a studio's server (the holder).
 */
export interface EntityStore {
  get(ownerId: string, playerId: string, entityId: string): Promise<EntityRecord | null>;
  /** The root's entities (of one type when given), oldest first, then by id. */
  list(ownerId: string, playerId: string, type?: string): Promise<EntityRecord[]>;
  /** The entity with exactly this id in this owner, and the player it belongs to; null when there is none. */
  find(ownerId: string, entityId: string): Promise<(EntityRecord & { playerId: string }) | null>;
  /**
   * Registers `entity`. Refused when the root already holds `maxOfType` entities of its type, or `maxTotal` of
   * any type; the counts and the insert are one atomic step, so creates at once never pass a limit together.
   * A fenced create counts only its own generation's rows (`WriteFence`).
   */
  create(
    ownerId: string,
    playerId: string,
    entity: EntityRecord,
    options: { maxOfType: number; maxTotal: number; naming?: EntityNaming } & WriteFence
  ): Promise<EntityCreateResult>;
  /**
   * Changes the name; true when there was such an entity. The row becomes this write's (`WriteFence.writeId`).
   * A fenced rename changes only a row of its own generation: another generation's is absent to it. With `naming`,
   * the name is claimed in the same step (`EntityNaming`): `NameTakenError` when another holds it, and nothing changes.
   */
  rename(ownerId: string, playerId: string, entityId: string, name: string, fence?: WriteFence, naming?: EntityNaming): Promise<boolean>;
  /**
   * Removes the row and every name it claimed or reserved; true when there was one. From then on every write to the
   * entity is refused, so what it held can be removed after without anything landing behind. With `ifWriteId`, only
   * while the row is still the one that write left (atomic).
   */
  delete(ownerId: string, playerId: string, entityId: string, ifWriteId?: string): Promise<boolean>;
  /**
   * Removes every entity of the root and every name they claimed or reserved (the player's account is being deleted,
   * under `deletion`: `DeletionFence`).
   */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
  /** The names the root's entities claim or keep reserved, for an export; oldest first. */
  names(ownerId: string, playerId: string): Promise<NameClaim[]>;
  /**
   * Who holds the name `key` of `pool` at `at`: a registered entity's claim, or a reservation that has not run out;
   * null for none (a stale claim holds nothing).
   */
  nameHolder(ownerId: string, pool: string, key: string, at: string): Promise<NameHolder | null>;
  /** Frees the name `key` of `pool` when it is a reservation of the player's; false when it is not (in use, or none). */
  releaseReservation(ownerId: string, playerId: string, pool: string, key: string): Promise<boolean>;
}

/** Who holds a name: a player's entity, or the player's own account (`entityId` `PLAYER_ENTITY`). */
export interface NameHolder {
  playerId: string;
  entityId: string;
  /** Set when the name is only kept for the player after a rename: until when. */
  reservedUntil: string | null;
}

// ---------------------------------------------------------------------------
// Player data: small JSON values per player
// ---------------------------------------------------------------------------

/**
 * Who besides the owner's client and the game's servers may read a value or a file: nobody (`owner`, the
 * default) or every signed-in player of the same project and scope (`public`). Set by whoever writes it; a
 * write that does not say keeps what is stored. The access policy keeps the last word (app.ts `readable`).
 */
export type Visibility = "owner" | "public";

/** A stored visibility; anything this code does not know reads as the closed one, `owner`. */
export function visibilityOf(value: unknown): Visibility {
  return value === "public" ? "public" : "owner";
}

/**
 * Which account a write belongs to, for the player id it writes under (`writtenAfterDeletion` in app.ts). The
 * same player id can be deleted and signed in again as a new account; a write tagged with one generation never
 * builds on a row another generation left: such a row counts as absent (a sum starts over, a version starts at
 * 1, no visibility is kept, it counts toward no limit) and is replaced. `writeId` names the request that wrote a
 * row, so that request alone can remove exactly what it left. Both are left out by writes that belong to no
 * player's account (publisher data): those compare nothing and keep what is stored.
 */
export interface WriteFence {
  generation?: string;
  writeId?: string;
  /**
   * The player's privacy subject (`privacySubject` in app.ts). With it, a store that shares its database with the
   * privacy log checks in the same atomic step as the write that the subject's newest `account_deleted` record
   * is still `generation` ('' = none), and otherwise writes nothing and throws `FencedError`: a deletion that
   * began after the write was decided is never written past. Stores without such a log (in memory) ignore it.
   */
  subject?: string;
  /**
   * The write is to one of the player's entities (not the player's own, `PLAYER_ENTITY`) and must find that
   * entity's row in the registry (`EntityStore`, in the same database) in the same atomic step; otherwise it
   * writes nothing and throws `EntityGoneError`. An entity's deletion removes the row first, so no write lands
   * behind it under an id nothing counts or lists. The app sets it on every write to an entity; a store that
   * cannot see a registry refuses such a write.
   */
  registered?: boolean;
}

/**
 * Whether generation `a` is newer than `b`. A generation is '' (an id never deleted) or the id of the deletion record
 * that began it: a decimal number the privacy log hands out in increasing order, so a longer one is newer, and of one
 * length the greater. No clock is compared. A store that finds a row of a newer generation than its write's knows the
 * write is late (a deletion and the id's new account came after it was decided), and refuses it (`FencedError`).
 */
export function isNewerGeneration(a: string, b: string): boolean {
  return a.length !== b.length ? a.length > b.length : a > b;
}

/**
 * The account deletion an erasing step runs for (`deletePlayer` in app.ts): its `account_deleted` record, the owner id
 * whose privacy log holds it (the project scope's, also when the step removes rows under another owner id, such as the
 * import ledger's) and the player's privacy subject. A store that shares its database with the privacy log checks, inside the step's own atomic
 * step (in PostgreSQL under the shared side of the player's fence lock, which `beginDeletion`, `renew` and `finish`
 * take exclusively), that the record is still the subject's newest `account_deleted` record and has no finish; otherwise
 * it removes nothing and throws `DeletionFencedError`. Then a newer deletion holds the id, or this one lapsed and a write
 * of the id closed it (`noted` in app.ts): either way the id's next account may have written, and a step that stalled
 * past its lease must not erase that. Stores without such a log (in memory) ignore it, as they ignore
 * `WriteFence.subject`; the deletion still checks its lease before every step.
 */
export interface DeletionFence {
  ownerId: string;
  subject: string;
  deletionId: string;
  /**
   * The deletion's lease (`DELETION_LEASE_MS` in app.ts): the PostgreSQL stores also refuse the step when the record was
   * last heard of (it began, or `renew`) longer ago than this by the database's clock read after the step's locks
   * (`clock_timestamp()`), so a step that waited past its lease erases nothing even while the record is still the
   * newest and unfinished. The database's clock against the instance's
   * recorded times: the deletion's span is twice the lease, so a skew under that half is still safe, and a larger one
   * only refuses steps (the deletion fails and is sent again). SQLite (one process, its own clock) and memory ignore it.
   */
  leaseMs?: number;
}

/** An erasing step refused in its own atomic step: its deletion no longer holds the player id (`DeletionFence`). */
export class DeletionFencedError extends Error {
  constructor() {
    super("this account deletion no longer holds the player id; nothing was removed");
    this.name = "DeletionFencedError";
  }
}

/** A write refused in its own atomic step because a deletion of the player id began after it was decided (`WriteFence`). */
/**
 * A store could not get a database connection in time: the instance is busy, nothing was asked of the database by
 * that call, and the request may be sent again (503 `database_busy`). Thrown by the stores' pool (`guardPool`).
 */
export class DatabaseBusyError extends Error {
  constructor() {
    super("no database connection was free in time");
    this.name = "DatabaseBusyError";
  }
}

export class FencedError extends Error {
  constructor() {
    super("a deletion of this player id began; nothing was written");
    this.name = "FencedError";
  }
}

/** A write to an entity refused in its own atomic step because the entity is not registered, or no longer (`WriteFence.registered`). */
export class EntityGoneError extends Error {
  constructor() {
    super("the entity is not registered; nothing was written");
    this.name = "EntityGoneError";
  }
}

/**
 * A project's bound on stored data (`PlayerDataStore.set` and `apply`, `project`): every value of every owner id of
 * the project (`fileProjectOf`: all scopes, players, entities and project data together), as UTF-8 bytes of key plus
 * value, and how many of its owner ids (scopes) hold any. The stores keep the totals in the database
 * (`project_data_bytes`, kept by triggers on every write and delete of a value row), so every path that writes or
 * removes a value (a deletion, an erasure, a purge) is counted without being told.
 */
export interface ProjectDataLimits {
  maxBytes: number;
  maxScopes: number;
  /**
   * Bytes the write may count as already freed: only an import's apply, for its claimed staged bundle, which goes when
   * the apply finishes (applying would otherwise need room for the bundle and its values at once). An apply left
   * unfinished so holds its project above the cap by at most its bundle until it is sent again.
   */
  credit?: number;
}

/**
 * A write refused in its own step because it would take its project past `ProjectDataLimits`: `project_data_full`
 * (bytes, `limit` = `maxBytes`) or `project_scope_limit` (a scope that holds nothing yet, `limit` = `maxScopes`).
 * Nothing was written.
 */
export class ProjectDataLimitError extends Error {
  reason: "project_data_full" | "project_scope_limit";
  limit: number;
  constructor(reason: "project_data_full" | "project_scope_limit", limit: number) {
    super(`the project's ${reason === "project_data_full" ? "stored data" : "scopes with data"} would pass ${limit}; nothing was written`);
    this.name = "ProjectDataLimitError";
    this.reason = reason;
    this.limit = limit;
  }
}

/**
 * Whose data cap (`ProjectDataLimits`) an owner id's values count toward: a
 * project's owner ids (`project:<id>` and `project:<id>:scope:<scope>`) and its import ledgers (`imports:<id>:scope:...`)
 * count as `<id>`; a publisher's scopes (`publisher:<id>:scope:<scope>`) together as `publisher:<id>`; any other owner
 * id on its own. The stores keep the totals by this rule in the database (`project_data_bytes`, kept by triggers) and
 * spell it in SQL too (`dataProjectSql` in SQLite, `data_project` in PostgreSQL).
 */
export function dataProjectOf(ownerId: string): string {
  if (ownerId.startsWith("imports:")) return fileProjectOf(`project:${ownerId.slice("imports:".length)}`);
  if (ownerId.startsWith("publisher:")) {
    const end = ownerId.indexOf(":", "publisher:".length);
    return end === -1 ? ownerId : ownerId.slice(0, end);
  }
  return fileProjectOf(ownerId);
}

/** The scope an owner id's values are in, for the count of a project's scopes: a scope's import ledger is that scope. */
export function dataScopeOf(ownerId: string): string {
  return ownerId.startsWith("imports:") ? `project:${ownerId.slice("imports:".length)}` : ownerId;
}

/**
 * The project's data as one write's limit check read it (`ProjectDataLimits`): bytes per owner id with any. A write
 * that grows the total by `growth` bytes is refused when it would pass either bound, and otherwise answers the total
 * it leaves (`projectBytes`). Shared by the stores so the rule is spelled once.
 */
export function checkProjectData(usage: { ownerId: string; bytes: number }[], ownerId: string, growth: number, limits: ProjectDataLimits): number {
  const total = usage.reduce((sum, u) => sum + u.bytes, 0);
  // A scope's import ledger is that scope: it takes no slot of its own.
  const scopes = new Set(usage.map((u) => dataScopeOf(u.ownerId)));
  if (!scopes.has(dataScopeOf(ownerId)) && scopes.size >= limits.maxScopes) {
    throw new ProjectDataLimitError("project_scope_limit", limits.maxScopes);
  }
  if (total + growth - Math.max(0, limits.credit ?? 0) > limits.maxBytes) throw new ProjectDataLimitError("project_data_full", limits.maxBytes);
  return total + growth;
}

/** What one stored value counts toward its project's total (`ProjectDataLimits`): its key and value, as UTF-8. */
export function dataRowBytes(key: string, value: string): number {
  return Buffer.byteLength(key) + Buffer.byteLength(value);
}

export interface DataEntry {
  key: string;
  /** JSON text. */
  value: string;
  /** 1 on first write, +1 on every write after. */
  version: number;
  updatedAt: string;
  visibility: Visibility;
}

export type DataWriteResult =
  /** `projectBytes`: the project's total the write left, when it grew it under `project` (`ProjectDataLimits`). */
  | { ok: true; entry: DataEntry; projectBytes?: number }
  /** `version` is what is stored now (0 = the key does not exist). */
  | { ok: false; reason: "version_conflict"; version: number }
  | { ok: false; reason: "key_limit" };

/**
 * Every method takes the owner, the root player and, last, the entity under
 * that root (`PLAYER_ENTITY` when left out: the player's own values). Limits
 * count one entity's keys; writes of every entity of a root are serialized
 * together. `deleteAll` and `entities` span every entity of the root.
 */
export interface PlayerDataStore {
  get(ownerId: string, playerId: string, key: string, entityId?: string): Promise<DataEntry | null>;
  /** Every entry of the entity, ordered by key. */
  list(ownerId: string, playerId: string, entityId?: string): Promise<DataEntry[]>;
  /**
   * Writes `value`. With `ifVersion` the write happens only when the stored
   * version equals it (0 = only when the key does not exist yet). A new key
   * past `maxKeys` is refused. The check and the write are one atomic step.
   * Without `visibility` the stored one stays (`owner` for a new key). With `project`, a write that grows the
   * project's total is checked against it in the same step and throws `ProjectDataLimitError` (nothing written).
   * Exact in SQLite; in PostgreSQL the totals are read without a lock (they are kept in shards, so a project's writes
   * never queue on one row), so writes running at the same moment may pass the byte bound by what they write
   * together. The scope bound is exact there too: a write that would add a scope waits for the project's other
   * scope admissions and reads the scopes again.
   */
  set(
    ownerId: string,
    playerId: string,
    key: string,
    value: string,
    options: { ifVersion?: number; maxKeys: number; visibility?: Visibility; project?: ProjectDataLimits } & WriteFence,
    entityId?: string
  ): Promise<DataWriteResult>;
  /**
   * Several writes and deletes as one change: all of them happen, or none.
   * Keys are distinct (the caller checks). An operation with `ifVersion`
   * needs the version stored before the change (0 = the key does not exist);
   * the first one that does not match fails the whole change. A change that
   * creates a key may not leave the player with more than `maxKeys`; one that
   * creates none is never refused for the count, so a player over a lowered
   * limit can still change what they have. Checks and writes are one atomic
   * step, serialized with every other write of the same player. A delete
   * follows `delete`'s generation rule: a newer generation's row throws
   * `FencedError` (nothing of the change happens), an older one's is left
   * (`deleted: false`). `project` as for `set`, on the change's net growth.
   */
  apply(
    ownerId: string,
    playerId: string,
    operations: DataOperation[],
    options: { maxKeys: number; project?: ProjectDataLimits } & WriteFence,
    entityId?: string
  ): Promise<DataApplyResult>;
  /**
   * True when a row was removed. With `ifWriteId`, only while the row is still the one that write left (atomic).
   * With `fence` (a player's own delete), checked like a write's in the same atomic step: `FencedError` when a
   * deletion of the id began since it was decided or the row is a newer generation's; another, older
   * generation's row is not this one's to remove (false). With `deletion`, a step of the player's account deletion
   * (`DeletionFence`).
   */
  delete(
    ownerId: string,
    playerId: string,
    key: string,
    entityId?: string,
    ifWriteId?: string,
    fence?: WriteFence,
    deletion?: DeletionFence
  ): Promise<boolean>;
  /**
   * Changes only the visibility of one value (not its version or time); true when there was one. With `ifWriteId`,
   * only while the row is still the one that write left (atomic): undoing a late write never touches a row since. With
   * `deletion`, a step of the player's account deletion (a retained value turned owner-only): `DeletionFence`.
   */
  setVisibility(
    ownerId: string,
    playerId: string,
    key: string,
    visibility: Visibility,
    entityId?: string,
    ifWriteId?: string,
    deletion?: DeletionFence
  ): Promise<boolean>;
  /** Removes every value of every entity under the root (the player's account is being deleted, under `deletion`: `DeletionFence`). */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
  /** The entities under the root that hold a value, ordered; the player's own (`PLAYER_ENTITY`) sorts first. */
  entities(ownerId: string, playerId: string): Promise<string[]>;
}

/** One part of an `apply`. `value` is JSON text; a set without `visibility` keeps the stored one. */
export type DataOperation =
  | { op: "set"; key: string; value: string; ifVersion?: number; visibility?: Visibility }
  | { op: "delete"; key: string; ifVersion?: number };

/** What one operation did, in the order the operations were given. */
export type DataOperationResult =
  | { op: "set"; entry: DataEntry }
  | { op: "delete"; key: string; deleted: boolean };

export type DataApplyResult =
  | { ok: true; results: DataOperationResult[]; projectBytes?: number }
  /** `index` is the operation whose `ifVersion` did not match; `version` is what is stored (0 = nothing). */
  | { ok: false; reason: "version_conflict"; index: number; version: number }
  | { ok: false; reason: "key_limit" };

// ---------------------------------------------------------------------------
// Player files: the index of what a player stored in object storage
// ---------------------------------------------------------------------------

export interface FileEntry {
  name: string;
  size: number;
  contentType: string;
  /** SHA-256 of the content, hex. */
  etag: string;
  updatedAt: string;
  visibility: Visibility;
}

/**
 * A file being recorded: without `visibility` the stored one stays (`owner` for a new file). `objectId` is the
 * object its bytes were already stored under (`objectKey` in app.ts), reserved first with `queueObject`: the write
 * claims the reservation in its own step and is refused (`upload_expired`) when there is none any more. Left out
 * (tests only), the file has no object of its own (`""`, the key files had before uploads got their own).
 */
export type FileWrite = Omit<FileEntry, "visibility"> & { visibility?: Visibility; objectId?: string } & WriteFence;

export type FileWriteResult =
  | { ok: true; previous: FileEntry | null }
  | { ok: false; reason: "file_limit" | "byte_limit" | "project_byte_limit" | "upload_expired" };

/** Where a file's bytes are: its entry's place and the object id it was stored under (`""` for the old key). */
export interface FileObject {
  entityId: string;
  name: string;
  objectId: string;
}

/**
 * An object no file entry points at any more, waiting for its bytes to be removed from object storage; or an
 * upload's object reserved before its bytes were sent (`queueObject`), removed after `dueAt` unless its entry
 * claims it first. Kept by the database: every removed entry and every replaced object is queued in the same
 * atomic step (a trigger), so no path can drop an entry and leave its bytes behind unknown.
 */
export interface PendingObject extends FileObject {
  id: string;
  ownerId: string;
  playerId: string;
}

/**
 * The project a files owner id belongs to, for the project's byte total: `project:<id>:scope:<scope>` (and the
 * legacy `project:<id>`) count as `<id>` whatever the scope; any other owner id counts on its own. The stores keep
 * the totals in the database (`project_file_bytes`, kept by triggers on every write and delete of a file row) and
 * spell this same rule in SQL.
 */
export function fileProjectOf(ownerId: string): string {
  if (!ownerId.startsWith("project:")) return ownerId;
  const rest = ownerId.slice("project:".length);
  const end = rest.indexOf(":");
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * Object storage cannot list or count, so the index is the truth about what a player owns. Addressed like
 * `PlayerDataStore`: owner, root player, and last the entity (`PLAYER_ENTITY` when left out).
 */
export interface PlayerFileIndex {
  get(ownerId: string, playerId: string, name: string, entityId?: string): Promise<FileEntry | null>;
  /** As `get`, with the object its bytes are under, read in the same step. */
  locate(ownerId: string, playerId: string, name: string, entityId?: string): Promise<(FileEntry & { objectId: string }) | null>;
  /**
   * Queues an object for removal at `dueAt` (null: now), or moves the due time of one queued already. An upload
   * reserves its object this way before sending the bytes (a while ahead, so a crash leaves nothing unknown), and
   * queues it for now when it gives up. With `fence` (a reservation, through `noted`), as `put`: in the same atomic step,
   * a deletion that began since the upload's check refuses it (`FencedError`) and nothing is queued, so no deletion that
   * ran whole before it misses it. Stores without the privacy log ignore it.
   */
  queueObject(ownerId: string, playerId: string, object: FileObject, dueAt: string | null, fence?: WriteFence): Promise<void>;
  /**
   * Takes objects waiting to be removed: of one player (`playerId` with `ownerId`) or of anyone; due at `at`, or
   * (left out: an account's deletion) whatever their due time. At most `limit`, oldest first. Each one taken is due
   * now from then on (until `objectsRemoved`), in the same step: an upload's reservation taken this way can no
   * longer be claimed by its `put`, so bytes about to be removed are never pointed at. A reservation an account's
   * deletion takes (no `at`) is a cancellation kept until the reservation's own due time: its upload may still
   * complete the write until then, whatever happens to the instance that sent it. It is not taken again without `at`,
   * `objectsRemoved` does not forget it, and the sweep takes it again (its bytes removed once more) only once `at` has
   * passed that time; only then is it forgotten. A deletion's take carries its `deletion` (`DeletionFence`).
   */
  pendingObjects(options: {
    limit: number;
    at?: string;
    ownerId?: string;
    playerId?: string;
    deletion?: DeletionFence;
  }): Promise<PendingObject[]>;
  /** Forgets queued objects whose bytes are gone from storage, except a cancellation still held (`pendingObjects`). */
  objectsRemoved(ids: string[]): Promise<void>;
  /**
   * The latest time a cancellation of the player's uploads is held until (`pendingObjects`), or null when none is left:
   * a held one is forgotten only once its bytes were removed after that time. While one is, an account's deletion is
   * not done (its upload may still land bytes). A held row keeps that time as its `due_at` too, so a build from before
   * held cancellations, which reads `due_at` alone, never takes it earlier.
   */
  heldUntil(ownerId: string, playerId: string): Promise<string | null>;
  // Also a removal under way and not yet confirmed (a row another sweep took, or one queued for now): answered as the
  // store's now, so a deletion's last check never takes a removal in progress for a finished one (the expiry
  // boundary). An upload's reservation still running is none.
  list(ownerId: string, playerId: string, entityId?: string): Promise<FileEntry[]>;
  /**
   * Records `entry` (replacing one of the same name). With `limits`, a write
   * that would leave the entity over either limit is refused; the check and
   * the write are one atomic step. `maxProjectBytes` caps every file of the
   * owner's project together (`fileProjectOf`), every scope included, and is
   * exact too: the project's total is read and changed in the same atomic
   * step, so concurrent uploads to one project never pass on the same free
   * space. Locks are taken in one order, this file's row and then the
   * project's total, so writers never wait for each other in a cycle.
   */
  put(
    ownerId: string,
    playerId: string,
    entry: FileWrite,
    limits?: { maxFiles: number; maxTotalBytes: number; maxProjectBytes?: number },
    entityId?: string
  ): Promise<FileWriteResult>;
  /**
   * True when an entry was removed. With `ifWriteId`, only while the entry is still the one that write left (atomic).
   * With `fence` and `deletion`, as `PlayerDataStore.delete`.
   */
  delete(
    ownerId: string,
    playerId: string,
    name: string,
    entityId?: string,
    ifWriteId?: string,
    fence?: WriteFence,
    deletion?: DeletionFence
  ): Promise<boolean>;
  /** Changes only the visibility of one file; true when there was one. With `ifWriteId` and `deletion`, as `PlayerDataStore.setVisibility`. */
  setVisibility(
    ownerId: string,
    playerId: string,
    name: string,
    visibility: Visibility,
    entityId?: string,
    ifWriteId?: string,
    deletion?: DeletionFence
  ): Promise<boolean>;
  /**
   * Removes every entry of every entity under the root and returns where each one was, relative to the root
   * (`filePath`): the layout of the object keys (`objectKey` in app.ts), so every blob can be removed after. Under
   * `deletion`: `DeletionFence`.
   */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<string[]>;
  /** The entities under the root that hold a file, ordered; the player's own (`PLAYER_ENTITY`) sorts first. */
  entities(ownerId: string, playerId: string): Promise<string[]>;
}

/**
 * Where a file is under its root: its name for the player's own files, `<entityId>/<name>` for another
 * entity's. A name never holds a `/`, so the two never meet.
 */
export function filePath(entityId: string, name: string): string {
  return entityId === PLAYER_ENTITY ? name : `${entityId}/${name}`;
}

// ---------------------------------------------------------------------------
// Access policies: one JSON document per project and scope (see policy.ts)
// ---------------------------------------------------------------------------

export interface PolicyStore {
  /** The stored policy as JSON text, or null when the owner never set one. */
  get(ownerId: string): Promise<string | null>;
  set(ownerId: string, policy: string): Promise<void>;
  /** True when there was one to remove. */
  delete(ownerId: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Privacy log: that an account deletion or a data export happened
// ---------------------------------------------------------------------------

export type PrivacyAction = "account_deleted" | "data_exported" | "data_viewed";

export interface PrivacyRecord {
  /** Increasing per store; also the cursor for the next page. */
  id: string;
  action: PrivacyAction;
  /**
   * Who asked: the player through their game, the studio's server with the secret key, the studio's
   * support looking at the player's data on the dashboard (`data_viewed` only), or the project's owner
   * deleting the player on the dashboard (`account_deleted` only).
   */
  actor: "player" | "server" | "support" | "dashboard";
  /**
   * A keyed hash of the player id (`privacySubject` in app.ts). It names the
   * player only to someone who already knows the id; the id itself, and
   * anything else about the player, is never in the log.
   */
  subject: string;
  at: string;
  /** For a deletion: how many values and files the access policy kept, by reason. Null otherwise. */
  retained: Record<string, number> | null;
  /**
   * For a deletion: when the account was gone (ISO 8601), recorded right after the identity service deleted it.
   * A request that started before this may still write; one that started after belongs to whoever signs in
   * under the same id next (`writtenAfterDeletion` in app.ts). Null for other records, and for a deletion
   * still running or whose finish could not be recorded. A time, nothing about the player.
   */
  finishedAt: string | null;
  /**
   * For a deletion still running: when the instance running it last said so (`renew`). A deletion with no finish counts
   * as running until `DELETION_SPAN_MS` after the later of `at` and this, so a slow one is never taken for over while
   * it still erases, and one whose instance died is over that long after its last renewal. Null until renewed, and for
   * other records. A time, nothing about the player.
   */
  renewedAt: string | null;
}

export interface PrivacyLog {
  /** Appends a record; `finishedAt` and `renewedAt` start null (`finish`, `renew`). */
  append(ownerId: string, record: Omit<PrivacyRecord, "id" | "finishedAt" | "renewedAt">): Promise<PrivacyRecord>;
  /**
   * Sets `finishedAt` of the owner's `account_deleted` record `id`, and its `retained` when given (a deletion is
   * recorded before it erases anything, so what it kept is known only when it finishes). Another owner's, or another
   * action's, is untouched.
   */
  finish(ownerId: string, id: string, at: string, retained?: Record<string, number>): Promise<void>;
  /**
   * Records an account deletion (an `account_deleted` record, as `append`) unless another deletion of the subject is
   * running: the subject's newest `account_deleted` record has no finish and was last heard of (its `at` or `renewedAt`)
   * at or after `runningSince`. Checked and written in one atomic step (in PostgreSQL under the exclusive side of the
   * player's fence), so of two deletions at once exactly one is recorded; the other gets null and publishes nothing,
   * and so never becomes the id's generation while the first erases.
   */
  beginDeletion(
    ownerId: string,
    record: Omit<PrivacyRecord, "id" | "finishedAt" | "renewedAt" | "action">,
    runningSince: string
  ): Promise<PrivacyRecord | null>;
  /**
   * Sets `renewedAt` of the owner's `account_deleted` record `id` to `at` while the deletion still holds the subject: it
   * has no finish, it is the subject's newest deletion, and it was last heard of at or after `runningSince` (the same
   * bound `beginDeletion` takes). True when it did. False, and untouched, for a finished one, one that lapsed (every
   * instance may already have taken it for over, and the id's next account may write: it never gets the subject back),
   * one a newer deletion replaced, another owner's or another action's.
   */
  renew(ownerId: string, id: string, at: string, runningSince: string): Promise<boolean>;
  /**
   * Records `at` as the finish of the owner's `account_deleted` record `id` only while it lapsed: no finish and last
   * heard of (its `at` or `renewedAt`) before `runningSince`, the bound `beginDeletion` and `renew` take. Checked and
   * written in one atomic step under the lock `renew` takes (in PostgreSQL the exclusive side of the player's fence), so
   * a renewal that commits first keeps its deletion running, and one after finds it closed. What a write of the id calls
   * before it writes, once it read the deletion as lapsed (`noted` in app.ts). True when the record has a finish
   * afterwards (this one or an earlier one, which is kept). False, and untouched, when it was heard of since (it runs:
   * the write waits) or is no `account_deleted` record of this owner.
   */
  closeLapsed(ownerId: string, id: string, at: string, runningSince: string): Promise<boolean>;
  /** Newest first, `limit` at most, only ids below `before` when given, only `subject` and `action` when given. */
  list(ownerId: string, options: { subject?: string; action?: PrivacyAction; limit: number; before?: string }): Promise<PrivacyRecord[]>;
  /** Removes the subject's export and view records (their account is being deleted). Deletion records stay. */
  forgetExports(ownerId: string, subject: string): Promise<number>;
  /**
   * Removes every record older than `before` (ISO 8601), of every owner: records are kept for a fixed time
   * (`PRIVACY_RECORD_RETENTION_MS` in app.ts), then they go, except each owner's and subject's newest
   * `account_deleted` record: its id is the generation of the id's live rows (`WriteFence`), so it stays as long
   * as the id can come back. It holds nothing but a keyed hash and times. Maintenance, run on a timer by `main.ts`: it reads
   * nothing and hands nothing back but a count, so it is the one method here without an owner. It deletes in
   * batches of `PRIVACY_PRUNE_BATCH`, each its own statement, until none is left, so a large backlog never becomes
   * one statement that holds its locks (and the fence's deletions behind them) for the whole sweep.
   */
  prune(before: string): Promise<number>;
}

/** The most records one statement of `PrivacyLog.prune` deletes. */
export const PRIVACY_PRUNE_BATCH = 500;

// ---------------------------------------------------------------------------
// Server tickets: a player proving who they are to the game's server
// ---------------------------------------------------------------------------

/**
 * One-time tickets a player's client asks for and hands to the game's server, which redeems it here with the
 * project's secret key: how a server learns which player connected without ever holding the player's session.
 * Only a hash of each ticket is stored.
 */
export interface TicketStore {
  /**
   * Stores a ticket (`hash`) for one player until `expiresAt`, after removing that player's expired ones.
   * Refuses (false) when the player already has `max` live tickets, atomically: two issues at once never
   * both pass the count.
   */
  issue(ownerId: string, playerId: string, hash: string, options: { expiresAt: string; now: string; max: number } & WriteFence): Promise<boolean>;
  /**
   * Takes the ticket: true exactly once, when `hash` is a live ticket of this owner and player. Unknown,
   * expired, already taken, another player's or another owner's: false, and indistinguishable.
   */
  redeem(ownerId: string, playerId: string, hash: string, now: string): Promise<boolean>;
  /** Removes every ticket of the player (their account is being deleted, under `deletion`: `DeletionFence`). */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
}

// ---------------------------------------------------------------------------
// Function logs: what a hosted function wrote with ctx.Log, per call
// ---------------------------------------------------------------------------

/** The subject of a hosted call's log that was for no player (a server's call for nobody, a schedule): no player id is. */
export const SERVER_CALLS_SUBJECT = ":server";

/** One hosted call's log. */
export interface FunctionLogEntry {
  /** The call's id (`call_...`): one entry per call. */
  callId: string;
  function: string;
  /** When the call was made, as `toISOString` writes it. */
  at: string;
  /**
   * How the call ended: `ok` (a result), `error` (the studio's refusal), `failed` (it crashed or answered nothing we
   * read) or `timeout`. A call that ended without an answer has no lines: only that it happened is recorded.
   */
  outcome: "ok" | "error" | "failed" | "timeout";
  /** The lines the function logged, cut at the backend's bound. Partly written by players: shown as text only. */
  lines: string[];
}

/**
 * The logs hosted functions write, kept by the backend and never by the hosting platform: a log of a call for a player is
 * that player's data, written fenced (`WriteFence`) like any write for them, gone with their account (`deleteAll`), in
 * their export (`list`), and removed by the write id of a late request (`deleteWrittenBy`). A call for no player is
 * logged under `SERVER_CALLS_SUBJECT`. Every row is kept a fixed time (`prune`), because one player's call can log
 * another player's id and no per-player deletion finds that.
 */
export interface FunctionLogStore {
  /**
   * Adds one call's log, then keeps only the subject's newest `max` entries and the owner's newest `maxPerOwner` across
   * all its subjects (`MAX_LOGS_PER_OWNER` when not given), the oldest dropped, in the same atomic step: appends at once
   * never leave more.
   */
  append(ownerId: string, playerId: string, entry: FunctionLogEntry, options: { max: number; maxPerOwner?: number } & WriteFence): Promise<void>;
  /** The subject's entries, newest first, at most `limit`. */
  list(ownerId: string, playerId: string, limit: number): Promise<FunctionLogEntry[]>;
  /**
   * The owner's newest entries across its subjects, newest first, at most `limit`, each with its subject. A read across
   * the players of one owner, like the ranking reads: for the studio's log view (`GET /api/hosting/logs`) only.
   */
  recent(ownerId: string, limit: number): Promise<(FunctionLogEntry & { playerId: string })[]>;
  /** Removes every entry of the player (their account is being deleted, under `deletion`: `DeletionFence`). */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
  /** Removes the entries one request wrote (`WriteFence.writeId`): a late write of a deleted account. */
  deleteWrittenBy(ownerId: string, playerId: string, writeId: string): Promise<void>;
  /** Removes entries made before `before`, every owner's, in batches; resolves to how many went. */
  prune(before: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// Player bans: a game server keeping a player id out of its project and scope
// ---------------------------------------------------------------------------

/**
 * Bans a studio's game server set on player ids (README, "Player bans"). One per owner and subject, until
 * `expiresAt` (an ISO 8601 time as `toISOString` writes it) or for good (`null`); a ban that ran out is no ban.
 *
 * The documented exception to "every row is addressed by owner id and player id": a ban is addressed by the owner
 * id and `subject`, a keyed hash of (owner id, player id) that `app.ts` derives (`banSubject`), never the id
 * itself. A ban outlives the account it was set on: it binds whoever signs in
 * under that id next, and a row that outlives an account must not name it. Nothing else is stored: no reason, no
 * who, no when. Rows of bans that ran out may be removed at any time; every method here ignores them, and `get`
 * and `lift` remove the one they meet.
 *
 * Not fenced (`WriteFence`) and not removed by `deletePlayer`, on purpose: a ban is about the id, not about one
 * account of it, so a ban set while a deletion runs binds the next account exactly as one set before it.
 */
export interface BanStore {
  /**
   * Bans the subject until `expiresAt` (null: for good), replacing any ban it had. Also removes rows of the owner's bans
   * that ran out by `now` (a bounded number per call): the cleanup lives on the write paths, never on a read.
   */
  set(ownerId: string, subject: string, expiresAt: string | null, now: string): Promise<void>;
  /**
   * `set`, except that it never shortens a ban: one in force that ends later (or never) stays, decided in the same
   * atomic step. For a legacy import, whose ban must not undo one the game set.
   */
  extend(ownerId: string, subject: string, expiresAt: string | null, now: string): Promise<void>;
  /** The subject's ban in force at `now`, or null: none, or one that ran out. Read only: it never writes. */
  get(ownerId: string, subject: string, now: string): Promise<{ expiresAt: string | null } | null>;
  /**
   * Removes the subject's ban: true when one was in force at `now`, false for none or one that ran out. Sweeps the
   * owner's bans that ran out like `set`.
   */
  lift(ownerId: string, subject: string, now: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Friends: a relationship between two players of one owner
// ---------------------------------------------------------------------------

/**
 * Where a player stands with another, from the player's own side: they asked the other (`outgoing`), the other
 * asked them (`incoming`), both agreed (`friends`), the player follows the other one-way (`following`: nothing
 * is written on the other's side), or the player blocked the other (`blocked`).
 */
export type FriendState = "outgoing" | "incoming" | "friends" | "following" | "blocked";

/** Someone who follows a player: found from the follower's own row, never stored on the followed player's side. */
export interface Follower {
  playerId: string;
  since: string;
}

/** One row of a player's list: the other player, and where the player stands with them. */
export interface FriendEntry {
  playerId: string;
  state: FriendState;
  /** When the row reached this state. */
  since: string;
  /**
   * Only on a waiting request (`outgoing` or `incoming`) that took the place of the player's own follow of the
   * other: when that follow began. It counts toward the follow limit, and comes back as the follow when the
   * request is taken back or declined (accepted, the two are friends instead).
   */
  followingSince?: string;
}

/** The most rows of each kind one player may hold. Checked in the store, in the same step as the change. */
export interface FriendLimits {
  /** `friends` plus `outgoing`: everyone the player has or wants as a friend. */
  maxFriends: number;
  /** `incoming`: requests waiting for the player's answer. */
  maxIncoming: number;
  /** `following`: one-way follows. */
  maxFollowing: number;
  maxBlocked: number;
}

/**
 * A change that writes: `request` asks the other (or, when the other already asked, makes both friends),
 * `accept` answers the other's request, `follow` follows the other one-way (only the player's own row),
 * `block` drops every row between the two and leaves the player's block. Removing (unfriend, cancel, decline,
 * unfollow, remove a follower) and unblocking only delete: `remove` and `unblock`.
 */
export type FriendWrite = "request" | "accept" | "follow" | "block";

/** What `FriendStore.remove` takes away. */
export type FriendRemoval = "remove" | "unfollow" | "follower" | "unblock";

export type FriendWriteResult =
  | { ok: true; entry: FriendEntry }
  /**
   * `not_found`: nothing to accept. `blocked`: the player blocked the other (their own block, never the other's).
   * The limits are the player's own (`friend_limit`, `following_limit`, `blocked_limit`; kept blocks count toward
   * the last). Nothing about the other's side ever refuses a change: that would tell the player something of it.
   * `request_waiting`: a follow while the other has asked the player to be friends; the player answers that first.
   */
  | {
      ok: false;
      reason: "not_found" | "blocked" | "friend_limit" | "following_limit" | "blocked_limit" | "request_waiting";
    };

/**
 * The fences of a friend change (`WriteFence`): the player's own, spread in, and `other`, the other player's.
 * `otherGone`: the other's account is being deleted. Their side is then neither read nor written (a removal still
 * removes it), and their fence is not checked: the change is about the id alone, as for an id nobody holds.
 */
export type FriendFences = WriteFence & { other: WriteFence; otherGone?: boolean };

/**
 * Each player's rows about other players of the same owner. A relationship is two rows, one per side, so each
 * player lists their own side alone; a row is written for the other player only by `request` and `accept`.
 * A request reaches the other (their `incoming` row) only when they did not block the player and have room for
 * it; otherwise it waits on the player's side alone, and asking again delivers it once it can. The answer is the
 * same either way, so neither a block nor anything else of the other's side is revealed, to the player or to
 * anyone else.
 *
 * Every change is fenced twice (`FriendFences`), checked in the same atomic step, so neither account's deletion
 * is ever written past. Each written row carries the request's write id, so `deleteWrittenBy` removes exactly
 * what a late request wrote.
 *
 * Trades (`InventoryStore.offerTrade`) live in the same database (in memory: the same step). A player who blocks
 * the other, or ends a friendship with them (`remove` while the two were friends), cancels in the same step every
 * open or waiting, not expired, trade offer they sent the other (of their own generation): to the other it reads
 * exactly as the player's own cancel at `at`, so neither a block nor an unfriend is told apart from a cancel (or,
 * with `friends`, from each other). A kept block brought back does the same for the blocker's offers.
 */
export interface FriendStore {
  /** The player's side, ordered by the other player's id. */
  list(ownerId: string, playerId: string): Promise<FriendEntry[]>;
  /**
   * Who follows the player, ordered by their id, `limit` at most, only ids after `after` when given. A follower
   * the player blocked is left out (their follow is a row of their own, which the block cannot see).
   */
  followers(ownerId: string, playerId: string, options: { limit: number; after?: string }): Promise<Follower[]>;
  /**
   * `subjects`: the player's privacy subject (`privacySubject` in app.ts). In the same atomic step, before
   * deciding, the other's kept block of that subject (`deleteAll`) becomes a block row again on the other's side,
   * and ends everything else between the two as a block does: a player who deleted their account and came back
   * under the same id is still blocked, and the blocker sees and can lift it. Only the player under the id brings
   * it back, never the blocker: whether an id was the account they blocked is not the blocker's to learn. A block
   * brought back carries no write id: a late request never removes it.
   */
  write(
    ownerId: string,
    playerId: string,
    otherId: string,
    change: FriendWrite,
    options: { at: string; limits: FriendLimits; subjects?: { player: string } } & FriendFences
  ): Promise<FriendWriteResult>;
  /**
   * What goes, on whose side; true when something was removed. Fenced like `write` (a late unblock must not lift
   * the block of the account that came back under the id); without fences, unchecked.
   * - `remove`: a friendship or a request either way, both sides (unfriend, cancel, decline). Never a follow or a
   *   block. A waiting request that took the place of a follow (`followingSince`) becomes that follow again.
   * - `unfollow`: the player's own follow of the other (also one kept under a waiting request).
   * - `follower`: the other's follow of the player (removing a follower; they may follow again unless blocked).
   * - `unblock`: the player's block of the other, and with `otherSubject`, a kept block of that subject too.
   * `at`: when, for the offers a `remove` of a friendship cancels (now when left out).
   */
  remove(
    ownerId: string,
    playerId: string,
    otherId: string,
    what: FriendRemoval,
    options?: { otherSubject?: string; at?: string } & Partial<FriendFences>
  ): Promise<boolean>;
  /**
   * The player's account is being deleted. Removes every row the player holds, their kept blocks, their friend
   * code, and every row others hold about them, so nothing names a deleted account. One thing stays, for the others' safety: each
   * other player's block of them becomes a kept block of that player, holding only `subject` (the deleted
   * player's privacy subject) and when the block began, never the id. A blocker keeps at most `maxKept`, the
   * oldest dropped first.
   */
  deleteAll(ownerId: string, playerId: string, options: { subject: string; maxKept: number; deletion?: DeletionFence }): Promise<void>;
  /** How many kept blocks the player holds (blocks of accounts deleted since): theirs, so in their export. */
  keptBlocks(ownerId: string, playerId: string): Promise<number>;
  /**
   * Removes the rows the write `writeId` left, while still that write's: `both`, on either side of the player (the
   * player's own and others' rows about them); `own`, only the player's own rows. The player's friend code too,
   * either way, when that write set it.
   */
  deleteWrittenBy(ownerId: string, playerId: string, writeId: string, sides: "both" | "own"): Promise<void>;
  /** The player's friend code (`FRIEND_CODE_RE` in app.ts, stored without its dash), or null while they have none. */
  code(ownerId: string, playerId: string): Promise<string | null>;
  /**
   * Gives the player `code` in place of the one they had (a reset), fenced like `write`; the row carries the write id.
   * False, with nothing changed, when another player of the owner holds that code: the caller draws another.
   */
  setCode(ownerId: string, playerId: string, code: string, options: { at: string } & WriteFence): Promise<boolean>;
  /**
   * Gives the player `code` only while they have none, in one atomic step, fenced like `setCode`; the row carries the
   * write id. Answers the code the player holds after: `code`, or the one they already had (nothing changed). Two first
   * claims at once leave one code, and both answer it. Null, with nothing changed, when the player has none and another
   * player of the owner holds `code`: the caller draws another.
   */
  claimCode(ownerId: string, playerId: string, code: string, options: { at: string } & WriteFence): Promise<string | null>;
  /**
   * The player whose code is exactly `code`, or null. A read across the players of one owner (like
   * `EntityStore.find`): only the exact code, never a prefix or a list, so it finds nobody the code was not given to.
   */
  findCode(ownerId: string, code: string): Promise<string | null>;
}

// ---------------------------------------------------------------------------
// Player statistics and leaderboards (see stats.ts)
// ---------------------------------------------------------------------------

/** One stat of one player in one period (`all`, `2026-11-17`, `2026-W47`, `2026-11`). */
export interface StatValue {
  name: string;
  period: string;
  /** An integer within ±(2^53 - 1). */
  value: number;
  /** When the value last changed: what breaks a tie on a leaderboard (earlier first). */
  updatedAt: string;
}


/** One part of a `StatsStore.apply`. */
export interface StatWrite {
  name: string;
  /** The period written to. */
  period: string;
  /** The periods of this stat to keep for the player (the current and the previous); the player's others are removed. */
  keep: string[];
  aggregation: "set" | "max" | "min" | "sum";
  value: number;
  /** The stat's bounds, from the definitions the write was decided under; none: the range of a value (`applyWrite`). */
  min?: number;
  max?: number;
  /** The most the write may move the stored value (`applyWrite`); none: no limit. */
  maxChange?: number;
}

export type StatApplyResult =
  | { ok: true; values: StatValue[] }
  /** `index` is the write whose sum would leave ±(2^53 - 1). */
  | { ok: false; reason: "out_of_range"; index: number }
  /** `index` is the write its stat's `min` or `max` refuses (`applyWrite` in stats.ts). */
  | { ok: false; reason: "out_of_bounds"; index: number }
  /** `index` is the write that would move its stat further than its `maxChange` (`applyWrite` in stats.ts). */
  | { ok: false; reason: "change_too_large"; index: number }
  /** The stored definitions are no longer the ones the caller decided under: read them again. */
  | { ok: false; reason: "definitions_changed" };

/** The most player ids one `valuesOf` or `getDisplayNames` reads: a player, all their friends and follows, with room. */
export const MAX_RANKED_PLAYERS = 1000;

/** A leaderboard row: the player's id, value and leaderboard name, nothing else of theirs. */
export interface RankedStat {
  playerId: string;
  value: number;
  updatedAt: string;
  /** The name the player last had when they used stats or leaderboards; null when never known. */
  displayName: string | null;
}

/** A row of a leaderboard that ranks entities: the entity, what the registry says it is, and its player. */
export interface RankedEntity {
  entityId: string;
  type: string;
  name: string;
  playerId: string;
  value: number;
  updatedAt: string;
  /** The leaderboard name of the entity's player; null when never known. */
  displayName: string | null;
}

/**
 * Per-player stats, the project's stat definitions (one JSON document per
 * owner, like the access policy), and the name a player is shown under on
 * leaderboards. Every per-player method takes the owner and the player.
 *
 * The one exception is ranking (`top`, `position`): a leaderboard is by its
 * nature across the players of one owner. Those reads are scoped to one owner,
 * one stat and one period, are read-only, and hand back only a player's id,
 * value, time and leaderboard name.
 */
export interface StatsStore {
  /** The stored definitions as JSON text, or null when the owner never set any. */
  getDefinitions(ownerId: string): Promise<string | null>;
  /**
   * Replaces the definitions (null removes them), and in the same step removes
   * every value of every player of the owner whose stat is not in `keep`: a
   * stat that was removed (or whose periods changed meaning) keeps nothing.
   * Serialized with `apply`, so no write decided under the old definitions
   * lands after.
   *
   * With `expected`, only if the stored definitions are still exactly that
   * text (null: none stored), checked in the same step: `keep` was decided
   * against them, and against anything else it could keep values whose
   * periods no longer fit. False when they were not, and nothing changed.
   */
  setDefinitions(ownerId: string, definitions: string | null, keep: string[], expected?: string | null): Promise<boolean>;
  /** Every value held for the entity (the player's own when left out), every period, ordered by name then period. */
  list(ownerId: string, playerId: string, entityId?: string): Promise<StatValue[]>;
  /** The entities under the root that hold a value, ordered; the player's own (`PLAYER_ENTITY`) sorts first. */
  entities(ownerId: string, playerId: string): Promise<string[]>;
  /**
   * Applies the writes (distinct names; the caller checks) as one change: each
   * with its aggregation against what is stored, all or none, serialized with
   * every other write of the same player. `definitions` is the JSON text the
   * caller read; when the stored definitions differ, nothing is written.
   * Values written are stamped `at` unless they did not change.
   *
   * `newDefinitions`: a write that creates stats. The stored definitions are
   * replaced by this text in the same step as the writes, and only when they
   * are still `definitions` (a compare-and-swap, serialized with
   * `setDefinitions`): of two writes deciding under the same definitions, one
   * replaces them and the other is told `definitions_changed`. It only adds
   * stats, so no value is removed. A refused write replaces nothing.
   *
   * `history`: the configuration history's records of the stats created, appended to the owner's history
   * (keeping its newest `keep`, as `ConfigLog.append`) in the same step. When they cannot be written, it
   * throws and nothing of the step is done: definitions, values and records happen together or not at all,
   * so sending the request again never applies a write twice. The store writes into the history the app
   * reads (the same database, or in memory the same log).
   *
   * `entityId`: the entity of the player the values belong to (the player's own when left out). Writes of
   * every entity of a root are serialized together.
   */
  apply(
    ownerId: string,
    playerId: string,
    writes: StatWrite[],
    options: {
      at: string;
      definitions: string | null;
      newDefinitions?: string;
      history?: { records: Omit<ConfigRecord, "id">[]; keep: number };
    } & WriteFence,
    entityId?: string
  ): Promise<StatApplyResult>;
  /**
   * One owner's values of one stat in one period, best first: by value
   * (`order`), then earlier `updatedAt`, then player id. Players' own values
   * only (`PLAYER_ENTITY`): another entity's are never ranked among players.
   */
  top(ownerId: string, name: string, period: string, options: { order: "desc" | "asc"; limit: number; offset: number }): Promise<RankedStat[]>;
  /**
   * One owner's values of one stat in one period held by registered entities of one type (`EntityStore`, in
   * the same database), best first: by value, then earlier `updatedAt`, then entity id. Never a player's own
   * value, never an entity of another type, never one that is not registered. Scoped and read-only like `top`.
   */
  topEntities(
    ownerId: string,
    name: string,
    period: string,
    type: string,
    options: { order: "desc" | "asc"; limit: number; offset: number }
  ): Promise<RankedEntity[]>;
  /**
   * Where the player ranks (1 is first) in the same order as `top`, or null when they have no value of their own.
   * It counts at most `within` players ahead, so the work is bounded however long the board: `rank` is null when
   * that many or more are ahead.
   */
  position(
    ownerId: string,
    playerId: string,
    name: string,
    period: string,
    order: "desc" | "asc",
    within: number
  ): Promise<{ rank: number | null; value: number } | null>;
  /**
   * The values of one stat in one period of exactly these players (their own, `PLAYER_ENTITY`), in no order; a
   * player with none is left out. For a board among a player's friends: like `top`, scoped to one owner, read
   * only, and nothing but id, value, time and name. At most `MAX_RANKED_PLAYERS` ids.
   */
  valuesOf(ownerId: string, name: string, period: string, playerIds: string[]): Promise<RankedStat[]>;
  getDisplayName(ownerId: string, playerId: string): Promise<string | null>;
  /**
   * The names of these players (`setDisplayName`), as id → name; a player with none is left out. At most
   * `MAX_RANKED_PLAYERS` ids. What every player of the project already sees on a leaderboard, nothing more.
   */
  getDisplayNames(ownerId: string, playerIds: string[]): Promise<Record<string, string>>;
  /** Whether exactly this name, stored by this session (`setDisplayName`), is what is stored: then storing it again changes nothing. */
  hasDisplayName(ownerId: string, playerId: string, displayName: string, sessionTag: string): Promise<boolean>;
  /**
   * Stores the name the player is shown under on leaderboards, with `sessionTag` (a keyed hash of the session
   * that sent it, never the session itself): true when that changed what was stored. The same name from another
   * session is a change, so a name can be told from the same name stored by another account under the same id.
   */
  setDisplayName(ownerId: string, playerId: string, displayName: string, sessionTag: string, fence?: WriteFence): Promise<boolean>;
  /**
   * Removes every value of every entity under the root, and the player's leaderboard name (their account is being
   * deleted, under `deletion`: `DeletionFence`).
   */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
  /** Removes every value of one entity of the root (the entity was deleted). Never the player's own: `PLAYER_ENTITY` removes nothing. */
  deleteEntity(ownerId: string, playerId: string, entityId: string): Promise<void>;
  /** Removes the entity's values (the player's own when left out) that the write `writeId` left and nothing has written since. */
  deleteWrittenBy(ownerId: string, playerId: string, writeId: string, entityId?: string): Promise<void>;
  /** Removes the player's leaderboard name (with `only`: only while it is still that name from that session, atomically); their values stay. */
  deleteDisplayName(ownerId: string, playerId: string, only?: { displayName: string; sessionTag: string }): Promise<void>;
}

// ---------------------------------------------------------------------------
// Items and inventory (see items.ts)
// ---------------------------------------------------------------------------

/** One stack a holder (a player, or one of a player's entities) holds: an item of the catalog and how many. */
export interface InventoryStack {
  item: string;
  /** 1 to 2^53 - 1 as stored (a timed item: 1); a change's answer names a stack it emptied with 0. */
  count: number;
  /** When the count last changed. */
  updatedAt: string;
  /**
   * Only on a stack holding units received in a trade under a hold (`TradingSettings.hold`): how many of `count` are
   * held, and until when. Until then the player neither trades them on nor consumes or spends them; a server may.
   * Stored as it was written (the store has no clock): a hold whose time has passed holds nothing.
   */
  held?: number;
  heldUntil?: string;
  /**
   * A timed item's (a season's pass included): when it runs out. A row whose time has passed is not held: `list`
   * still returns it (the store has no clock), the app leaves it out, and the holder's first change once it has been
   * run out for `SEASON_CLAIM_DAYS` removes it. Null for any other item.
   */
  expiresAt: string | null;
  /**
   * An instanced item's units, ordered by `createdAt` then id (by bytes): the stack's count is how many there are.
   * Absent for any other item. An instance lives and goes with its stack: whatever removes the stack row removes
   * every instance of it.
   */
  instances?: InventoryInstance[];
}

/** One unit of an instanced item a holder holds: its own id and data. */
export interface InventoryInstance {
  /** `ins_` and 16 random bytes, base64url (22 characters). Looked up only under its own holder. */
  id: string;
  /** The studio's JSON object, as text; never interpreted. Written by a game's server, or the catalog's `data`. */
  data: string;
  /** 1 when created; each update adds 1. */
  version: number;
  /** Never tradable, whatever its item says. Set and cleared by a game's server only. */
  bound: boolean;
  createdAt: string;
  /** Only on an instance received in a trade under a hold: until then the player neither trades it on nor consumes it. */
  heldUntil?: string;
}

/** The UTC period a purchase limit counts in, as a stat's `reset` (`periodOf` in stats.ts): "ever" is "never". */
export type PurchasePeriod = "ever" | "daily" | "weekly" | "monthly";

/** What one operation grants per one of it: a bundle's contents, or what consuming an item grants. */
export interface InventoryGrant {
  item: string;
  /** Per one of the operation's amount: 1 to 2^53 - 1. */
  amount: number;
  /** The granted item's `maxStack`. */
  maxStack: number;
  /** The granted item's `duration` when it is timed. */
  duration?: number;
  /** The granted item is instanced: each one is a new instance starting with `data` (a JSON object, as text). */
  instanced?: { data: string };
  /**
   * The granted item is a season's pass: held once, until exactly this time (the season's `endsAt`), however it is
   * granted. Granting one held until then already, or more than one, is `stack_limit` with a `maxStack` of 1.
   */
  until?: string;
}

/**
 * One part of an `InventoryStore.apply`, as the app decided it under the catalog it read: what the operation does,
 * and the rules of the item it is about. `applyInventory` (items.ts) is what the stores make of it.
 */
export interface InventoryOperation {
  /**
   * `grant` adds, `consume` takes away, `purchase` adds and pays `price` x `amount` from the same holder, `revoke`
   * ends a timed item now (and removes its row when it ran out already: a season's pass refunded after the end no
   * longer counts as held for the claim days, `passHeld`). A grant or purchase with `contents` adds those instead of the item. `claim` adds a
   * season's rewards (made only by the store, from a `SeasonClaim`; its history entries' `ref` is `ref`).
   */
  op: "grant" | "consume" | "purchase" | "revoke" | "claim" | "reclaim";
  item: string;
  /** 1 to 2^53 - 1 (a revoke: 1). */
  amount: number;
  /** The item's `maxStack`. */
  maxStack: number;
  /** A purchase's price for one: currencies of the same level, each with an amount. */
  price?: { currency: string; amount: number }[];
  /** The item's `duration`: it is timed. */
  duration?: number;
  /** The item is a bundle: what one grants instead of itself. */
  contents?: InventoryGrant[];
  /** What consuming one grants. */
  consumeGrants?: InventoryGrant[];
  /** A purchase of an item with a limit: at most `count` per holder in `period` (the key of the current one). */
  purchaseLimit?: { count: number; per: PurchasePeriod; period: string };
  /** A grant or purchase of an instanced item: each one added is a new instance starting with `data` (JSON object text). */
  instanced?: { data: string };
  /** A consume of an instanced item: exactly these instances of it, of this holder (`amount` is how many). */
  instances?: string[];
  /** The item is a season's pass: held once, until exactly this time (`InventoryGrant.until`). */
  until?: string;
  /**
   * A claim's: the season's name; a grant's or a reclaim's made for a payment order: the order's id; a consume that
   * pays for a rename: `rename:<entityId>`. Recorded as each history entry's `ref`.
   */
  ref?: string;
}

// `reclaim` is made only by the store, from a refunded order (`InventoryStore.apply`, `refundOrder`): it takes back
// up to `amount` of what the holder holds, never below 0; what it could not take is the order's `owed`.

/**
 * A change of one instance the holder holds, found by id under the holder only: `data` replaces its data (JSON
 * object text), `bound` sets whether it may never be traded. The version goes up by one; with `ifVersion`, only if
 * it is that version now. It is a change of the instance's stack: its row is stamped with the write (`WriteFence`).
 */
export interface InstanceUpdate {
  op: "update";
  instance: string;
  data?: string;
  bound?: boolean;
  ifVersion?: number;
}

/** One part of an `InventoryStore.apply`: an operation on an item, or a change of one instance. */
export type InventoryChange = InventoryOperation | InstanceUpdate;

export type InventoryApplyResult =
  /**
   * Every stack the change touched (prices paid included), in the order first touched; one it emptied has count 0.
   * A claim's (`SeasonClaim`): also the tiers and tracks it claimed, by tier then free before premium. A change made
   * with an order (`order`, `completeOrder`, `refundOrder`): the order as written.
   */
  | { ok: true; stacks: InventoryStack[]; claimed?: SeasonTierClaim[]; order?: PaymentOrder }
  /**
   * The store's transaction granted already, in an order of the owner (the same provider and transaction id). `order`:
   * that order when it is this player's (of this generation), so a redeem sent twice answers it; null when it is
   * anyone else's, which is never shown. Also (with `order` null) when it is used in another scope of the same project
   * or marked (`TransactionMarker`): one transaction grants once per project and provider (`transactionLedgerOf`).
   */
  | { ok: false; reason: "transaction_used"; order: PaymentOrder | null }
  /** The player bought `product` `limit` times already (its paid, granted and refunded orders of this generation). */
  | { ok: false; reason: "product_limit"; product: string; limit: number }
  /** No order of this id is this player's (of this generation): the same answer whoever else's it is. */
  | { ok: false; reason: "order_not_found" }
  /** The order is not in the state the change needs (pending to complete, granted to refund): as it stands. */
  | { ok: false; reason: "order_closed"; order: PaymentOrder }
  /** `item` would end below 0 (the item, or the currency a purchase pays with); `index` took from it last. */
  | { ok: false; reason: "insufficient_items"; index: number; item: string }
  /** `item` would end above its `maxStack` and above what it held; `index` added to it last. */
  | { ok: false; reason: "stack_limit"; index: number; item: string; maxStack: number }
  /** A price times an amount, or a total, would pass 2^53 - 1 at operation `index`. */
  | { ok: false; reason: "out_of_range"; index: number; item: string }
  /** A timed item would run out more than `max` seconds from now, at operation `index`. */
  | { ok: false; reason: "duration_limit"; index: number; item: string; max: number }
  /** Operation `index` would take the holder past `limit` purchases of `item` in the current `per` period. */
  | { ok: false; reason: "purchase_limit"; index: number; item: string; limit: number; per: PurchasePeriod }
  /**
   * Operation `index` names an instance this holder does not hold (of that item, for a consume; of this generation):
   * the same answer whoever else holds it, or whether anyone does.
   */
  | { ok: false; reason: "not_found"; index: number; instance: string }
  /** Update `index` asked for another version of `instance` than the stored `version`. */
  | { ok: false; reason: "version_conflict"; index: number; instance: string; version: number }
  /** The holder would end with more than `limit` instances, more than it held; `index` created some last. */
  | { ok: false; reason: "instance_limit"; index: number; limit: number }
  /**
   * A player's change (`actor` "player") would take units of `item` received in a trade that are still held (or the
   * held `instance`); `index` took from it last. A server's change takes them.
   */
  | { ok: false; reason: "item_held"; index: number; item: string; instance?: string }
  /** A claim named `tier`, and everything it has to claim is claimed already (`SeasonClaim.named`). */
  | { ok: false; reason: "tier_claimed"; tier: number }
  /** A claim named `tier`, and all it has left to claim is its premium rewards, while the pass is not held. */
  | { ok: false; reason: "pass_required"; tier: number }
  /** A claim would create more than `limit` instances in one request: fewer tiers at a time. */
  | { ok: false; reason: "claim_too_large"; limit: number }
  /** The stored catalog is no longer the one the caller decided under: read it again. */
  | { ok: false; reason: "definitions_changed" };

/** Who changed an inventory: the player's client, the game's server, or an admin's catalog change. */
export type InventoryActor = "player" | "server" | "admin";

/**
 * What one history entry records: `grant`, `consume`, `purchase` and `revoke` are operations; `pay` is a price paid
 * (`ref`: what it bought), `bundle` an item of a bundle's contents (`ref`: the bundle), `use` an item consuming
 * granted (`ref`: what was consumed), `removed` a stack (or one instance) a catalog change deleted, `update` an
 * instance's data or `bound` changed, `claim` a season's reward (`ref`: the season), `trade_out` and `trade_in` what a
 * trade took and gave (`ref`: the trade's id, never the other player's).
 */
export type InventoryHistoryOp =
  | "grant"
  | "consume"
  | "purchase"
  | "pay"
  | "bundle"
  | "use"
  | "revoke"
  | "removed"
  | "update"
  | "claim"
  | "trade_out"
  | "trade_in"
  /** What a refunded payment order took back (`ref`: the order's id). */
  | "reclaim";

/** One entry of a holder's inventory history: one item moved by one change. */
export interface InventoryHistoryEntry {
  /**
   * Increasing per store (across every holder of every owner), and what `history`'s `before` takes. Never answered as
   * it is: it would show how many writes the service made; the routes seal it into an opaque per-holder cursor.
   */
  id: string;
  at: string;
  actor: InventoryActor;
  op: InventoryHistoryOp;
  item: string;
  /** What it added (positive) or took (negative); for a timed item, in seconds. One instance: 1, -1, or 0 (an update). */
  delta: number;
  /** The instance it created, took, updated or removed: one entry per instance. Null for any other entry. */
  instance: string | null;
  /** What the holder had of the item after the change (a timed item: 1 while it is active). */
  count: number;
  /** A timed item's: when it runs out after the change; null for any other item, or one no longer active. */
  expiresAt: string | null;
  /** The item a price paid for, a bundle's name, or the item consumed; null otherwise. Never another player's id. */
  ref: string | null;
}

/** How many of an item one holder bought in a period, for a purchase limit. */
export interface InventoryPurchaseCount {
  item: string;
  /** The key of the period it counts in (`purchasePeriodOf` in items.ts); only the latest is kept. */
  period: string;
  count: number;
  updatedAt: string;
}

/** The most instances (units of instanced items, all items together) one holder may have, counted in the write step. */
export const MAX_INSTANCES_PER_HOLDER = 500;

/** The newest history entries a holder keeps, and for how long: older ones are pruned in the write step. */
export const MAX_INVENTORY_HISTORY = 1000;
export const INVENTORY_HISTORY_DAYS = 365;

/**
 * How long after a season's `endsAt` its rewards may still be claimed. Also how long a timed row that ran out stays
 * stored (unseen: it reads as absent): a pass runs out at `endsAt`, and its row is what proves it was held for the
 * premium rewards claimed after.
 */
export const SEASON_CLAIM_DAYS = 7;

/** A season's two reward tracks: `free` for every holder, `premium` for a holder of the pass. */
export type SeasonTrack = "free" | "premium";

/** One track of one tier a holder claimed. */
export interface SeasonTierClaim {
  /** 1 to 100: the season's tiers counted from 1. */
  tier: number;
  track: SeasonTrack;
}

/** A claim recorded for a holder: a tier's track of a season, claimed once (per account) and never again. */
export interface SeasonClaimRecord extends SeasonTierClaim {
  season: string;
  claimedAt: string;
}

/**
 * A claim of a season's rewards, as the app decided it under the catalog it read and the stat value it read: the
 * tiers that are unlocked (all of them, or the ones named), each with its rewards' rules. The store decides in its
 * own step what of it is still to claim (`decideClaim` in seasons.ts) and grants that, as `claim` operations.
 */
export interface SeasonClaim {
  season: string;
  /** The season's pass and end: the premium rewards need it held now, or held until `endsAt` (`passHeld`). */
  pass: { item: string; endsAt: string };
  tiers: { tier: number; free?: InventoryGrant[]; premium?: InventoryGrant[] }[];
  /**
   * The caller named these tiers: each must have something left to claim (`tier_claimed`, `pass_required`), or
   * nothing is. Not named: whatever is left to claim of them, which may be nothing.
   */
  named: boolean;
}

// ---------------------------------------------------------------------------
// Payment orders: kept in the inventory store, written in the grant's own step
// ---------------------------------------------------------------------------

/**
 * Where an order stands. A `pending` order whose `createdAt` is `ORDER_PENDING_MS` ago reads as `failed` wherever a
 * store is told the time (`at`); stored, it stays pending, so a payment the store confirms late still completes it.
 */
export type OrderState = "pending" | "paid" | "granted" | "failed" | "refunded";

// `paid`: the store took the money, and the grant was refused (a stack at its cap, the product's limit, a product no
// longer in the catalog). Its transaction is recorded (unique as any), and its grant is tried again until it lands
// (`completeOrder` with the same transaction), or it is refunded (nothing to take back).

export interface OrderLine {
  item: string;
  amount: number;
}

/** An order whose store is still owed word that it was delivered (`InventoryStore.fulfillmentsDue`). */
export interface OwedFulfillment {
  ownerId: string;
  playerId: string;
  /** The order's id. */
  id: string;
  provider: string;
  createdAt: string;
  /** As the app sealed it (`setFulfillment`). */
  receipt: string;
}

/** An order as stored (and answered). Ids are `ord_` and 16 random bytes, base64url, unique per owner. */
export interface PaymentOrder {
  id: string;
  /** The payment provider's id (`PaymentProvider.id`). */
  provider: string;
  /** The catalog product's id, as it was when ordered. */
  product: string;
  quantity: number;
  state: OrderState;
  /** The store's transaction id: unique per owner and provider. Null while pending (and for a failed checkout). */
  transactionId: string | null;
  /** The store's own reference (a Steam order id, a Stripe session id), when it gave one. */
  storeRef: string | null;
  sandbox: boolean;
  paid: { amount: number; currency: string } | null;
  /** What the order granted (empty until granted). */
  granted: OrderLine[];
  /** What a refund could not take back (already spent). */
  owed: OrderLine[];
  createdAt: string;
  updatedAt: string;
}

/** An order with whose it is and what is kept with it, which no player reads (`InventoryStore.ordersOf`). */
export interface OrderRecord extends PaymentOrder {
  playerId: string;
  /** What its checkout asked the store to charge for (`CheckoutAsked`), as JSON text; null when the store says no such thing. */
  asked: string | null;
  /** While `paid`: the code its grant was refused with when the payment was recorded. */
  problem: string | null;
}

/** Which of an owner's orders `InventoryStore.ordersOf` answers; what is left out is not asked about. */
export interface OrderFilter {
  /** The time states are read at (`OrderState`). */
  at: string;
  limit: number;
  id?: string;
  state?: OrderState;
  provider?: string;
  transactionId?: string;
  playerId?: string;
  /** Only orders after this one in the list: the last one of the page before. */
  before?: { createdAt: string; id: string };
}

/** A payment the store confirmed whose grant was refused (`InventoryStore.recordPayment`), and with which code (`OrderRecord.problem`). */
export interface RecordedPayment {
  transactionId: string;
  sandbox: boolean;
  paid: { amount: number; currency: string } | null;
  problem?: string;
}

/**
 * The operator's switches over what is sold while payments are on. None of them stops what was begun: a checkout still
 * finishes, and a store's notifications and refunds are always heard.
 */
export interface PaymentSales {
  /** No new checkout starts anywhere. A receipt is still redeemed: its store took the money before we hear of it. */
  closing: boolean;
  /** The stores that may sell (checkouts and receipts), or null: every one but those nobody has tried (`untried`). */
  providers: readonly string[] | null;
  /** Projects that may sell nothing (checkouts and receipts). */
  closedProjects: readonly string[];
}

/** A checkout's completion: the store confirmed the payment (`VerifiedPayment`). */
export interface OrderCompletion {
  id: string;
  transactionId: string;
  sandbox: boolean;
  paid: { amount: number; currency: string } | null;
}

/** Pending orders one player may have at a time, and how long one stays pending. */
export const MAX_PENDING_ORDERS = 10;
export const ORDER_PENDING_MS = 24 * 60 * 60_000;
/**
 * The longest an order nobody heard of again keeps its place in a product's limit: past the longest a store's page takes
 * a payment (Xsolla's token: 14 days) and the days a store keeps sending its notification (Stripe: three).
 */
export const ORDER_HELD_MS = 20 * 24 * 60 * 60_000;

export type OrderCreateResult =
  | { ok: true; order: PaymentOrder }
  | { ok: false; reason: "pending_limit"; limit: number }
  | { ok: false; reason: "product_limit"; limit: number };

export type OrderPaymentResult =
  | { ok: true; order: PaymentOrder }
  /** As `apply`'s: no such order of this player and generation, not pending, or the transaction is another order's. */
  | { ok: false; reason: "order_not_found" }
  | { ok: false; reason: "order_closed"; order: PaymentOrder }
  | { ok: false; reason: "transaction_used"; order: PaymentOrder | null };

/** One project scope's settings for one payment provider. */
export interface PaymentSettingsRecord {
  provider: string;
  enabled: boolean;
  /** The settings that are not secret, as the studio gave them. */
  settings: Record<string, string>;
  /** The secret settings, sealed (`src/payments/seal.ts`): opaque to the store, never answered as they are. */
  secrets: string;
  /** `wh_` and 16 random bytes, base64url: what the provider's webhook URL names. Minted once, kept while the row is. */
  webhookId: string;
  updatedAt: string;
}

/**
 * Payment settings per owner (project and scope) and provider. Every read and write is under the owner, except
 * `findWebhook`: a webhook names only its id, so it is looked up by that exact id across owners (read only), and the
 * provider then checks the store's signature with that owner's secret before anything is acted on.
 */
export interface PaymentSettingsStore {
  /** The owner's rows, ordered by provider. */
  list(ownerId: string): Promise<PaymentSettingsRecord[]>;
  get(ownerId: string, provider: string): Promise<PaymentSettingsRecord | null>;
  /**
   * Creates or replaces the owner's row for `record.provider`, only while its sealed `secrets` are still exactly
   * `expected` (null: no row) when given; null when they were not, and nothing changed. A new row takes
   * `webhookId`; a replaced one keeps its own. Answers the row as stored.
   */
  put(
    ownerId: string,
    record: { provider: string; enabled: boolean; settings: Record<string, string>; secrets: string },
    options: { webhookId: string; at: string; expected?: string | null }
  ): Promise<PaymentSettingsRecord | null>;
  delete(ownerId: string, provider: string): Promise<boolean>;
  /** Whose row a webhook id is, or null. */
  findWebhook(webhookId: string): Promise<{ ownerId: string; provider: string } | null>;
}

/** One project scope's cloud code settings: its function registry and signing keys. */
export interface FunctionSettingsRecord {
  /** The registry as validated (`src/functions/registry.ts`), as JSON; null while none is set. */
  registry: string | null;
  /** The signing keys with their secrets, sealed (`src/seal.ts`): opaque to the store, never answered as they are. */
  signingKeys: string;
  /** Which GitHub workflows may deploy (`src/functions/deploy.ts`), as JSON; null while none is trusted. */
  deployTrust: string | null;
  /**
   * The hosted versions kept (`src/hosting/versions.ts`), as JSON; null while the scope was never hosted. Saved with
   * the registry in one replacement, so the registry always describes a version that is kept.
   */
  hostedVersions: string | null;
  /**
   * The studio's secrets for its hosted code, sealed (`src/seal.ts`) under the owner:
   * names, values and dates. Opaque to the store; a value is never answered, only sent inside a hosted call. Null
   * while none was ever set.
   */
  secrets: string | null;
  /**
   * Whether PurrNet hosts this scope's functions and who may deploy them (`src/hosting/setting.ts`), as JSON: set by
   * the admin key alone. Null while hosting is off: no deploy is taken.
   */
  hosting: string | null;
  /** Counts every change of the row from 1: what a replacement names to be sure nothing changed since it read. */
  revision: number;
  updatedAt: string;
}

/** Cloud code settings per owner (project and scope). Every read and write is under the owner. */
export interface FunctionSettingsStore {
  get(ownerId: string): Promise<FunctionSettingsRecord | null>;
  /**
   * Creates or replaces the owner's row, only while its revision is still `expected` (null: no row); null when it
   * was not, and nothing changed. Answers the row as stored, its revision one more than before (1 for a new row).
   */
  put(
    ownerId: string,
    record: Omit<FunctionSettingsRecord, "revision" | "updatedAt">,
    options: { at: string; expected: number | null }
  ): Promise<FunctionSettingsRecord | null>;
  delete(ownerId: string): Promise<boolean>;
  /**
   * The owner ids of every row that keeps hosted versions or has a hosted deploy pending (`markHostedPending`), across
   * owners: what the daily sweep keeps and a purged project's teardown deletes. It reads only the
   * owner id, for the function name the backend derives from it; nothing else of any row.
   */
  hostedOwners(): Promise<string[]>;
  /**
   * Notes on the owner's row, before a deploy asks the platform to publish, that its function may exist although no
   * hosted version names it yet (the deployer makes the function and
   * answers "preparing" before any version is saved). Not a change of the settings: the revision stays. Answers the
   * note that was there before (null: none), or null when there is no row (nothing noted then).
   */
  markHostedPending(ownerId: string, at: string): Promise<string | null>;
  /** The owner's pending-deploy note, or null. */
  hostedPending(ownerId: string): Promise<string | null>;
  /**
   * Removes the owner's pending-deploy note: its versions are saved, or the deploy made nothing. With `only`, only while
   * the note is still exactly that one (a deploy that made nothing never clears another deploy's note).
   */
  clearHostedPending(ownerId: string, only?: string): Promise<void>;
  /**
   * The owner ids of the rows that keep hosted versions and were saved at or after `since` (ISO), across owners: what
   * any instance reads to pick up the check after a deploy it does not hold, since the row of a version in
   * its watch was saved by that deploy at most `HOSTED_WATCH_MS` ago. Owner ids only, like `hostedOwners`; the app reads
   * each row under its owner after.
   */
  hostedOwnersChangedSince(since: string): Promise<string[]>;
}

/** The newest runs a schedule's history keeps. */
export const MAX_SCHEDULE_RUNS = 50;

/** A project scope's schedules as stored (`src/functions/schedules.ts`): the definitions text and its revision. */
export interface ScheduleSetRecord {
  /** The validated `ScheduleSet` as JSON text. */
  schedules: string;
  revision: number;
  updatedAt: string;
}

/** One schedule's run state: when it runs next and how it has been going. */
export interface ScheduleState {
  name: string;
  /** Null: it does not run (off, a one-time run that is done, or paused). */
  nextRunAt: string | null;
  /** Runs in a row that failed. */
  failures: number;
  /** Set when the backend paused it after too many failures; cleared by saving the schedules again. */
  pausedAt: string | null;
}

/** A due schedule claimed for one run (`ScheduleStore.claimDue`). */
export interface ScheduleClaim {
  ownerId: string;
  /** The project and scope the schedule was saved for: the run acts for them only. */
  projectId: string;
  scope: string;
  name: string;
  /** When it was due. */
  dueAt: string;
  failures: number;
  /** Proves this claim in `finish`: another instance that claims it after the lease ran out holds another. */
  token: string;
}

/** One run, kept for the schedule's history. Nothing a function returned or the arguments: what happened, when, how long. */
export interface ScheduleRun {
  name: string;
  /** When it started. */
  at: string;
  /** "schedule" (it was due) or "manual" (Run now). */
  trigger: "schedule" | "manual";
  /** "ok", "function_error" (the studio's own code in `functionError`) or a failure's code. */
  outcome: string;
  functionError: string | null;
  durationMs: number;
}

/**
 * Scheduled functions: each project scope's schedule definitions, each schedule's next run, and its recent runs. The
 * only port that reads across owners: `claimDue` finds due schedules of every owner, because the scheduler acts for
 * no request. It returns each owner's own project and scope as saved, and nothing else of theirs.
 */
export interface ScheduleStore {
  get(ownerId: string): Promise<{ record: ScheduleSetRecord; states: ScheduleState[] } | null>;
  /**
   * Replaces the owner's schedules while their revision is still `expected` (null: none stored), and in the same step
   * their run states: one per name in `states` (any other name's state goes), failures and pauses cleared. Null when
   * the revision moved, and nothing changed.
   */
  put(
    ownerId: string,
    set: { schedules: string; projectId: string; scope: string; states: { name: string; nextRunAt: string | null }[] },
    options: { at: string; expected: number | null }
  ): Promise<ScheduleSetRecord | null>;
  /** Removes the owner's schedules, states and runs. */
  delete(ownerId: string): Promise<boolean>;
  /**
   * Claims up to `limit` schedules due at `now` whose lease is free or ran out, leasing each until `leaseUntil`: no
   * other claim gets one of them until it is finished or the lease runs out. Oldest due first.
   */
  claimDue(now: string, leaseUntil: string, limit: number): Promise<ScheduleClaim[]>;
  /**
   * Ends a claimed run when the claim's token still holds it: sets the next run, the failures in a row and a pause
   * (`pausedAt`, which also clears the next run), and frees the lease. False when the claim was lost (nothing changed).
   */
  finish(claim: ScheduleClaim, next: { nextRunAt: string | null; failures: number; pausedAt: string | null }): Promise<boolean>;
  /** Adds a run to the schedule's history (`MAX_SCHEDULE_RUNS` newest are kept per schedule). */
  addRun(ownerId: string, run: ScheduleRun): Promise<void>;
  /** The schedule's newest runs first, at most `limit`. */
  runs(ownerId: string, name: string, limit: number): Promise<ScheduleRun[]>;
}

/** The newest deliveries a rule's history keeps. */
export const MAX_RULE_RUNS = 50;
/** The most deliveries one project scope may have waiting; past it, new events are dropped for every rule and counted. */
export const MAX_WAITING_DELIVERIES = 10_000;

/** A project scope's rules as stored (`src/events/rules.ts`): the definitions text and its revision. */
export interface RuleSetRecord {
  /** The validated `RuleSet` as JSON text. */
  rules: string;
  revision: number;
  updatedAt: string;
}

/** One rule's state: how its deliveries have been going since the rules were saved. Counts only, nothing about a player. */
export interface RuleState {
  name: string;
  /** Deliveries in a row that failed. */
  failures: number;
  /** Set when the backend paused it after too many failures; cleared by saving the rule changed or by `resumeRule` (an unchanged rule stays paused). */
  pausedAt: string | null;
  delivered: number;
  failed: number;
  /** Events dropped for this rule: over its per-player cap, or with the scope's queue full. */
  droppedCap: number;
  droppedFull: number;
}

/** A waiting delivery claimed for one try (`EventStore.claimDue`). */
export interface DeliveryClaim {
  id: string;
  ownerId: string;
  /** The project and scope the rules were saved for: the delivery acts for them only. */
  projectId: string;
  scope: string;
  /** The event's player, or null. */
  playerId: string | null;
  rule: string;
  /** The event (`EventEnvelope`) as JSON text. */
  event: string;
  /** The player id's generation when the event was raised (`WriteFence.generation`): a delivery of another is dropped. */
  generation: string;
  /** Tries made before this one. */
  attempts: number;
  /** Proves this claim in `retry` and `finish`: another instance that claims it after the lease ran out holds another. */
  token: string;
}

/** One delivery, kept for the rule's history. No player, no event data, no arguments or results. */
export interface RuleRun {
  name: string;
  at: string;
  /** "event" (a delivery) or "test" (an admin's Test). */
  trigger: "event" | "test";
  /** "ok", "function_error" (the studio's own code in `functionError`) or a failure's code. */
  outcome: string;
  functionError: string | null;
  durationMs: number;
  /** Which try this was (1 for the first). */
  attempt: number;
}

/**
 * Events and rules: each project scope's rules, each rule's state and recent deliveries, and the
 * deliveries waiting. A waiting delivery is about a player (or nobody), addressed by owner and player id, carries the
 * request's write id and the player's generation like any write (`WriteFence`), goes with the player's deletion, and is
 * listed in their export. `claimDue` is the one read across owners: the delivery worker acts for no request.
 */
export interface EventStore {
  getRules(ownerId: string): Promise<{ record: RuleSetRecord; states: RuleState[] } | null>;
  /**
   * Replaces the owner's rules while their revision is still `expected` (null: none stored), and in the same step their
   * states: one per name in `names`. A name also in `keep` (a rule whose definition the caller found unchanged since
   * the revision `expected`) keeps its state as it is then (counts, failures, pause);
   * every other name starts fresh (counts, failures and pause cleared). The states, runs and waiting deliveries of any
   * name not in `names` are removed; a name in `keep` but not in `names` is ignored. Null when the revision moved, and
   * nothing changed: since `keep` was decided against `expected`, two saves at once never mix their states.
   */
  putRules(
    ownerId: string,
    set: { rules: string; projectId: string; scope: string; names: string[]; keep?: string[] },
    options: { at: string; expected: number | null }
  ): Promise<RuleSetRecord | null>;
  /** Removes the owner's rules, states, runs and waiting deliveries. */
  deleteRules(ownerId: string): Promise<boolean>;
  /**
   * Resumes one rule: clears its pause and its failures in a row, keeps its counts. Answers its state after, or null
   * when the owner has no rule of that name. Any delivery of it still waiting is claimed again from the next look.
   */
  resumeRule(ownerId: string, name: string): Promise<RuleState | null>;
  /**
   * Queues one delivery per entry, all or none, due at once, while the owner has fewer than `max` waiting; otherwise
   * queues nothing, counts `droppedFull` on each entry's rule, and answers 0. With a fence it is checked in the same
   * atomic step as the insert (`FencedError`), like any write for a player. Answers how many were queued.
   */
  enqueue(
    ownerId: string,
    playerId: string | null,
    entries: { rule: string; event: string }[],
    options: { at: string; max: number } & WriteFence
  ): Promise<number>;
  /** Counts events dropped for these rules by their per-player cap. */
  countDropped(ownerId: string, rules: string[]): Promise<void>;
  /**
   * Claims up to `limit` deliveries due at `now` whose lease is free or ran out, of rules that are not paused, leasing
   * each until `leaseUntil`. Oldest due first.
   */
  claimDue(now: string, leaseUntil: string, limit: number): Promise<DeliveryClaim[]>;
  /** Puts a claimed delivery back to wait until `dueAt`, one try more. False when the claim was lost. */
  retry(claim: DeliveryClaim, dueAt: string): Promise<boolean>;
  /**
   * Ends a claimed delivery (removes it) when the claim still holds it, and counts it on its rule: `delivered` clears the
   * failures in a row, `failed` adds one (and pauses the rule at `pauseAfter`), `dropped` changes no count. Answers the
   * rule's failures in a row after, or null when the claim was lost (nothing changed).
   */
  finish(claim: DeliveryClaim, outcome: "delivered" | "failed" | "dropped", options: { at: string; pauseAfter: number }): Promise<number | null>;
  /** Adds a run to the rule's history (`MAX_RULE_RUNS` newest are kept per rule). */
  addRun(ownerId: string, run: RuleRun): Promise<void>;
  /** The rule's newest runs first, at most `limit`. */
  runs(ownerId: string, name: string, limit: number): Promise<RuleRun[]>;
  /** The player's waiting deliveries, oldest first: what their export lists. */
  waiting(ownerId: string, playerId: string): Promise<{ rule: string; event: string; createdAt: string }[]>;
  /** Removes every waiting delivery of the player (under `deletion`: `DeletionFence`). */
  deletePlayer(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<number>;
  /** Removes the player's waiting deliveries that carry `writeId` (`removeLate`). */
  deleteWrittenBy(ownerId: string, playerId: string, writeId: string): Promise<void>;
  /** The owner's analytics settings (`src/events/analytics.ts`), or null when none were saved. */
  getAnalytics(ownerId: string): Promise<AnalyticsRecord | null>;
  /**
   * Creates or replaces the owner's analytics settings while their revision is still `expected` (null: none stored).
   * Null when it moved, and nothing changed.
   */
  putAnalytics(ownerId: string, settings: string, options: { at: string; expected: number | null }): Promise<AnalyticsRecord | null>;
  deleteAnalytics(ownerId: string): Promise<boolean>;
}

/** A project scope's analytics settings as stored: the validated `AnalyticsSettings` as JSON text, and its revision. */
export interface AnalyticsRecord {
  settings: string;
  revision: number;
  updatedAt: string;
}

/**
 * Where the events a scope's analytics settings pick go: the project's Telemetry on the website
 * (`src/website/analytics.ts`). `send` never waits and never fails the request that raised the events: an
 * implementation keeps them a short while and sends them on its own time; what it cannot send in that while is
 * dropped (analytics, not a record). Without one (local identity: no website) nothing is sent.
 */
export interface AnalyticsSink {
  send(projectId: string, playerId: string | null, events: { event_name: string; properties: Record<string, unknown>; occurred_at: string }[]): void;
  /**
   * Drops every event of the player not sent yet, before their account goes: none reaches Telemetry after the
   * website's erasure of the player began. (Events already sent are erased by the website with the account.)
   */
  forget(projectId: string, playerId: string): void;
}

/** What GitHub's OIDC token says about the job that holds it (`src/github/oidc.ts`). */
export interface DeployClaims {
  repository: string;
  /** GitHub's numeric repository id, as a string. */
  repositoryId: string;
  ref: string;
  environment: string | null;
  sha: string | null;
  /** The event that started the workflow (GitHub's `event_name` claim), null when the token names none. */
  eventName: string | null;
}

/**
 * Checks a deploy token: GitHub's OIDC token for one job, signed by GitHub, for our audience, current. Null for any
 * token that is not (one answer for every reason). Which repositories are trusted is decided by the caller.
 */
export interface DeployTokenVerifier {
  verify(token: string): Promise<DeployClaims | null>;
}

/** Which stacks a replacement of the catalog removes (`InventoryStore.setDefinitions`). */
export type CatalogStackRemoval = { remove: string[] } | { keepOnly: string[] };

// ---------------------------------------------------------------------------
// Trading: direct offers between two players (see trades.ts)
// ---------------------------------------------------------------------------

/**
 * Where an offer stands. An `open` or `pending_approval` offer whose `expiresAt` has passed is `expired`: a store
 * answers it so wherever it is told the time (`at`); nothing runs on a timer.
 */
export type TradeState = "open" | "pending_approval" | "done" | "cancelled" | "declined" | "expired";

/** One line of an offer: an amount of a stack or currency, or one instance. */
export type TradeLine =
  | { item: string; amount: number }
  /**
   * One instance, by id. On the give side the store adds what the sender held when offering (`item`, `version`,
   * `data`): the receiver accepts exactly that, so an instance changed since is not traded. On the want side it is
   * the id, and the `version` the sender asks for when they name one (then only that version is taken): whether the
   * receiver holds it is never looked at before they accept.
   */
  | { instance: string; item?: string; version?: number; data?: string };

/** An offer as stored. Ids are `trd_` and 16 random bytes, base64url, unique per owner. */
export interface TradeOffer {
  id: string;
  /** The sender, and the receiver: two players of the same owner. */
  from: string;
  to: string;
  /** What the sender gives (never empty) and wants in return (empty: a gift). */
  give: TradeLine[];
  want: TradeLine[];
  state: TradeState;
  createdAt: string;
  expiresAt: string;
  /** When it was done, cancelled, declined or rejected; null while open or waiting for approval, or expired. */
  settledAt: string | null;
}

/** What may be traded, and how, as the app decided it under the catalog it read (`TradingSettings`). */
export interface TradeRules {
  /** Mutual friends only, or any two players who did not block each other. (`none` never reaches a store.) */
  with: "friends" | "anyone";
  /** Seconds what is received stays held (0: not held). */
  hold: number;
  /** Open offers one sender may have at a time (`open` and `pending_approval`, not expired). */
  maxOpenOffers: number;
  /** Of those, how many to the same receiver. */
  maxOffersPerPair: number;
  /** Seconds an accept waiting for approval waits, from the accept: its `expiresAt` becomes the accept's time plus this. */
  approvalWindow: number;
  /**
   * Every item that may be traded now (tradable, kept per player, and a currency only while currencies are), with
   * its `maxStack`, whether it is instanced, and its daily limit. A line of any other item is `trade_unavailable`.
   */
  items: Record<string, { maxStack: number; instanced: boolean; dailyLimit?: number }>;
  /** The UTC day daily limits count in (`2026-12-01`). */
  day: string;
}

/** Offers a receiver sees: the newest this many open ones. Older ones read as open to their senders until they expire. */
export const MAX_RECEIVED_OFFERS = 20;
/** Days a settled or expired offer is kept, counted from when it settled or expired. */
export const TRADE_KEEP_DAYS = 30;
/**
 * Settled or expired offers kept per sender, their newest (by when they settled or expired): what one sender
 * leaves at a receiver by offering and cancelling again and again stays bounded. Either player's next trade write
 * prunes both players' offers to this, and to `TRADE_KEEP_DAYS`.
 */
export const MAX_SETTLED_OFFERS_KEPT = 50;

export type TradeOfferResult =
  | { ok: true; offer: TradeOffer }
  /**
   * `trade_refused`: the sender blocks the receiver, or `with` is `friends` and the two are not friends. Nothing of the
   * receiver's side ever refuses an offer: their block of the sender lets it be made, never shown to them.
   * `open_offer_limit`: the sender has `maxOpenOffers` open. `pair_offer_limit`: the sender has `maxOffersPerPair`
   * open to this receiver (their own offers, whatever the receiver's side). `trade_unavailable`: the sender does not
   * hold what they give (unheld, not bound, of a tradable item). `definitions_changed`: the catalog is not the one
   * decided under.
   */
  | { ok: false; reason: "trade_refused" | "open_offer_limit" | "pair_offer_limit" | "trade_unavailable" | "definitions_changed" };

export type TradeSettleResult =
  /** Done (both sides moved), or `pending_approval` (an accept waiting for the server: nothing moved). */
  | { ok: true; offer: TradeOffer }
  /**
   * `not_found`: no such offer of the owner, not the receiver's to accept, hidden from them (their own block of the
   * sender, or beyond their newest `MAX_RECEIVED_OFFERS`), or of another generation of its sender. `trade_refused`: the two
   * may no longer trade (`with`, a block for the server). `trade_unavailable`: either side no longer holds its part
   * as offered, or the receiving side's `maxStack` or instance limit would be passed.
   */
  | { ok: false; reason: "not_found" | "trade_refused" | "trade_unavailable" | "definitions_changed" }
  /** It is not open (an accept) or not waiting for approval (an approve): `state` as it stands. */
  | { ok: false; reason: "trade_closed"; state: TradeState }
  /** `side` (`from`: the sender, `to`: the receiver) would send more of `item` today than its daily `limit`. */
  | { ok: false; reason: "daily_limit"; side: "from" | "to"; item: string; limit: number };

export type TradeEndResult =
  | { ok: true; offer: TradeOffer }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "trade_closed"; state: TradeState };

/**
 * Inventories, and the project's item catalog (one JSON document per owner, like the stat definitions). Every
 * per-holder method takes the owner, the root player and, last, the entity under that root (`PLAYER_ENTITY` when
 * left out: the player's own). There is no read across players: no other player's inventory is ever listed.
 */
export interface InventoryStore {
  /** The stored catalog as JSON text, or null when the owner never set one. */
  getDefinitions(ownerId: string): Promise<string | null>;
  /**
   * The owner's season calendar (seasons.ts) as JSON text, or null when never set. Kept beside the inventories,
   * though stats read it too, because a season's end is every pass of it held: the two change in one step.
   */
  getSeasons(ownerId: string): Promise<string | null>;
  /**
   * Replaces the season calendar (null removes it), only while the stored one is still exactly `expected` (null:
   * none stored) and the stored item catalog is still exactly `definitions` (the text `moves` was decided under: a
   * season's pass items are named by it); false when either was not, and nothing changed. In the same step, for each
   * of `moves`, every row of the owner of one of its `items` (the season's pass items) that runs until exactly `from`
   * (the season's old end) runs until `to` instead: a pass held moves with its season's end; and every season claim
   * of the owner of a season named in `pruned` (seasons removed once their claims closed) goes, of every holder.
   * Serialized with `apply` (which compares the calendar it was decided under, `seasons`) and with `setDefinitions`,
   * so neither a pass bought under the old end nor a pass item named since lands after.
   */
  setSeasons(
    ownerId: string,
    calendar: string | null,
    options: { expected: string | null; definitions: string | null; moves: { items: string[]; from: string; to: string }[]; pruned: string[] }
  ): Promise<boolean>;
  /**
   * Replaces the catalog (null removes it), and in the same step removes stacks of every holder of the owner:
   * `{ remove }`, those of the items named (the app knows them from the catalog it replaces; nothing named, no
   * stack is looked at), or `{ keepOnly }`, those of every item not named (only when the stored catalog cannot be
   * read, so which items it held is unknown; it looks at every stack of the owner). Serialized with `apply`, so no
   * change decided under the old catalog lands after. With `expected`, only if the stored catalog is still exactly
   * that text (null: none stored), checked in the same step; false when it was not, and nothing changed.
   * Each stack it removes that was held at `at` (now when left out; a run-out timed row was not) is recorded in its
   * holder's history as `removed` by `admin` (an instanced one: one entry per instance, naming it), and the purchase
   * counts and instances of the same items go, in the same step.
   */
  setDefinitions(ownerId: string, definitions: string | null, stacks: CatalogStackRemoval, expected?: string | null, at?: string): Promise<boolean>;
  /**
   * Every stack of the entity (the player's own when left out), ordered by item; run-out timed rows included. A
   * stack with instances lists them (`InventoryStack.instances`).
   */
  list(ownerId: string, playerId: string, entityId?: string): Promise<InventoryStack[]>;
  /**
   * The entities under the root that hold a stack, a history entry, a purchase count or a season claim, ordered; the player's own
   * (`PLAYER_ENTITY`) sorts first. An export walks them, so nothing of an entity is left out.
   */
  entities(ownerId: string, playerId: string): Promise<string[]>;
  /**
   * Applies the operations (each item at most once; the caller checks) as one change, with `applyInventory`
   * against what is stored: all or none, serialized with every other change of the same root, so two purchases
   * never spend the same gold nor pass a purchase limit together. `definitions` is the JSON text the caller decided
   * under; when the stored catalog differs, nothing is written. A count that changed is stamped `at`; one that
   * reaches 0 removes the stack, and the holder's run-out timed rows go too. In the same step it writes one history
   * entry per item moved (by `actor`), prunes the holder's history to the newest `MAX_INVENTORY_HISTORY` entries and
   * `INVENTORY_HISTORY_DAYS` days, and counts the purchases of limited items.
   * Instances: a grant, purchase, bundle or consumeGrants of an instanced item creates them (ids made here); a
   * consume names them; an update changes one. Every id is looked up under this holder only. The holder's instances
   * of this generation are counted in the same step: never more than `MAX_INSTANCES_PER_HOLDER` (more than it had).
   * The answer's instanced stacks list their instances after the change.
   * Fenced like every player write (`WriteFence`): a row of another generation counts as absent and is replaced
   * (an instanced stack's instances of another generation go with it).
   *
   * With `seasons` (the season calendar's text a pass's end or a claim was decided under; null: none stored), the
   * stored calendar is compared too, in the same step: when it differs, nothing is written (`definitions_changed`).
   *
   * With `claim`, `operations` is empty: the store reads, in the same step, the holder's claims of the season and
   * its row of the pass (both of this generation), decides what is left to claim (`decideClaim`), applies that as
   * above and records each tier's track claimed. Two claims at once never claim one track twice.
   */
  apply(
    ownerId: string,
    playerId: string,
    operations: InventoryChange[],
    options: {
      at: string;
      definitions: string | null;
      actor: "player" | "server";
      claim?: SeasonClaim;
      seasons?: string | null;
      order?: PaymentOrder;
      completeOrder?: OrderCompletion;
      refundOrder?: { id: string };
      productLimit?: number;
      /** With `order` only: the store's word it is still owed (`setFulfillment`), kept on the order in the same step. */
      fulfillment?: { receipt: string; dueAt: string };
      /**
       * A paid rename (the player's own inventory only, no order or claim): once the operations are decided, the
       * player's entity takes `name` in the same step, exactly as `EntityStore.rename` with `naming` does it, in the
       * registry the store shares its database with. `EntityGoneError` when the player has no such entity (of this
       * generation), `NameTakenError` when the name is taken; either way nothing at all is written.
       */
      rename?: { entityId: string; name: string; naming: EntityNaming };
    } & WriteFence,
    entityId?: string
  ): Promise<InventoryApplyResult>;
  /*
   * Orders, through `apply` (the player's own inventory only; at most one of the three):
   *
   * - `order` (a receipt): inserts this order, granted, with `operations` (grants only; each recorded with the order id
   *   as `ref`, and as the order's `granted`). Refused `transaction_used` when the owner has an order of the same
   *   provider and transaction id, read in the same step (and unique in the store, so two at once never both land).
   *   Also when another scope of the project has one, or a mark of it is kept (`transactionLedgerOf`,
   *   `TransactionMarker`): read in the same step, under a lock per project and transaction (PostgreSQL) or the one
   *   writer (SQLite), so two scopes' redeems at once never both land. That read crosses the owners of one project, by
   *   exact provider and transaction id, and answers only whether one exists: never the order, its player or scope.
   * - `completeOrder` (a checkout paid): the player's order of this id and generation, still `pending` as stored, or
   *   `failed` (it ended unpaid, and the store's later word is that it was paid), or `paid` with this same transaction (a
   *   grant tried again), becomes `granted` with the transaction, `sandbox` and
   *   `paid`, and `operations` granted; `order_not_found`, `order_closed` or `transaction_used` otherwise.
   * - `refundOrder`: the player's `granted` (or `paid`) order of this id becomes `refunded`; `operations` is empty,
   *   and the store makes one `reclaim` per line granted (none for a `paid` one): what the player holds of it is
   *   taken, never below 0, and what was not is the order's `owed`.
   *
   * With `productLimit`, the player's paid, granted and refunded orders of the product (this generation; a `paid` order
   * completed by this step not counted against itself), counted in the same step, must leave room for one more
   * purchase (`quantity`), or `product_limit`. Every order row carries the fence's
   * generation and write id. Each refusal writes nothing.
   *
   * With `fulfillment` (and `order`), the order is written owing its store word of the delivery, exactly as
   * `setFulfillment` keeps it, in the same step as the grant: a grant never commits without what the sweep needs to tell
   * the store (Google Play refunds a purchase it is not told of within three days), whatever happens to the process after.
   */
  /**
   * Writes a `pending` order (a checkout started) for the player, fenced: at most `maxPending` of the player's orders
   * of this generation may be pending and younger than `ORDER_PENDING_MS` at `at`, counted in the same step. With
   * `productLimit`, the player's orders of the same product that count toward it (paid, granted, refunded) plus those still
   * pending must leave room for this one, or `product_limit`: nobody is sent to pay for what they could not receive.
   * A pending order counts toward the product's limit while younger than `ORDER_PENDING_MS`, and up to `ORDER_HELD_MS`
   * when its provider is in `heldProviders`: a store that takes the payment on its own page and tells us later (Stripe,
   * Xsolla) may confirm it days after, so its place is kept until the store says it ended (`updateOrder` to `failed`),
   * it is paid, or no store would still take the payment. One that came even then is granted or kept as `paid`.
   * `maxPending` stays on the clock.
   */
  createOrder(
    ownerId: string,
    playerId: string,
    order: PaymentOrder,
    options: { at: string; maxPending: number; productLimit?: number; heldProviders?: readonly string[]; asked?: string } & WriteFence
  ): Promise<OrderCreateResult>;
  /**
   * Changes the player's order of this id and generation while it is `pending` as stored: its `storeRef`, what it
   * asked for (`OrderRecord.asked`), or `state` `failed` (the checkout ended unpaid). Null when there is no such pending
   * order; nothing changed.
   */
  updateOrder(
    ownerId: string,
    playerId: string,
    id: string,
    change: { storeRef?: string; asked?: string; state?: "failed" },
    options: { at: string } & WriteFence
  ): Promise<PaymentOrder | null>;
  /**
   * Removes the player's order of this id and generation while it is `pending` as stored: its store refused the checkout
   * for what the player sent, so there is no page anyone could pay on. False when there is no such pending order.
   */
  dropOrder(ownerId: string, playerId: string, id: string, fence: WriteFence): Promise<boolean>;
  /**
   * Records a checkout paid at the store whose grant was refused: the player's `pending` (or `failed`: paid after it
   * ended) order of this id and generation becomes `paid`, with the transaction, `sandbox` and `paid`, fenced. The transaction is checked unique in
   * the same step, as `apply` does (`transaction_used`). The same payment recorded again answers the order as it is.
   */
  recordPayment(
    ownerId: string,
    playerId: string,
    id: string,
    payment: RecordedPayment,
    options: { at: string } & WriteFence
  ): Promise<OrderPaymentResult>;
  /**
   * The owner's orders across its players, newest first (as `orders`), at most `filter.limit`: the studio's own list of
   * what was bought, and one order with what no player reads (`OrderRecord`). Read only, like `findOrder`.
   */
  ordersOf(ownerId: string, filter: OrderFilter): Promise<OrderRecord[]>;
  /** The player's orders, newest first (by `createdAt`, then id), at most `limit` (all when left out), or the one `id`. States read at `at`. */
  orders(ownerId: string, playerId: string, options: { at: string; limit?: number; id?: string }): Promise<PaymentOrder[]>;
  /** How many of `product` the player bought: the quantities of their paid, granted and refunded orders of it, summed by the store. */
  bought(ownerId: string, playerId: string, product: string): Promise<number>;
  /**
   * Keeps on the player's order `id` that the store is still owed word that it was delivered (`PaymentProvider.fulfill`,
   * Google Play's consume, which Play refunds without): `receipt` as the app sealed it, tried again from `dueAt`
   * (`fulfillmentsDue`). Null clears it (told, or given up). It is part of the order, so it goes with the order (an
   * account's deletion) and is in nothing a player or studio reads. False when the player has no such order. With a
   * fence's `generation`, only an order of that generation.
   */
  setFulfillment(ownerId: string, playerId: string, id: string, fulfillment: { receipt: string; dueAt: string } | null, fence?: WriteFence): Promise<boolean>;
  /**
   * Takes up to `limit` orders whose store is still owed its word (`setFulfillment`) and due at `at` or before, of every
   * owner, the longest due first, and moves each one's due time to `leaseUntil` in the same step, so no two instances
   * try one at once. At most `perOwner` of one owner (all when left out), so one project's never keep the others'
   * waiting; `only` these providers' orders, or all `except` these. Read across owners like `pendingObjects`, for the
   * sweep alone (`App.retryFulfillments`).
   */
  fulfillmentsDue(
    at: string,
    leaseUntil: string,
    limit: number,
    options?: { perOwner?: number; only?: readonly string[]; except?: readonly string[] }
  ): Promise<OwedFulfillment[]>;
  /**
   * The owner's order with exactly this id, or of exactly this provider and transaction id, or null. A read across the
   * players of one owner by exact key, like `findTrade`: a webhook finds whose order it is (`playerId`) before acting
   * for that player. State read at `at`.
   */
  findOrder(ownerId: string, key: { id: string } | { provider: string; transactionId: string }, at: string): Promise<(PaymentOrder & { playerId: string }) | null>;
  /**
   * A store's refund of one transaction, heard before or after its payment. The owner's order paid with it, as
   * `findOrder` finds it, for the caller to refund; or, when no order is (a store may send the refund first), a mark
   * of the transaction (`TransactionMarker`), so its payment arriving later never grants: `apply` and `recordPayment`
   * refuse a marked transaction as `transaction_used`. One atomic step, under the same lock as a grant of the
   * transaction, so a grant and a refund heard at once never miss each other. The mark holds no player id. Marks are
   * written per project (`transactionLedgerOf`), so a marked transaction grants in none of the project's scopes.
   */
  noteRefund(ownerId: string, provider: string, transactionId: string, at: string): Promise<(PaymentOrder & { playerId: string }) | null>;
  /** The entity's history (the player's own when left out), newest first: `limit` at most, only ids below `before`. */
  history(ownerId: string, playerId: string, options: { limit: number; before?: string }, entityId?: string): Promise<InventoryHistoryEntry[]>;
  /** The entity's purchase counts (the player's own when left out), ordered by item. */
  purchases(ownerId: string, playerId: string, entityId?: string): Promise<InventoryPurchaseCount[]>;
  /** The entity's season claims (the player's own when left out), ordered by season (by bytes), tier, then track. */
  claims(ownerId: string, playerId: string, entityId?: string): Promise<SeasonClaimRecord[]>;
  /**
   * Makes an offer from `offer.from` to `offer.to`, in one step: the sender's fence (spread in) and the catalog text
   * are checked; with `subject` (the sender's privacy subject), the receiver's kept block of it becomes a block row
   * again, as a friend write brings it back; the two's friend rows decide (`TradeOfferResult`); the sender's open
   * offers are counted (in all, and to this receiver), and what they give is checked as they hold it now (their
   * generation's rows, unheld, an instance not bound, each line of an item of `rules.items`). Each instance given is
   * recorded with its item, version and data. The offer carries the sender's generation and the write id. In the
   * same step, as every trade write does (`offerTrade`, `settleTrade`, `endTrade`), both players' offers are pruned
   * to `TRADE_KEEP_DAYS` and each one's sent settled offers to their newest `MAX_SETTLED_OFFERS_KEPT`.
   */
  offerTrade(
    ownerId: string,
    offer: Omit<TradeOffer, "state" | "settledAt">,
    options: { definitions: string | null; rules: TradeRules; subject?: string } & WriteFence
  ): Promise<TradeOfferResult>;
  /**
   * The owner's offer with exactly this id, or null. A read across the players of one owner by exact id, like
   * `EntityStore.find`: the caller finds whose it is from it (`from`, `to`) before acting for them. State as stored.
   */
  findTrade(ownerId: string, id: string): Promise<TradeOffer | null>;
  /**
   * A player's offers at `at`, newest first: `outgoing` (sent, open or waiting, not expired), `incoming` (received,
   * open or waiting, not expired, not from a sender the player blocked, the open ones only the newest
   * `MAX_RECEIVED_OFFERS`) and the newest `settled` of the rest (by when they settled or expired), received ones not
   * from a sender the player blocked unless `done`. Only the player's own block hides anything (the sender's block
   * cancels instead: `FriendStore`). With `all` (the export), every offer naming the player, nothing hidden and
   * `settled` not applied. Expired ones read as `expired`.
   */
  trades(
    ownerId: string,
    playerId: string,
    options: { at: string; settled: number; all?: boolean }
  ): Promise<{ incoming: TradeOffer[]; outgoing: TradeOffer[]; settled: TradeOffer[] }>;
  /**
   * Accepts an offer (`as`: the receiver), or approves one waiting for approval (`as`: null, the game's server), in
   * one atomic step over both players: both players' inventories are locked in a fixed order, both fences checked
   * (the receiver's spread in, the sender's `other`), the catalog text compared, the offer's state, expiry, sender's
   * generation and visibility to the receiver read, the two's friend rows read (`with`, blocks), and both sides'
   * holdings checked as offered (`planTrade`). Then, with `approval` and an accept, the offer only waits
   * (`pending_approval`) until `rules.approvalWindow` seconds from `at` (its `expiresAt`); otherwise each side's part moves (instances with their id, data and version), what is
   * received is held for `rules.hold`, history is written on both sides (`trade_out` / `trade_in`, `ref` the id, by
   * the receiver's `player` or the `server`), daily counts are added, and the offer is `done`. Every row written
   * carries its own side's generation and the write id. With `subject` (the receiver's privacy subject), the sender's
   * kept block of it comes back first (cancelling the sender's offers to the receiver, this one included).
   */
  settleTrade(
    ownerId: string,
    id: string,
    options: {
      as: string | null;
      at: string;
      definitions: string | null;
      rules: TradeRules;
      approval: boolean;
      subject?: string;
    } & WriteFence & { other: WriteFence }
  ): Promise<TradeSettleResult>;
  /**
   * Ends an offer at `at`: its sender cancels it (open or waiting), its receiver declines it (open or waiting, and
   * visible to them), or with `as` null the game's server rejects one waiting for approval (`declined`). Fenced with
   * the acting player's fence; the offer carries the write id.
   */
  endTrade(ownerId: string, id: string, options: { as: string | null; at: string } & WriteFence): Promise<TradeEndResult>;
  /** What the player sent in trades on the last day they sent anything, of each item with a daily limit, ordered by item. */
  tradeCounts(ownerId: string, playerId: string): Promise<{ item: string; day: string; amount: number }[]>;
  /**
   * Removes every stack, instance, history entry, purchase count, season claim and daily trade count of every
   * entity under the root, every offer the player sent or received, and every payment order of theirs (their account
   * is being deleted).
   * Under `deletion`: `DeletionFence`.
   */
  deleteAll(ownerId: string, playerId: string, deletion?: DeletionFence): Promise<void>;
  /**
   * Removes every stack, instance, history entry, purchase count and season claim of one entity of the root (the
   * entity was deleted). Never the player's own: `PLAYER_ENTITY` removes nothing.
   */
  deleteEntity(ownerId: string, playerId: string, entityId: string): Promise<void>;
  /**
   * Removes the entity's stacks (with every instance of them), purchase counts and season claims (the player's own
   * when left out) that the write `writeId` left and nothing has changed since, and the history entries it wrote.
   * For the player's own: their daily trade counts it wrote, every offer they sent or received it wrote last, every
   * offer they sent that it made (whoever changed it since: an accept or a decline writes it last), and every payment
   * order of theirs it wrote last.
   */
  deleteWrittenBy(ownerId: string, playerId: string, writeId: string, entityId?: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Configuration history: who changed the access policy or shared data, and when
// ---------------------------------------------------------------------------

export type ConfigArea = "policy" | "publisher_data" | "project_data" | "stats" | "items" | "seasons" | "payments" | "functions" | "analytics" | "hosting";
/**
 * `read`: only the hosting logs' reads are recorded: who looked at players' log lines.
 * `rolled_back_automatically` and `check_failed`: the backend's own check found a hosted version broken in the 10
 * minutes after its deploy, and put the version before it back, or could not. `live_check_failed`: the live
 * check found the live version of a scope in use broken after those 10 minutes; nothing was rolled back.
 */
export type ConfigAction =
  | "replaced"
  | "reset"
  | "written"
  | "deleted"
  | "created"
  | "read"
  | "rolled_back_automatically"
  | "check_failed"
  | "live_check_failed";
/**
 * Who made a change: an admin (`AdminActorKind`), "server_key", a game server's secret key that created
 * a stat by writing it (the one change of configuration a secret key makes; it only ever adds a stat), or "purrnet",
 * the backend itself (an automatic rollback after a deploy). Never what an identity service answers.
 */
export type ConfigActorKind = AdminActorKind | "server_key" | "purrnet";

/** A stored actor kind; anything this code does not know reads as the least specific, an admin key. */
export function configActorKind(value: string): ConfigActorKind {
  return value === "dashboard" || value === "server_key" || value === "mcp" || value === "github_actions" || value === "editor" || value === "purrnet"
    ? value
    : "admin_key";
}

export interface ConfigRecord {
  /** Increasing per store, across owners; also the cursor for the next page. */
  id: string;
  area: ConfigArea;
  action: ConfigAction;
  /** The shared data name or the stat that changed; null for the policy. Never a value. */
  key: string | null;
  /** The project whose admin key or dashboard made the change. */
  projectId: string;
  /** Who: as the identity service named them (`AdminActor`), cleaned and bounded; or a server's key. */
  actorKind: ConfigActorKind;
  actorLabel: string;
  at: string;
}

export interface ConfigLog {
  /** Adds a record and keeps at most `keep` per owner, removing the oldest. */
  append(ownerId: string, record: Omit<ConfigRecord, "id">, keep: number): Promise<ConfigRecord>;
  /** Newest first across all of `ownerIds`, `limit` at most, only ids below `before` when given. */
  list(ownerIds: string[], options: { limit: number; before?: string }): Promise<ConfigRecord[]>;
  /**
   * The owner ids with at least one record that start with `prefix` (compared as text, never as a pattern),
   * each once, sorted, `limit` at most. A read across owners, like ranking: only ever called with the prefix of
   * one project's own owner ids (`scopedOwnerPrefix`), to list that project's scopes. It returns names, no record.
   */
  ownersWithPrefix(prefix: string, limit: number): Promise<string[]>;
}

// ---------------------------------------------------------------------------
// Object storage
// ---------------------------------------------------------------------------

/**
 * The same contract as the website's `src/lib/server/storage.ts`
 * (`ObjectStorage`), minus the optional members nothing here uses yet
 * (ranges, presigned URLs, multipart), so its S3 driver drops in unchanged.
 * Keys are `/`-separated; an empty, `.` or `..` segment is refused.
 */
export interface ObjectStorage {
  /** Upload (overwrite) an object. Throws on failure. */
  put(key: string, data: Buffer, contentType?: string, options?: { signal?: AbortSignal }): Promise<void>;
  /** Download an object. Returns null when the key does not exist. */
  /**
   * `etag` (ours, not the website's): the SHA-256 the caller expects the content to have. It is a
   * hint for a cache in front of storage, which may answer from memory only when it holds exactly
   * that content; plain storage ignores it. The caller still verifies what it gets.
   */
  get(key: string, options?: { signal?: AbortSignal; etag?: string }): Promise<Buffer | null>;
  /**
   * Best-effort delete; missing keys are not an error. A delete removes the object for good: on a bucket that keeps
   * versions, every version and delete marker of the key too (`src/s3/storage.ts`).
   */
  del(keys: string[]): Promise<void>;
  /**
   * Confirm every delete (every version, as `del`) or throw, for durable garbage-collection queues (the website's
   * driver has it too).
   */
  delStrict?(keys: string[]): Promise<void>;
  /** Size of an object, or null when it does not exist. */
  head?(key: string, options?: { signal?: AbortSignal }): Promise<{ size: number; etag?: string | null } | null>;
  /** Provider + bucket label for logs/health. */
  describe(): string;
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export interface RateLimitDecision {
  limited: boolean;
  retryAfterSeconds: number;
}

export interface RateLimiter {
  /**
   * Counts a request for `subject` against `limit` per `windowMs`. It costs
   * `cost` (a positive integer, default 1): a request that does the work of
   * several (a batch) spends as many. A refused request still counts.
   */
  check(subject: string, limit: number, windowMs: number, cost?: number): Promise<RateLimitDecision>;
}

// ---------------------------------------------------------------------------
// Usage per project
// ---------------------------------------------------------------------------

/** One project's usage, as the website's `project_usage_daily` counts it for every service. */
export interface UsageCounts {
  requests: number;
  /** Answered 2xx or 3xx. */
  accepted: number;
  /** Answered 4xx: refused by a rule (a limit, a key, a body). A 5xx is ours and counts as neither. */
  rejected: number;
  /** Request body bytes received. */
  bytes: number;
}

/**
 * Counts each request of a project, by the project id the identity service resolved (never a player, a key or
 * anything of the request beyond its answer's status and its body's size). `record` never waits and never fails a
 * request: an implementation keeps the counts and reports them on its own time (`src/website/usage.ts`).
 */
export interface UsageMeter {
  record(projectId: string, request: { status: number; bytes: number }): void;
  /**
   * One function call the studio's endpoint answered ("an answered call"): with
   * a result, or `refused` with the studio's own code. `bytes` is the arguments' size as JSON. A call refused by us
   * before the endpoint, or one the endpoint failed or did not answer in time, is never one. Reported as service
   * `functions`, apart from the requests (which count it too, as a request).
   *
   * A hosted call is metered by attempt instead:
   * every invoke that may have run counts, timeouts and unreadable answers too (`answered: false`, neither accepted nor
   * refused), with `hostedMs`, how long it took. A refusal of the platform before the code ran is not an attempt.
   */
  recordFunctionCall(projectId: string, call: { refused: boolean; bytes: number; answered?: boolean; hostedMs?: number }): void;
}

/**
 * The owner id a project's file download counts are kept under: `project:<id>`, the project's own owner id (rows from
 * before scopes), which no scope's owner id is. Every scope of the project counts together, and a purged project's
 * counts go with its other rows (`projectOwnerRange` in src/purge.ts finds the table by its `owner_id`).
 */
export function fileDownloadOwner(projectId: string): string {
  return `project:${projectId}`;
}

/** Bytes to add to one project's month of file downloads: `month` is the UTC month, `YYYY-MM`. */
export interface FileDownloadCount {
  projectId: string;
  month: string;
  bytes: number;
}

/**
 * The bytes of player files each project served per UTC month, every scope together, shared by every instance
 * (`maxFileDownloadBytesPerProjectMonth`). Addressed by the project's owner id
 * (`fileDownloadOwner`) and the month, with no player: it is about the project, like `project_file_bytes`, and holds a
 * number only. The app keeps its counts in memory and adds them in batches (`createFileDownloadBudget` in
 * src/file-downloads.ts), so no download waits on a write.
 */
export interface FileDownloadStore {
  /**
   * Adds each entry's bytes to its project's month, atomically: adds from any number of instances at once all count.
   * At most one entry per project and month in a call. A call that fails may still have added (a commit whose answer
   * was lost): sent again, it then counts twice, which only ever counts more.
   */
  add(entries: readonly FileDownloadCount[]): Promise<void>;
  /** The bytes counted for the project's month; 0 when none were. */
  total(projectId: string, month: string): Promise<number>;
}

/**
 * Whether a project's month still allows cloud code calls: each plan includes some, and the free projects of one
 * account share a ceiling (the website owns plans). `scope` says which allowance was
 * used up. Past it, calls are refused (429 `function_quota_exceeded`) until `resetsAt`.
 */
export type FunctionAllowanceVerdict =
  /**
   * `unverified`: not the website's answer now (it could not answer: the last answer kept, or allowed with none). Calls
   * to a studio's endpoint go on; PurrNet-hosted calls, which we pay for, are then held to a bounded allowance per
   * process (`HOSTED_UNVERIFIED_CALLS_PER_HOUR`, 503 `hosting_allowance_unavailable` past it), never to none. It is no
   * word on the website's gate either: a call grant does not act on it (503 `function_allowance_unavailable`), nor does a schedule's or rule's run.
   */
  | { allowed: true; unverified?: true; compute?: HostedComputeMonth }
  /**
   * A month used up. `unverified`: the answer left `backendServes` out, or it is the last answer kept through an outage,
   * so the gate is unknown (a grant waits).
   */
  | { allowed: false; scope: "project" | "account"; used: number; limit: number; resetsAt: string; unverified?: true }
  /**
   * The project is deleted on the website (the 30 days before its purge) or gone: none of its cloud code runs, hosted or
   * a studio's endpoint (403 `project_deleted`), whatever its month says. A website of before it never says so.
   */
  | { allowed: false; deleted: true }
  /**
   * The project's `backend` service lapsed on the website: the project is read-only and its code writes, so none of it
   * runs (403 `backend_service_lapsed`) until the studio renews the service. A website of before it never says so.
   */
  | { allowed: false; lapsed: true }
  /**
   * The website's gate does not let the backend serve the project (`backendServes: false`: never enabled, or
   * switched off), what `resolve` refuses for every key as `backend_not_enabled`. Access, not billing: none of
   * its code runs and no grant of it acts (403 `backend_not_enabled`) until it is served again. An answer without
   * `backendServes` (a website of before it) is read as the month only and marked `unverified`: no word on the gate.
   */
  | { allowed: false; notServed: true };

/**
 * The project's PurrNet-hosted compute this month (a hard stop at 10 times the
 * fair-use line), in milliseconds of hosted attempts (`hostedMs`), and the ceiling the website set for its plan. At or
 * past `limit`, hosted calls are refused (429 `hosting_compute_exceeded`) until `resetsAt`; a studio's own endpoint
 * never is. A verdict without it (a website of before the ceiling) knows no ceiling: hosted calls are then held to the
 * per-process fallback, as when the website does not answer, never to none.
 */
export type HostedComputeMonth = {
  used: number;
  limit: number;
  resetsAt: string;
  /**
   * The account's hosted compute this month across its projects on the plan, and their shared ceiling, when the website
   * answers one (`accountHostedCompute`): `limit` above is then at most what the account has left. Said in the refusal.
   */
  account?: { used: number; limit: number };
  /** A site admin suspended hosting for the project or its account: hosted calls are refused (403 `hosting_suspended`). */
  suspended?: true;
};

/**
 * Asked before each call that would reach a studio's endpoint, for the project the caller resolved to. Without one
 * (local identity: no plans), there is no limit. An implementation that cannot get an answer gives its last one, or
 * allows: this is billing, not a security boundary, and an outage of ours must not stop a studio's game.
 */
export interface FunctionAllowance {
  check(projectId: string): Promise<FunctionAllowanceVerdict>;
  /** The month in full, read fresh (the Admin API's usage read); null when it cannot be read now. */
  month(projectId: string): Promise<FunctionMonth | null>;
  /**
   * The website's word on the project, read fresh, for a GitHub deploy (`requireDeployToken`), which holds no key the
   * website resolves. Unlike `check` this is a security boundary and fails closed: null when the website cannot answer
   * (or the answer is malformed), and a deploy is then refused (503 `deploy_check_unavailable`). Left out: the same.
   */
  standing?(projectId: string): Promise<ProjectStanding | null>;
}

/**
 * What the website says of a project apart from its month: `deleted` (the 30 days before its purge, or gone), `lapsed`
 * (its `backend` service paused, canceled or expired: read-only), `suspended` (a site admin suspended its hosting),
 * `serves` (the website's gate lets the backend serve it: open and enabled, or lapsed; false when it is
 * never enabled or switched off, what `resolve` refuses as `backend_not_enabled`).
 */
export type ProjectStanding = { deleted: boolean; lapsed: boolean; suspended: boolean; serves: boolean };

/**
 * The website's limits on PurrNet hosting (3 hosted scopes per project, 5 hosted
 * projects per free account), which it owns with the plans. `limit` names the one that refused, `allowed` its number.
 */
export type HostingAdmissionVerdict =
  /** `reservation`: the id that holds the place (null from a website of before reservations). */
  | { admitted: true; reservation: string | null }
  /**
   * `hosting_suspended` (allowed 0): a site admin suspended hosting for the project or its account. `account_too_new`
   * (allowed = hours): a free project whose owner's account is younger than that.
   */
  | { admitted: false; limit: "scopes_per_project" | "projects_per_account" | "hosting_suspended" | "account_too_new"; allowed: number }
  /** Another request is turning the same scope on right now, under its own reservation. */
  | { admitted: false; busy: true };

/**
 * Asked when the admin key first turns hosting on for a scope, the one moment a scope becomes hosted, whatever turned
 * it on (an admin key, the dashboard, the MCP server). Unlike `FunctionAllowance` this one fails closed: `admit` throws
 * when it cannot answer and nothing is turned on (503), since the limits are what keeps one free account from running
 * a fleet of functions. Without one (local identity: no plans), every scope is admitted.
 *
 * A place is held by a reservation id (`hr_...`) the backend makes and keeps with the scope's hosting setting, for as
 * long as hosted code may serve in the scope (hosting on, or a hosted registry live after it was turned off). A release
 * names it, so a request that lost a race never gives back the place of the one that won.
 */
export interface HostingAdmission {
  /**
   * Takes the scope's place for `reservation`, or answers which limit refuses it. A place the same reservation holds is
   * admitted again; one another request is taking right now is `busy`.
   */
  admit(projectId: string, scope: string, reservation: string): Promise<HostingAdmissionVerdict>;
  /**
   * Gives the scope's place back, only while `reservation` holds it (null: a place from before reservations). Called
   * once nothing hosted serves in the scope, or when turning it on failed after `admit`. Never throws.
   */
  release(projectId: string, scope: string, reservation: string | null): Promise<void>;
}

/**
 * What the check after a hosted deploy did (the studio is told about every automatic
 * rollback): `rolled_back_automatically` with the version made live again, or `check_failed` when the broken version
 * stayed live, `reason` saying why (`BrokenAfterDeployReason` in `src/hosting/versions.ts`). `broken_live` (the live
 * check, outside those 10 minutes, of a scope with real calls in the last hour): the live version failed two pings in a
 * row, `reason` "live_check_failed", `rolledBackTo` null, `at` when it was marked (`HostingLiveAlertStore`), so every
 * resend of one event carries the same `at`. Names and versions only, never what the code or the platform said.
 */
export interface HostingNotice {
  projectId: string;
  scope: string;
  kind: "rolled_back_automatically" | "check_failed" | "broken_live";
  brokenVersion: string;
  rolledBackTo: string | null;
  reason: string;
  at: string;
}

/** A stored notice's kind as a notice's: the three this code writes, anything else the one that names no rollback. */
export function hostingNoticeKind(kind: string): HostingNotice["kind"] {
  return kind === "rolled_back_automatically" || kind === "broken_live" ? kind : "check_failed";
}

/**
 * What one try to tell the website came to: `delivered` (it took it, a repeat it already had included), `retry` (it
 * could not take it now: down, a timeout, a 5xx, a 401 while secrets rotate), `refused` (it never will: a body it
 * refuses, so trying again changes nothing).
 */
export type HostingNoticeOutcome = "delivered" | "retry" | "refused";

/**
 * Tells the studio (the website mails the project's owner, `src/website/hosting-notice.ts`). One try per `send`, which
 * never throws for the website's failures; the app keeps the notice in a `HostingNoticeStore` and tries again until it
 * is delivered, refused or a day old. A failure never undoes or stops the rollback (the versions answer and the history
 * keep it). Without one (local identity: no website, no owner to mail), nothing is kept or sent.
 */
export interface HostingNotices {
  send(notice: HostingNotice): Promise<HostingNoticeOutcome>;
}

/**
 * What operators are told (the website posts its ops alert): a project's stored data at 80% or 100% of its bound,
 * the database at 80% or 100% of its capacity, or payments of a project's store going wrong. Numbers and the project id
 * only, never anything stored.
 */
export type OpsNotice =
  | { kind: "project_data"; projectId: string; bytes: number; maxBytes: number; level: 80 | 100 }
  | { kind: "database_size"; bytes: number; capacityBytes: number; level: 80 | 100 }
  | { kind: "payments"; projectId: string; provider: string; problem: PaymentsProblem };

/**
 * - `mismatch`: a payment was not what its checkout asked for (a store's notice read wrong, or tampering).
 * - `store_failing`: the store keeps failing or answering something unexpected.
 * - `notifications_refused`: notifications keep failing the store's signature check (a wrong secret: nothing is granted).
 * - `notifications_failing`: we keep failing to act on notifications that checked out.
 */
export type PaymentsProblem = "mismatch" | "store_failing" | "notifications_refused" | "notifications_failing";

/** Sends an `OpsNotice`; true when it was taken. Never throws: a notice is best effort and never fails a write. */
export interface OpsNotices {
  send(notice: OpsNotice): Promise<boolean>;
}

/**
 * A purged project's rows, everywhere in the stores' database (the website's teardown after a purge): every row of every table with an owner id that is one of the project's (`projectOwnerRange` in
 * `src/purge.ts`), whatever the store, the records that otherwise outlive an account included. Tables are found from
 * the schema, so a table added later is covered. One per database, not a method per store: one place that cannot miss a
 * table. Queued file objects are the sweep's (their bytes go first) and count as remaining until it removed them.
 */
export interface ProjectPurge {
  /**
   * Deletes at most `budget` rows of the project; answers how many it deleted and how many are left (0: all gone).
   * `until` (epoch ms, wall clock): no batch starts after it (one always runs, so every call makes progress).
   */
  purge(projectId: string, budget: number, until?: number): Promise<{ removed: number; remaining: number }>;
  /**
   * The same for a publisher's data (`publisher:<id>:scope:<scope>`, every scope), which belongs to no project: at most
   * `budget` rows a call, and how many are left. The website asks for it when it deletes the publisher's account.
   */
  purgePublisher(publisherId: string, budget: number, until?: number): Promise<{ removed: number; remaining: number }>;
}

/** A waiting notice claimed for one try (`HostingNoticeStore.claimDue`). */
export interface HostingNoticeClaim {
  ownerId: string;
  notice: HostingNotice;
  /** Tries made before this one. */
  attempts: number;
  /** Proves this claim in `retry` and `finish`: another instance that claims it after the lease ran out holds another. */
  token: string;
}

/**
 * The notices of the check after a hosted deploy still to be sent to the website: kept in the stores' database, so a
 * restart or another instance sends what one could not. One per owner and broken version (the website's own key for
 * one mail), names and versions only, nothing about a player. `claimDue` reads across owners: the sender acts for no
 * request. A claim moves the notice's due time to its lease's end, so a claim whose instance stopped is tried again then.
 */
export interface HostingNoticeStore {
  /** Keeps `notice` for `ownerId`, due at `dueAt`. False when one for the same broken version is already kept (unchanged). */
  add(ownerId: string, notice: HostingNotice, dueAt: string): Promise<boolean>;
  /** Claims up to `limit` notices due at `now`, oldest due first, each leased until `leaseUntil`. */
  claimDue(now: string, leaseUntil: string, limit: number): Promise<HostingNoticeClaim[]>;
  /** Counts the try and makes the notice due at `dueAt`, while the claim still holds it. False when it was lost. */
  retry(claim: HostingNoticeClaim, dueAt: string): Promise<boolean>;
  /** Removes the notice (delivered, refused or given up), while the claim still holds it. False when it was lost. */
  finish(claim: HostingNoticeClaim): Promise<boolean>;
}

/**
 * The live check's marks: at most one per scope, naming the live
 * version found broken (two broken pings in a row) outside the 10 minutes after its deploy, and since when. The mark is
 * what keeps the owner to one mail per breakage across instances and restarts: the instance whose `mark` answers true
 * tells the studio; a healthy answer of the same version clears it, so the next breakage is told again. Written only
 * when the state changes (marked, cleared), never per call or per ping. Names and versions only.
 */
export interface HostingLiveAlertStore {
  /**
   * Marks `version` of `ownerId` broken since `since`. True when this call marked it (no mark, or one of another
   * version, replaced); false when that version is already marked (unchanged). One of several at once answers true.
   */
  mark(ownerId: string, version: string, since: string): Promise<boolean>;
  /** Clears the mark of `version`, never one of another version. True when there was one. */
  clear(ownerId: string, version: string): Promise<boolean>;
}

/**
 * A project's month of cloud code calls, as the website counts them: every scope together. Cloud code is free under
 * fair use: `project.included` is the plan's fair-use line and `project.allowed` the safety limit, 10
 * times it; `extra` is always 0 (no paid calls). `account` is what a free project's account shares, the same way.
 */
export type FunctionMonth = {
  month: string;
  resetsAt: string;
  plan: string;
  project: { used: number; allowed: number; included: number; extra: number };
  account: { used: number; allowed: number; projects: number } | null;
  allowed: boolean;
  refusedBy: "project" | "account" | null;
};

/** Adds one answered function call to a project's function counts: requests are calls, accepted results, rejected refusals. */
export function countFunctionCall(counts: UsageCounts, call: { refused: boolean; bytes: number; answered?: boolean }): void {
  counts.requests++;
  // A hosted attempt with no answer (a timeout, an unreadable answer) is a call, neither a result nor a refusal.
  if (call.answered !== false) {
    if (call.refused) counts.rejected++;
    else counts.accepted++;
  }
  counts.bytes += Number.isSafeInteger(call.bytes) && call.bytes > 0 ? call.bytes : 0;
}

/**
 * One call of a hosted function: a published version,
 * named by number, never `$LATEST` or an alias, so the code that runs is the code the registry row describes.
 */
export interface HostedInvocation {
  /** The function's name as the registry row holds it (`[A-Za-z0-9_-]`, at most 64). */
  functionName: string;
  /** The published version, a number. */
  version: string;
  /** The signed call, as JSON (the same body a studio's endpoint gets). */
  payload: string;
  /** The caller gives up after this. */
  timeoutMs: number;
  /** An answer longer than this is refused unread (`too_large`). */
  maxBytes: number;
}

/**
 * What a hosted function answered: its bytes, or that it failed (an exception or a crash). A failure's message and
 * stack are the studio's and are never kept, passed on or logged.
 */
export type HostedAnswer = { kind: "answer"; body: Buffer } | { kind: "function_error" };

/**
 * Why a hosted call has no answer. `ran` says whether the studio's code may have run: `no` when the platform refused
 * before running it (throttled, not ready, not found, a request it would not take), `maybe` otherwise.
 * - `timeout`: no answer in `timeoutMs`; it may still be running.
 * - `stopped`: the function takes no calls (reserved concurrency 0: the operator's kill switch, or the sweep).
 * - `throttled`: the platform's concurrency or rate was used up.
 * - `not_ready`: the function is inactive, pending or being changed; it can be woken.
 * - `not_found`: no such function or version.
 * - `too_large`: the answer was over `maxBytes`.
 * - `unreachable`: no connection to the platform.
 * - `failed`: anything else, ours or the platform's.
 */
/** `stopped`: the function takes no calls at all (reserved concurrency 0: the operator's kill switch or the sweep). */
export type HostedFailureReason = "timeout" | "stopped" | "throttled" | "not_ready" | "not_found" | "too_large" | "unreachable" | "failed";

export class HostedRuntimeError extends Error {
  readonly reason: HostedFailureReason;
  readonly ran: "no" | "maybe";
  constructor(reason: HostedFailureReason, ran: "no" | "maybe") {
    // The reason only: never the function's name, the payload or what the platform said.
    super(`hosted call failed: ${reason}`);
    this.name = "HostedRuntimeError";
    this.reason = reason;
    this.ran = ran;
  }
}

/**
 * Where hosted functions run (AWS Lambda in production, `src/hosting/lambda.ts`; in process for development and
 * tests, `src/local/hosting.ts`). `invoke` sends the call once and never again: a call that may have run is never
 * sent twice, whatever failed. Throws `HostedRuntimeError` and nothing else.
 */
export interface HostedRuntime {
  invoke(call: HostedInvocation): Promise<HostedAnswer>;
}

/** One file of a hosted deploy's source: a `.cs` path relative to the function's root, and its text. */
export interface HostedSourceFile {
  path: string;
  text: string;
}

/** Why a build failed, as the builder says it: a rule (`PURR00n`) or the compiler's code, where, and a message. */
export interface HostedBuildProblem {
  file: string | null;
  line: number | null;
  code: string;
  message: string;
}

export type HostedPublishOutcome =
  | {
      ok: true;
      /** The published version, a number. */
      version: string;
      /** The functions our compile found (validated again by the backend before anything goes live). */
      functions: unknown[];
      /** The runtime baseline it was built at. */
      baseline: number;
      /**
       * How long the platform lets one call of this version run, in whole seconds (its Lambda timeout): a call the
       * backend gave up on holds its places until then. Absent from a platform that
       * does not say (a deployer of before, the dev host): `HOSTED_PLATFORM_TIMEOUT_SECONDS`, the longest.
       */
      timeoutSeconds?: number;
    }
  | { ok: false; problems: HostedBuildProblem[] }
  /**
   * The scope's function is still being made (its network interface takes minutes the first time, or after 14 idle
   * days): nothing was published; the platform carries on, and a deploy shortly after goes through.
   */
  | { ok: false; preparing: true };

/** The platform answered nothing usable (unreachable, refused, broke): ours, never the studio's. Says nothing more. */
export class HostingPlatformError extends Error {
  constructor() {
    super("the hosting platform failed");
    this.name = "HostingPlatformError";
  }
}

/**
 * Where hosted functions are built and published (the builder and deployer functions in the hosting account;
 * a fake in tests). It never makes a version live: the backend does, by saving the registry that names it, after its
 * own ping. Every method throws `HostingPlatformError` and nothing else.
 */
export interface HostingPlatform {
  /**
   * Compiles the source with the fixed references and rules, packages it with our wrapper and the scope's signing key
   * (the key is the backend's, never shown to the studio), and publishes it as a new version of
   * `functionName` (created on its first deploy). Build problems are an answer, not an error.
   */
  publish(request: {
    functionName: string;
    files: HostedSourceFile[];
    sourceSha256: string;
    signingKey: { id: string; secret: string };
  }): Promise<HostedPublishOutcome>;
  /** Deletes published versions no longer kept (or never made live). */
  deleteVersions(functionName: string, versions: string[]): Promise<void>;
  /**
   * Reconciles the function's versions with `keep`, the versions the scope keeps: every published version below the
   * newest kept one that `keep` does not name is deleted, so one whose deletion failed earlier goes now. A version newer than every kept one is another deploy's, not saved yet: never touched. Absent where
   * nothing outlives the process (the dev host).
   */
  prune?(functionName: string, keep: string[]): Promise<void>;
  /** The lowest baseline a version may run at: a rollback below it is refused. */
  baseline(): number;
  /**
   * The daily sweep: every hosted function not in `keep` is capped to 0, and deleted a day after; one
   * capped earlier and named again gets its calls back. Absent where nothing outlives the process (the dev host).
   */
  sweep?(keep: string[]): Promise<HostedSweepOutcome>;
  /**
   * Deletes a hosted function at once, with every version and alias: for a purged project's teardown, whose scopes
   * never come back, instead of the sweep's cap and the day after it. `functionName` is `hostedFunctionName` of an
   * owner id the backend tore down, never a name from a request. One already gone is done. Absent where nothing
   * outlives the process (the dev host).
   */
  deleteFunction?(functionName: string): Promise<void>;
}

/** What one sweep did: functions capped, deleted, given back, and not capped this time (the deployer caps few per run). */
export interface HostedSweepOutcome {
  capped: number;
  deleted: number;
  restored: number;
  heldBack: number;
  /** Functions whose tags could not be read: left alone this run, never taken for unmarked. */
  skipped: number;
}

/**
 * The hosted calls open now, shared by every instance (Valkey, `src/valkey/open-calls.ts`; in process for one machine,
 * `src/local/open-calls.ts`). A hosted call's grant works only while its call is open:
 * code that keeps the grant past its call's answer gets nothing more. Keyed by the call id only, which is random and
 * names no player. Every method throws when the store cannot answer: never "open" from a guess.
 */
export interface OpenCallStore {
  /** Marks a call open for `ttlMs` at most (its grant's life); the call is not made if this throws. */
  open(callId: string, ttlMs: number): Promise<void>;
  /**
   * Opens a hosted call of the scope `ownerId` (as `open`) only while fewer than `limit` of that scope's admitted calls
   * are open, in one atomic step shared by every instance: the per-scope cap on calls at once.
   * False at the limit, and nothing is opened. A call never released stops counting at `ttlMs`.
   */
  admit(ownerId: string, callId: string, ttlMs: number, limit: number): Promise<boolean>;
  /** Ends an admitted call: closed (as `close`), and its place in its scope given back. */
  release(ownerId: string, callId: string): Promise<void>;
  /**
   * Marks a call closed: it answered, failed or timed out. An admitted call closed without `release` keeps its place in
   * its scope until its `ttlMs` runs out: a call given up on while the platform may still run it.
   */
  close(callId: string): Promise<void>;
  isOpen(callId: string): Promise<boolean>;
}

/**
 * The egress proxy's count of what each project's tunnels moved in a UTC month: one count
 * every proxy task shares, kept through a task's restart, so the monthly budget is the project's and not one task's
 * since it started. The app never uses it: it is the proxy's own (`src/proxy-main.ts`). Holds a project id, a month and
 * a byte count, nothing about a player. Both methods throw when the ledger cannot answer: the proxy then refuses new
 * tunnels (fail closed), never lets them through uncounted.
 */
/**
 * One batch of a proxy task's bytes for one project and month: `writer`
 * names the task (16 lowercase hex, random per process), `seq` (a whole number above 0) grows with each batch the task
 * sends. A batch is sent again unchanged until the ledger answers, and the ledger counts a writer's batch only when its
 * `seq` is above the newest it counted for that project and month: an add whose answer was lost is never counted twice.
 */
export type EgressBatch = { writer: string; seq: number };

export interface EgressLedger {
  /**
   * Adds `bytes` (a whole number above 0) to the project's month in one atomic step, unless `batch` (or a later one of
   * its writer) was already counted there, and answers the total either way.
   */
  add(projectId: string, month: string, bytes: number, batch: EgressBatch): Promise<number>;
  /** The project's total for the month, 0 when nothing was added. */
  read(projectId: string, month: string): Promise<number>;
}

/** Adds one request to a project's counts. */
export function countRequest(counts: UsageCounts, request: { status: number; bytes: number }): void {
  counts.requests++;
  if (request.status >= 200 && request.status < 400) counts.accepted++;
  else if (request.status >= 400 && request.status < 500) counts.rejected++;
  counts.bytes += Number.isSafeInteger(request.bytes) && request.bytes > 0 ? request.bytes : 0;
}
