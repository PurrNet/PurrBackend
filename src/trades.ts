// Direct trade offers between two players. An offer holds nothing in escrow:
// what it gives is checked when it is made (the sender's own side), and everything again when it is accepted, in one
// atomic step over both players. `planTrade` is that check and what the move writes; every store (memory, SQLite,
// PostgreSQL) reads both players' rows inside its own step and calls it, so the rules are written once.

import { randomBytes } from "node:crypto";
import { MAX_INSTANCES_PER_HOLDER, type TradeLine, type TradeOffer, type TradeRules } from "./ports.ts";
import { MAX_ITEM_COUNT, type InventoryHistoryDraft } from "./items.ts";

/** A trade offer's id: `trd_` and 16 random bytes, base64url (as instances are `ins_`). */
export const TRADE_ID_RE = /^trd_[A-Za-z0-9_-]{22}$/;

/** A new offer id: 128 random bits, so an offer is never found by guessing its id. */
export function newTradeId(): string {
  return `trd_${randomBytes(16).toString("base64url")}`;
}

/** One side of a trade as its store read it in the trade's step: only rows of that side's generation. */
export interface TradeHolding {
  /** The side's stacks of the items the trade names (and of the instances it names), as stored. */
  stacks: ReadonlyMap<string, { count: number; held: number; heldUntil: string | null }>;
  /** The instances the trade names that this side holds. */
  instances: ReadonlyMap<string, { item: string; version: number; bound: boolean; heldUntil: string | null; data: string }>;
  /** How many instances the side holds in all, every item together. */
  instanceCount: number;
  /** What the side sent in trades today (`TradeRules.day`), of each item with a daily limit. */
  sentToday: ReadonlyMap<string, number>;
}

/** What a trade writes on one side. */
export interface TradeSidePlan {
  /** Every stack it changes: its count after (0: the row goes), and what of it is held after, until when. */
  stacks: { item: string; count: number; held: number; heldUntil: string | null }[];
  /** One entry per line moved (per instance for an instance), `trade_out` or `trade_in`. */
  history: InventoryHistoryDraft[];
  /** What the side has sent today after the trade, of each item it sent that has a daily limit. */
  sent: { item: string; amount: number }[];
}

export type TradePlan =
  /** `moves`: each instance that changes hands, to which side, and until when it is held there (null: not held). */
  | { ok: true; from: TradeSidePlan; to: TradeSidePlan; moves: { id: string; to: "from" | "to"; heldUntil: string | null }[] }
  | { ok: false; reason: "trade_unavailable" }
  | { ok: false; reason: "daily_limit"; side: "from" | "to"; item: string; limit: number };

/** Whether a hold is still running at `atMs`. */
function holding(heldUntil: string | null, atMs: number): boolean {
  return heldUntil !== null && Date.parse(heldUntil) > atMs;
}

/** What of a stack is held at `atMs` (0 once its hold is over). */
export function heldAt(stack: { held: number; heldUntil: string | null } | undefined, atMs: number): number {
  return stack && holding(stack.heldUntil, atMs) ? stack.held : 0;
}

/**
 * What the sender gives, as they hold it at `at`, for an offer they make: each stack line of an item of
 * `rules.items` that is not instanced, the item's total within what they hold unheld; each instance theirs, of an
 * instanced item of `rules.items`, not bound and not held, recorded with its item, version and data (what the
 * receiver accepts). Null when anything of it is not so: the sender's own side, so they may be told.
 */
export function offeredLines(give: TradeLine[], side: TradeHolding, rules: TradeRules, at: string): TradeLine[] | null {
  const atMs = Date.parse(at);
  const totals = new Map<string, bigint>();
  const lines: TradeLine[] = [];
  for (const line of give) {
    if ("amount" in line) {
      const rule = rules.items[line.item];
      if (!rule || rule.instanced) return null;
      totals.set(line.item, (totals.get(line.item) ?? 0n) + BigInt(line.amount));
      lines.push({ item: line.item, amount: line.amount });
      continue;
    }
    const found = side.instances.get(line.instance);
    if (!found || found.bound || holding(found.heldUntil, atMs) || !rules.items[found.item]?.instanced) return null;
    lines.push({ instance: line.instance, item: found.item, version: found.version, data: found.data });
  }
  for (const [item, total] of totals) {
    const stack = side.stacks.get(item);
    if (!stack || total > BigInt(stack.count - heldAt(stack, atMs))) return null;
  }
  return lines;
}

