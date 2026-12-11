import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DELETION_FINISH_ATTEMPTS, DELETION_SPAN_MS, type App } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
  createSqlitePrivacyLog,
} from "../src/local/stores.ts";
import type { ObjectStorage, PlayerDataStore, PlayerFileIndex, PrivacyLog } from "../src/ports.ts";

// The privacy log: that an account deletion or a data export happened, kept
// so a studio can show it honours them, and holding nothing a deletion was
// meant to remove: no data, no file names, no player id.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const ADMIN = "ak_test";
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

/** The app on one database, as a deployment wires it; `privacy` builds the log on that same database (`AppDeps.privacy`). */
function setup(
  options: {
    privacy?: (log: PrivacyLog) => PrivacyLog;
    privacyKey?: string;
    now?: () => Date;
    data?: (store: PlayerDataStore) => PlayerDataStore;
    files?: (index: PlayerFileIndex) => PlayerFileIndex;
  } = {}
): { app: App; privacy: PrivacyLog } {
  const db = openDatabase(":memory:");
  const real = createSqlitePrivacyLog(db);
  const privacy = options.privacy ? options.privacy(real) : real;
  const app = createApp({
    identity: createLocalIdentity({
      db,
      projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"], ["ak_other", "p2"]]),
    }),
    data: (options.data ?? ((s) => s))(createSqlitePlayerDataStore(db)),
    files: (options.files ?? ((s) => s))(createSqlitePlayerFileIndex(db)),
    policies: createSqlitePolicyStore(db),
    privacy,
    privacyKey: options.privacyKey ?? "a-test-privacy-key-that-is-long-enough",
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    now: options.now,
  });
  return { app, privacy };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; scope?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  if (options.scope) headers["x-purr-scope"] = options.scope;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  return { status: response.status, body: (await response.json().catch(() => null)) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName: "Mittens" } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return { session: res.body.sessionToken as string, playerId: res.body.playerId as string };
}

const log = (app: App, query = "", key = ADMIN) => call(app, "GET", `/api/admin/privacy-log${query}`, { key });

test("two deletions of one id at once: the first erases, the other gives way, and nothing is written between their passes", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/save", { session: alice.session, body: { value: 1 } });
  const server = `/api/server/players/${encodeURIComponent(alice.playerId)}`;
  const [a, b] = await Promise.all([call(app, "DELETE", server, { key: SECRET }), call(app, "DELETE", server, { key: SECRET })]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409], JSON.stringify([a.body, b.body]));
  const gaveWay = a.status === 409 ? a : b;
  assert.equal(gaveWay.body.code, "account_being_deleted");
  // The deletion records: the first finished, with what it kept; nothing of the id is left.
  const records = (await log(app, `?playerId=${encodeURIComponent(alice.playerId)}`)).body.records;
  assert.ok(records.some((r: any) => r.action === "account_deleted" && r.finishedAt !== null));
  assert.equal((await call(app, "GET", `${server}/data/save`, { key: SECRET })).status, 404);
});

test("a deletion refuses every write of the id from the moment it starts, not only once its first pass is done", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let holding = true;
  const { app } = setup({
    privacy: (real) => ({
      ...real,
      beginDeletion: async (...args) => {
        const result = await real.beginDeletion(...args);
        // Hold the deletion right after it was recorded, before its first pass.
        if (holding) {
          holding = false;
          await held;
        }
        return result;
      },
    }),
  });
  const alice = await signIn(app, "alice");
  const server = `/api/server/players/${encodeURIComponent(alice.playerId)}`;
  const deleting = call(app, "DELETE", server, { key: SECRET });
  while (holding) await new Promise((resolve) => setTimeout(resolve, 1));
  const write = await call(app, "PUT", `${server}/data/late`, { key: SECRET, body: { value: 1 } });
  assert.deepEqual([write.status, write.body.code], [409, "account_being_deleted"]);
  release();
  assert.equal((await deleting).status, 200);
});

