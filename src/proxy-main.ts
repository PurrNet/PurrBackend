// The egress proxy's entry point (`npm run proxy`): a third program beside the service and the latency probe. It opens
// nothing of the backend's: no store of the backend's, no key but the egress public key. Its one AWS permission is its
// own ledger table (GetItem, UpdateItem), through the ECS task role (src/proxy/egress-proxy.ts, src/aws/egress-ledger.ts).

import { containerCredentials, createAwsEgressLedger } from "./aws/egress-ledger.ts";
import { createMemoryEgressLedger } from "./local/egress-ledger.ts";
import { createEgressProxy, loadProxyConfig } from "./proxy/egress-proxy.ts";

const config = loadProxyConfig(process.env);
const ledger = config.ledger
  ? createAwsEgressLedger({ table: config.ledger.table, region: config.ledger.region, credentials: containerCredentials(process.env) })
  : createMemoryEgressLedger();
const proxy = createEgressProxy({ publicKey: config.publicKey, refused: config.refused, limits: config.limits, ledger });
proxy.listen(config.port, config.host, () => {
  console.log(
    `[proxy] egress proxy on ${config.host}:${config.port}, ${config.refused.length} refused ranges, per project ${config.limits.connectionsAtOnce} at once and ${config.limits.connectionsPerMinute} a minute, ` +
      `month counted ${config.ledger ? `in ${config.ledger.table}` : "in this process's memory"}`
  );
});

// ECS kills the task 30 s after SIGTERM (its default stop timeout): everything below is done by 27 s.
const STOP_DEADLINE_MS = 27_000;
/** Tunnels end with their tokens (seconds): past this the flush starts while the last ones still run. */
const TUNNELS_WAIT_MS = 15_000;

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    const stopAt = Date.now() + STOP_DEADLINE_MS;
    let leaving = false;
    // What the last tunnels moved reaches the shared ledger before the task goes: a restart never forgets it. The flush
    // keeps sending (a failed batch again, as it was) until everything is added or the deadline, and logs what is left.
    const leave = () => {
      if (leaving) return;
      leaving = true;
      void proxy
        .flushLedger(Math.max(1_000, stopAt - Date.now()))
        .catch(() => false)
        .finally(() => process.exit(0));
    };
    proxy.close(leave);
    setTimeout(leave, TUNNELS_WAIT_MS).unref();
  });
}
