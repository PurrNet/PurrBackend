// The one rule of a payment order's change, as the inventory stores make it inside their atomic step (`apply` with
// `order`, `completeOrder` or `refundOrder`): the stores read what is stored, this decides, they write. Kept here,
// pure and synchronous, so memory, SQLite and PostgreSQL decide exactly alike.

import { createHmac, randomBytes } from "node:crypto";
import {
  FencedError,
  isNewerGeneration,
  ORDER_PENDING_MS,
  type InventoryApplyResult,
  type InventoryChange,
  type InventoryOperation,
  type OrderCompletion,
  type OrderFilter,
  type OrderLine,
  type OrderPaymentResult,
  type OrderRecord,
  type OrderState,
  type PaymentOrder,
  type RecordedPayment,
  type WriteFence,
} from "../ports.ts";
import type { CheckoutAsked, VerifiedPayment } from "./types.ts";
import { MAX_ITEM_COUNT, type InventoryHistoryDraft } from "../items.ts";

/** An order id: `ord_` and 16 random bytes, base64url. */
export const ORDER_ID_RE = /^ord_[A-Za-z0-9_-]{22}$/;

export function newOrderId(): string {
  return `ord_${randomBytes(16).toString("base64url")}`;
}

/**
 * What outlives a deleted account's orders: a mark per store transaction it was paid with, so the same receipt never
 * grants again on another account or on the same id signed in again. A mark is a
 * keyed hash of the owner, the provider and the store's transaction id: no player id, no product, no amount, no time
 * worth anything, and without the key it cannot be matched to a transaction id. The stores make it with this, keyed
 * by the privacy key (`main.ts`); tests use any fixed key. The "owner" a mark is written under is the
 * project's ledger (`transactionLedgerOf`), so it holds in every scope; marks written by older builds under the scope's
 * owner id are still read.
 */
export type TransactionMarker = (ownerId: string, provider: string, transactionId: string) => string;

export function transactionMarker(key: string | Buffer): TransactionMarker {
  return (ownerId, provider, transactionId) =>
    createHmac("sha256", key).update(`purrnet-backend payment transaction\n${ownerId}\n${provider}\n${transactionId}`).digest("base64url");
}

/** The marker a store uses when it was given none: tests only (`main.ts` always gives one keyed by the privacy key). */
export const TEST_TRANSACTION_MARKER: TransactionMarker = transactionMarker("purrnet-backend test transaction marks");

const SCOPED_OWNER_RE = /^project:([^:]+):scope:[^:]+$/;

/**
 * Where a store transaction is used once: every scope of one project (`project:<id>:scope:<scope>`), so a receipt
 * granted in one scope never grants in another scope of the project that sells through the same store app. Keyed by
 * the project, never by the store app (a bundle id or package name is a setting any studio may type: keyed by it, one
 * studio's project could use up or test for another studio's receipts). Any other owner id is its own ledger, as before.
 * - `key`: the lock and the mark name it (`TransactionMarker` with `key` as the owner): `project:<id>:scopes`, which no
 *   owner id is.
 * - `prefix`: what the owner ids of its other scopes start with (`scopedOwnerPrefix`), or null when it has none.
 */
export function transactionLedgerOf(ownerId: string): { key: string; prefix: string | null } {
  const scoped = SCOPED_OWNER_RE.exec(ownerId);
  return scoped ? { key: `project:${scoped[1]}:scopes`, prefix: `project:${scoped[1]}:scope:` } : { key: ownerId, prefix: null };
}

/** An order as a store keeps it: whose, what is kept with it (`OrderRecord`), and the fence of the write that wrote it last. */
export interface StoredOrder extends OrderRecord {
  generation: string;
  writeId: string;
}

/** A checkout's order as `createOrder` first stores it. */
export function newStoredOrder(order: PaymentOrder, playerId: string, options: { asked?: string } & WriteFence): StoredOrder {
  return { ...publicOrder(order), state: "pending", playerId, asked: options.asked ?? null, problem: null, generation: options.generation ?? "", writeId: options.writeId ?? "" };
}

/** A pending order changed (`updateOrder`): what the change names, and the write that made it. */
export function changedOrder(order: StoredOrder, change: { storeRef?: string; asked?: string; state?: "failed" }, options: { at: string } & WriteFence): StoredOrder {
  return {
    ...order,
    storeRef: change.storeRef ?? order.storeRef,
    asked: change.asked ?? order.asked,
    state: change.state ?? order.state,
    updatedAt: options.at,
    writeId: options.writeId ?? order.writeId,
  };
}

