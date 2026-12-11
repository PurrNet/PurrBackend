import { countFunctionCall, countRequest, type UsageCounts, type UsageMeter } from "../ports.ts";

// Usage counted in this process and kept here: what a local run has instead of reporting to the website (which
// only knows the projects it owns). Tests read it.

export interface MemoryUsageMeter extends UsageMeter {
  /** Every project's request counts so far. */
  totals(): Record<string, UsageCounts>;
  /** Every project's answered function calls (and hosted attempts) so far. */
  functionTotals(): Record<string, UsageCounts>;
  /** Every project's hosted attempts and how long they took in all. */
  hostedTotals(): Record<string, { attempts: number; durationMs: number }>;
}

function entryOf(counts: Map<string, UsageCounts>, projectId: string): UsageCounts {
  let entry = counts.get(projectId);
  if (!entry) {
    entry = { requests: 0, accepted: 0, rejected: 0, bytes: 0 };
    counts.set(projectId, entry);
  }
  return entry;
}

function copy<T extends object>(counts: Map<string, T>): Record<string, T> {
  return Object.fromEntries([...counts].map(([projectId, entry]) => [projectId, { ...entry }]));
}

export function createMemoryUsageMeter(): MemoryUsageMeter {
  const requests = new Map<string, UsageCounts>();
  const functionCalls = new Map<string, UsageCounts>();
  const hosted = new Map<string, { attempts: number; durationMs: number }>();
  return {
    record: (projectId, request) => countRequest(entryOf(requests, projectId), request),
    recordFunctionCall: (projectId, call) => {
      countFunctionCall(entryOf(functionCalls, projectId), call);
      if (call.hostedMs === undefined) return;
      const entry = hosted.get(projectId) ?? { attempts: 0, durationMs: 0 };
      entry.attempts++;
      entry.durationMs += Number.isSafeInteger(call.hostedMs) && call.hostedMs > 0 ? call.hostedMs : 0;
      hosted.set(projectId, entry);
    },
    totals: () => copy(requests),
    functionTotals: () => copy(functionCalls),
    hostedTotals: () => copy(hosted),
  };
}
