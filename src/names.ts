// Names players see: leaderboard names, entity names and the keys unique names are compared by.
//
// One cleaning for every name a player shows to others, so a name never looks like more, or less, than what it
// says; and one key for comparing two names, so "Ash", "ASH", "Ａｓｈ" and "A\u200bsh" are one name to a pool that
// keeps names unique, while each keeps the spelling its player typed.

/**
 * Control characters, and the invisible ones that reorder or hide text: direction marks, overrides and isolates,
 * zero-width characters, the Mongolian vowel separator and the byte order mark.
 */
const HIDDEN_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** The most characters a shown name keeps. */
export const MAX_NAME_LENGTH = 64;

/** A name as shown to other players: one line, without hidden characters, trimmed, bounded; null when nothing is left. */
export function cleanName(value: unknown): string | null {
  const name = typeof value === "string" ? value.replace(HIDDEN_RE, "").trim().slice(0, MAX_NAME_LENGTH) : "";
  return name || null;
}

/** A claim on a name as a store reads it in the step that wants the name (`EntityNaming` in ports.ts). */
export interface StoredClaim {
  playerId: string;
  entityId: string;
  /** Set on a reservation: until when (ISO time). */
  reservedUntil: string | null;
}

/**
 * Whether a holder may take a name another claim is on, decided by every store the same way: `taken` when the claim
 * is someone else's and live, else `free` (the claim is the holder's own, or stale, and is taken over). A reservation is
 * live until it runs out, and never against its own player; any other claim is live while its entity is registered.
 */
export function claimVerdict(
  claim: StoredClaim,
  holder: { playerId: string; entityId: string },
  at: string,
  registered: boolean
): "taken" | "free" {
  if (claim.playerId === holder.playerId && claim.entityId === holder.entityId) return "free";
  if (claim.reservedUntil !== null) return claim.playerId !== holder.playerId && Date.parse(claim.reservedUntil) > Date.parse(at) ? "taken" : "free";
  return registered ? "taken" : "free";
}

/** When a name released at `at` stops being reserved, or null when it is freed at once. */
export function reservedUntilOf(at: string, releaseAfterMs: number): string | null {
  return releaseAfterMs > 0 ? new Date(Date.parse(at) + releaseAfterMs).toISOString() : null;
}

/**
 * Every character that has no look of its own (Unicode's default-ignorable code points: soft hyphens, joiners,
 * variation selectors, tag characters and the like) and every run of white space: neither may tell two names apart.
 */
const IGNORED_RE = /\p{Default_Ignorable_Code_Point}/gu;
const SPACE_RE = /\s+/gu;

/**
 * The key two names are compared by in a pool that keeps names unique: compatibility-normalized (NFKC: full-width
 * and other look-alike forms become the plain ones), without hidden or ignorable characters, white space runs made
 * one space, and case-folded. Two names with the same key are the same name.
 */
export function nameKey(name: string): string {
  const once = name.replace(HIDDEN_RE, "").normalize("NFKC").replace(IGNORED_RE, "").replace(SPACE_RE, " ").trim();
  // Lowercasing can make a string that is no longer normalized (and the other way round): normalize once more.
  return once.toLowerCase().normalize("NFKC").toLowerCase();
}
