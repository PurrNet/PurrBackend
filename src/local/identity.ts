import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { claimVerdict, reservedUntilOf } from "../names.ts";
import { PLAYER_NAME_POOL } from "../policy.ts";
import { cooldownUntil, isFailure, NameTakenError, PLAYER_ENTITY, RenameCooldownError } from "../ports.ts";
import type { AccountOperations, Failure, IdentityService, LinkedIdentity, Player, PlayerNaming, ProjectContext, Session } from "../ports.ts";
import { scopedOwnerId } from "../scope.ts";
import { transaction } from "./sqlite.ts";

// A self-contained copy of the website's player identity (`player-auth/`):
// same providers, same credential fields, same player ids for the same
// device id or username, same 48-hex session tokens with a fixed 7-day life.
// A game that signs in against this behaves the same against the website.

const scryptAsync = promisify(scrypt) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN_HEX_RE = /^[a-f0-9]{48}$/;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,32}$/;
const MIN_PASSWORD = 6;
const MAX_PASSWORD = 128;
const MAX_DISPLAY_NAME = 64;
const MAX_LINKS_PER_PLAYER = 10;

/**
 * A proven sign-in. `register` is set for a username registered by this request: the credential is written by calling
 * it (false: the username was taken meanwhile), once the caller has decided to keep it.
 */