/** The order as `ordersOf` answers it, its state read at `at`: with whose it is and what no player reads. */
export function orderRecord(o: StoredOrder, at: string): OrderRecord {
  return { ...publicOrder(o, at), playerId: o.playerId, asked: o.asked, problem: o.problem };
}

/** Whether an order is one `ordersOf` was asked for (`OrderFilter`, its `limit` apart). */
export function matchesFilter(o: StoredOrder, filter: OrderFilter): boolean {
  const { before } = filter;
  return (
    (filter.id === undefined || o.id === filter.id) &&
    (filter.state === undefined || orderStateAt(o, filter.at) === filter.state) &&
    (filter.provider === undefined || o.provider === filter.provider) &&
    (filter.transactionId === undefined || o.transactionId === filter.transactionId) &&
    (filter.playerId === undefined || o.playerId === filter.playerId) &&
    (before === undefined || o.createdAt < before.createdAt || (o.createdAt === before.createdAt && o.id < before.id))
  );
}

/** Why a paid order waits when what was paid is not what its checkout asked for: never granted by itself. */
export const PAYMENT_MISMATCH = "payment_mismatch";

/**
 * Whether what the store says it charged for is what the checkout asked it to (`CheckoutAsked`): the very price, or one
 * of the very item and nothing else. Nothing asked (a store that says no such thing) is nothing to hold it to; asked and
 * not said is no.
 */
export function paidAsAsked(asked: CheckoutAsked | null, charged: VerifiedPayment["charged"]): boolean {
  if (asked?.price && (charged?.price?.amount !== asked.price.amount || charged.price.currency !== asked.price.currency)) return false;
  const only = charged?.items?.length === 1 ? charged.items[0] : undefined;
  return !asked?.sku || (only?.sku === asked.sku && only.quantity === 1);
}

/** How an order's state reads at `at`: a pending one older than `ORDER_PENDING_MS` is `failed`. */
export function orderStateAt(order: Pick<PaymentOrder, "state" | "createdAt">, at: string): OrderState {
  return order.state === "pending" && Date.parse(order.createdAt) + ORDER_PENDING_MS <= Date.parse(at) ? "failed" : order.state;
}

/** The order as answered: the stored fields only, its state read at `at` when given. */
export function publicOrder(o: PaymentOrder, at?: string): PaymentOrder {
  return {
    id: o.id,
    provider: o.provider,
    product: o.product,
    quantity: o.quantity,
    state: at === undefined ? o.state : orderStateAt(o, at),
    transactionId: o.transactionId,
    storeRef: o.storeRef,
    sandbox: o.sandbox,
    paid: o.paid,
    granted: o.granted,
    owed: o.owed,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
  };
}

