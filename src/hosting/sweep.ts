import type { FunctionSettingsStore, HostedSweepOutcome, HostingPlatform } from "../ports.ts";
import { hostedFunctionName } from "./owner-name.ts";

// The daily sweep. The deployer caps every hosted function no
// registry names, deletes it a day later, and gives back one named again; the backend says which names to keep. A list
// that is short would stop games, so it is the store's whole answer or no sweep at all.

/** One sweep, or null where the platform has none. Throws, and sends nothing, when the store cannot answer. */
export async function sweepHostedFunctions(
  settings: Pick<FunctionSettingsStore, "hostedOwners">,
  platform: HostingPlatform
): Promise<HostedSweepOutcome | null> {
  if (!platform.sweep) return null;
  const owners = await settings.hostedOwners();
  return platform.sweep([...new Set(owners.map(hostedFunctionName))]);
}
