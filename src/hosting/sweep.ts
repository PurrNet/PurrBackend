import type { FunctionSettingsStore, HostedSweepOutcome, HostingPlatform } from "../ports.ts";
import { hostedFunctionName } from "./owner-name.ts";

// The daily sweep. The deployer caps every hosted function no
// registry names, deletes it a day later, and gives back one named again; the backend says which names to keep. A list
// that is short would stop games, so it is the store's whole answer or no sweep at all.

/**
 * One sweep, or null where the platform has none. Throws, and sends nothing, when the store cannot answer.
 *
 * The list is read before the sweep, so a scope hosted again while it runs is not in it and its old function may be
 * capped. When anything was capped the list is read again, and a name added since is given back by a second sweep at
 * once instead of the next day's. That one keeps the names of both lists: it is there to give back, so a scope that
 * left meanwhile waits for the next day.
 */
export async function sweepHostedFunctions(
  settings: Pick<FunctionSettingsStore, "hostedOwners">,
  platform: HostingPlatform
): Promise<HostedSweepOutcome | null> {
  if (!platform.sweep) return null;
  const names = async () => new Set((await settings.hostedOwners()).map(hostedFunctionName));
  const kept = await names();
  const first = await platform.sweep([...kept]);
  if (first.capped === 0) return first;
  const now = await names();
  if ([...now].every((name) => kept.has(name))) return first;
  const second = await platform.sweep([...new Set([...kept, ...now])]);
  return {
    capped: first.capped + second.capped,
    deleted: first.deleted + second.deleted,
    restored: first.restored + second.restored,
    heldBack: second.heldBack,
    skipped: second.skipped,
  };
}
