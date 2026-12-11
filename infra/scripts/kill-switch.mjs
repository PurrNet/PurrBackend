// The kill switch: reserved concurrency 0 on a hosted
// function, so it takes no calls at all, whatever the backend does. Run by an operator with their own profile; it does
// not go through the backend or the deployer, so it works when either is the problem.
//
//   node scripts/kill-switch.mjs status
//   node scripts/kill-switch.mjs stop  <projectId> <scope>
//   node scripts/kill-switch.mjs start <projectId> <scope>
//   node scripts/kill-switch.mjs stop-all
//
// A deploy never changes a function's reserved concurrency, so a stopped function stays stopped through the studio's
// deploys. A stop also tags the function `purr:stopped` (before the cap, so there is no moment it is capped unmarked):
// the daily sweep never gives back a function with that tag, even one it had capped itself (`purr:swept`) before the
// operator stopped it; it only takes its own mark off. `start` lifts the cap and then the tag. A function stopped before
// this tag existed carries none: run `stop` on it again. There is no start-all on purpose: start each one you mean to.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

const PROFILE = process.env.PURR_HOSTING_PROFILE ?? "purrnet-functions";
const REGION = "us-east-1";
const HOSTED_PREFIX = "purr-fn-";
/** infra/deployer/deployer.ts, `STOPPED_TAG` and `SWEPT_TAG`. */
const STOPPED_TAG = "purr:stopped";
const SWEPT_TAG = "purr:swept";

function aws(...args) {
  const out = execFileSync("aws", [...args, "--profile", PROFILE, "--region", REGION, "--output", "json"], { encoding: "utf8" });
  return out.trim() ? JSON.parse(out) : null;
}

/** The backend's own rule (src/hosting/owner-name.ts): never rebuilt by hand. */
function functionNameOf(projectId, scope) {
  if (!projectId || !scope) throw new Error("name the project id and the scope");
  return HOSTED_PREFIX + createHash("sha256").update(`project:${projectId}:scope:${scope}`).digest("hex").slice(0, 40);
}

function hostedFunctions() {
  const names = [];
  let marker;
  do {
    const page = aws("lambda", "list-functions", "--max-items", "50", ...(marker ? ["--starting-token", marker] : []));
    for (const f of page.Functions ?? []) if (f.FunctionName.startsWith(HOSTED_PREFIX)) names.push(f.FunctionName);
    marker = page.NextToken;
  } while (marker);
  return names;
}

function arnOf(name) {
  return aws("lambda", "get-function", "--function-name", name).Configuration.FunctionArn;
}

function stop(name) {
  // The tag first: a sweep running between the two calls sees the stop before it could give anything back.
  aws("lambda", "tag-resource", "--resource", arnOf(name), "--tags", `${STOPPED_TAG}=${new Date().toISOString()}`);
  aws("lambda", "put-function-concurrency", "--function-name", name, "--reserved-concurrent-executions", "0");
  console.log(`stopped ${name}`);
}

const [command, projectId, scope] = process.argv.slice(2);
if (command === "status") {
  for (const name of hostedFunctions()) {
    const reserved = aws("lambda", "get-function-concurrency", "--function-name", name)?.ReservedConcurrentExecutions;
    const tags = aws("lambda", "get-function", "--function-name", name).Tags ?? {};
    const state = tags[STOPPED_TAG]
      ? `STOPPED at ${tags[STOPPED_TAG]}${reserved === 0 ? "" : " (but not capped: run stop again)"}`
      : reserved === 0
        ? tags[SWEPT_TAG]
          ? `capped by the sweep at ${tags[SWEPT_TAG]}`
          : "capped, no mark (stopped before the purr:stopped tag: run stop again)"
        : "running";
    console.log(`${name}  ${state}`);
  }
} else if (command === "stop") {
  stop(functionNameOf(projectId, scope));
} else if (command === "start") {
  const name = functionNameOf(projectId, scope);
  aws("lambda", "delete-function-concurrency", "--function-name", name);
  aws("lambda", "untag-resource", "--resource", arnOf(name), "--tag-keys", STOPPED_TAG);
  console.log(`started ${name}`);
} else if (command === "stop-all") {
  for (const name of hostedFunctions()) stop(name);
} else {
  console.error("usage: kill-switch.mjs status | stop <projectId> <scope> | start <projectId> <scope> | stop-all");
  process.exit(2);
}