test("a player deleting their account leaves one record: who asked, when, what the policy kept, and nothing else", async () => {
  const { app, privacy } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "PUT", "/api/player/data/loadout", { session: alice.session, body: { value: { hat: "wizard" } } });
  assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);

  const res = await log(app);
  assert.equal(res.status, 200);
  assert.equal(res.body.records.length, 1);
  const [entry] = res.body.records;
  assert.deepEqual(Object.keys(entry).sort(), ["action", "actor", "at", "finishedAt", "id", "retained"]);
  assert.deepEqual([entry.action, entry.actor, entry.retained], ["account_deleted", "player", {}]);
  // When the account was gone: a time and nothing else.
  assert.equal(entry.finishedAt, new Date(Date.parse(entry.finishedAt)).toISOString());

  // Nothing in the stored row names the player or holds their data.
  const stored = JSON.stringify(await privacy.list("project:p1:scope:production", { limit: 10 }));
  for (const forbidden of [alice.playerId, "alice", "wizard", "loadout", "Mittens"]) {
    assert.ok(!stored.includes(forbidden), `the log holds ${forbidden}`);
  }
});

test("the studio finds a player's records by the player id, and only with it", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await call(app, "DELETE", `/api/server/players/${encodeURIComponent(bob.playerId)}`, { key: SECRET });
  await call(app, "DELETE", "/api/player", { session: alice.session });

  const forAlice = await log(app, `?playerId=${encodeURIComponent(alice.playerId)}`);
  assert.deepEqual(forAlice.body.records.map((r: any) => [r.action, r.actor]), [["account_deleted", "player"]]);
  const forBob = await log(app, `?playerId=${encodeURIComponent(bob.playerId)}`);
  assert.deepEqual(forBob.body.records.map((r: any) => [r.action, r.actor]), [["account_deleted", "server"]]);
  assert.deepEqual((await log(app, "?playerId=someone-else")).body.records, []);
  // A misspelled parameter is refused, never answered with the whole log as if no player had been named.
  const typo = await log(app, `?playerID=${encodeURIComponent(alice.playerId)}`);
  assert.deepEqual([typo.status, typo.body.code], [400, "unknown_parameter"]);
});

test("the configuration history refuses a parameter it does not take", async () => {
  const { app } = setup();
  const typo = await call(app, "GET", "/api/admin/config-log?limt=5", { key: ADMIN });
  assert.deepEqual([typo.status, typo.body.code], [400, "unknown_parameter"]);
});

test("another key, another hash: the log cannot be matched to players without the service's key", async () => {
  const first = setup({ privacyKey: "first-privacy-key-that-is-long-enough!" });
  const alice = await signIn(first.app, "alice");
  await call(first.app, "DELETE", "/api/player", { session: alice.session });
  // Another instance reading the same log, with another key.
  const second = setup({ privacy: () => first.privacy, privacyKey: "second-privacy-key-that-is-long-enough" });
  assert.deepEqual((await log(second.app, `?playerId=${encodeURIComponent(alice.playerId)}`)).body.records, []);
  assert.equal((await log(first.app, `?playerId=${encodeURIComponent(alice.playerId)}`)).body.records.length, 1);
});

test("exports are recorded at most once an hour per player, listed in the export, and forgotten with the account", async () => {
  let at = Date.UTC(2026, 10, 16, 12, 0);
  const { app } = setup({ now: () => new Date(at) });
  const alice = await signIn(app, "alice");

  const first = await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.deepEqual(first.body.requests, [], "no earlier requests on the first export");
  for (let i = 0; i < 5; i++) await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.equal((await log(app)).body.records.length, 1, "a client exporting in a loop does not grow the log");

  at += 61 * 60_000;
  const later = await call(app, "GET", "/api/player/export", { session: alice.session });
  assert.deepEqual(later.body.requests, [{ action: "data_exported", actor: "player", at: new Date(Date.UTC(2026, 10, 16, 12, 0)).toISOString() }]);
  assert.equal((await log(app)).body.records.length, 2);

  await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.deepEqual((await log(app)).body.records.map((r: any) => r.action), ["account_deleted"], "exports go with the account");
});

