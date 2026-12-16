import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { test } from "node:test";
import { egressKeysFromSeed, mintEgressToken, type EgressToken } from "../src/hosting/egress.ts";
import { inAddressRange, parseAddressRange, type ResolvedAddress } from "../src/outbound/http.ts";
import { createSocket } from "node:dgram";
import { createEgressProxy, createResolve, DEFAULT_EGRESS_LIMITS, loadProxyConfig, type EgressProxyOptions } from "../src/proxy/egress-proxy.ts";

// The egress proxy: the one way hosted code reaches
// anything. CONNECT to port 443 of a host its call's egress token names, resolved once by the proxy to public
// addresses only, with caps per project. Everything here listens on 127.0.0.1 only.

const KEYS = egressKeysFromSeed(Buffer.alloc(32, 21));
const OTHER = egressKeysFromSeed(Buffer.alloc(32, 22));
const HOST = "backend.example.test";

function tokenFor(overrides: Partial<EgressToken> = {}, keys = KEYS): string {
  return mintEgressToken(keys.privateKey, {
    projectId: "p1",
    scope: "production",
    callId: `call_${Math.random().toString(36).slice(2)}`,
    hosts: [HOST],
    expiresAt: Date.now() + 10_000,
    ...overrides,
  });
}

/** A server on 127.0.0.1 that echoes what it gets: what the tunnel reaches. */
async function echoServer(): Promise<{ server: Server; port: number; accepted: () => number }> {
  let accepted = 0;
  const server = createServer((socket) => {
    accepted++;
    socket.on("error", () => {});
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, port: (server.address() as AddressInfo).port, accepted: () => accepted };
}

/**
 * A proxy on 127.0.0.1 whose names resolve as `names` says. Tunnels go to the echo server whatever port they asked for
 * (only 443 is ever asked for), and `dialed` records the address each one was opened to.
 */
async function proxyWith(options: Partial<EgressProxyOptions> & { names?: Record<string, string[]>; loopback?: boolean } = {}) {
  const echo = await echoServer();
  const dialed: string[] = [];
  const logs: string[] = [];
  const names = options.names ?? { [HOST]: ["127.0.0.1"] };
  const proxy = createEgressProxy({
    publicKey: KEYS.publicKey,
    resolve: async (host) => {
      const found = names[host];
      if (!found) throw new Error("no such name");
      return found.map((address): ResolvedAddress => ({ address, family: address.includes(":") ? 6 : 4 }));
    },
    // Tests only: the echo server on loopback stands in for a public host.
    ...(options.loopback === false ? {} : { isAllowed: (address: string) => address === "127.0.0.1" }),
    dial: (address, port) => {
      dialed.push(`${address.address}:${port}`);
      return connect(echo.port, "127.0.0.1");
    },
    log: (line) => logs.push(line),
    ...options,
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const port = (proxy.address() as AddressInfo).port;
  const close = async () => {
    proxy.close();
    echo.server.close();
  };
  return { port, dialed, logs, echo, proxy, close };
}

/** Sends one CONNECT and reads the proxy's status line; the socket stays open as the tunnel when it was allowed. */
async function tunnel(port: number, target: string, token: string | null, extra = ""): Promise<{ status: number; socket: Socket }> {
  const socket = connect(port, "127.0.0.1");
  await once(socket, "connect");
  const auth = token === null ? "" : `Proxy-Authorization: Bearer ${token}\r\n`;
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}${extra}\r\n`);
  let head = "";
  while (!head.includes("\r\n\r\n")) {
    const [chunk] = (await Promise.race([once(socket, "data"), once(socket, "end").then(() => [Buffer.alloc(0)])])) as [Buffer];
    if (chunk.length === 0) break;
    head += chunk.toString("latin1");
  }
  const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1] ?? 0);
  return { status, socket };
}

async function echoes(socket: Socket, text: string): Promise<boolean> {
  socket.write(text);
  let got = "";
  while (got.length < text.length) {
    const [chunk] = (await Promise.race([once(socket, "data"), once(socket, "close").then(() => [null])])) as [Buffer | null];
    if (chunk === null) return false;
    got += chunk.toString();
  }
  return got === text;
}

const closed = (socket: Socket) => new Promise<void>((resolve) => (socket.destroyed ? resolve() : socket.once("close", () => resolve())));

test("a tunnel to the token's host on 443 carries bytes both ways, to the address the proxy checked", async () => {
  const p = await proxyWith();
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(status, 200);
    assert.ok(await echoes(socket, "hello through the proxy"));
    assert.deepEqual(p.dialed, ["127.0.0.1:443"], "the checked address, never the name again");
    socket.destroy();
  } finally {
    await p.close();
  }
});

// The tunnel used to write each chunk on without looking at what `write` answered, so a side that
// reads slowly (or not at all) made the proxy hold everything the other side sent, in the task's memory, up to the
// call's byte budget for each of a project's tunnels. Each side is now read only as fast as the other takes it.
const MIB = 1024 * 1024;
const WIDE = { bytesPerCall: 1024 * MIB, bytesPerProjectPerMonth: 1024 * MIB };
const settle = () => new Promise((resolve) => setTimeout(resolve, 1_000));

test("a tunnel reads the caller no faster than the far end takes it: nothing piles up in the proxy", async () => {
  // A far end that accepts and never reads.
  const sink = createServer((socket) => {
    socket.on("error", () => {});
    socket.pause();
  });
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  let upstream: Socket | undefined;
  const p = await proxyWith({
    limits: WIDE,
    dial: () => (upstream = connect((sink.address() as AddressInfo).port, "127.0.0.1")),
  });
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(status, 200);
    socket.on("error", () => {});
    const chunk = Buffer.alloc(64 * 1024, 1);
    for (let i = 0; i < 256; i++) socket.write(chunk); // 16 MiB
    await settle();
    assert.ok(upstream, "dialed");
    assert.ok(upstream.writableLength < MIB, `the proxy holds ${upstream.writableLength} bytes for a far end that reads nothing`);
    socket.destroy();
  } finally {
    await p.close();
    sink.close();
  }
});

test("a tunnel reads the far end no faster than the caller takes it: nothing piles up in the proxy", async () => {
  // A far end that sends 16 MiB at once.
  const source = createServer((socket) => {
    socket.on("error", () => {});
    const chunk = Buffer.alloc(64 * 1024, 2);
    for (let i = 0; i < 256; i++) socket.write(chunk);
  });
  source.listen(0, "127.0.0.1");
  await once(source, "listening");
  const p = await proxyWith({ limits: WIDE, dial: () => connect((source.address() as AddressInfo).port, "127.0.0.1") });
  let callerSide: Socket | undefined;
  p.proxy.on("connect", (_req, socket: Socket) => (callerSide = socket));
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(status, 200);
    socket.on("error", () => {});
    // A caller that reads nothing more.
    socket.pause();
    await settle();
    assert.ok(callerSide, "connected");
    assert.ok(callerSide.writableLength < MIB, `the proxy holds ${callerSide.writableLength} bytes for a caller that reads nothing`);
    socket.destroy();
  } finally {
    await p.close();
    source.close();
  }
});

test("held back and let go again, a tunnel still carries every byte both ways", async () => {
  const p = await proxyWith({ limits: WIDE });
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(status, 200);
    const sent = Buffer.alloc(8 * MIB);
    for (let i = 0; i < sent.length; i++) sent[i] = i % 251;
    socket.write(sent);
    const got: Buffer[] = [];
    let length = 0;
    // Read slowly at first, so both sides of the tunnel are paused and resumed on the way.
    socket.pause();
    await settle();
    await new Promise<void>((resolve, reject) => {
      socket.on("data", (chunk: Buffer) => {
        got.push(chunk);
        length += chunk.length;
        if (length >= sent.length) resolve();
      });
      socket.once("close", () => reject(new Error(`the tunnel closed after ${length} of ${sent.length} bytes`)));
      socket.resume();
    });
    assert.ok(Buffer.concat(got).equals(sent));
    socket.destroy();
  } finally {
    await p.close();
  }
});

test("no token, another key's token, an expired one or a scheme other than Bearer: 407, nothing dialed", async () => {
  const p = await proxyWith();
  try {
    for (const [what, token] of [
      ["none", null],
      ["another key", tokenFor({}, OTHER)],
      ["expired", tokenFor({ expiresAt: Date.now() - 1 })],
      ["not a token", "fg_abc.def"],
    ] as const) {
      const { status, socket } = await tunnel(p.port, `${HOST}:443`, token);
      assert.equal(status, 407, what);
      socket.destroy();
    }
    const basic = await tunnel(p.port, `${HOST}:443`, null, `Proxy-Authorization: Basic ${Buffer.from(`x:${tokenFor()}`).toString("base64")}\r\n`);
    assert.equal(basic.status, 407, "Basic");
    basic.socket.destroy();
    assert.deepEqual(p.dialed, []);
  } finally {
    await p.close();
  }
});

test("only port 443 of a host the token names: another host, another port, an address or a wildcard are refused", async () => {
  const p = await proxyWith({ names: { [HOST]: ["127.0.0.1"], "other.example.test": ["127.0.0.1"] } });
  try {
    for (const target of ["other.example.test:443", `${HOST}:80`, `${HOST}:8443`, "127.0.0.1:443", "[::1]:443", `${HOST.toUpperCase()}x:443`, HOST, `${HOST}:443:1`]) {
      const { status, socket } = await tunnel(p.port, target, tokenFor());
      assert.equal(status, 403, target);
      socket.destroy();
    }
    assert.deepEqual(p.dialed, []);
  } finally {
    await p.close();
  }
});

test("a name is matched without regard to case, as DNS does", async () => {
  const p = await proxyWith();
  try {
    const { status, socket } = await tunnel(p.port, "Backend.Example.TEST:443", tokenFor());
    assert.equal(status, 200);
    socket.destroy();
  } finally {
    await p.close();
  }
});

test("anything but CONNECT is refused: the proxy is never a web proxy or a server", async () => {
  const p = await proxyWith();
  try {
    const socket = connect(p.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(`GET http://${HOST}/ HTTP/1.1\r\nHost: ${HOST}\r\nProxy-Authorization: Bearer ${tokenFor()}\r\n\r\n`);
    const [chunk] = (await once(socket, "data")) as [Buffer];
    assert.match(chunk.toString(), /^HTTP\/1\.1 405/);
    socket.destroy();
    assert.deepEqual(p.dialed, []);
  } finally {
    await p.close();
  }
});

