import type { OpsNotices } from "./ports.ts";

/**
 * The database's size against its capacity (`PURR_BACKEND_DATABASE_CAPACITY_BYTES`, the disk the plan includes), checked
 * on a timer: at 80% and at 100% the operators are told once (`OpsNotices`), and again after it fell under 80% and rose
 * back. A notice the website did not take is sent again on the next check. A size that cannot be read tells nothing and
 * is warned about: the next check tries again.
 */
export interface DatabaseWatchOptions {
  capacityBytes: number;
  bytes: () => Promise<number>;
  notices: OpsNotices;
  warn?: (message: string) => void;
}

export function createDatabaseWatch(options: DatabaseWatchOptions): { check(): Promise<void> } {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  /** The level last told (0: none, or back under 80%). */
  let told: 0 | 80 | 100 = 0;
  return {
    async check(): Promise<void> {
      let bytes: number;
      try {
        bytes = await options.bytes();
      } catch (err) {
        warn(`[backend] database size could not be read: ${err instanceof Error ? err.message : "error"}`);
        return;
      }
      const level = bytes >= options.capacityBytes ? 100 : bytes >= options.capacityBytes * 0.8 ? 80 : 0;
      if (level === 0) {
        told = 0;
        return;
      }
      if (level <= told) return;
      if (await options.notices.send({ kind: "database_size", bytes, capacityBytes: options.capacityBytes, level })) told = level;
    },
  };
}