type Identity = {
  playerId: string;
  displayName: string;
  provider: string;
  register?: () => boolean;
  /**
   * Whether the proof still holds: the credential it was checked against is still there, unchanged. Asked again inside
   * the transaction that issues the session, since a deletion or an unlinking may have removed it meanwhile.
   */
  holds?: () => boolean;
};
// The sign-in's credential or link changed between checking it and issuing the session (a concurrent deletion or
// unlinking): no session is issued, and signing in again answers from what is there now.
const SIGN_IN_CHANGED: Failure = {
  error: "This sign-in changed while it was being checked (its account was deleted or it was unlinked). Sign in again.",
  status: 409,
  code: "sign_in_changed",
};
// Usernames are public handles, chosen to be unique: saying one is taken tells nothing the name did not (as the website).
const USERNAME_TAKEN: Failure = {
  error: 'That username is already taken in this project: pick another, or sign in with mode "login" if it is yours.',
  status: 409,
  code: "username_taken",
};
const INVALID_KEY: Failure = {
  error: "This API key is not valid: unknown, mistyped or removed. Use a project key listed in PURR_BACKEND_LOCAL_PROJECTS on this backend.",
  status: 401,
  code: "invalid_api_key",
};

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  return `${salt}:${(await scryptAsync(password, salt, 64)).toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const derived = await scryptAsync(password, salt, 64);
  const expected = Buffer.from(hash, "hex");
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

function displayNameFrom(credentials: Record<string, unknown>): string | null {
  // Cleaned as a rename is (`cleanDisplayName` in app.ts): control characters would let a name break a log line or a
  // chat row. What is left is cut to the limit rather than refused, as the website does at sign-in.
  const raw = credentials.displayName;
  const name = typeof raw === "string" ? raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_DISPLAY_NAME).trim() : "";
  return name.length > 0 ? name : null;
}

/** A project key that starts with this is a standalone hosting key (deploy, roll back, versions, logs). */
export const STANDALONE_HOSTING_PREFIX = "akh_";

export interface LocalIdentityOptions {
  db: DatabaseSync;
  /**
   * Project key → project id. Any key listed here is a valid project; one that starts with `sk_` is a secret key, with
   * `ak_` an admin key, with `akh_` a standalone hosting key.
   */
  projects: Map<string, string>;
  /**
   * Project id → the publisher (owning account) it belongs to, or null for
   * "not known". A project not listed belongs to the publisher `local`, so
   * with nothing configured every local project shares publisher data.
   */
  publishers?: Map<string, string | null>;
  /** The sign-ins accepted; default every one. Another known one is refused as the website refuses it. */
  providers?: readonly string[];
  now?: () => Date;
}

/** A provider name as the caller sent it, quoted, when it is a plain name; otherwise not repeated (as the website). */
function quotedProvider(provider: string): string {
  return /^[A-Za-z0-9:._-]{1,32}$/.test(provider) ? `"${provider}"` : "This sign-in provider";
}

function providerNotEnabled(provider: string): Failure {
  return {
    error: `Sign-in provider ${quotedProvider(provider)} is not enabled for this backend. Add it to PURR_BACKEND_LOCAL_PROVIDERS.`,
    status: 403,
    code: "provider_not_enabled",
  };
}

export function createLocalIdentity(options: LocalIdentityOptions): IdentityService {
  const { db, projects } = options;
  const now = options.now ?? (() => new Date());
  const publisherOf = (projectId: string): string | null =>
    options.publishers?.has(projectId) ? (options.publishers.get(projectId) ?? null) : "local";

  const selectSession = db.prepare(
    `SELECT player_id, display_name, provider, expires_at FROM player_sessions
     WHERE token_hash = ? AND owner_id = ? AND expires_at > ?`
  );
  const insertSession = db.prepare(
    `INSERT INTO player_sessions (token_hash, owner_id, player_id, display_name, provider, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  const deleteExpiredSessions = db.prepare("DELETE FROM player_sessions WHERE expires_at <= ?");
  const upsertAccount = db.prepare(
    `INSERT INTO player_accounts (owner_id, player_id, display_name, provider, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (owner_id, player_id) DO UPDATE
       SET display_name = excluded.display_name, last_seen_at = excluded.last_seen_at`
  );
  const selectAccountName = db.prepare(
    "SELECT display_name FROM player_accounts WHERE owner_id = ? AND player_id = ?"
  );
  /** The account's incarnation: when its row was made (a deleted account's next one under the same id is another). */
  const selectAccountBorn = db.prepare("SELECT created_at FROM player_accounts WHERE owner_id = ? AND player_id = ?");
  const selectLink = db.prepare("SELECT player_id FROM player_identities WHERE owner_id = ? AND identity_id = ?");
  const selectCredential = db.prepare(
    "SELECT password_hash, player_id, display_name FROM player_credentials WHERE owner_id = ? AND username = ?"
  );
  const insertCredential = db.prepare(
    `INSERT INTO player_credentials (owner_id, username, password_hash, player_id, display_name, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
  );

  // Players' display names, when the project keeps them unique: claims in the stores' `name_claims` table (the same
  // database), pool `PLAYER_NAME_POOL`, entity id `PLAYER_ENTITY`. Only ever read and written inside a transaction.
  const selectNameClaim = db.prepare("SELECT player_id, entity_id, reserved_until FROM name_claims WHERE owner_id = ? AND pool = ? AND name_key = ?");
  const deleteNameClaim = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND pool = ? AND name_key = ?");
  const releaseHeldName = db.prepare(
    "DELETE FROM name_claims WHERE owner_id = ? AND pool = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NULL"
  );
  // One reservation per account at most: a player renaming again and again never squats more than one old name.
  const dropReservedNames = db.prepare(
    "DELETE FROM name_claims WHERE owner_id = ? AND pool = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NOT NULL"
  );
  const reserveHeldName = db.prepare(
    "UPDATE name_claims SET reserved_until = ? WHERE owner_id = ? AND pool = ? AND player_id = ? AND entity_id = ? AND reserved_until IS NULL"
  );
  const insertNameClaim = db.prepare(
    "INSERT INTO name_claims (owner_id, pool, name_key, player_id, entity_id, claimed_at, reserved_until, generation, write_id) VALUES (?, ?, ?, ?, ?, ?, NULL, '', '')"
  );
  const deleteAccountNames = db.prepare("DELETE FROM name_claims WHERE owner_id = ? AND player_id = ?");
  const deleteReservedName = db.prepare(
    "DELETE FROM name_claims WHERE owner_id = ? AND pool = ? AND name_key = ? AND player_id = ? AND reserved_until IS NOT NULL"
  );
  // The account's last own rename, for its cooldown (`PlayerNaming.cooldownMs`).
  const selectAccountRenamed = db.prepare("SELECT display_name, renamed_at FROM player_accounts WHERE owner_id = ? AND player_id = ?");
  const updateRenamedAt = db.prepare("UPDATE player_accounts SET renamed_at = ? WHERE owner_id = ? AND player_id = ?");

  /**
   * The name an existing account's sign-in under `asked` may take: `asked` when the player may rename themselves now,
   * else the name it has. A sign-in never fails over a name.
   */
  function signInName(stored: { display_name: string; renamed_at: string | null }, asked: string, names: PlayerNaming): string {
    if (asked === stored.display_name) return asked;
    if (!names.selfRename || cooldownUntil(stored.renamed_at, names.at, names.cooldownMs) !== null) return stored.display_name;
    return asked;
  }

  /** Whether the player may hold the name with this key: no claim, their own, or one no live account holds. */
  function nameFree(ownerId: string, playerId: string, key: string, at: string): boolean {
    const claim = selectNameClaim.get(ownerId, PLAYER_NAME_POOL, key) as
      | { player_id: string; entity_id: string; reserved_until: string | null }
      | undefined;
    if (!claim) return true;
    const live = selectAccountBorn.get(ownerId, claim.player_id) !== undefined;
    const stored = { playerId: claim.player_id, entityId: claim.entity_id, reservedUntil: claim.reserved_until };
    return claimVerdict(stored, { playerId, entityId: PLAYER_ENTITY }, at, live) === "free";
  }

  /** The player takes the name (checked free); the name they held before is released, or kept for them a while. */
  function takeName(ownerId: string, playerId: string, key: string, names: PlayerNaming) {
    deleteNameClaim.run(ownerId, PLAYER_NAME_POOL, key);
    const until = reservedUntilOf(names.at, names.releaseAfterMs);
    if (until === null) {
      releaseHeldName.run(ownerId, PLAYER_NAME_POOL, playerId, PLAYER_ENTITY);
    } else {
      dropReservedNames.run(ownerId, PLAYER_NAME_POOL, playerId, PLAYER_ENTITY);
      reserveHeldName.run(until, ownerId, PLAYER_NAME_POOL, playerId, PLAYER_ENTITY);
    }
    insertNameClaim.run(ownerId, PLAYER_NAME_POOL, key, playerId, PLAYER_ENTITY, names.at);
  }

  /**
   * The name a signing-in account ends up with, its claim taken: the one asked for when it is free; else an existing
   * account's own name (claimed when free: a duplicate from before the flag stays unclaimed), else the asked-for name
   * with a short suffix from the player id, else `Player_<hash>`. Never refuses.
   */
  function settleName(ownerId: string, playerId: string, asked: string, names: PlayerNaming): string {
    const stored = (selectAccountName.get(ownerId, playerId) as { display_name: string } | undefined)?.display_name;
    const tag = sha256(`${ownerId}\n${playerId}`);
    const candidates = [asked];
    if (stored !== undefined) candidates.push(stored);
    else candidates.push(`${asked.slice(0, MAX_DISPLAY_NAME - 6).trim()} #${tag.slice(0, 4)}`, `Player_${tag.slice(0, 8)}`);
    for (const name of candidates) {
      const key = names.keyOf(name);
      if (key === null || !nameFree(ownerId, playerId, key, names.at)) continue;
      takeName(ownerId, playerId, key, names);
      return name;
    }
    // Every candidate held by someone else: an old account keeps its name unclaimed, as before the flag.
    return stored ?? candidates[candidates.length - 1];
  }

  /** The credential a password was checked against is still the username's: same hash, same account. */
  function credentialHolds(ownerId: string, username: string, passwordHash: string, playerId: string): boolean {
    const current = selectCredential.get(ownerId, username) as { password_hash: string; player_id: string } | undefined;
    return current !== undefined && current.password_hash === passwordHash && current.player_id === playerId;
  }

  // An unknown username is verified against this, so it costs the same
  // scrypt as a wrong password and the timing does not reveal which it was.
  const unknownUserHash = `${randomBytes(16).toString("hex")}:${randomBytes(64).toString("hex")}`;

  const providers: Record<string, (ownerId: string, credentials: Record<string, unknown>) => Promise<Identity | Failure>> = {
    "system-uuid": async (ownerId, credentials) => {
      const deviceId = credentials.deviceId;
      if (typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > 128) {
        return { error: "deviceId must be a string between 1-128 characters", status: 400 };
      }
      // Hashed so the raw device id is never exposed to other players.
      const hash = sha256(deviceId).slice(0, 24);
      const playerId = `system-uuid:${hash}`;
      const saved = selectAccountName.get(ownerId, playerId) as { display_name: string } | undefined;
      const displayName = displayNameFrom(credentials) ?? saved?.display_name ?? `Player_${hash.slice(0, 8)}`;
      return { playerId, displayName, provider: "system-uuid" };
    },

    "username-password": async (ownerId, credentials) => {
      const { username, password, mode } = credentials;
      if (typeof username !== "string" || !USERNAME_RE.test(username)) {
        return { error: "Username must be 3-32 characters (letters, numbers, underscores)", status: 400 };
      }
      if (typeof password !== "string" || password.length < MIN_PASSWORD || password.length > MAX_PASSWORD) {
        return { error: `Password must be ${MIN_PASSWORD}-${MAX_PASSWORD} characters`, status: 400 };
      }
      if (mode !== "register" && mode !== "login") {
        return { error: 'Mode must be "register" or "login"', status: 400 };
      }

      if (mode === "register") {
        const playerId = `username-password:${sha256(username).slice(0, 24)}`;
        const displayName = displayNameFrom(credentials) ?? username;
        if (selectCredential.get(ownerId, username)) return USERNAME_TAKEN;
        const passwordHash = await hashPassword(password);
        // Not written here: the caller writes it once it has decided to keep it (`register`), in its own transaction,
        // so a link that is refused never leaves the username taken.
        const register = () =>
          Number(insertCredential.run(ownerId, username, passwordHash, playerId, displayName, now().toISOString()).changes) > 0;
        const holds = () => credentialHolds(ownerId, username, passwordHash, playerId);
        return { playerId, displayName, provider: "username-password", register, holds };
      }

      const row = selectCredential.get(ownerId, username) as
        | { password_hash: string; player_id: string; display_name: string }
        | undefined;
      const valid = await verifyPassword(password, row ? row.password_hash : unknownUserHash);
      if (!row || !valid) return { error: "Invalid username or password", status: 401 };
      const holds = () => credentialHolds(ownerId, username, row.password_hash, row.player_id);
      return { playerId: row.player_id, displayName: row.display_name, provider: "username-password", holds };
    },
  };

  const enabled = Object.keys(providers).filter((name) => !options.providers || options.providers.includes(name));
  function providerFor(name: string) {
    if (!Object.hasOwn(providers, name)) {
      return {
        error: `${quotedProvider(name)} is not a sign-in provider this backend knows. Use one of ${Object.keys(providers).join(", ")}.`,
        status: 400,
        code: "unknown_provider",
      } as Failure;
    }
    return enabled.includes(name) ? providers[name] : providerNotEnabled(name);
  }

  const accounts: AccountOperations = {
    providers: () => [...enabled],

    async signIn(project, providerName, credentials, options = {}): Promise<Session | Failure> {
      const provider = providerFor(providerName);
      if (isFailure(provider)) return provider;
      const proven = await provider(project.ownerId, credentials);
      if ("error" in proven) return proven;
      // Signing up: the username is the account's from here.
      if (proven.register && !proven.register()) return USERNAME_TAKEN;

      // A linked sign-in lands on the account it was linked to, under that account's own name.
      const link = selectLink.get(project.ownerId, proven.playerId) as { player_id: string } | undefined;
      const identity = { ...proven };
      if (link) {
        const account = selectAccountName.get(project.ownerId, link.player_id) as { display_name: string } | undefined;
        identity.playerId = link.player_id;
        identity.displayName = account?.display_name ?? proven.displayName;
      }
      // The account as it is admitted: a device's sign-in has no
      // credential or link to check again, so a deletion while it waits is seen only by the account's row going.
      const bornAt = (selectAccountBorn.get(project.ownerId, identity.playerId) as { created_at: string } | undefined)?.created_at ?? null;
      // The account the sign-in lands on, before any session for it exists: a refusal (a ban) leaves none behind.
      if (options.admit) await options.admit(identity.playerId);

      const sessionToken = randomBytes(24).toString("hex");
      const createdAt = now();
      const expiresAt = new Date(createdAt.getTime() + SESSION_LIFETIME_MS).toISOString();
      const issued = transaction(db, (): boolean => {
        // Checked again where the session is written: a deletion or an unlinking since the checks above (the password's
        // hashing and `admit` both wait) removed the credential or the link, and the sign-in no longer proves this account.
        if (proven.holds && !proven.holds()) return false;
        const linkNow = selectLink.get(project.ownerId, proven.playerId) as { player_id: string } | undefined;
        if (linkNow?.player_id !== link?.player_id) return false;
        // The account it was admitted for, still: one that existed then and is gone or made again since was deleted
        // while the sign-in waited, and the session would land on the id's next account unadmitted. (An account that
        // did not exist then and does now is another first sign-in's: the same new account, not a deletion.)
        if (bornAt !== null) {
          const bornNow = (selectAccountBorn.get(project.ownerId, identity.playerId) as { created_at: string } | undefined)?.created_at ?? null;
          if (bornNow !== bornAt) return false;
        }
        // In the step that writes the account, so two sign-ins never both take a free name, nor a rename its cooldown twice.
        const names = options.names;
        const before = names
          ? (selectAccountRenamed.get(project.ownerId, identity.playerId) as { display_name: string; renamed_at: string | null } | undefined)
          : undefined;
        if (names) {
          // An existing account's sign-in under another name is the player's own rename.
          if (before) identity.displayName = signInName(before, identity.displayName, names);
          if (names.unique) identity.displayName = settleName(project.ownerId, identity.playerId, identity.displayName, names);
        }
        deleteExpiredSessions.run(createdAt.toISOString());
        insertSession.run(
          sha256(sessionToken),
          project.ownerId,
          identity.playerId,
          identity.displayName,
          identity.provider,
          createdAt.toISOString(),
          expiresAt
        );
        upsertAccount.run(
          project.ownerId,
          identity.playerId,
          identity.displayName,
          identity.provider,
          createdAt.toISOString(),
          createdAt.toISOString()
        );
        if (names && before && identity.displayName !== before.display_name) updateRenamedAt.run(names.at, project.ownerId, identity.playerId);
        return true;
      });
      if (!issued) return SIGN_IN_CHANGED;
      const { register: _register, holds: _holds, ...signedIn } = identity;
      return { sessionToken, ...signedIn, expiresAt };
    },

    async rename(project, playerId, displayName, names, own = false) {
      return transaction(db, (): boolean => {
        const account = selectAccountRenamed.get(project.ownerId, playerId) as { display_name: string; renamed_at: string | null } | undefined;
        if (!account) return false;
        // The same name exactly: nothing to change, and no cooldown to wait out or restart.
        if (account.display_name === displayName) return true;
        const at = names?.at ?? now().toISOString();
        // The player's own rename waits out the cooldown, decided in the step that writes it.
        const until = own && names ? cooldownUntil(account.renamed_at, at, names.cooldownMs) : null;
        if (until !== null) throw new RenameCooldownError(until);
        const key = names?.unique ? names.keyOf(displayName) : null;
        if (names && key !== null) {
          if (!nameFree(project.ownerId, playerId, key, names.at)) throw new NameTakenError();
          takeName(project.ownerId, playerId, key, names);
        }
        for (const table of ["player_accounts", "player_sessions", "player_credentials"]) {
          db.prepare(`UPDATE ${table} SET display_name = ? WHERE owner_id = ? AND player_id = ?`).run(
            displayName,
            project.ownerId,
            playerId
          );
        }
        if (own) updateRenamedAt.run(at, project.ownerId, playerId);
        return true;
      });
    },

    async nameHolder(project, key, at) {
      const claim = selectNameClaim.get(project.ownerId, PLAYER_NAME_POOL, key) as
        | { player_id: string; entity_id: string; reserved_until: string | null }
        | undefined;
      if (!claim) return null;
      const account = selectAccountName.get(project.ownerId, claim.player_id) as { display_name: string } | undefined;
      // A claim holds while its account lives; a reservation only until it runs out.
      if (!account) return null;
      if (claim.reserved_until !== null && Date.parse(claim.reserved_until) <= Date.parse(at)) return null;
      return { playerId: claim.player_id, entityId: claim.entity_id, reservedUntil: claim.reserved_until, displayName: account.display_name };
    },

    async releaseReservation(project, playerId, key) {
      return Number(deleteReservedName.run(project.ownerId, PLAYER_NAME_POOL, key, playerId).changes) > 0;
    },

    async nameRecord(project, playerId) {
      const account = selectAccountRenamed.get(project.ownerId, playerId) as { renamed_at: string | null } | undefined;
      type Row = { name_key: string; entity_id: string; claimed_at: string; reserved_until: string | null };
      const rows = db
        .prepare(
          "SELECT name_key, entity_id, claimed_at, reserved_until FROM name_claims WHERE owner_id = ? AND pool = ? AND player_id = ? ORDER BY claimed_at, name_key"
        )
        .all(project.ownerId, PLAYER_NAME_POOL, playerId) as Row[];
      return {
        renamedAt: account?.renamed_at ?? null,
        names: rows.map((r) => ({ pool: PLAYER_NAME_POOL, key: r.name_key, entityId: r.entity_id, claimedAt: r.claimed_at, reservedUntil: r.reserved_until })),
      };
    },

    async deleteAccount(project, playerId) {
      transaction(db, () => {
        // Every way in goes with the account: its links, and the credentials that existed only as links.
        const linked = db.prepare("SELECT identity_id FROM player_identities WHERE owner_id = ? AND player_id = ?").all(project.ownerId, playerId) as { identity_id: string }[];
        for (const { identity_id } of linked) {
          db.prepare("DELETE FROM player_credentials WHERE owner_id = ? AND player_id = ?").run(project.ownerId, identity_id);
        }
        for (const table of ["player_identities", "player_accounts", "player_sessions", "player_credentials"]) {
          db.prepare(`DELETE FROM ${table} WHERE owner_id = ? AND player_id = ?`).run(project.ownerId, playerId);
        }
        // Its names go with it, free for anyone at once.
        deleteAccountNames.run(project.ownerId, playerId);
      });
    },

    async listLinks(project, playerId): Promise<LinkedIdentity[]> {
      const rows = db
        .prepare("SELECT identity_id, provider, created_at FROM player_identities WHERE owner_id = ? AND player_id = ? ORDER BY created_at, identity_id")
        .all(project.ownerId, playerId) as { identity_id: string; provider: string; created_at: string }[];
      return [
        { identityId: playerId, provider: playerId.slice(0, playerId.indexOf(":")), primary: true, linkedAt: null },
        ...rows.map((row) => ({ identityId: row.identity_id, provider: row.provider, primary: false, linkedAt: row.created_at })),
      ];
    },

    async link(project, playerId, providerName, credentials): Promise<boolean | Failure> {
      const provider = providerFor(providerName);
      if (isFailure(provider)) return provider;
      // Proven to the provider first, exactly as for signing in.
      const identity = await provider(project.ownerId, credentials);
      if ("error" in identity) return identity;
      if (identity.playerId === playerId) return false;

      return transaction(db, (): boolean | Failure => {
        const inUse: Failure = {
          error: "That sign-in already has an account of its own. Sign in with it to use that account; accounts cannot be merged.",
          status: 409,
          code: "identity_in_use",
        };
        const existing = selectLink.get(project.ownerId, identity.playerId) as { player_id: string } | undefined;
        if (existing) return existing.player_id === playerId ? false : inUse;
        if (selectAccountName.get(project.ownerId, identity.playerId)) return inUse;
        const { n } = db.prepare("SELECT COUNT(*) AS n FROM player_identities WHERE owner_id = ? AND player_id = ?").get(project.ownerId, playerId) as { n: number };
        if (n >= MAX_LINKS_PER_PLAYER) {
          return { error: `An account can have at most ${MAX_LINKS_PER_PLAYER} linked sign-in methods`, status: 403, code: "too_many_links" };
        }
        // A username registered for this link is written only now, with the link, in the same transaction.
        if (identity.register && !identity.register()) return USERNAME_TAKEN;
        db.prepare("INSERT INTO player_identities (owner_id, identity_id, player_id, provider, created_at) VALUES (?, ?, ?, ?, ?)").run(
          project.ownerId,
          identity.playerId,
          playerId,
          identity.provider,
          now().toISOString()
        );
        return true;
      });
    },

    async unlink(project, playerId, identityId): Promise<boolean | Failure> {
      if (identityId === playerId) {
        return { error: "The sign-in this account was created with cannot be unlinked", status: 409, code: "primary_identity" };
      }
      return transaction(db, () => {
        const removed = db
          .prepare("DELETE FROM player_identities WHERE owner_id = ? AND identity_id = ? AND player_id = ?")
          .run(project.ownerId, identityId, playerId);
        if (Number(removed.changes) === 0) return false;
        // A linked username and password existed only as a way into this account.
        db.prepare("DELETE FROM player_credentials WHERE owner_id = ? AND player_id = ?").run(project.ownerId, identityId);
        return true;
      });
    },
  };

  return {
    describe: () => `local (${projects.size} project key${projects.size === 1 ? "" : "s"})`,

    async resolve({ apiKey, scope, sessionToken }) {
      const projectId = projects.get(apiKey);
      if (!projectId) return INVALID_KEY;
      const project: ProjectContext = {
        projectId,
        scope,
        ownerId: scopedOwnerId(projectId, scope),
        publisherId: publisherOf(projectId),
      };

      let player: Player | null = null;
      if (sessionToken && TOKEN_HEX_RE.test(sessionToken)) {
        const row = selectSession.get(sha256(sessionToken), project.ownerId, now().toISOString()) as
          | { player_id: string; display_name: string; provider: string; expires_at: string }
          | undefined;
        if (row) {
          player = {
            playerId: row.player_id,
            displayName: row.display_name,
            provider: row.provider,
            expiresAt: row.expires_at,
          };
        }
      }
      // A standalone hosting key: the operator's stand-in for the website's per-request hosting grants, on a deployment
      // without the website. It is a hosting credential only (requireHostingGrant), never a player's or a server's key.
      if (apiKey.startsWith(STANDALONE_HOSTING_PREFIX)) {
        return { project, keyType: "hosting", player: null, actor: { kind: "editor", label: "local hosting key" }, standaloneHosting: true };
      }
      // An admin key touches no player, so it is never told about one.
      if (apiKey.startsWith("ak_")) {
        // Local keys have no owner or label, and no part of a key is ever written down: a fixed name.
        return { project, keyType: "admin", player: null, actor: { kind: "admin_key", label: "local admin key" } };
      }
      return { project, keyType: apiKey.startsWith("sk_") ? "secret" : "public", player };
    },

    accounts,

    async deleteAccount({ apiKey, scope, playerId }) {
      const projectId = projects.get(apiKey);
      if (!projectId) return INVALID_KEY;
      const ownerId = scopedOwnerId(projectId, scope);
      const existed = db.prepare("SELECT 1 FROM player_accounts WHERE owner_id = ? AND player_id = ?").get(ownerId, playerId) !== undefined;
      await accounts.deleteAccount({ projectId, scope, ownerId }, playerId);
      return existed;
    },
  };
}