test("with the production rules, a name with any address that is not public is refused, and so is a refused range", async () => {
  const p = await proxyWith({
    loopback: false,
    names: {
      "private.example.test": ["10.0.0.5"],
      "mixed.example.test": ["8.8.8.8", "169.254.169.254"],
      "vpc.example.test": ["8.8.4.4"],
      "fine.example.test": ["8.8.8.8"],
    },
    refused: [parseAddressRange("8.8.4.0/24")!],
  });
  try {
    for (const host of ["private.example.test", "mixed.example.test", "vpc.example.test", "missing.example.test"]) {
      const { status, socket } = await tunnel(p.port, `${host}:443`, tokenFor({ hosts: [host] }));
      assert.ok(status === 403 || status === 502, `${host}: ${status}`);
      socket.destroy();
    }
    assert.deepEqual(p.dialed, [], "nothing dialed for any of them");
    // The same rules let a public address through.
    const ok = await tunnel(p.port, "fine.example.test:443", tokenFor({ hosts: ["fine.example.test"] }));
    assert.equal(ok.status, 200);
    assert.deepEqual(p.dialed, ["8.8.8.8:443"]);
    ok.socket.destroy();
  } finally {
    await p.close();
  }
});

test("a project's tunnels at once are capped; another project's are not touched by it", async () => {
  const p = await proxyWith({ limits: { connectionsAtOnce: 1 } });
  try {
    const first = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(first.status, 200);
    const second = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(second.status, 429);
    second.socket.destroy();
    const theirs = await tunnel(p.port, `${HOST}:443`, tokenFor({ projectId: "p2" }));
    assert.equal(theirs.status, 200, "another project");
    theirs.socket.destroy();
    // Once the first closes, its place is free again.
    first.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const again = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(again.status, 200);
    again.socket.destroy();
  } finally {
    await p.close();
  }
});

