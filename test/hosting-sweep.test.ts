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

/** A store whose scopes change between reads, and a deployer that answers each sweep in turn. */
function changingWhileSwept(reads: string[][], answers: { capped: number; restored: number }[]) {
  const sent: string[][] = [];
  let read = 0;
  const settings = { hostedOwners: async () => reads[Math.min(read++, reads.length - 1)] };
  const platform = {
    async sweep(keep: string[]) {
      const answer = answers[sent.length];
      sent.push(keep);
      return { deleted: 0, heldBack: 0, skipped: 0, ...answer };
    },
  } as unknown as HostingPlatform;
  return { settings, platform, sent };
}

const OLD = "project:p1:scope:production";
const NEW = "project:p2:scope:production";

test("a scope hosted again while the sweep capped its function gets its calls back at once, not a day later", async () => {
  const { settings, platform, sent } = changingWhileSwept([[OLD], [NEW]], [{ capped: 1, restored: 0 }, { capped: 0, restored: 1 }]);
  const outcome = await sweepHostedFunctions(settings, platform);
  // Names of both lists: one that left meanwhile waits for the next day's sweep.
  assert.deepEqual(sent, [[hostedFunctionName(OLD)], [OLD, NEW].map(hostedFunctionName)]);
  assert.deepEqual(outcome, { capped: 1, deleted: 0, restored: 1, heldBack: 0, skipped: 0 });
});

test("one sweep is enough when no scope was added meanwhile, or nothing was capped", async () => {
  const same = changingWhileSwept([[OLD, NEW], [OLD]], [{ capped: 1, restored: 0 }]);
  await sweepHostedFunctions(same.settings, same.platform);
  assert.equal(same.sent.length, 1);
  const nothingCapped = changingWhileSwept([[OLD], [OLD, NEW]], [{ capped: 0, restored: 0 }]);
  await sweepHostedFunctions(nothingCapped.settings, nothingCapped.platform);
  assert.equal(nothingCapped.sent.length, 1);
});
