// Battle passes: the rules of a claim, shared by the app and the stores. A
// pass is defined in the item catalog (`passes`, items.ts) for a season of the calendar (seasons.ts); a holder's
// progress is a seasonal stat's value in that season, read by the app; what is claimed is decided by `decideClaim`
// inside the store's atomic step, against the claims recorded.

import { MAX_INSTANCES_PER_REQUEST, MAX_ITEM_COUNT } from "./items.ts";
import { type InventoryGrant, type InventoryOperation, type SeasonClaim, type SeasonTierClaim, type SeasonTrack } from "./ports.ts";

export { claimsCloseAt } from "./seasons.ts";

/**
 * Whether a holder's stored row of a season's pass (its `expiresAt`; null: a row that is not timed, or none) means
 * the pass is held for a claim at `at`: active now, or held until the season's end (the claim days after it).
 */
export function passHeld(expiresAt: string | null | undefined, at: string, endsAt: string): boolean {
  if (expiresAt === null || expiresAt === undefined) return false;
  const until = Date.parse(expiresAt);
  return until > Date.parse(at) || until >= Date.parse(endsAt);
}

/** The key of one tier's track among a holder's claims. */
export function claimKey(tier: number, track: SeasonTrack): string {
  return `${tier}\n${track}`;
}

export type ClaimRefusal =
  | { refused: "tier_claimed"; tier: number }
  | { refused: "pass_required"; tier: number }
  | { refused: "claim_too_large"; limit: number }
  | { refused: "out_of_range"; index: number; item: string };

/**
 * What is left to claim of `claim`, given the holder's claims of the season (`claimed`, by `claimKey`) and whether
 * they hold the pass: a tier's free rewards once, and its premium ones once while the pass is held (claimed free
 * without it, the premium ones wait). Named tiers are refused whole when one has nothing left (`tier_claimed`), or
 * only premium rewards without the pass (`pass_required`). The rewards are summed by item into one `claim` operation
 * each, in the order first named, so `applyInventory` sees each item once; more than `MAX_INSTANCES_PER_REQUEST`
 * instances created in all is `claim_too_large`, and a sum past 2^53 - 1 is `out_of_range`.
 */
export function decideClaim(
  claim: SeasonClaim,
  claimed: ReadonlySet<string>,
  held: boolean
): { ok: true; operations: InventoryOperation[]; records: SeasonTierClaim[] } | ClaimRefusal {
  const records: SeasonTierClaim[] = [];
  const totals = new Map<string, { grant: InventoryGrant; amount: bigint }>();
  const add = (grants: InventoryGrant[]) => {
    for (const grant of grants) {
      const total = totals.get(grant.item);
      if (total) total.amount += BigInt(grant.amount);
      else totals.set(grant.item, { grant, amount: BigInt(grant.amount) });
    }
  };
  for (const { tier, free, premium } of claim.tiers) {
    const freeOpen = free !== undefined && !claimed.has(claimKey(tier, "free"));
    const premiumOpen = premium !== undefined && !claimed.has(claimKey(tier, "premium"));
    if (claim.named && !freeOpen && !(premiumOpen && held)) {
      return premiumOpen ? { refused: "pass_required", tier } : { refused: "tier_claimed", tier };
    }
    if (freeOpen) {
      add(free);
      records.push({ tier, track: "free" });
    }
    if (premiumOpen && held) {
      add(premium);
      records.push({ tier, track: "premium" });
    }
  }
  let instances = 0n;
  const operations: InventoryOperation[] = [];
  for (const [index, { grant, amount }] of [...totals.values()].entries()) {
    if (amount > BigInt(MAX_ITEM_COUNT)) return { refused: "out_of_range", index, item: grant.item };
    if (grant.instanced) instances += amount;
    const operation: InventoryOperation = { op: "claim", item: grant.item, amount: Number(amount), maxStack: grant.maxStack, ref: claim.season };
    if (grant.duration !== undefined) operation.duration = grant.duration;
    if (grant.instanced) operation.instanced = grant.instanced;
    operations.push(operation);
  }
  if (instances > BigInt(MAX_INSTANCES_PER_REQUEST)) return { refused: "claim_too_large", limit: MAX_INSTANCES_PER_REQUEST };
  return { ok: true, operations, records };
}