test("a project's new tunnels per minute are capped", async () => {
  const p = await proxyWith({ limits: { connectionsPerMinute: 2 } });
  try {
    for (const expected of [200, 200, 429]) {
      const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
      assert.equal(status, expected);
      socket.destroy();
    }
  } finally {
    await p.close();
  }
});

test("a call's bytes are capped across its tunnels: past the cap the tunnel is closed and no new one opens", async () => {
  const p = await proxyWith({ limits: { bytesPerCall: 1000 } });
  try {
    const token = tokenFor();
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, token);
    assert.equal(status, 200);
    assert.ok(await echoes(socket, "x".repeat(300)), "under the cap");
    socket.write("y".repeat(2000));
    await closed(socket);
    const after = await tunnel(p.port, `${HOST}:443`, token);
    assert.equal(after.status, 429, "the call has used its bytes");
    after.socket.destroy();
  } finally {
    await p.close();
  }
});

// A project's calls each had a byte cap, but nothing bounded a project's bytes across
// calls, so a busy function could move terabytes a month through our NAT. Each project now has a budget per UTC month.
test("a project's bytes in a UTC month are capped across its calls: past it tunnels close and none open until the month turns", async () => {
  let at = Date.UTC(2026, 11, 31, 23, 58);
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 1000 }, now: () => at });
  const token = (overrides: Partial<EgressToken> = {}) => tokenFor({ expiresAt: at + 10_000, ...overrides });
  try {
    const first = await tunnel(p.port, `${HOST}:443`, token());
    assert.equal(first.status, 200);
    assert.ok(await echoes(first.socket, "x".repeat(300)), "under the budget");
    first.socket.destroy();
    // Another call of the same project goes on counting the same month.
    const second = await tunnel(p.port, `${HOST}:443`, token());
    assert.equal(second.status, 200);
    second.socket.write("y".repeat(1000));
    await closed(second.socket);
    const refused = await tunnel(p.port, `${HOST}:443`, token());
    assert.equal(refused.status, 429, "the project's month is used up, whatever the call");
    refused.socket.destroy();
    assert.ok(p.logs.some((line) => /monthly egress budget/.test(line) && line.includes("project=p1")), p.logs.join("\n"));
    const theirs = await tunnel(p.port, `${HOST}:443`, token({ projectId: "p2" }));
    assert.equal(theirs.status, 200, "another project's month is its own");
    theirs.socket.destroy();
    // A new UTC month, a new budget.
    at = Date.UTC(2027, 0, 1, 0, 0, 30);
    const next = await tunnel(p.port, `${HOST}:443`, token());
    assert.equal(next.status, 200);
    next.socket.destroy();
  } finally {
    await p.close();
  }
});

