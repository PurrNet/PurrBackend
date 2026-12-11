import type { EgressBatch, EgressLedger } from "../ports.ts";

// The egress proxy's monthly count in this process: right for one proxy on one machine (development, tests). A proxy
// that listens beyond this machine is refused at start without the shared one (`src/aws/egress-ledger.ts`): counted in
// memory, a restart would start the month again and each task would count only its own bytes.

const MONTH_RE = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const WRITER_RE = /^[0-9a-f]{16}$/;

/** A project id and month as the ledger keys them: bounded, printable, never empty; and a byte count to add. */
export function checkedLedgerEntry(projectId: string, month: string, bytes?: number): void {
  if (typeof projectId !== "string" || projectId.length === 0 || projectId.length > 256 || !/^[\x21-\x7e]+$/.test(projectId)) {
    throw new Error("Invalid project id");
  }
  if (typeof month !== "string" || !MONTH_RE.test(month)) throw new Error("Invalid month: YYYY-MM");
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 1)) throw new Error("Invalid byte count");
}

/** A batch as the ledger counts it: its writer 16 lowercase hex, its number a whole number above 0. */
export function checkedBatch(batch: EgressBatch): void {
  if (typeof batch !== "object" || batch === null || typeof batch.writer !== "string" || !WRITER_RE.test(batch.writer)) {
    throw new Error("Invalid batch writer: 16 lowercase hex");
  }
  if (!Number.isSafeInteger(batch.seq) || batch.seq < 1) throw new Error("Invalid batch number");
}

function previousMonth(month: string): string {
  return new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);
}

export function createMemoryEgressLedger(): EgressLedger {
  const totals = new Map<string, { bytes: number; writers: Map<string, number> }>();
  const key = (projectId: string, month: string) => `${projectId}\n${month}`;
  return {
    async add(projectId, month, bytes, batch) {
      checkedLedgerEntry(projectId, month, bytes);
      checkedBatch(batch);
      // Kept as the shared ledger keeps them (`ledgerExpiry`): the month added to and the one before; older ones go.
      const kept = previousMonth(month);
      for (const k of totals.keys()) if (k.split("\n")[1] < kept) totals.delete(k);
      const entry = totals.get(key(projectId, month)) ?? { bytes: 0, writers: new Map<string, number>() };
      totals.set(key(projectId, month), entry);
      // Counted once: a batch sent again, or one older than the writer's newest, answers the total and adds nothing.
      const newest = entry.writers.get(batch.writer);
      if (newest === undefined || newest < batch.seq) {
        entry.bytes += bytes;
        entry.writers.set(batch.writer, batch.seq);
      }
      return entry.bytes;
    },
    async read(projectId, month) {
      checkedLedgerEntry(projectId, month);
      return totals.get(key(projectId, month))?.bytes ?? 0;
    },
  };
}
