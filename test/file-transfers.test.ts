import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App, type Limits } from "../src/app.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createSqlitePlayerDataStore, createSqlitePlayerFileIndex } from "../src/local/stores.ts";
import type { ObjectStorage } from "../src/ports.ts";
import { DOWNLOAD_CHUNK_BYTES, releasingBody } from "../src/file-transfers.ts";
import { startServer } from "../src/server.ts";

// File bytes in flight per instance: unbounded, one player's unread downloads, or one secret key's stalled uploads,
// could run a 1 GB machine out of memory. A transfer holds its place until its body has left
// (or arrived), and an answer that is not taken in time is cut off.

const PUBLIC = "pk_pub_test";
const SECRET = "sk_test";
const OTHER = "pk_pub_other";
const OTHER_SECRET = "sk_other";
const MiB = 1024 * 1024;

type CountingStorage = ObjectStorage & { gets: number };

function countingStorage(): CountingStorage {
  const objects = new Map<string, Buffer>();
  return {
    gets: 0,
    describe: () => "memory",
    async put(key, data) {
      objects.set(key, data);
    },
    async get(key) {
      this.gets++;
      return objects.get(key) ?? null;
    },
    async del(keys) {
      for (const key of keys) objects.delete(key);
    },
    async delStrict(keys) {
      for (const key of keys) objects.delete(key);
    },
  };
}

function setup(limits: Partial<Limits>) {
  const db = openDatabase(":memory:");
  const storage = countingStorage();
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [OTHER, "p2"], [OTHER_SECRET, "p2"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    storage,
    limiter: createMemoryRateLimiter(),
    limits: { ...DEFAULT_LIMITS, maxFileBytes: 4 * MiB, maxFileBytesPerPlayer: 100 * MiB, serverPerMinute: 10_000, ...limits },
  });
  return { app, storage };
}

function fetchOf(app: App, method: string, path: string, options: { key?: string; session?: string; body?: BodyInit; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}`, ...options.headers };
  if (options.session) headers["x-player-session"] = options.session;
  return app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body, duplex: "half" } as RequestInit),
    { address: "203.0.113.7" }
  );
}

async function signIn(app: App, deviceId: string, key = PUBLIC): Promise<string> {
  const response = await fetchOf(app, "POST", "/api/lobby/auth", {
    key,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider: "system-uuid", credentials: { deviceId } }),
  });
  assert.equal(response.status, 200);
  return ((await response.json()) as { sessionToken: string }).sessionToken;
}

async function upload(app: App, path: string, size: number, options: { key?: string; session?: string } = {}) {
  const response = await fetchOf(app, "PUT", path, { ...options, body: new Uint8Array(Buffer.alloc(size, 7)) });
  assert.equal(response.status, 200, await response.text());
}

test("unread downloads past a player's transfers in flight are refused before storage is read, and the bytes held stay bounded", async () => {
  const { app, storage } = setup({ playerPerMinute: 1_000 });
  const session = await signIn(app, "alice");
  await upload(app, "/api/player/files/big", 4 * MiB, { session });

  const before = process.memoryUsage().arrayBuffers;
  const held: Response[] = [];
  const statuses: number[] = [];
  for (let i = 0; i < 30; i++) {
    const response = await fetchOf(app, "GET", "/api/player/files/big", { session });
    statuses.push(response.status);
    held.push(response); // never read: as a client that stops reading
  }
  const grown = process.memoryUsage().arrayBuffers - before;
  const most = (DEFAULT_LIMITS as Partial<Limits>).maxFileTransfersPerPlayer ?? 4;
  assert.ok(grown < 40 * MiB, `the unread answers hold ${Math.round(grown / MiB)} MiB; at most ${most} files' worth is allowed`);
  assert.deepEqual(statuses, [...Array(most).fill(200), ...Array(30 - most).fill(429)]);
  const refused = (await held[most].json()) as { code: string; limit: number };
  assert.deepEqual([refused.code, refused.limit], ["too_many_file_transfers", most]);
  assert.equal(held[most].headers.get("retry-after") !== null, true);
  assert.equal(storage.gets, most, "a refused download never reads the object");

  // A body the client cancels, or reads to the end, gives its place back.
  await held[0].body!.cancel();
  assert.equal((await fetchOf(app, "GET", "/api/player/files/big", { session })).status, 200);
  await held[1].arrayBuffer();
  const next = await fetchOf(app, "GET", "/api/player/files/big", { session });
  assert.equal(next.status, 200);
  assert.equal((await next.arrayBuffer()).byteLength, 4 * MiB, "the whole file is still served");
});