// Each task used to count a project's month in its own memory, so a restart (a deploy, a replaced
// task) started the month again from zero and two tasks each counted only their own share. The month is now counted in a
// ledger every task shares (DynamoDB in the hosting account), added to in batches and read when a tunnel opens.

/** A ledger shared by the proxies of one test, as the hosting account's table is shared by every task. */
/**
 * The shared ledger as DynamoDB keeps it: a batch (`writer`, `seq`) counts once per project and month, as the condition
 * on the task's attribute does. `lose` makes that many adds count and then throw, as an answer lost on the way back.
 */
function sharedLedger() {
  const totals = new Map<string, number>();
  const newest = new Map<string, number>();
  const state = { down: false, adds: 0, reads: 0, lose: 0, batches: [] as { writer: string; seq: number; bytes: number }[] };
  const key = (project: string, month: string) => `${project}\n${month}`;
  return {
    state,
    total: (project: string, month: string) => totals.get(key(project, month)) ?? 0,
    add: async (project: string, month: string, bytes: number, batch?: { writer: string; seq: number }) => {
      if (state.down) throw new Error("the ledger cannot be reached");
      state.adds++;
      state.batches.push({ writer: batch?.writer ?? "", seq: batch?.seq ?? 0, bytes });
      const seen = batch ? newest.get(`${key(project, month)}\n${batch.writer}`) : undefined;
      if (seen === undefined || seen < batch!.seq) {
        totals.set(key(project, month), (totals.get(key(project, month)) ?? 0) + bytes);
        if (batch) newest.set(`${key(project, month)}\n${batch.writer}`, batch.seq);
      }
      if (state.lose > 0) {
        state.lose--;
        throw new Error("the ledger's answer was lost");
      }
      return totals.get(key(project, month))!;
    },
    read: async (project: string, month: string) => {
      if (state.down) throw new Error("the ledger cannot be reached");
      state.reads++;
      return totals.get(key(project, month)) ?? 0;
    },
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MONTH_AT = Date.UTC(2026, 11, 10, 12, 0);
const fixedNow = () => MONTH_AT;
const monthToken = (overrides: Partial<EgressToken> = {}) => tokenFor({ expiresAt: MONTH_AT + 10_000, ...overrides });

test("a restarted proxy task goes on counting its project's month where the last one left off", async () => {
  const ledger = sharedLedger();
  const options = { limits: { bytesPerProjectPerMonth: 1000 }, now: fixedNow, ledger, ledgerFlushMs: 20, ledgerRefreshMs: 0 };
  const before = await proxyWith(options);
  try {
    const first = await tunnel(before.port, `${HOST}:443`, monthToken());
    assert.equal(first.status, 200);
    assert.ok(await echoes(first.socket, "x".repeat(300)), "under the budget");
    first.socket.write("y".repeat(1000));
    await closed(first.socket);
    await wait(100);
  } finally {
    // The task goes away (a deploy, a replaced task): nothing of its memory survives.
    await before.close();
  }
  const after = await proxyWith(options);
  try {
    const refused = await tunnel(after.port, `${HOST}:443`, monthToken());
    assert.equal(refused.status, 429, "the month was used up before the restart");
    refused.socket.destroy();
    assert.deepEqual(after.dialed, []);
  } finally {
    await after.close();
  }
});

test("two proxy tasks share one month's budget: neither lets a project past what both together moved", async () => {
  const ledger = sharedLedger();
  const options = { limits: { bytesPerProjectPerMonth: 1000 }, now: fixedNow, ledger, ledgerFlushMs: 20, ledgerRefreshMs: 0 };
  const a = await proxyWith(options);
  const b = await proxyWith(options);
  try {
    const onA = await tunnel(a.port, `${HOST}:443`, monthToken());
    assert.equal(onA.status, 200);
    assert.ok(await echoes(onA.socket, "x".repeat(250)), "500 bytes through task a");
    onA.socket.destroy();
    await wait(100);
    const onB = await tunnel(b.port, `${HOST}:443`, monthToken());
    assert.equal(onB.status, 200, "task b sees 500 of 1000 used");
    assert.ok(await echoes(onB.socket, "x".repeat(250)), "500 more through task b");
    onB.socket.destroy();
    await wait(100);
    for (const task of [a, b]) {
      const refused = await tunnel(task.port, `${HOST}:443`, monthToken());
      assert.equal(refused.status, 429, "1000 of 1000 used across both tasks");
      refused.socket.destroy();
    }
    const theirs = await tunnel(a.port, `${HOST}:443`, monthToken({ projectId: "p2" }));
    assert.equal(theirs.status, 200, "another project's month is its own");
    theirs.socket.destroy();
  } finally {
    await a.close();
    await b.close();
  }
});

test("a task that is stopped adds what its tunnels moved to the shared month before it goes", async () => {
  const ledger = sharedLedger();
  // No batch is due for a minute: only the flush at close can carry these bytes.
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 1000 }, now: fixedNow, ledger, ledgerFlushMs: 60_000, ledgerRefreshMs: 0 });
  const { status, socket } = await tunnel(p.port, `${HOST}:443`, monthToken());
  assert.equal(status, 200);
  assert.ok(await echoes(socket, "x".repeat(300)));
  socket.destroy();
  await wait(50);
  await p.close();
  for (let i = 0; i < 50 && ledger.total("p1", "2026-12") < 600; i++) await wait(20);
  assert.equal(ledger.total("p1", "2026-12"), 600);
});

