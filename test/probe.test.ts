import assert from "node:assert/strict";
import { test } from "node:test";
import { failureLabel, formatReport, measure, parseRounds, percentile, type ProbeTarget } from "../src/probe.ts";
import { ValkeyUnavailableError } from "../src/valkey/client.ts";

// The latency probe's arithmetic and report, with fake targets and a fake clock. The real targets (database, bucket,
// Valkey, website) are wired in src/probe-main.ts and run on a deployed machine (README, "Regions").

/** A clock that each call to a target moves forward by the next of `steps` milliseconds. */
function steppedTarget(name: string, steps: number[], clock: { at: number }): ProbeTarget {
  let i = 0;
  return {
    name,
    label: `${name}-label`,
    async once() {
      clock.at += steps[i++] ?? 0;
    },
  };
}

test("the first call is reported apart and the rest give min, median, p95 and max", async () => {
  const clock = { at: 0 };
  // First (connection setup) 300 ms, then 10..1 ms.
  const target = steppedTarget("db", [300, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], clock);
  const [result] = await measure([target], { rounds: 10, now: () => clock.at });
  assert.equal(result.first, 300);
  assert.equal(result.samples, 10);
  assert.equal(result.failures, 0);
  assert.equal(result.min, 1);
  assert.equal(result.median, 5);
  assert.equal(result.p95, 10);
  assert.equal(result.max, 10);
});

test("a failing call is counted and named by its code, never its message", async () => {
  let calls = 0;
  const target: ProbeTarget = {
    name: "bucket",
    label: "s3:example",
    async once() {
      calls++;
      if (calls % 2 === 0) {
        throw Object.assign(new Error("connect failed for https://user:hunter2@example/"), { code: "ECONNREFUSED" });
      }
    },
  };
  const [result] = await measure([target], { rounds: 4, now: () => 0 });
  assert.equal(result.failures, 2);
  assert.equal(result.samples, 2);
  assert.equal(result.failure, "ECONNREFUSED");
  assert.doesNotMatch(formatReport([result], "iad"), /hunter2/);
});

test("a target that never answers is cut off by the timeout and counted as failed", async () => {
  const target: ProbeTarget = { name: "valkey", label: "valkey", once: () => new Promise(() => {}) };
  const [result] = await measure([target], { rounds: 1, timeoutMs: 20 });
  assert.equal(result.failures, 2); // the first call and the one round
  assert.equal(result.samples, 0);
  assert.equal(result.median, null);
  assert.equal(result.failure, "timeout");
});

test("targets are measured one after another, never at the same time", async () => {
  let running = 0;
  let most = 0;
  const target = (name: string): ProbeTarget => ({
    name,
    label: name,
    async once() {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 1));
      running--;
    },
  });
  await measure([target("a"), target("b"), target("c")], { rounds: 3 });
  assert.equal(most, 1);
});

test("the round count is bounded", () => {
  assert.equal(parseRounds(undefined), 20);
  assert.equal(parseRounds("50"), 50);
  for (const bad of ["0", "201", "-1", "1.5", "ten", ""]) assert.throws(() => parseRounds(bad), /rounds/);
});

test("percentiles are nearest-rank over the sorted samples", () => {
  assert.equal(percentile([5, 1, 3], 0.5), 3);
  assert.equal(percentile([1, 2, 3, 4], 0.5), 2);
  assert.equal(percentile([1, 2, 3, 4], 0.95), 4);
  assert.equal(percentile([], 0.5), null);
});

test("a failure label is a short code or error name and nothing else", () => {
  assert.equal(failureLabel(Object.assign(new Error("secret text"), { code: "ETIMEDOUT" })), "ETIMEDOUT");
  assert.equal(failureLabel(new TypeError("secret text")), "TypeError");
  assert.equal(failureLabel("secret text"), "error");
  assert.equal(failureLabel(Object.assign(new Error("x"), { code: "has spaces and secret" })), "Error");
});

test("a Valkey failure is labelled by what went wrong, not as a bare Error", () => {
  assert.equal(failureLabel(new ValkeyUnavailableError("connect timed out")), "connect_timed_out");
  assert.equal(failureLabel(new ValkeyUnavailableError("authentication refused")), "authentication_refused");
  assert.equal(new ValkeyUnavailableError("x").name, "ValkeyUnavailableError");
});

test("the report names the region, each target and its numbers", () => {
  const report = formatReport(
    [{ name: "database", label: "postgres", first: 120.4, samples: 20, failures: 0, min: 1.2, median: 2.5, p95: 4, max: 9 }],
    "iad",
  );
  assert.match(report, /region iad/);
  assert.match(report, /database/);
  assert.match(report, /postgres/);
  assert.match(report, /2\.5/);
});