test("a game server's downloads for many players are held to the project's file bytes in flight; another project is not", async () => {
  const { app } = setup({ maxFileTransferBytesPerProject: 10 * MiB });
  for (let i = 0; i < 4; i++) await upload(app, `/api/server/players/steam%3A${i}/files/f`, 4 * MiB, { key: SECRET });
  const held: Response[] = [];
  for (let i = 0; i < 2; i++) {
    const response = await fetchOf(app, "GET", `/api/server/players/steam%3A${i}/files/f`, { key: SECRET });
    assert.equal(response.status, 200);
    held.push(response);
  }
  const busy = await fetchOf(app, "GET", "/api/server/players/steam%3A2/files/f", { key: SECRET });
  assert.equal(busy.status, 429);
  const body = (await busy.json()) as { code: string; limit: number; error: string };
  assert.deepEqual([body.code, body.limit], ["project_file_transfers_busy", 10 * MiB]);
  assert.ok(busy.headers.get("retry-after"));

  const dave = await signIn(app, "dave", OTHER);
  await upload(app, "/api/player/files/d", 4 * MiB, { key: OTHER, session: dave });
  assert.equal((await fetchOf(app, "GET", "/api/player/files/d", { key: OTHER, session: dave })).status, 200);
  for (const response of held) await response.body!.cancel();
  assert.equal((await fetchOf(app, "GET", "/api/server/players/steam%3A2/files/f", { key: SECRET })).status, 200);
});

test("an instance's file bytes in flight have a ceiling for every project together: 503 past it", async () => {
  const { app } = setup({ maxFileTransferBytesPerInstance: 8 * MiB });
  const alice = await signIn(app, "alice");
  const dave = await signIn(app, "dave", OTHER);
  await upload(app, "/api/player/files/a", 4 * MiB, { session: alice });
  await upload(app, "/api/player/files/d", 4 * MiB, { key: OTHER, session: dave });
  const held = [await fetchOf(app, "GET", "/api/player/files/a", { session: alice }), await fetchOf(app, "GET", "/api/player/files/a", { session: alice })];
  assert.deepEqual(held.map((r) => r.status), [200, 200]);
  const busy = await fetchOf(app, "GET", "/api/player/files/d", { key: OTHER, session: dave });
  assert.equal(busy.status, 503);
  assert.equal(((await busy.json()) as { code: string }).code, "file_transfers_busy");
  assert.ok(busy.headers.get("retry-after"));
  for (const response of held) await response.body!.cancel();
  assert.equal((await fetchOf(app, "GET", "/api/player/files/d", { key: OTHER, session: dave })).status, 200);
});