test("a flush settles only once every batch on its way has answered, also one another flush started", async () => {
  const ledger = sharedLedger();
  const slow = { ...ledger, add: async (project: string, month: string, bytes: number) => (await wait(150), ledger.add(project, month, bytes)) };
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 1000 }, now: fixedNow, ledger: slow, ledgerFlushMs: 60_000, ledgerRefreshMs: 0 });
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(status, 200);
    assert.ok(await echoes(socket, "x".repeat(100)));
    socket.destroy();
    void p.proxy.flushLedger();
    // A stopping task calls it again: it must wait for the batch the first call sent.
    await p.proxy.flushLedger();
    assert.equal(ledger.total("p1", "2026-12"), 200);
  } finally {
    await p.close();
  }
});

// An add that was made but whose answer was lost must not be added again
// with the next batch (refusing the project early); a stopping task must not leave while bytes are still counted here.
test("a batch whose add was made but whose answer was lost is sent again as the same batch, and counted once", async () => {
  const ledger = sharedLedger();
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 10_000 }, now: fixedNow, ledger, ledgerFlushMs: 60_000, ledgerRefreshMs: 0 });
  try {
    const first = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(first.status, 200);
    assert.ok(await echoes(first.socket, "x".repeat(100)));
    ledger.state.lose = 1;
    await p.proxy.flushLedger(0);
    assert.equal(ledger.total("p1", "2026-12"), 200, "made, though its answer was lost");
    assert.ok(await echoes(first.socket, "y".repeat(50)), "more moved meanwhile");
    first.socket.destroy();
    await p.proxy.flushLedger(1_000);
    assert.equal(ledger.total("p1", "2026-12"), 300, "200 once, then the 100 more: never 500");
    const [lost, again] = ledger.state.batches;
    assert.deepEqual([again.writer, again.seq, again.bytes], [lost.writer, lost.seq, lost.bytes], "sent again as it was");
    assert.match(lost.writer, /^[0-9a-f]{16}$/);
  } finally {
    await p.close();
  }
});

test("a stopping task's flush waits out the batch on its way, then sends what was counted meanwhile, and retries until its deadline", async () => {
  const ledger = sharedLedger();
  const gate = { open: null as (() => void) | null, first: true };
  const slow = {
    ...ledger,
    add: async (project: string, month: string, bytes: number, batch?: { writer: string; seq: number }) => {
      // Only the first add is held back.
      if (gate.first) {
        gate.first = false;
        await new Promise<void>((resolve) => (gate.open = resolve));
      }
      return ledger.add(project, month, bytes, batch);
    },
  };
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 10_000 }, now: fixedNow, ledger: slow, ledgerFlushMs: 60_000, ledgerRefreshMs: 0 });
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(status, 200);
    assert.ok(await echoes(socket, "x".repeat(100)));
    const firstBatch = p.proxy.flushLedger(0);
    assert.ok(await echoes(socket, "y".repeat(50)), "counted while the first batch is on its way");
    socket.destroy();
    // The ledger is down when the first batch's answer comes: the stop's flush must retry, not leave.
    ledger.state.down = true;
    setTimeout(() => gate.open?.(), 50);
    setTimeout(() => (ledger.state.down = false), 400);
    await p.proxy.flushLedger(5_000);
    await firstBatch;
    assert.equal(ledger.total("p1", "2026-12"), 300, "every byte reached the ledger before the flush settled");
  } finally {
    await p.close();
  }
});

