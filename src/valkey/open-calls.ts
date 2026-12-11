import { createHash } from "node:crypto";
import type { OpenCallStore } from "../ports.ts";
import { checkedAdmission, checkedCall } from "../local/open-calls.ts";
import { RespError, type ValkeyClient } from "./client.ts";

// The hosted calls open now, in Valkey, so a grant made for a call on one instance is checked on any. Unlike the rate limits there is no fallback to the process: this process cannot know what another one
// opened, and answering "open" without knowing would let a grant outlive its call. When Valkey cannot answer, every
// method throws: a hosted call is not made, and a hosted grant is refused (both 503). The key expires with the grant,
// so a close that never arrived (a crash) ends there at the latest, as endpoint call grants always do.

//
// A scope's admitted calls (the per-scope cap on calls at once) are a sorted set per scope, each call scored by when it
// ends by Valkey's own clock (no instance's clock is compared with another's): one script drops the ended ones, counts,
// and adds the call and opens it only below the limit, so two instances never both take the last place. The app falls
// back to a per-process count when Valkey cannot answer (`invokeFunction`), never to no limit.

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 40);

export function openCallKey(prefix: string, callId: string): string {
  return `${prefix}call:${hash(callId)}`;
}

/** The scope's admitted calls; the owner id is hashed, so no project or scope is readable in Valkey. */
export function admittedCallsKey(prefix: string, ownerId: string): string {
  return `${prefix}admitted:${hash(ownerId)}`;
}

/** KEYS: the scope's set, the call's key. ARGV: lifetime (ms), limit, the call's member. 1 admitted, 0 at the limit. */
const ADMIT_SCRIPT = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local ttl = tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then return 0 end
redis.call('ZADD', KEYS[1], now + ttl, ARGV[3])
if redis.call('PTTL', KEYS[1]) < ttl then redis.call('PEXPIRE', KEYS[1], ttl) end
redis.call('SET', KEYS[2], '1', 'PX', ttl)
return 1
`;
const ADMIT_SHA = createHash("sha1").update(ADMIT_SCRIPT).digest("hex");

export function createValkeyOpenCalls(client: ValkeyClient, options: { prefix: string }): OpenCallStore {
  const run = async (args: string[]): Promise<unknown> => {
    const reply = await client.command(args);
    if (reply instanceof RespError) throw new Error("valkey refused the command");
    return reply;
  };
  return {
    async open(callId, ttlMs) {
      checkedCall(callId, ttlMs);
      if ((await run(["SET", openCallKey(options.prefix, callId), "1", "PX", String(ttlMs)])) !== "OK") {
        throw new Error("valkey did not record the call");
      }
    },
    async admit(ownerId, callId, ttlMs, limit) {
      checkedCall(callId, ttlMs);
      checkedAdmission(ownerId, limit);
      const keys = [admittedCallsKey(options.prefix, ownerId), openCallKey(options.prefix, callId)];
      const args = [String(ttlMs), String(limit), hash(callId)];
      let reply = await client.command(["EVALSHA", ADMIT_SHA, "2", ...keys, ...args]);
      if (reply instanceof RespError && reply.message.startsWith("NOSCRIPT")) reply = await client.command(["EVAL", ADMIT_SCRIPT, "2", ...keys, ...args]);
      if (reply !== 0 && reply !== 1) throw new Error(reply instanceof RespError ? "valkey refused the script" : "valkey answered something unexpected");
      return reply === 1;
    },
    async release(ownerId, callId) {
      checkedCall(callId);
      checkedAdmission(ownerId);
      const removed = await run(["ZREM", admittedCallsKey(options.prefix, ownerId), hash(callId)]);
      const deleted = await run(["DEL", openCallKey(options.prefix, callId)]);
      if (typeof removed !== "number" || typeof deleted !== "number") throw new Error("valkey answered something unexpected");
    },
    async close(callId) {
      checkedCall(callId);
      const reply = await run(["DEL", openCallKey(options.prefix, callId)]);
      if (typeof reply !== "number") throw new Error("valkey answered something unexpected");
    },
    async isOpen(callId) {
      checkedCall(callId);
      const reply = await run(["EXISTS", openCallKey(options.prefix, callId)]);
      if (reply !== 0 && reply !== 1) throw new Error("valkey answered something unexpected");
      return reply === 1;
    },
  };
}