test("a deletion records when it finished; when that cannot be recorded, writes for the id are refused, not lost, until it can", async () => {
  for (const finishing of [true, false]) {
    const unfinished = (real: PrivacyLog): PrivacyLog => ({
      ...real,
      finish: async () => Promise.reject(new Error("database is down")),
      closeLapsed: async () => Promise.reject(new Error("database is down")),
    });
    let clock = Date.UTC(2026, 10, 18, 12);
    const { app } = setup({ privacy: finishing ? undefined : unfinished, now: () => new Date(clock) });
    const alice = await signIn(app, "alice");
    const deleted = await call(app, "DELETE", "/api/player", { session: alice.session });
    assert.equal(deleted.status, 200, "the finish is not what the deletion depends on");
    const [record] = (await log(app)).body.records;
    assert.equal(record.finishedAt, finishing ? new Date(clock).toISOString() : null);

    // A server's write for the id a moment later, well inside the longest a deletion takes.
    clock += 1000;
    const server = `/api/server/players/${encodeURIComponent(alice.playerId)}/data/progress`;
    const written = await call(app, "PUT", server, { key: SECRET, body: { value: 1 } });
    // Known finished: the write is the next account's. Not known: the deletion may still be running, so the write
    // is refused before anything is written, and can be sent again.
    assert.deepEqual([written.status, written.body.code], finishing ? [200, undefined] : [409, "account_being_deleted"], String(finishing));
    const held = await call(app, "GET", server, { key: SECRET });
    assert.equal(held.status, finishing ? 200 : 404, String(finishing));
    // A delete is a write too: refused the same way while the deletion may be running.
    if (!finishing) {
      for (const path of [server, `/api/server/players/${encodeURIComponent(alice.playerId)}/files/save.bin`]) {
        const removed = await call(app, "DELETE", path, { key: SECRET });
        assert.deepEqual([removed.status, removed.body.code], [409, "account_being_deleted"], path);
      }
    }
    clock += DELETION_SPAN_MS;
    // Past the span the deletion is over, and the first write records its finish before it writes, so a step of it
    // that stalled erases nothing of the write (`DeletionFence`). A log that cannot record that finish writes nothing.
    const past = await call(app, "PUT", server, { key: SECRET, body: { value: 2 } });
    assert.deepEqual([past.status, past.body.code], finishing ? [200, undefined] : [503, "not_recorded"], `past the span: ${finishing}`);
  }
});

/**
 * A server's deletion of alice whose second pass is slow: `during` runs inside its files and data steps (each pass calls
 * `deleteAll` once on both, files first), with the clock it may move. Answers what the deletion answered.
 */
async function slowDeletion(options: {
  privacy?: (log: PrivacyLog) => PrivacyLog;
  during: (
    step: "files" | "data",
    pass: number,
    context: { app: App; advance: (ms: number) => void; privacy: PrivacyLog; now: () => Date; playerId: string }
  ) => Promise<void>;
  /** Saves `save` for alice before the deletion. */
  seed?: boolean;
}) {
  let clock = Date.UTC(2026, 10, 27, 12);
  const advance = (ms: number) => void (clock += ms);
  const calls = { files: 0, data: 0 };
  let app!: App;
  let privacy!: PrivacyLog;
  let target = "";
  // Only the player's own values and files: the import ledger's rows, also removed with `deleteAll`, are not a step.
  // Called after the step's own check of the lease, before the store's work: a stall here is a step that stalls.
  const hooked = <T extends { deleteAll(owner: string, player: string, ...rest: never[]): Promise<unknown> }>(step: "files" | "data") => (inner: T): T => ({
    ...inner,
    async deleteAll(owner: string, player: string, ...rest: never[]) {
      if (player === target) await options.during(step, ++calls[step], { app, advance, privacy, now: () => new Date(clock), playerId: target });
      return inner.deleteAll(owner, player, ...rest);
    },
  });
  ({ app, privacy } = setup({ now: () => new Date(clock), privacy: options.privacy, files: hooked("files"), data: hooked("data") }));
  const alice = await signIn(app, "alice");
  target = alice.playerId;
  if (options.seed) {
    const saved = await call(app, "PUT", `/api/server/players/${encodeURIComponent(alice.playerId)}/data/save`, { key: SECRET, body: { value: 1 } });
    assert.equal(saved.status, 200);
  }
  const deleted = await call(app, "DELETE", `/api/server/players/${encodeURIComponent(alice.playerId)}`, { key: SECRET });
  return { app, alice, deleted };
}