test("what a stopping task could not add by its deadline is logged with its project, month and bytes", async () => {
  const ledger = sharedLedger();
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 10_000 }, now: fixedNow, ledger, ledgerFlushMs: 60_000, ledgerRefreshMs: 0 });
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(status, 200);
    assert.ok(await echoes(socket, "x".repeat(100)));
    socket.destroy();
    ledger.state.down = true;
    const started = Date.now();
    await p.proxy.flushLedger(300);
    assert.ok(Date.now() - started < 2_000, "the deadline holds");
    assert.ok(
      p.logs.some((line) => /egress ledger: not added before the deadline: project=p1 month=2026-12 bytes=200/.test(line)),
      p.logs.join("\n")
    );
  } finally {
    await p.close();
  }
});

test("the month's ledger unreachable: new tunnels are refused 503, never let through uncounted; open ones are still held to the budget", async () => {
  const ledger = sharedLedger();
  const p = await proxyWith({ limits: { bytesPerProjectPerMonth: 1000 }, now: fixedNow, ledger, ledgerFlushMs: 20, ledgerRefreshMs: 0 });
  try {
    const open = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(open.status, 200);
    ledger.state.down = true;
    const refused = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(refused.status, 503, "no count to hold the project to: refused");
    refused.socket.destroy();
    assert.deepEqual(p.dialed, ["127.0.0.1:443"], "only the tunnel opened before");
    assert.ok(p.logs.some((line) => /refused 503 egress_ledger_unavailable project=p1/.test(line)), p.logs.join("\n"));
    // The tunnel already open is counted in the task's memory and still closes past the budget.
    open.socket.write("y".repeat(1200));
    await closed(open.socket);
    // Back again: what was counted meanwhile reaches the ledger, and the project is held to it.
    ledger.state.down = false;
    await wait(100);
    assert.ok(ledger.total("p1", "2026-12") >= 1000, String(ledger.total("p1", "2026-12")));
    const after = await tunnel(p.port, `${HOST}:443`, monthToken());
    assert.equal(after.status, 429);
    after.socket.destroy();
    const theirs = await tunnel(p.port, `${HOST}:443`, monthToken({ projectId: "p2" }));
    assert.equal(theirs.status, 200, "with the ledger back, another project opens");
    theirs.socket.destroy();
  } finally {
    await p.close();
  }
});

// 16 MB a call was far more than a call to the backend needs, and every call of a busy
// function could move it.
test("a call moves at most 4 MiB through the proxy, both ways together, unless the proxy is told less", () => {
  assert.equal(DEFAULT_EGRESS_LIMITS.bytesPerCall, 4 * 1024 * 1024);
});

/** A raw connection to the proxy from `from` (another loopback address stands in for another source). */
async function rawConnection(port: number, from = "127.0.0.1"): Promise<{ socket: Socket; refused: Promise<boolean> }> {
  const socket = connect({ port, host: "127.0.0.1", localAddress: from });
  socket.on("error", () => {});
  await once(socket, "connect");
  // Refused: the proxy answers 503 and closes at once, before any request. Kept: nothing comes within the wait.
  const refused = new Promise<boolean>((resolve) => {
    let got = "";
    socket.on("data", (chunk: Buffer) => (got += chunk.toString("latin1")));
    socket.once("close", () => resolve(got.startsWith("HTTP/1.1 503")));
    setTimeout(() => resolve(false), 300);
  });
  return { socket, refused };
}

// The proxy used to cap tunnels per project only after a token was read, so connections
// that never sent one (or sent many) were unbounded per source and in all.
test("connections per source address are capped before anything is read, and another source keeps its own", async () => {
  const p = await proxyWith({ limits: { connectionsPerSource: 2 } });
  const open: Socket[] = [];
  try {
    const first = await rawConnection(p.port);
    const second = await rawConnection(p.port);
    const third = await rawConnection(p.port);
    open.push(first.socket, second.socket, third.socket);
    assert.deepEqual(await Promise.all([first.refused, second.refused, third.refused]), [false, false, true]);
    const other = await rawConnection(p.port, "127.0.0.2");
    open.push(other.socket);
    assert.equal(await other.refused, false, "another source address");
    assert.ok(p.logs.some((line) => /refused connection per_source/.test(line) && line.includes("source=127.0.0.1")), p.logs.join("\n"));
    // A closed connection frees its place.
    first.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const again = await rawConnection(p.port);
    open.push(again.socket);
    assert.equal(await again.refused, false);
  } finally {
    for (const socket of open) socket.destroy();
    await p.close();
  }
});