/**
 * Whether the trade can be made at `at`, and what it writes on each side. Every line is judged as it stands now: a
 * stack line names an item of `rules.items` that is not instanced, and its giver holds the amount unheld; an
 * instance line names an instance its giver holds, of an instanced item of `rules.items`, not bound and not held,
 * on the give side still at the version (and of the item) it was offered at, and on the want side at the version
 * it names, when it names one. Then only the final counts are
 * judged, on each side: nothing above 2^53 - 1, nothing above the item's `maxStack` that was not already, and no
 * more than `MAX_INSTANCES_PER_HOLDER` instances that were not already. Anything not so is `trade_unavailable`,
 * whichever side it is on. Last, each side's daily limits (`daily_limit`, naming the side). What a side receives is
 * held until `rules.hold` seconds from now (a stack: its held amount grows and runs until the later of the two
 * times; an instance: its own time); a side never gives held units, so what it held stays held.
 */
export function planTrade(offer: Pick<TradeOffer, "id" | "give" | "want">, from: TradeHolding, to: TradeHolding, rules: TradeRules, at: string): TradePlan {
  const atMs = Date.parse(at);
  const heldUntil = rules.hold > 0 ? new Date(atMs + rules.hold * 1000).toISOString() : null;
  type Total = { out: bigint; in: bigint; received: bigint };
  type Side = {
    holding: TradeHolding;
    totals: Map<string, Total>;
    moved: { op: "trade_out" | "trade_in"; item: string; delta: number; instance: string | null }[];
    sent: Map<string, bigint>;
    instancesIn: number;
    instancesOut: number;
  };
  const side = (h: TradeHolding): Side => ({ holding: h, totals: new Map(), moved: [], sent: new Map(), instancesIn: 0, instancesOut: 0 });
  const sides = { from: side(from), to: side(to) };
  const totalOf = (s: Side, item: string): Total => {
    let total = s.totals.get(item);
    if (!total) s.totals.set(item, (total = { out: 0n, in: 0n, received: 0n }));
    return total;
  };
  const unavailable = { ok: false, reason: "trade_unavailable" } as const;
  const named = new Set<string>();
  const moves: { id: string; to: "from" | "to"; heldUntil: string | null }[] = [];
  const directions = [
    { giver: "from", taker: "to", lines: offer.give, offered: true },
    { giver: "to", taker: "from", lines: offer.want, offered: false },
  ] as const;
  for (const { giver, taker, lines, offered } of directions) {
    const [g, t] = [sides[giver], sides[taker]];
    for (const line of lines) {
      if ("amount" in line) {
        const rule = rules.items[line.item];
        if (!rule || rule.instanced) return unavailable;
        const amount = BigInt(line.amount);
        totalOf(g, line.item).out += amount;
        const received = totalOf(t, line.item);
        received.in += amount;
        received.received += amount;
        g.sent.set(line.item, (g.sent.get(line.item) ?? 0n) + amount);
        g.moved.push({ op: "trade_out", item: line.item, delta: -line.amount, instance: null });
        t.moved.push({ op: "trade_in", item: line.item, delta: line.amount, instance: null });
        continue;
      }
      const found = g.holding.instances.get(line.instance);
      if (!found || named.has(line.instance) || found.bound || holding(found.heldUntil, atMs) || !rules.items[found.item]?.instanced) return unavailable;
      // The receiver accepts exactly what they read: an instance changed since it was offered is not it.
      if (offered && (line.item !== found.item || line.version !== found.version)) return unavailable;
      // A wanted instance pinned to a version is taken only at it: the sender gets what they asked for.
      if (!offered && line.version !== undefined && line.version !== found.version) return unavailable;
      named.add(line.instance);
      totalOf(g, found.item).out += 1n;
      totalOf(t, found.item).in += 1n;
      g.instancesOut++;
      t.instancesIn++;
      g.sent.set(found.item, (g.sent.get(found.item) ?? 0n) + 1n);
      g.moved.push({ op: "trade_out", item: found.item, delta: -1, instance: line.instance });
      t.moved.push({ op: "trade_in", item: found.item, delta: 1, instance: line.instance });
      moves.push({ id: line.instance, to: taker, heldUntil });
    }
  }
  const plans = {} as Record<"from" | "to", TradeSidePlan>;
  for (const name of ["from", "to"] as const) {
    const s = sides[name];
    const stacks: TradeSidePlan["stacks"] = [];
    for (const [item, total] of s.totals) {
      const stored = s.holding.stacks.get(item);
      const before = BigInt(stored?.count ?? 0);
      const heldBefore = heldAt(stored, atMs);
      // Only unheld units are given; an instanced item's are held per instance, judged above.
      if (total.out > before - BigInt(heldBefore)) return unavailable;
      const after = before - total.out + total.in;
      if (after > BigInt(MAX_ITEM_COUNT)) return unavailable;
      const rule = rules.items[item];
      if (total.in > total.out && rule && after > BigInt(rule.maxStack) && after > before) return unavailable;
      const instanced = rule?.instanced === true;
      const added = !instanced && heldUntil !== null ? total.received : 0n;
      const held = Number(BigInt(heldBefore) + added > after ? after : BigInt(heldBefore) + added);
      // The later of the two: a hold already running is never shortened by a shorter new one.
      const until = held === 0 ? null : added > 0n && (heldBefore === 0 || (heldUntil as string) > (stored?.heldUntil as string)) ? heldUntil : (stored?.heldUntil ?? null);
      stacks.push({ item, count: Number(after), held, heldUntil: until });
    }
    const instances = s.holding.instanceCount + s.instancesIn - s.instancesOut;
    if (s.instancesIn > s.instancesOut && instances > MAX_INSTANCES_PER_HOLDER && instances > s.holding.instanceCount) return unavailable;
    const counts = new Map(stacks.map((x) => [x.item, x.count]));
    plans[name] = {
      stacks,
      history: s.moved.map((m) => ({ ...m, count: counts.get(m.item) ?? 0, expiresAt: null, ref: offer.id })),
      sent: [],
    };
  }
  for (const name of ["from", "to"] as const) {
    const s = sides[name];
    // What the side has sent today after this trade, of each item with a daily limit (only those are counted).
    const sent: TradeSidePlan["sent"] = [];
    for (const [item, amount] of s.sent) {
      const limit = rules.items[item]?.dailyLimit;
      if (limit === undefined) continue;
      const total = BigInt(s.holding.sentToday.get(item) ?? 0) + amount;
      if (total > BigInt(limit)) return { ok: false, reason: "daily_limit", side: name, item, limit };
      sent.push({ item, amount: Number(total) });
    }
    plans[name].sent = sent;
  }
  return { ok: true, from: plans.from, to: plans.to, moves };
}

/** Until when an offer accepted at `at` waits for the game's server: its own window from the accept. */
export function approvalExpiry(at: string, rules: Pick<TradeRules, "approvalWindow">): string {
  return new Date(Date.parse(at) + rules.approvalWindow * 1000).toISOString();
}

/** Whether an offer the store holds is open or waiting at `at`, or what it reads as (`expired` once its time is over). */
export function tradeStateAt(offer: Pick<TradeOffer, "state" | "expiresAt">, at: string): TradeOffer["state"] {
  return (offer.state === "open" || offer.state === "pending_approval") && offer.expiresAt <= at ? "expired" : offer.state;
}
