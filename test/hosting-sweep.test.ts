import assert from "node:assert/strict";
import { test } from "node:test";
import { sweepHostedFunctions } from "../src/hosting/sweep.ts";
import { hostedFunctionName } from "../src/hosting/owner-name.ts";
import type { HostingPlatform } from "../src/ports.ts";

// The daily sweep: the deployer caps, then deletes, every
// hosted function no registry names. The backend's part is the list of names to keep, and it must be whole.

function platformSeeing() {
  const sent: string[][] = [];
  const platform = {
    async sweep(keep: string[]) {
      sent.push(keep);
      return { capped: 0, deleted: 0, restored: 0, heldBack: 0 };
    },
  } as unknown as HostingPlatform;
  return { platform, sent };
}

test("the sweep keeps the function of every scope that keeps hosted versions", async () => {
  const owners = ["project:p1:scope:production", "project:p2:scope:editor"];
  const { platform, sent } = platformSeeing();
  const outcome = await sweepHostedFunctions({ hostedOwners: async () => owners }, platform);
  assert.deepEqual(outcome, { capped: 0, deleted: 0, restored: 0, heldBack: 0 });
  assert.deepEqual(sent, [owners.map(hostedFunctionName)]);
});

test("no sweep runs when the store cannot say which scopes are hosted: a short list would stop games", async () => {
  const { platform, sent } = platformSeeing();
  await assert.rejects(sweepHostedFunctions({ hostedOwners: async () => Promise.reject(new Error("down")) }, platform));
  assert.deepEqual(sent, []);
});

test("a platform without a sweep (the local dev host) sweeps nothing", async () => {
  const outcome = await sweepHostedFunctions({ hostedOwners: async () => [] }, {} as HostingPlatform);
  assert.equal(outcome, null);
});