test("connections to one proxy task are capped in all, whatever their source", async () => {
  const p = await proxyWith({ limits: { connectionsTotal: 2 } });
  const open: Socket[] = [];
  try {
    const a = await rawConnection(p.port);
    const b = await rawConnection(p.port, "127.0.0.2");
    const c = await rawConnection(p.port, "127.0.0.3");
    open.push(a.socket, b.socket, c.socket);
    assert.deepEqual(await Promise.all([a.refused, b.refused, c.refused]), [false, false, true]);
    assert.ok(p.logs.some((line) => /refused connection total/.test(line)), p.logs.join("\n"));
  } finally {
    for (const socket of open) socket.destroy();
    await p.close();
  }
});

test("a project's tunnels at once are refused with its project named in the log", async () => {
  const p = await proxyWith({ limits: { connectionsAtOnce: 1 } });
  try {
    const first = await tunnel(p.port, `${HOST}:443`, tokenFor());
    const second = await tunnel(p.port, `${HOST}:443`, tokenFor());
    assert.equal(second.status, 429);
    first.socket.destroy();
    second.socket.destroy();
    assert.ok(p.logs.some((line) => /refused 429 at_once project=p1/.test(line)), p.logs.join("\n"));
  } finally {
    await p.close();
  }
});

test("a tunnel ends when its token does", async () => {
  const p = await proxyWith();
  try {
    const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor({ expiresAt: Date.now() + 300 }));
    assert.equal(status, 200);
    const started = Date.now();
    await closed(socket);
    assert.ok(Date.now() - started < 2000);
  } finally {
    await p.close();
  }
});

test("the proxy's log names hosts and byte counts, never a token or a byte of what was sent", async () => {
  const p = await proxyWith();
  try {
    const token = tokenFor();
    const { socket } = await tunnel(p.port, `${HOST}:443`, token);
    await echoes(socket, "player-secret-payload");
    socket.destroy();
    const refused = await tunnel(p.port, "other.example.test:443", token);
    refused.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    const all = p.logs.join("\n");
    assert.ok(all.includes(HOST));
    assert.ok(!all.includes("et_") && !all.includes(token.slice(10, 40)) && !all.includes("player-secret-payload"), all);
  } finally {
    await p.close();
  }
});

test("the proxy's settings: the public key is required, ranges must read, and it listens on this machine unless told", () => {
  const config = loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_REFUSED_RANGES: "10.0.0.0/16, 203.0.113.9" });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 47614);
  assert.equal(config.refused.length, 2);
  assert.ok(inAddressRange("10.0.200.1", config.refused[0]) && inAddressRange("203.0.113.9", config.refused[1]));
  assert.throws(() => loadProxyConfig({}), /PURR_PROXY_EGRESS_PUBLIC_KEY/);
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: "00" }), /PURR_PROXY_EGRESS_PUBLIC_KEY/);
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_REFUSED_RANGES: "10.0.0.0/40" }), /PURR_PROXY_REFUSED_RANGES/);
  // The backend's seed is never the proxy's key: a 64-hex seed is not taken for a public key by mistake silently.
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_BACKEND_EGRESS_KEY: "ab".repeat(32) }), /PURR_BACKEND_EGRESS_KEY/);
});

// The proxy runs as two tasks behind one load balancer, each counting on its own, so a project got
// twice its budget. Each task now enforces its share (the budget divided by the task count), never more.
// The month's bytes are the exception: every task counts them in one shared ledger,
// so each task holds the whole month, and a task told to listen beyond this machine without that ledger does not start.
const LEDGER_ENV = { PURR_PROXY_LEDGER_TABLE: "purr-egress-ledger", PURR_PROXY_LEDGER_REGION: "us-east-1" };

