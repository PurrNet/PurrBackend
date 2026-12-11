import type { FriendEntry, FriendLimits, FriendState, FriendWrite, FriendWriteResult } from "./ports.ts";

// What a friend change does to the two rows between two players. Every store (memory, SQLite, PostgreSQL) reads
// the rows and counts inside its own atomic step and calls this, so the rules are written once and every store
// decides the same way.

/** One side's row as the stores hold it. `followingSince`: a follow kept under a waiting request (`FriendEntry`). */
export interface FriendRow {
  state: FriendState;
  since: string;
  followingSince: string | null;
}

/** What the store read in its atomic step, before the change. */
export interface FriendSides {
  /** The player's row about the other, or null. */
  mine: FriendRow | null;
  /** The other's row about the player, or null; null too when their side is closed. */
  theirs: FriendRow | null;
  /** The other's account is being deleted: nothing is written on their side (`FriendFences.otherGone`). */
  closed: boolean;
  /** The player's `friends` plus `outgoing` rows. */
  myFriends: number;
  /** The player's follows, those kept under a waiting request included. */
  myFollowing: number;
  /** The player's blocks, kept blocks included. */
  myBlocked: number;
  /** The other's `incoming` rows. */
  theirIncoming: number;
}

/**
 * What to write: the player's row (`mine`) and the other's (`theirs`), each a new row, null to remove it, or
 * undefined to leave it as it is; `row` is the player's row after the change. A refusal writes nothing.
 */
export type FriendPlan =
  | { ok: true; row: FriendRow; mine?: FriendRow; theirs?: FriendRow | null }
  | { ok: false; reason: Exclude<FriendWriteResult, { ok: true }>["reason"] };

export function planFriendWrite(change: FriendWrite, sides: FriendSides, limits: FriendLimits, at: string): FriendPlan {
  const { mine, theirs } = sides;
  const row = (state: FriendState, followingSince: string | null = null): FriendRow => ({ state, since: at, followingSince });
  const unchanged = (r: FriendRow): FriendPlan => ({ ok: true, row: r });
  if (change === "block") {
    if (mine?.state === "blocked") return unchanged(mine);
    if (sides.myBlocked >= limits.maxBlocked) return { ok: false, reason: "blocked_limit" };
    // Everything between the two goes, except the other's own block of the player: that is theirs to lift.
    const blocked = row("blocked");
    return { ok: true, row: blocked, mine: blocked, ...(theirs !== null && theirs.state !== "blocked" ? { theirs: null } : {}) };
  }
  // The player's own block stands until they lift it; they are told, since it is theirs.
  if (mine?.state === "blocked") return { ok: false, reason: "blocked" };
  if (mine?.state === "friends") return unchanged(mine);
  if (change === "follow") {
    if (mine?.state === "following" || (mine?.state === "outgoing" && mine.followingSince !== null)) return unchanged(mine);
    // A request received is answered first, not talked past. Only one the player can see: one waiting on the
    // other's side alone (they were blocked, or the player was full) is not the player's to learn of.
    if (mine?.state === "incoming") return { ok: false, reason: "request_waiting" };
    if (sides.myFollowing >= limits.maxFollowing) return { ok: false, reason: "following_limit" };
    // A request already sent keeps the follow under it. Only the follower's own row: nothing reaches the one followed.
    const followed = mine?.state === "outgoing" ? { ...mine, followingSince: at } : row("following");
    return { ok: true, row: followed, mine: followed };
  }
  // The other asked: asking back is accepting. The player gains a friend; the other's request was already counted.
  // A follow kept under either request is part of the friendship now.
  if (theirs?.state === "outgoing" && (change === "request" || mine?.state === "incoming")) {
    if (sides.myFriends >= limits.maxFriends) return { ok: false, reason: "friend_limit" };
    const friends = row("friends");
    return { ok: true, row: friends, mine: friends, theirs: friends };
  }
  if (change === "accept") return { ok: false, reason: "not_found" };
  // The request reaches the other only when they have room for it and did not block the player; otherwise it waits
  // on the player's side alone. Either way the answer is the same, so nothing of their side is revealed, to the
  // player or to anyone else. A follow of theirs it takes the place of is kept under it.
  const deliver = (): { theirs?: FriendRow } =>
    !sides.closed && (theirs === null || theirs.state === "following") && sides.theirIncoming < limits.maxIncoming
      ? { theirs: row("incoming", theirs?.state === "following" ? theirs.since : null) }
      : {};
  // Asking again: delivered now if it could not be before.
  if (mine?.state === "outgoing") return { ok: true, row: mine, ...deliver() };
  if (sides.myFriends >= limits.maxFriends) return { ok: false, reason: "friend_limit" };
  const asked = row("outgoing", mine?.state === "following" ? mine.since : null);
  return { ok: true, row: asked, mine: asked, ...deliver() };
}

/** A row as the player's list shows it. */
export function friendEntryOf(playerId: string, row: FriendRow): FriendEntry {
  const waiting = row.state === "outgoing" || row.state === "incoming";
  return { playerId, state: row.state, since: row.since, ...(waiting && row.followingSince !== null ? { followingSince: row.followingSince } : {}) };
}

/** Every state a row can hold (the tables' CHECK lists the same); anything else read back is nothing (`friendStateOf`). */
export const FRIEND_STATES: readonly FriendState[] = ["outgoing", "incoming", "friends", "following", "blocked"];

export function friendStateOf(value: unknown): FriendState | null {
  return FRIEND_STATES.includes(value as FriendState) ? (value as FriendState) : null;
}