test("a stalled upload holds its place in flight until its body has arrived, and the next one waits for room", async () => {
  const { app } = setup({ maxFileTransferBytesPerProject: 10 * MiB });
  /** A 4 MiB body that sends 1 MiB, then stalls until `finish`. */
  const stalled = () => {
    let finish!: () => void;
    const rest = new Promise<void>((resolve) => (finish = resolve));
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent === 1) await rest;
        if (sent === 4) return controller.close();
        sent++;
        controller.enqueue(new Uint8Array(MiB));
      },
    });
    return { body, finish };
  };
  const first = stalled();
  const second = stalled();
  const uploads = [first, second].map((s, i) =>
    fetchOf(app, "PUT", `/api/server/players/steam%3A${i}/files/f`, { key: SECRET, body: s.body, headers: { "content-length": String(4 * MiB) } })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const busy = await fetchOf(app, "PUT", "/api/server/players/steam%3A9/files/f", {
    key: SECRET,
    body: new Uint8Array(4 * MiB),
    headers: { "content-length": String(4 * MiB) },
  });
  assert.equal(busy.status, 429);
  assert.equal(((await busy.json()) as { code: string }).code, "project_file_transfers_busy");
  first.finish();
  second.finish();
  assert.deepEqual((await Promise.all(uploads)).map((r) => r.status), [200, 200]);
  await upload(app, "/api/server/players/steam%3A9/files/f", 4 * MiB, { key: SECRET });
});

test("a client that goes away while its download is read from storage gives the place back, and later downloads are admitted", async () => {
  // The close came before the answer, so nothing heard it and the place stayed taken for good.
  const { app, storage } = setup({ maxFileTransfersPerPlayer: 1 });
  const session = await signIn(app, "alice");
  await upload(app, "/api/player/files/big", 4 * MiB, { session });
  const read = storage.get.bind(storage);
  let reading!: () => void;
  const reached = new Promise<void>((resolve) => (reading = resolve));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  storage.get = async (key, options) => {
    reading();
    await gate;
    return read(key, options);
  };
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1" });
  try {
    const port = (server.address() as AddressInfo).port;
    const serverClosed = new Promise<void>((resolve) => server.once("connection", (socket) => socket.once("close", () => resolve())));
    const client = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/api/player/files/big",
      agent: false,
      headers: { authorization: `Bearer ${PUBLIC}`, "x-player-session": session },
    });
    client.on("error", () => {});
    client.end();
    await reached;
    client.destroy(); // gone before the answer's headers
    await serverClosed;
    storage.get = read;
    open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const next = await fetchOf(app, "GET", "/api/player/files/big", { session });
    assert.equal(next.status, 200, `the place of the download whose client went away is still taken: ${next.status}`);
    assert.equal((await next.arrayBuffer()).byteLength, 4 * MiB);
  } finally {
    open();
    await stop(100);
  }
});

test("a download whose file was replaced by a larger one while it was read takes a place for the larger size", async () => {
  // The place used to be taken for the first entry's size, and the larger replacement read under it.
  const { app, storage } = setup({ maxFileTransferBytesPerProject: 3 * MiB });
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  await upload(app, "/api/player/files/small", MiB, { session: alice });
  await upload(app, "/api/player/files/f", 64 * 1024, { session: bob });
  const read = storage.get.bind(storage);
  let replaced = false;
  storage.get = async (key, options) => {
    if (!replaced) {
      replaced = true;
      // Replaced between the index read and the storage read: this read misses, and the retry finds the 2.5 MiB one.
      const response = await fetchOf(app, "PUT", "/api/player/files/f", {
        session: bob,
        body: new Uint8Array(2.5 * MiB),
        headers: { "content-length": String(2.5 * MiB) },
      });
      assert.equal(response.status, 200, await response.text());
      return null;
    }
    return read(key, options);
  };
  const held = await fetchOf(app, "GET", "/api/player/files/f", { session: bob });
  assert.equal(held.status, 200);
  storage.get = read;
  // 2.5 MiB is in flight now: another 1 MiB of the project's would pass 3 MiB.
  const busy = await fetchOf(app, "GET", "/api/player/files/small", { session: alice });
  assert.equal(busy.status, 429, "the replacement was read under the smaller entry's place");
  await held.body!.cancel();
});