test("each of the proxy's tasks enforces its share of a project's budget, so all of them together never pass it", async () => {
  const two = loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_HOST: "0.0.0.0", PURR_PROXY_TASKS: "2", ...LEDGER_ENV });
  assert.deepEqual(two.limits, {
    ...DEFAULT_EGRESS_LIMITS,
    connectionsAtOnce: DEFAULT_EGRESS_LIMITS.connectionsAtOnce / 2,
    connectionsPerMinute: DEFAULT_EGRESS_LIMITS.connectionsPerMinute / 2,
    bytesPerCall: DEFAULT_EGRESS_LIMITS.bytesPerCall / 2,
    // Counted in the shared ledger: the whole month on every task, never split.
    bytesPerProjectPerMonth: DEFAULT_EGRESS_LIMITS.bytesPerProjectPerMonth,
  });
  // One task on this machine (the default) has the whole budget.
  assert.deepEqual(loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex }).limits, DEFAULT_EGRESS_LIMITS);
  // Listening beyond this machine, how many tasks share the budget must be said: never guessed as one.
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_HOST: "0.0.0.0", ...LEDGER_ENV }), /PURR_PROXY_TASKS/);
  // ... and so must the shared ledger: without it a restart would start the month again.
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_HOST: "0.0.0.0", PURR_PROXY_TASKS: "2" }), /PURR_PROXY_LEDGER_TABLE/);
  assert.throws(
    () => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_TASKS: "1", PURR_PROXY_LEDGER_TABLE: "purr-egress-ledger" }),
    /PURR_PROXY_LEDGER_REGION/
  );
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, ...LEDGER_ENV, PURR_PROXY_LEDGER_TABLE: "a b" }), /PURR_PROXY_LEDGER_TABLE/);
  assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, ...LEDGER_ENV, PURR_PROXY_LEDGER_REGION: "x/y" }), /PURR_PROXY_LEDGER_REGION/);
  assert.deepEqual(loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, ...LEDGER_ENV }).ledger, { table: "purr-egress-ledger", region: "us-east-1" });
  for (const tasks of ["0", "x", "1.5", "65"]) {
    assert.throws(() => loadProxyConfig({ PURR_PROXY_EGRESS_PUBLIC_KEY: KEYS.publicKeyHex, PURR_PROXY_TASKS: tasks }), /PURR_PROXY_TASKS/, tasks);
  }

  // Two tasks with their shares: a project's tunnels at once across both stay within the one budget.
  const tasks = [await proxyWith({ limits: two.limits }), await proxyWith({ limits: two.limits })];
  const open: Socket[] = [];
  try {
    let allowed = 0;
    for (const p of tasks) {
      for (let i = 0; i <= two.limits.connectionsAtOnce; i++) {
        const { status, socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
        open.push(socket);
        if (status === 200) allowed++;
      }
    }
    assert.equal(allowed, DEFAULT_EGRESS_LIMITS.connectionsAtOnce);
  } finally {
    for (const socket of open) socket.destroy();
    for (const p of tasks) await p.close();
  }
});

/** A nameserver on 127.0.0.1: "quiet" names get no answer, any other name is 203.0.113.9 with no IPv6 address. */
async function nameserver() {
  const server = createSocket("udp4");
  server.on("message", (query, from) => {
    const labels = query.subarray(12);
    let end = 0;
    while (labels[end] !== 0) end += labels[end] + 1;
    if (labels.subarray(0, end).includes("quiet")) return;
    const isA = labels.readUInt16BE(end + 1) === 1;
    const header = Buffer.from([query[0], query[1], 0x81, 0x80, 0, 1, 0, isA ? 1 : 0, 0, 0, 0, 0]);
    const record = Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 203, 0, 113, 9]);
    server.send(Buffer.concat([header, labels.subarray(0, end + 5), ...(isA ? [record] : [])]), from.port, from.address);
  });
  server.bind(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

test("names whose nameserver never answers hold up nobody else's, and are given up before the connect timeout", async () => {
  const dns = await nameserver();
  try {
    const resolve = createResolve([`127.0.0.1:${dns.address().port}`]);
    const started = Date.now();
    const quiet = Promise.allSettled(Array.from({ length: 40 }, (_, i) => resolve(`quiet${i}.example.test`)));
    assert.deepEqual(await resolve("provider.example.test"), [{ address: "203.0.113.9", family: 4 }]);
    assert.ok(Date.now() - started < 1_000, "answered while 40 others wait");
    assert.ok((await quiet).every((answer) => answer.status === "rejected"));
    assert.ok(Date.now() - started < DEFAULT_EGRESS_LIMITS.connectTimeoutMs);
  } finally {
    dns.close();
  }
});

test("a tunnel's log line says which address it went to, so a complaint about one finds its project", async () => {
  const p = await proxyWith();
  try {
    const { socket } = await tunnel(p.port, `${HOST}:443`, tokenFor());
    socket.destroy();
    for (let i = 0; i < 100 && p.logs.length === 0; i++) await new Promise((done) => setTimeout(done, 10));
    assert.match(p.logs[0], /tunnel project=p1 host=backend\.example\.test address=127\.0\.0\.1 /);
  } finally {
    await p.close();
  }
});
