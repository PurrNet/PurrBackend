import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createMemoryOpenCalls, MAX_OPEN_CALLS } from "../src/local/open-calls.ts";
import { createValkeyClient } from "../src/valkey/client.ts";
import { admittedCallsKey, createValkeyOpenCalls, openCallKey } from "../src/valkey/open-calls.ts";
import { openCallStoreContract } from "./contracts.ts";

// The hosted calls open now: the memory store here, the
// Valkey one against a real Valkey in production.test.ts (`npm run test:integration`).

openCallStoreContract("memory open calls", () => {
  let at = 1_000_000;
  return {
    store: createMemoryOpenCalls(() => at),
    wait: async (ms) => {
      at += ms;
    },
  };
});

test("memory open calls: past the most calls open at once, a new one is refused, never an old one dropped", async () => {
  let at = 0;
  const store = createMemoryOpenCalls(() => at);
  for (let i = 0; i < MAX_OPEN_CALLS; i++) await store.open(`call_${i}`, 10_000);
  await assert.rejects(store.open("call_new", 10_000));
  assert.equal(await store.isOpen("call_0"), true, "the first is still open");
  at += 10_000;
  await store.open("call_new", 10_000);
  assert.equal(await store.isOpen("call_new"), true, "room again once they ended");
});

test("a Valkey key never contains the call id, and has one short shape", () => {
  const key = openCallKey("purr-backend:", "call_abcdefghijklmnop");
  assert.match(key, /^purr-backend:call:[0-9a-f]{40}$/);
  assert.doesNotMatch(key, /abcdef/);
});

const clients: ReturnType<typeof createValkeyClient>[] = [];
after(() => {
  for (const c of clients) c.close();
});

test("valkey open calls without a Valkey: every operation throws, never a guess", async () => {
  // Port 1 on loopback: nothing listens, the connect is refused.
  const client = createValkeyClient({ url: "redis://127.0.0.1:1", tls: "off", connectTimeoutMs: 500 });
  clients.push(client);
  const store = createValkeyOpenCalls(client, { prefix: "test:" });
  await assert.rejects(store.open("call_abc", 1000));
  await assert.rejects(store.isOpen("call_abc"));
  await assert.rejects(store.close("call_abc"));
  await assert.rejects(store.admit("project:p:scope:s", "call_abc", 1000, 5));
  await assert.rejects(store.release("project:p:scope:s", "call_abc"));
});

test("a scope's Valkey key never contains the owner id, and has one short shape", () => {
  const key = admittedCallsKey("purr-backend:", "project:secret-project:scope:production");
  assert.match(key, /^purr-backend:admitted:[0-9a-f]{40}$/);
  assert.doesNotMatch(key, /secret-project/);
});
