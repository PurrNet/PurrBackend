// `npm run probe [-- --rounds N]`: the latency probe's composition root, next to `main.ts`. It reads the same
// configuration as the service and times one small call to each service the backend depends on, from wherever it
// runs. Run it on a deployed machine (`fly ssh console -C "npm run probe"`) to see what a request pays per hop in
// that region; README, "Regions".
//
// Nothing here writes or reads anything of a player: the database answers `SELECT 1`, the bucket a HEAD of a key no
// object has, Valkey a PING, and the website a resolve without a question (refused with 400 after the shared secret is
// checked, before any lookup). The report names services by their `describe()`, never by a URL with credentials.

import { randomBytes } from "node:crypto";
import { loadConfig } from "./config.ts";
import { formatReport, measure, parseRounds, type ProbeTarget } from "./probe.ts";
import { createS3ObjectStorage } from "./s3/storage.ts";
import { createValkeyClient } from "./valkey/client.ts";

function roundsArgument(argv: string[]): string | undefined {
  const at = argv.indexOf("--rounds");
  if (at === -1) return undefined;
  return argv[at + 1] ?? "";
}

const rounds = parseRounds(roundsArgument(process.argv.slice(2)));
const config = loadConfig(process.env);
const region = process.env.FLY_REGION?.trim() || "unknown (not on Fly)";

const targets: ProbeTarget[] = [];
const closers: Array<() => unknown> = [];
const skipped: string[] = [];

if (config.database) {
  const { openPostgresPool } = await import("./postgres/pool.ts");
  // One connection: the probe times round trips, not the pool.
  const pool = await openPostgresPool({ ...config.database, poolMax: 1 }, "purrnet-backend-probe");
  closers.push(() => pool.end());
  targets.push({
    name: "database",
    label: `postgres (${config.database.pooler === "transaction" ? "transaction pooler" : "direct"})`,
    async once() {
      await pool.query("SELECT 1");
    },
  });
} else {
  skipped.push("database (SQLite on this machine)");
}

if (config.s3) {
  // The bucket itself, without the memory cache the service puts in front of it.
  const bucket = createS3ObjectStorage(config.s3);
  const head = bucket.head;
  if (!head) throw new Error("the S3 storage has no head()");
  // Outside `players/` (objectKey), so it can never name a player's object; it does not exist and is never written.
  const missing = `probe/${randomBytes(16).toString("hex")}`;
  targets.push({
    name: "bucket",
    label: bucket.describe(),
    async once(signal) {
      if ((await head(missing, { signal })) !== null) throw new Error("the probe's key exists");
    },
  });
} else {
  skipped.push("bucket (a folder on this machine)");
}

if (config.valkey) {
  // A short timeout of its own would make a slow Valkey look like a failing one: the probe's timeout cuts it off.
  const valkey = createValkeyClient({ url: config.valkey.url, tls: config.valkey.tls, commandTimeoutMs: 5_000 });
  closers.push(() => valkey.close());
  targets.push({
    name: "valkey",
    label: valkey.describe(),
    async once() {
      const reply = await valkey.command(["PING"]);
      if (reply !== "PONG") throw new Error("unexpected reply");
    },
  });
} else {
  skipped.push("valkey (rate limits in memory)");
}

if (config.identity.mode === "website") {
  // The path the service's sign-in check takes (src/website/identity.ts): on the website a non-primary machine replays
  // it to the primary region, so this is the full trip a resolve pays, without the lookup.
  const endpoint = new URL("/api/internal/backend/resolve", config.identity.websiteUrl).toString();
  const sharedSecret = config.identity.sharedSecret;
  targets.push({
    name: "website",
    label: `${new URL(config.identity.websiteUrl).host} resolve`,
    async once(signal) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${sharedSecret}`, "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal,
      });
      await response.body?.cancel().catch(() => {});
      // 400: the secret was accepted and the empty question refused. Anything else is not the trip being measured.
      if (response.status !== 400) throw Object.assign(new Error("unexpected status"), { code: `status_${response.status}` });
    },
  });
} else {
  skipped.push("website (local identity)");
}

console.log(`[probe] ${rounds} rounds per target`);
if (skipped.length) console.log(`[probe] not measured: ${skipped.join(", ")}`);
const results = await measure(targets, { rounds });
console.log(formatReport(results, region));
await Promise.allSettled(closers.map((close) => close()));
// Not process.exit: fetch's keep-alive sockets are still closing, and exiting under them aborts Node on Windows.
process.exitCode = results.some((r) => r.failures > 0) ? 1 : 0;