test("unread large JSON answers are held to a player's places in flight like file downloads, and given back when read or cancelled", async () => {
  // Unbounded, 110 unread GETs of one player's value list took a process from 127 to 1,630 MiB.
  const { app } = setup({ playerPerMinute: 1_000 });
  const session = await signIn(app, "alice");
  for (let i = 0; i < 6; i++) {
    const response = await fetchOf(app, "PUT", `/api/player/data/k${i}`, {
      session,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: "x".repeat(60 * 1024) }),
    });
    assert.equal(response.status, 200, await response.text());
  }
  const most = (DEFAULT_LIMITS as Partial<Limits>).maxFileTransfersPerPlayer ?? 4;
  const held: Response[] = [];
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) {
    const response = await fetchOf(app, "GET", "/api/player/data", { session });
    statuses.push(response.status);
    held.push(response); // never read: as a client that stops reading
  }
  assert.deepEqual(statuses, [...Array(most).fill(200), ...Array(12 - most).fill(429)], "unread large answers were never bounded");
  assert.equal(((await held[most].json()) as { code: string }).code, "too_many_large_answers");
  assert.ok(held[most].headers.get("retry-after"));

  await held[0].body!.cancel();
  const next = await fetchOf(app, "GET", "/api/player/data", { session });
  assert.equal(next.status, 200);
  assert.equal(((await next.json()) as { entries: unknown[] }).entries.length, 6, "the whole answer is still served");
  await held[1].arrayBuffer();
  assert.equal((await fetchOf(app, "GET", "/api/player/data", { session })).status, 200);
  // A small answer is never counted.
  for (let i = 0; i < 8; i++) assert.equal((await fetchOf(app, "GET", "/api/player/data/k0", { session })).status, 200);
});

test("a large answer's or download's pieces are copies: a piece the socket still queues never keeps the whole body alive", async () => {
  // `Buffer.slice` is a view, so a backpressured last piece kept the whole answer after its place in
  // flight was given back.
  const whole = Buffer.alloc(3 * DOWNLOAD_CHUNK_BYTES + 10, 1);
  let released = false;
  const reader = releasingBody(whole, () => (released = true)).getReader();
  const pieces: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pieces.push(value);
  }
  assert.ok(released);
  assert.equal(Buffer.concat(pieces).byteLength, whole.byteLength);
  for (const piece of pieces) {
    assert.notEqual(piece.buffer, whole.buffer, "a piece is a view of the whole body");
    assert.ok(piece.buffer.byteLength <= DOWNLOAD_CHUNK_BYTES, `a piece holds ${piece.buffer.byteLength} bytes behind it`);
  }
});

test("large answers without a player are held per project and network: one network's unread answers of a game never refuse another game's", async () => {
  // The fallback used to be keyed by network alone, so one shared proxy (the website's dashboard) serving
  // different projects was throttled as one.
  const { app } = setup({});
  for (const key of [SECRET, OTHER_SECRET]) {
    for (let i = 0; i < 6; i++) {
      const response = await fetchOf(app, "PUT", `/api/server/players/steam%3A1/data/k${i}`, {
        key,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "x".repeat(60 * 1024) }),
      });
      assert.equal(response.status, 200, await response.text());
    }
  }
  const most = (DEFAULT_LIMITS as Partial<Limits>).maxFileTransfersPerPlayer ?? 4;
  const held: Response[] = [];
  for (let i = 0; i < most; i++) {
    const response = await fetchOf(app, "GET", "/api/server/players/steam%3A1/data", { key: SECRET });
    assert.equal(response.status, 200);
    held.push(response); // never read
  }
  const same = await fetchOf(app, "GET", "/api/server/players/steam%3A1/data", { key: SECRET });
  assert.deepEqual([same.status, ((await same.json()) as { code: string }).code], [429, "too_many_large_answers"], "the game's own are still bounded");
  const other = await fetchOf(app, "GET", "/api/server/players/steam%3A1/data", { key: OTHER_SECRET });
  assert.equal(other.status, 200, `another game behind the same network was refused: ${other.status}`);
  await other.arrayBuffer();
  for (const response of held) await response.body!.cancel();
});