/** Newest first: by when made, then id (by bytes). */
export function newestOrderFirst(a: PaymentOrder, b: PaymentOrder): number {
  return a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export type OrderStep =
  | { kind: "create"; order: PaymentOrder }
  | { kind: "complete"; completion: OrderCompletion }
  | { kind: "refund"; id: string };

/** The order part of an `apply`'s options, or null when it has none. Two at once is a caller's bug. */
export function orderStepOf(options: {
  order?: PaymentOrder;
  completeOrder?: OrderCompletion;
  refundOrder?: { id: string };
  fulfillment?: { receipt: string; dueAt: string };
}): OrderStep | null {
  // What a store is owed is kept with the order made with its grant (a receipt's), and with nothing else.
  if (options.fulfillment && !options.order) throw new Error("a fulfillment is kept only with the order a receipt makes");
  const steps: OrderStep[] = [
    ...(options.order ? [{ kind: "create" as const, order: options.order }] : []),
    ...(options.completeOrder ? [{ kind: "complete" as const, completion: options.completeOrder }] : []),
    ...(options.refundOrder ? [{ kind: "refund" as const, id: options.refundOrder.id }] : []),
  ];
  if (steps.length > 1) throw new Error("one order change per apply");
  return steps[0] ?? null;
}

/** The id a step names (complete, refund), read first; then what `orderKeys` names. */
export function orderIdOf(step: OrderStep): string | null {
  return step.kind === "create" ? null : step.kind === "complete" ? step.completion.id : step.id;
}

/** What else a step reads, given the order its id named: the transaction to look up and the product whose orders count. */
export function orderKeys(step: OrderStep, byId: StoredOrder | null): { transaction: { provider: string; transactionId: string } | null; product: string | null } {
  if (step.kind === "create") {
    if (step.order.transactionId === null) throw new Error("an order made with its grant has its transaction id");
    return { transaction: { provider: step.order.provider, transactionId: step.order.transactionId }, product: step.order.product };
  }
  if (step.kind === "complete") {
    return byId ? { transaction: { provider: byId.provider, transactionId: step.completion.transactionId }, product: byId.product } : { transaction: null, product: null };
  }
  return { transaction: null, product: null };
}

/**
 * Whether a stored order counts toward a product's limit: granted, refunded since, or paid with its grant refused so
 * far (the store has the money: its place is kept for its own grant tried again, never taken by another order).
 */
export function countsTowardLimit(order: Pick<PaymentOrder, "state">): boolean {
  return order.state === "granted" || order.state === "refunded" || order.state === "paid";
}

/**
 * Whether a payment the store confirmed may still land on the order: it waits, or it ended unpaid (`failed`: the store
 * said so, or its page was closed) and the store's later word is that it was paid. The store has the money then, so the
 * payment is granted or kept as `paid`, never dropped. No transaction is on such an order yet.
 */
function takesPayment(order: Pick<PaymentOrder, "state" | "transactionId">): boolean {
  return (order.state === "pending" || order.state === "failed") && order.transactionId === null;
}

/**
 * Decides `recordPayment`: the player's unpaid order of this generation becomes `paid` with the payment, unless its
 * transaction is another order's. The same payment recorded again answers the order. `byId` and `byTransaction` as
 * `planOrder` reads them; throws `FencedError` for a newer generation's order.
 */
export function planPayment(
  found: { byId: StoredOrder | null; byTransaction: StoredOrder | null; marked: boolean },
  payment: RecordedPayment,
  context: { playerId: string; at: string } & WriteFence
): { refused: Exclude<OrderPaymentResult, { ok: true }> } | { write: StoredOrder } | { same: PaymentOrder } {
  const { playerId, at, generation, writeId } = context;
  const order = found.byId;
  if (order && order.playerId === playerId && generation !== undefined && isNewerGeneration(order.generation, generation)) throw new FencedError();
  if (!order || order.playerId !== playerId || (generation !== undefined && order.generation !== generation)) return { refused: { ok: false, reason: "order_not_found" } };
  if (order.state === "paid" && order.transactionId === payment.transactionId) return { same: publicOrder(order, at) };
  if (!takesPayment(order)) return { refused: { ok: false, reason: "order_closed", order: publicOrder(order, at) } };
  const used = found.byTransaction;
  if (used && used.id !== order.id) {
    const own = used.playerId === playerId && (generation === undefined || used.generation === generation);
    return { refused: { ok: false, reason: "transaction_used", order: own ? publicOrder(used, at) : null } };
  }
  // Paid on an account deleted since, or in another scope of the project: it never pays for anything again.
  if (!used && found.marked) return { refused: { ok: false, reason: "transaction_used", order: null } };
  return {
    write: {
      ...order,
      state: "paid",
      transactionId: payment.transactionId,
      sandbox: payment.sandbox,
      paid: payment.paid,
      problem: payment.problem ?? null,
      updatedAt: at,
      generation: generation ?? order.generation,
      writeId: writeId ?? order.writeId,
    },
  };
}

/** `planOrder` with the reads made as it needs them, for a store whose step is synchronous (memory, SQLite). */
export function decideOrder(
  step: OrderStep,
  read: {
    byId: (id: string) => StoredOrder | null;
    byTransaction: (provider: string, transactionId: string) => StoredOrder | null;
    /**
     * Whether the transaction is used outside this owner's orders: a mark a deleted account's orders or an early refund
     * left (`TransactionMarker`, the owner's or its ledger's), or an order of another scope of the project
     * (`transactionLedgerOf`).
     */
    marked: (provider: string, transactionId: string) => boolean;
    bought: (product: string) => number;
  },
  context: Parameters<typeof planOrder>[2]
): OrderPlan {
  const id = orderIdOf(step);
  const byId = id === null ? null : read.byId(id);
  const keys = orderKeys(step, byId);
  const byTransaction = keys.transaction ? read.byTransaction(keys.transaction.provider, keys.transaction.transactionId) : null;
  const marked = keys.transaction !== null && byTransaction === null && read.marked(keys.transaction.provider, keys.transaction.transactionId);
  return planOrder(step, { byId, byTransaction, marked, bought: keys.product === null ? 0 : read.bought(keys.product) }, context);
}

export type OrderPlan =
  | { refused: Exclude<InventoryApplyResult, { ok: true }> }
  | { operations: InventoryChange[]; write: (history: InventoryHistoryDraft[]) => StoredOrder };

/**
 * Decides an order step against what the store read in its step: `byId` (the player's order of the step's id, any
 * generation), `byTransaction` (the owner's order of the same provider and transaction id, any player), `bought` (how
 * many of the product the player's orders of this generation that count toward a limit hold). Throws `FencedError`
 * when the player's order is of a newer generation (the write is late).
 */
export function planOrder(
  step: OrderStep,
  found: { byId: StoredOrder | null; byTransaction: StoredOrder | null; marked: boolean; bought: number },
  context: { playerId: string; at: string; operations: InventoryChange[]; limit?: number } & WriteFence
): OrderPlan {
  const { playerId, at, generation, writeId } = context;
  const ours = (o: StoredOrder) => o.playerId === playerId && (generation === undefined || o.generation === generation);
  const late = (o: StoredOrder | null) => o !== null && o.playerId === playerId && generation !== undefined && isNewerGeneration(o.generation, generation);
  if (late(found.byId) || late(found.byTransaction)) throw new FencedError();
  // Granted or refunded, nothing is wrong with it any more (`problem`).
  const stamp = (o?: StoredOrder) => ({
    playerId,
    asked: o?.asked ?? null,
    problem: null,
    generation: generation ?? o?.generation ?? "",
    writeId: writeId ?? o?.writeId ?? "",
  });

  if (step.kind === "refund") {
    if (context.operations.length > 0) throw new Error("a refund decides its own operations");
    const order = found.byId;
    if (!order || !ours(order)) return { refused: { ok: false, reason: "order_not_found" } };
    // A paid order never granted: refunded, it has nothing to take back (`granted` is empty).
    if (order.state !== "granted" && order.state !== "paid") return { refused: { ok: false, reason: "order_closed", order: publicOrder(order, at) } };
    const operations = order.granted.map((line): InventoryOperation => ({ op: "reclaim", item: line.item, amount: line.amount, maxStack: MAX_ITEM_COUNT, ref: order.id }));
    return {
      operations,
      write: (history) => {
        const taken = new Map<string, number>();
        for (const e of history) if (e.op === "reclaim") taken.set(e.item, (taken.get(e.item) ?? 0) - e.delta);
        const owed = order.granted.flatMap((line): OrderLine[] => {
          const left = line.amount - (taken.get(line.item) ?? 0);
          return left > 0 ? [{ item: line.item, amount: left }] : [];
        });
        return { ...order, ...stamp(order), state: "refunded", owed, updatedAt: at };
      },
    };
  }

  if (context.operations.some((o) => o.op !== "grant")) throw new Error("an order grants, and only grants");
  let base: PaymentOrder;
  let previous: StoredOrder | undefined;
  if (step.kind === "complete") {
    const order = found.byId;
    if (!order || !ours(order)) return { refused: { ok: false, reason: "order_not_found" } };
    // A paid order whose grant was refused is granted when tried again with its own transaction (never another).
    const retried = order.state === "paid" && order.transactionId === step.completion.transactionId;
    if (!takesPayment(order) && !retried) return { refused: { ok: false, reason: "order_closed", order: publicOrder(order, at) } };
    const { transactionId, sandbox, paid } = step.completion;
    base = { ...order, transactionId, sandbox, paid };
    previous = order;
  } else {
    base = { ...step.order, owed: [], createdAt: step.order.createdAt };
  }
  const used = found.byTransaction;
  if (used && used.id !== base.id) {
    return { refused: { ok: false, reason: "transaction_used", order: ours(used) ? publicOrder(used, at) : null } };
  }
  // Paid on an account deleted since, or used in another scope of the project: the same transaction never grants
  // again, to anyone, and the answer never says where it was used.
  if (!used && found.marked) return { refused: { ok: false, reason: "transaction_used", order: null } };
  // A paid order's grant tried again: `bought` counts it already (`countsTowardLimit`), never against itself.
  const own = previous?.state === "paid" ? previous.quantity : 0;
  if (context.limit !== undefined && found.bought - own + base.quantity > context.limit) {
    return { refused: { ok: false, reason: "product_limit", product: base.product, limit: context.limit } };
  }
  const operations = context.operations.map((o) => ({ ...(o as InventoryOperation), ref: base.id }));
  const granted = operations.map((o): OrderLine => ({ item: o.item, amount: o.amount }));
  return { operations, write: () => ({ ...base, ...stamp(previous), state: "granted", granted, owed: [], updatedAt: at }) };
}
