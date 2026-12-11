import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { hostingNoticeKind, type HostingLiveAlertStore, type HostingNotice, type HostingNoticeClaim, type HostingNoticeStore } from "../ports.ts";
import { transaction } from "./sqlite.ts";

const newToken = () => randomBytes(16).toString("base64url");

type NoticeRow = {
  owner_id: string;
  broken_version: string;
  project_id: string;
  scope: string;
  kind: string;
  rolled_back_to: string | null;
  reason: string;
  at: string;
  attempts: number | bigint;
};

const noticeOf = (row: NoticeRow): HostingNotice => ({
  projectId: row.project_id,
  scope: row.scope,
  kind: hostingNoticeKind(row.kind),
  brokenVersion: row.broken_version,
  rolledBackTo: row.rolled_back_to,
  reason: row.reason,
  at: row.at,
});

/** The notices waiting to be sent, in SQLite (one process: the lease still keeps a slow try from being claimed twice). */
export function createSqliteHostingNoticeStore(db: DatabaseSync): HostingNoticeStore {
  const insert = db.prepare(
    `INSERT INTO hosting_notices (owner_id, broken_version, project_id, scope, kind, rolled_back_to, reason, at, due_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (owner_id, broken_version) DO NOTHING`
  );
  const due = db.prepare(
    `SELECT owner_id, broken_version, project_id, scope, kind, rolled_back_to, reason, at, attempts
       FROM hosting_notices WHERE due_at <= ? ORDER BY due_at, owner_id, broken_version LIMIT ?`
  );
  const lease = db.prepare("UPDATE hosting_notices SET due_at = ?, lease_token = ? WHERE owner_id = ? AND broken_version = ?");
  const retry = db.prepare(
    `UPDATE hosting_notices SET due_at = ?, attempts = attempts + 1, lease_token = NULL
      WHERE owner_id = ? AND broken_version = ? AND lease_token = ?`
  );
  const remove = db.prepare("DELETE FROM hosting_notices WHERE owner_id = ? AND broken_version = ? AND lease_token = ?");

  return {
    async add(ownerId, notice, dueAt) {
      const { projectId, scope, kind, brokenVersion, rolledBackTo, reason, at } = notice;
      return Number(insert.run(ownerId, brokenVersion, projectId, scope, kind, rolledBackTo, reason, at, dueAt).changes) > 0;
    },
    async claimDue(now, leaseUntil, limit) {
      return transaction(db, () =>
        (due.all(now, limit) as NoticeRow[]).map((row): HostingNoticeClaim => {
          const token = newToken();
          lease.run(leaseUntil, token, row.owner_id, row.broken_version);
          return { ownerId: row.owner_id, notice: noticeOf(row), attempts: Number(row.attempts), token };
        })
      );
    },
    async retry(claim, dueAt) {
      return Number(retry.run(dueAt, claim.ownerId, claim.notice.brokenVersion, claim.token).changes) > 0;
    },
    async finish(claim) {
      return Number(remove.run(claim.ownerId, claim.notice.brokenVersion, claim.token).changes) > 0;
    },
  };
}

/** The notices waiting to be sent, in memory: for tests, and for an app that was given no store (lost on a restart). */
export function createMemoryHostingNoticeStore(): HostingNoticeStore {
  type Kept = { ownerId: string; notice: HostingNotice; attempts: number; dueAt: string; token: string | null };
  const kept = new Map<string, Kept>();
  const keyOf = (ownerId: string, version: string) => `${ownerId}\n${version}`;
  const held = (claim: HostingNoticeClaim) => {
    const entry = kept.get(keyOf(claim.ownerId, claim.notice.brokenVersion));
    return entry && entry.token === claim.token ? entry : null;
  };

  return {
    async add(ownerId, notice, dueAt) {
      const key = keyOf(ownerId, notice.brokenVersion);
      if (kept.has(key)) return false;
      kept.set(key, { ownerId, notice: { ...notice }, attempts: 0, dueAt, token: null });
      return true;
    },
    async claimDue(now, leaseUntil, limit) {
      const found = [...kept.values()]
        .filter((e) => Date.parse(e.dueAt) <= Date.parse(now))
        .sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || (a.ownerId < b.ownerId ? -1 : a.ownerId > b.ownerId ? 1 : 0) || (a.notice.brokenVersion < b.notice.brokenVersion ? -1 : 1))
        .slice(0, limit);
      return found.map((e) => {
        e.dueAt = leaseUntil;
        e.token = newToken();
        return { ownerId: e.ownerId, notice: { ...e.notice }, attempts: e.attempts, token: e.token };
      });
    },
    async retry(claim, dueAt) {
      const entry = held(claim);
      if (!entry) return false;
      entry.dueAt = dueAt;
      entry.attempts += 1;
      entry.token = null;
      return true;
    },
    async finish(claim) {
      if (!held(claim)) return false;
      return kept.delete(keyOf(claim.ownerId, claim.notice.brokenVersion));
    },
  };
}

/** The live check's marks in SQLite (`HostingLiveAlertStore`): one row per scope, replaced only by another version's. */
export function createSqliteHostingLiveAlertStore(db: DatabaseSync): HostingLiveAlertStore {
  const mark = db.prepare(
    `INSERT INTO hosting_live_alerts (owner_id, version, since) VALUES (?, ?, ?)
     ON CONFLICT (owner_id) DO UPDATE SET version = excluded.version, since = excluded.since
      WHERE hosting_live_alerts.version <> excluded.version`
  );
  const clear = db.prepare("DELETE FROM hosting_live_alerts WHERE owner_id = ? AND version = ?");
  return {
    async mark(ownerId, version, since) {
      return Number(mark.run(ownerId, version, since).changes) > 0;
    },
    async clear(ownerId, version) {
      return Number(clear.run(ownerId, version).changes) > 0;
    },
  };
}

/** The live check's marks in memory: for tests, and for an app that was given no store (lost on a restart). */
export function createMemoryHostingLiveAlertStore(): HostingLiveAlertStore {
  const marks = new Map<string, { version: string; since: string }>();
  return {
    async mark(ownerId, version, since) {
      if (marks.get(ownerId)?.version === version) return false;
      marks.set(ownerId, { version, since });
      return true;
    },
    async clear(ownerId, version) {
      if (marks.get(ownerId)?.version !== version) return false;
      return marks.delete(ownerId);
    },
  };
}