/** A body that sends a few bytes of the `length` it declares, then stalls until `finish`. */
function trickle(length: number) {
  let finish!: () => void;
  const rest = new Promise<void>((resolve) => (finish = resolve));
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new Uint8Array(16));
        return;
      }
      await rest;
      controller.enqueue(new Uint8Array(length - 16));
      controller.close();
    },
  });
  return { body, finish, headers: { "content-length": String(length) } };
}

test("one project's stalled requests for many players are held to its requests at once, refused before the body is read; another project still answers", async () => {
  // Small slow uploads, each its own player id and well inside the file bytes in flight, held every
  // one of a machine's request places.
  const most = 3;
  const { app } = setup({ concurrentRequestsPerProject: most } as Partial<Limits>);
  const stalled = Array.from({ length: most }, () => trickle(64 * 1024));
  const uploads = stalled.map((s, i) =>
    fetchOf(app, "PUT", `/api/server/players/steam%3A${i}/files/f`, { key: SECRET, body: s.body, headers: s.headers })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const extra = trickle(64 * 1024);
  const refused = await Promise.race([
    fetchOf(app, "PUT", "/api/server/players/steam%3A9/files/f", { key: SECRET, body: extra.body, headers: extra.headers }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);
  if (!refused) {
    for (const s of [...stalled, extra]) s.finish();
    await Promise.all(uploads);
  }
  assert.ok(refused, "the request past the project's cap waited for its body instead of being refused");
  assert.equal(refused.status, 429);
  const body = (await refused.json()) as { code: string; limit: number };
  assert.deepEqual([body.code, body.limit], ["project_requests_busy", most]);
  assert.ok(refused.headers.get("retry-after"));

  // Another project is not held by it.
  await signIn(app, "dave", OTHER);

  for (const s of stalled) s.finish();
  assert.deepEqual((await Promise.all(uploads)).map((r) => r.status), [200, 200, 200]);
  await upload(app, "/api/server/players/steam%3A9/files/f", 64 * 1024, { key: SECRET });
});

test("one project's requests waiting in its players' gates are held to its queued bound, refused at once past it; another project still answers", async () => {
  // A waiting request gives back its project place, so a secret key's requests for many player ids,
  // each lane full, queued 32 a player for 10 s and filled the machine's 300 requests though active work was bounded.
  const queued = 4;
  const players = 3;
  const { app } = setup({ queuedRequestsPerProject: queued } as Partial<Limits>);
  // Each player's server lane is full: two uploads stalled on their bodies.
  const stalled = Array.from({ length: players * 2 }, () => trickle(1024));
  const uploads = stalled.map((s, i) =>
    fetchOf(app, "PUT", `/api/server/players/steam%3A${i % players}/files/f${i}`, { key: SECRET, body: s.body, headers: s.headers })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  // `queued` reads wait across the players' lanes, each lane well inside its own 32.
  const waiting = Array.from({ length: queued }, (_, i) =>
    fetchOf(app, "GET", `/api/server/players/steam%3A${i % players}/data`, { key: SECRET })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const started = Date.now();
  const refused = await Promise.race([
    fetchOf(app, "GET", `/api/server/players/steam%3A${queued % players}/data`, { key: SECRET }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000)),
  ]);
  const elapsed = Date.now() - started;
  // Another project is not held by it.
  const other = await signIn(app, "dave", OTHER);
  for (const s of stalled) s.finish();
  assert.deepEqual((await Promise.all(uploads)).map((r) => r.status), Array(players * 2).fill(200));
  assert.deepEqual((await Promise.all(waiting)).map((r) => r.status), Array(queued).fill(200), "the waiting requests ran once the lanes freed");
  assert.ok(refused, `the request past the project's queued bound waited in a player's gate instead of being refused (${elapsed} ms)`);
  assert.equal(refused.status, 429);
  const body = (await refused.json()) as { code: string; limit: number };
  assert.deepEqual([body.code, body.limit], ["project_requests_busy", queued]);
  assert.ok(refused.headers.get("retry-after"));
  assert.ok(other);

  // Every queued place came back once: the project queues `queued` again.
  for (let i = 0; i < 2; i++) {
    const again = Array.from({ length: players * 2 }, () => trickle(1024));
    const held = again.map((s, j) =>
      fetchOf(app, "PUT", `/api/server/players/steam%3A${j % players}/files/g${j}`, { key: SECRET, body: s.body, headers: s.headers })
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const wait = Array.from({ length: queued }, (_, j) => fetchOf(app, "GET", `/api/server/players/steam%3A${j % players}/data`, { key: SECRET }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const s of again) s.finish();
    assert.deepEqual((await Promise.all(held)).map((r) => r.status), Array(players * 2).fill(200));
    assert.deepEqual((await Promise.all(wait)).map((r) => r.status), Array(queued).fill(200), "a queued place was never given back");
  }
});

test("one player's burst waiting in their gate holds none of the project's places, so the game's other players still answer", async () => {
  // The project's bound must not let one player of a game hold out every other: waiting requests hold nothing.
  const { app } = setup({ concurrentRequestsPerProject: 4, playerPerMinute: 1_000 } as Partial<Limits>);
  const alice = await signIn(app, "alice");
  const bob = await signIn(app, "bob");
  const stalled = Array.from({ length: 10 }, () => trickle(1024));
  const burst = stalled.map((s, i) =>
    fetchOf(app, "PUT", `/api/player/data/k${i}`, { session: alice, body: s.body, headers: { ...s.headers, "content-type": "application/json" } })
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const other = await fetchOf(app, "GET", "/api/player/data", { session: bob });
  for (const s of stalled) s.finish();
  await Promise.all(burst);
  assert.equal(other.status, 200, `another player of the game was refused while one player's burst waited: ${await other.text()}`);
});

test("a small file's upload that declares its length is held to the small body deadline, not a large file's", async () => {
  // A 64 KiB upload used to have the 150 s deadline of a 5 MiB one.
  const { app } = setup({ bodyReadMs: 200, fileBodyReadMs: 20_000 });
  const slow = trickle(64 * 1024);
  const started = Date.now();
  const response = await Promise.race([
    fetchOf(app, "PUT", "/api/server/players/steam%3A1/files/f", { key: SECRET, body: slow.body, headers: slow.headers }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
  ]);
  slow.finish();
  assert.ok(response, "the small upload was still waiting for its body after 5 s");
  assert.equal(response.status, 408);
  assert.equal(((await response.json()) as { code: string }).code, "request_body_timeout");
  assert.ok(Date.now() - started < 5_000);
});

test("an answer the client does not take within the send deadline is cut off, and its body is cancelled", async () => {
  let cancelled = false;
  const app = {
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(256 * 1024));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "application/octet-stream" } }
      ),
  } as unknown as App;
  const { server, stop } = await startServer(app, { port: 0, host: "127.0.0.1", sendTimeoutMs: 300 } as Parameters<typeof startServer>[1]);
  try {
    const port = (server.address() as AddressInfo).port;
    // Watched on the server's side: a client that never reads does not see the close either.
    const serverClosed = new Promise<void>((resolve) => server.once("connection", (socket) => socket.once("close", () => resolve())));
    let client: ReturnType<typeof httpRequest> | undefined;
    const closed = await new Promise<boolean>((resolve) => {
      client = httpRequest({ host: "127.0.0.1", port, path: "/", agent: false }, (res) => {
        res.pause(); // a client that never reads
      });
      client.on("error", () => {});
      client.end();
      void serverClosed.then(() => resolve(true));
      setTimeout(() => resolve(false), 3_000);
    });
    client?.destroy();
    assert.equal(closed, true, "the server cut the connection of an answer not taken in time");
    assert.equal(cancelled, true, "the body stopped being produced");
  } finally {
    await stop(100);
  }
});