test("a deletion still erasing past the span keeps refusing the id's writes, so its sweep never erases a new account's", async () => {
  // A deletion used to be taken over DELETION_SPAN_MS after it began, whether or not it still ran,
  // and its second pass then erased what the id's next account had written meanwhile.
  const outcome = { status: 0, code: undefined as string | undefined, session: "" };
  const { app, deleted } = await slowDeletion({
    async during(step, pass, { app, advance }) {
      if (pass !== 2) return;
      // The second pass, after the account went: each of its steps takes 20 s.
      advance(20_000);
      if (step !== "data") return;
      // 40 s after the deletion began, still running: the id signs in again as a new account and saves.
      const next = await signIn(app, "alice");
      const saved = await call(app, "PUT", "/api/player/data/fresh", { session: next.session, body: { value: 1 } });
      Object.assign(outcome, { status: saved.status, code: saved.body.code, session: next.session });
    },
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual([outcome.status, outcome.code], [409, "account_being_deleted"], "refused while the deletion still runs");
  // Whatever it was answered, nothing a new account was told was saved is gone.
  const after = await call(app, "PUT", "/api/player/data/fresh", { session: outcome.session, body: { value: 2 } });
  assert.equal(after.status, 200, "once it is over, the new account writes");
  assert.equal((await call(app, "GET", "/api/player/data/fresh", { session: outcome.session })).body.value, 2);
});

test("a deletion that gives way publishes no record, so the id's writes stay refused for as long as the first one erases", async () => {
  // The competing deletion's record, newer and never renewed, used to become the id's generation and
  // ran out after the span while the first deletion still erased, reopening writes it could then erase.
  const outcome = { competing: 0, code: undefined as string | undefined, saved: 0, savedCode: undefined as string | undefined };
  const { app, deleted } = await slowDeletion({
    async during(step, pass, { app, advance }) {
      if (pass === 1 && step === "files") {
        const server = `/api/server/players/${encodeURIComponent((await signIn(app, "alice")).playerId)}`;
        const competing = await call(app, "DELETE", server, { key: SECRET });
        Object.assign(outcome, { competing: competing.status, code: competing.body.code });
      }
      if (pass !== 2) return;
      // The second pass, each step 20 s: the first deletion renews its own record at every step and keeps running.
      advance(20_000);
      if (step !== "data") return;
      const next = await signIn(app, "alice");
      const saved = await call(app, "PUT", "/api/player/data/fresh", { session: next.session, body: { value: 1 } });
      Object.assign(outcome, { saved: saved.status, savedCode: saved.body.code });
    },
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.deepEqual([outcome.competing, outcome.code], [409, "account_being_deleted"]);
  assert.deepEqual([outcome.saved, outcome.savedCode], [409, "account_being_deleted"], "refused while the first deletion still erases");
  const records = (await log(app)).body.records.filter((r: any) => r.action === "account_deleted");
  assert.equal(records.length, 1, "the deletion that gave way left no record");
});

test("a deletion stalled past the span never renews its lapsed record, and erases nothing more", async () => {
  // A stalled worker must not renew a record other instances already took over, and resume.
  let renewedLate = false;
  const watching = (real: PrivacyLog): PrivacyLog => ({
    ...real,
    renew: async (...args: Parameters<PrivacyLog["renew"]>) => {
      const renewed = await real.renew(...args);
      if (renewed && stalled) renewedLate = true;
      return renewed;
    },
  });
  let stalled = false;
  const first = await slowDeletion({
    privacy: watching,
    async during(step, pass, { advance }) {
      if (pass === 1 && step === "files") {
        // The worker stops (a long pause) for longer than the span: every other instance takes the deletion for over.
        advance(DELETION_SPAN_MS + 1000);
        stalled = true;
      }
    },
  });
  assert.equal(renewedLate, false, "a lapsed record is not renewed");
  assert.deepEqual([first.deleted.status, first.deleted.body.code], [503, "deletion_interrupted"]);
  const stillThere = await call(first.app, "GET", "/api/player/data", { session: first.alice.session });
  assert.equal(stillThere.status, 200, "the account was not deleted");
});

test("a deletion step that stalls past the span erases nothing once another deletion holds the id", async () => {
  // Ownership is checked inside each erasing step's own transaction, not only before it.
  const OWNER = "project:p1:scope:production";
  let tookOver = false;
  const { app, alice, deleted } = await slowDeletion({
    seed: true,
    async during(step, pass, { advance, privacy, now }) {
      if (pass !== 1 || step !== "data") return;
      // The step passed its lease check, then stalls (a paused process, a long lock wait) past the span; meanwhile
      // another instance's deletion of the id takes it over.
      advance(DELETION_SPAN_MS + 1000);
      const [running] = await privacy.list(OWNER, { action: "account_deleted", limit: 1 });
      const at = now();
      const next = await privacy.beginDeletion(
        OWNER,
        { actor: "server", subject: running.subject, at: at.toISOString(), retained: {} },
        new Date(at.getTime() - DELETION_SPAN_MS).toISOString()
      );
      tookOver = next !== null;
    },
  });
  assert.equal(tookOver, true, "the lapsed deletion was taken over");
  assert.deepEqual([deleted.status, deleted.body.code], [503, "deletion_interrupted"]);
  const server = `/api/server/players/${encodeURIComponent(alice.playerId)}`;
  const save = await call(app, "GET", `${server}/data/save`, { key: SECRET });
  assert.equal(save.status, 200, "the stalled step erased nothing after the takeover");
});

test("a deletion step that stalls past the span never erases what was written once the deletion lapsed", async () => {
  let written = 0;
  const { app, alice, deleted } = await slowDeletion({
    async during(step, pass, { app, advance, playerId }) {
      if (pass !== 1 || step !== "data") return;
      advance(DELETION_SPAN_MS + 1000);
      // Every instance now takes the deletion for over: the id's writes are let through again.
      const server = `/api/server/players/${encodeURIComponent(playerId)}`;
      written = (await call(app, "PUT", `${server}/data/fresh`, { key: SECRET, body: { value: 1 } })).status;
    },
  });
  assert.equal(written, 200, "the write after the lapse was taken");
  assert.deepEqual([deleted.status, deleted.body.code], [503, "deletion_interrupted"]);
  const server = `/api/server/players/${encodeURIComponent(alice.playerId)}`;
  const fresh = await call(app, "GET", `${server}/data/fresh`, { key: SECRET });
  assert.equal(fresh.status, 200, "what was written after the lapse survives the stalled step");
});

test("a deletion that renews between a write reading it as lapsed and closing it keeps the id, and the write waits", async () => {
  const OWNER = "project:p1:scope:production";
  // Armed for one read of the log: the deletion's renewal, sent before the record lapsed, commits right after it.
  let renewAfterRead: (() => Promise<void>) | null = null;
  let renewed = false;
  let written: [number, string | undefined] = [0, undefined];
  const { app, alice, deleted } = await slowDeletion({
    seed: true,
    privacy: (real) => ({
      ...real,
      async list(...args) {
        const read = await real.list(...args);
        if (renewAfterRead) {
          const renew = renewAfterRead;
          renewAfterRead = null;
          await renew();
        }
        return read;
      },
    }),
    async during(step, pass, { app, advance, privacy, playerId }) {
      if (pass !== 1 || step !== "data") return;
      const [running] = await privacy.list(OWNER, { action: "account_deleted", limit: 1 });
      const heard = Math.max(Date.parse(running.at), running.renewedAt === null ? 0 : Date.parse(running.renewedAt));
      // The step stalls past the span: a write now reads the record as lapsed.
      advance(DELETION_SPAN_MS + 1000);
      renewAfterRead = async () => {
        const at = heard + DELETION_SPAN_MS - 1;
        renewed = await privacy.renew(OWNER, running.id, new Date(at).toISOString(), new Date(at - DELETION_SPAN_MS).toISOString());
      };
      const res = await call(app, "PUT", `/api/server/players/${encodeURIComponent(playerId)}/data/fresh`, { key: SECRET, body: { value: 1 } });
      written = [res.status, res.body?.code];
    },
  });
  assert.equal(renewed, true, "the renewal committed between the write's read and its close");
  assert.deepEqual(written, [409, "account_being_deleted"], `the write waits, as for any running deletion (deletion: ${deleted.status} ${deleted.body?.code})`);
  assert.deepEqual([deleted.status, deleted.body?.code], [200, undefined], "the deletion that renewed in time is not stopped");
  const server = `/api/server/players/${encodeURIComponent(alice.playerId)}`;
  assert.equal((await call(app, "GET", `${server}/data/fresh`, { key: SECRET })).status, 404, "nothing was written");
  assert.equal((await call(app, "GET", `${server}/data/save`, { key: SECRET })).status, 404, "the account's data is gone");
});

test("a deletion that cannot renew its record stops erasing before the span could run out, and says so", async () => {
  const cannotRenew = (real: PrivacyLog): PrivacyLog => ({ ...real, renew: async () => Promise.reject(new Error("database is down")) });
  // Stalled in its first pass: it stops before the account is deleted, and the request can be sent again.
  const first = await slowDeletion({
    privacy: cannotRenew,
    async during(step, pass, { advance }) {
      if (pass === 1 && step === "files") advance(DELETION_SPAN_MS / 2 + 1000);
    },
  });
  assert.deepEqual([first.deleted.status, first.deleted.body.code], [503, "deletion_interrupted"]);
  const stillThere = await call(first.app, "GET", "/api/player/data", { session: first.alice.session });
  assert.equal(stillThere.status, 200, "the account was not deleted");
  // Stalled in its second pass: the account is gone, and it erases nothing more, so nothing of a next account goes.
  const second = await slowDeletion({
    privacy: cannotRenew,
    async during(step, pass, { advance }) {
      if (pass === 2 && step === "files") advance(DELETION_SPAN_MS / 2 + 1000);
    },
  });
  assert.deepEqual([second.deleted.status, second.deleted.body.code], [500, "deletion_incomplete"]);
});

test("a deletion's finish that fails to be recorded is tried again, in the request and then after it", async () => {
  for (const failures of [2, DELETION_FINISH_ATTEMPTS + 1]) {
    let failing = failures;
    const flaky = (real: PrivacyLog): PrivacyLog => ({
      ...real,
      finish: (...args) => (failing-- > 0 ? Promise.reject(new Error("database is down")) : real.finish(...args)),
    });
    const { app } = setup({ privacy: flaky });
    const alice = await signIn(app, "alice");
    assert.equal((await call(app, "DELETE", "/api/player", { session: alice.session })).status, 200);
    if (failures < DELETION_FINISH_ATTEMPTS) {
      assert.notEqual((await log(app)).body.records[0].finishedAt, null, "recorded before the request answered");
      continue;
    }
    // Every try in the request failed: it answered anyway, and the finish is recorded once the log takes it.
    assert.equal((await log(app)).body.records[0].finishedAt, null);
    const until = Date.now() + 10_000;
    while ((await log(app)).body.records[0].finishedAt === null) {
      assert.ok(Date.now() < until, "the finish was never recorded");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
});

test("a deletion that cannot be recorded stops before the account is deleted, and can be sent again", async () => {
  let failing = true;
  const flaky = (real: PrivacyLog): PrivacyLog => ({
    append: (owner, record) => (failing ? Promise.reject(new Error("database is down")) : real.append(owner, record)),
    beginDeletion: (owner, record, since) => (failing ? Promise.reject(new Error("database is down")) : real.beginDeletion(owner, record, since)),
    finish: (owner, id, at) => real.finish(owner, id, at),
    renew: (owner, id, at, since) => real.renew(owner, id, at, since),
    closeLapsed: (owner, id, at, since) => real.closeLapsed(owner, id, at, since),
    list: (owner, options) => real.list(owner, options),
    forgetExports: (owner, subject) => real.forgetExports(owner, subject),
    prune: (before) => real.prune(before),
  });
  const { app } = setup({ privacy: flaky });
  const alice = await signIn(app, "alice");

  const refused = await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.deepEqual([refused.status, refused.body.code], [503, "not_recorded"]);
  assert.ok(!JSON.stringify(refused.body).includes("database is down"), "no internals in the answer");
  // The session still works, so the player can send it again.
  assert.equal((await call(app, "GET", "/api/player", { session: alice.session })).status, 200);

  failing = false;
  const retried = await call(app, "DELETE", "/api/player", { session: alice.session });
  assert.deepEqual([retried.status, retried.body.account], [200, true]);
});

test("only the project's admin key reads the log, for its own project and scope", async () => {
  const { app } = setup();
  const alice = await signIn(app, "alice");
  await call(app, "DELETE", "/api/player", { session: alice.session });

  for (const key of [PUBLIC, SECRET]) {
    const res = await log(app, "", key);
    assert.deepEqual([res.status, res.body.code], [403, "admin_key_required"], key);
    assert.equal(res.body.records, undefined);
  }
  assert.equal((await log(app, "", "ak_unknown")).status, 401);
  assert.deepEqual((await log(app, "", "ak_other")).body.records, [], "another project sees nothing");
  assert.deepEqual((await call(app, "GET", "/api/admin/privacy-log", { key: ADMIN, scope: "editor" })).body.records, []);
  assert.equal((await call(app, "DELETE", "/api/admin/privacy-log", { key: ADMIN })).status, 405);
});

test("the log pages and refuses malformed queries", async () => {
  const { app } = setup();
  for (let i = 0; i < 3; i++) {
    const p = await signIn(app, `player-${i}`);
    await call(app, "DELETE", "/api/player", { session: p.session });
  }
  const page1 = await log(app, "?limit=2");
  assert.equal(page1.body.records.length, 2);
  assert.ok(page1.body.next);
  const page2 = await log(app, `?limit=2&before=${page1.body.next}`);
  assert.equal(page2.body.records.length, 1);
  assert.equal(page2.body.next, null);
  for (const query of ["?limit=0", "?limit=201", "?limit=abc", "?before=x", "?before=1;DROP", `?playerId=${"x".repeat(300)}`, "?playerId="]) {
    assert.equal((await log(app, query)).status, 400, query);
  }
});
