import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { deployHosted } from "../src/hosting/versions.ts";
import { egressKeysFromSeed, MAX_ALLOWED_HOST_LENGTH, MAX_ALLOWED_HOSTS, mintEgressToken, readEgressToken } from "../src/hosting/egress.ts";
import { readHostingRecord } from "../src/hosting/setting.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import { createMemoryFunctionSettingsStore, createSqlitePlayerDataStore, createSqlitePlayerFileIndex, createSqlitePolicyStore } from "../src/local/stores.ts";
import type { HostedInvocation } from "../src/ports.ts";

// The hosts a studio lets its hosted functions reach: set by the admin key, named exactly, and only in the tokens of
// functions players cannot call.

const ADMIN = "ak_test";
const SECRET = "sk_test";
const PUBLIC = "pk_pub_test";
const OWNER = "project:p1:scope:production";
const EGRESS = egressKeysFromSeed(Buffer.alloc(32, 12));
const BACKEND = "backend.example.test";
const HOSTS = "/api/admin/functions/hosts";
const HOSTING = "/api/admin/functions/hosting";

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? ADMIN}` };
  if (options.session) headers["x-player-session"] = options.session;
  const response = await app.fetch(
    new Request(`http://backend.test${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    { address: "203.0.113.9" }
  );
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

/** A scope hosted by PurrNet, with one function servers call, one players call and one both may. */
async function setup() {
  const db = openDatabase(":memory:");
  const settings = createMemoryFunctionSettingsStore();
  const invoked: HostedInvocation[] = [];
  const app = createApp({
    identity: createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [SECRET, "p1"], [ADMIN, "p1"]]) }),
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} },
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: `https://${BACKEND}` },
    functions: {
      key: Buffer.alloc(32, 11),
      settings,
      http: async () => { throw new Error("a hosted scope never calls a URL"); },
      hosted: {
        async invoke(sent) {
          invoked.push(sent);
          return { kind: "answer", body: Buffer.from('{"result":1}') };
        },
      },
      egressKey: EGRESS.privateKey,
    },
  });
  assert.equal((await call(app, "PUT", HOSTING, { body: { deployFrom: "editor" } })).status, 200);
  const record = (await settings.get(OWNER))!;
  const functions = [{ name: "gameHost", callers: "servers" }, { name: "claim", callers: "players" }, { name: "both", callers: "any" }];
  const done = deployHosted(null, OWNER, { version: "1", functions, sourceSha256: "b".repeat(64), baseline: 1 }, new Date().toISOString(), readHostingRecord(record.hosting!).setting!.signingKeyId);
  assert.ok(done.ok, JSON.stringify(done));
  assert.ok(await settings.put(OWNER, { ...record, registry: JSON.stringify(done.registry), hostedVersions: JSON.stringify(done.versions) }, { at: new Date().toISOString(), expected: record.revision }));
  const signedIn = await call(app, "POST", "/api/lobby/auth", { key: PUBLIC, body: { provider: "system-uuid", credentials: { deviceId: "alice", displayName: "alice" } } });
  const session = signedIn.body.sessionToken as string;
  /** The hosts in the token of a call of this function. */
  const reached = async (name: string, by: "server" | "player" = "server") => {
    const res = by === "server"
      ? await call(app, "POST", `/api/server/functions/${name}`, { key: SECRET, body: { args: 1 } })
      : await call(app, "POST", `/api/functions/${name}`, { key: PUBLIC, session, body: { args: 1 } });
    assert.equal(res.status, 200, res.text);
    const body = JSON.parse(JSON.parse(invoked.at(-1)!.payload).body);
    return readEgressToken(EGRESS.publicKey, body.egress, Date.now())!.hosts;
  };
  return { app, settings, reached };
}

test("a servers-only function reaches the hosts the admin key allows, from its next call; a function players may call never does", async () => {
  const h = await setup();
  assert.deepEqual((await call(h.app, "GET", HOSTS)).body, { hosts: [], limit: MAX_ALLOWED_HOSTS });
  assert.deepEqual(await h.reached("gameHost"), [BACKEND], "none by default");
  const set = await call(h.app, "PUT", HOSTS, { body: { hosts: ["api.provider.example", "api.other.example"] } });
  assert.deepEqual([set.status, set.body], [200, { hosts: ["api.provider.example", "api.other.example"], limit: MAX_ALLOWED_HOSTS }], set.text);
  assert.deepEqual((await call(h.app, "GET", HOSTS)).body, set.body);
  assert.deepEqual(await h.reached("gameHost"), [BACKEND, "api.provider.example", "api.other.example"]);
  assert.deepEqual(await h.reached("claim", "player"), [BACKEND]);
  assert.deepEqual(await h.reached("both"), [BACKEND], "a server's call of a function players may call too");
  assert.equal((await call(h.app, "PUT", HOSTS, { body: { hosts: [] } })).status, 200);
  assert.deepEqual(await h.reached("gameHost"), [BACKEND], "removed, gone from the next call");
});

test("only an exact public name is a host: refused by what is wrong, and nothing changes", async () => {
  const h = await setup();
  const good = ["api.provider.example"];
  assert.equal((await call(h.app, "PUT", HOSTS, { body: { hosts: good } })).status, 200);
  const bad: unknown[] = [
    "https://api.provider.example", "api.provider.example/v1", "api.provider.example:443", "api.provider.example.", "*.provider.example", "API.Provider.example",
    "203.0.113.7", "[2001:db8::1]", "localhost", "", " ", "user@api.provider.example", "api_x.provider.example", 7, null, `${"a".repeat(60)}.${"b".repeat(60)}.example`,
    BACKEND, "purrnet.dev", "www.purrnet.dev", "purrservers.com", "eu.purrservers.com",
  ];
  for (const host of bad) {
    const res = await call(h.app, "PUT", HOSTS, { body: { hosts: ["ok.example", host] } });
    assert.deepEqual([res.status, res.body.code, res.body.field], [400, "invalid_host", "hosts[1]"], `${host}: ${res.text}`);
  }
  const whole: [unknown, string][] = [
    [{ hosts: "api.provider.example" }, "invalid_host"], [{}, "invalid_host"], [{ hosts: ["a.example", "a.example"] }, "invalid_host"], [{ hosts: [], more: 1 }, "unknown_field"],
    [{ hosts: Array.from({ length: MAX_ALLOWED_HOSTS + 1 }, (_, i) => `h${i}.example`) }, "too_many_hosts"],
  ];
  for (const [body, code] of whole) {
    const res = await call(h.app, "PUT", HOSTS, { body });
    assert.deepEqual([res.status, res.body.code], [400, code], res.text);
  }
  assert.deepEqual((await call(h.app, "GET", HOSTS)).body.hosts, good);
});

test("the allowed hosts are the admin key's alone, recorded, and need hosting on", async () => {
  const h = await setup();
  for (const key of [SECRET, PUBLIC]) {
    for (const [method, body] of [["GET", undefined], ["PUT", { hosts: ["api.provider.example"] }]] as const) {
      assert.equal((await call(h.app, method, HOSTS, { key, body })).status, 403, `${key} ${method}`);
    }
  }
  assert.equal((await call(h.app, "PUT", HOSTS, { body: { hosts: ["api.provider.example"] } })).status, 200);
  const history = await call(h.app, "GET", "/api/admin/config-log");
  assert.ok(history.body.records.some((r: any) => r.area === "hosting" && r.key === "allowed-hosts" && r.action === "replaced"), history.text);
  // Changing who may deploy keeps them; turning hosting off drops them, for the version that still serves too.
  assert.equal((await call(h.app, "PUT", HOSTING, { body: { deployFrom: "both" } })).status, 200);
  assert.deepEqual(await h.reached("gameHost"), [BACKEND, "api.provider.example"]);
  assert.equal((await call(h.app, "DELETE", HOSTING)).status, 200);
  assert.deepEqual(await h.reached("gameHost"), [BACKEND]);
  const off = await call(h.app, "PUT", HOSTS, { body: { hosts: ["api.provider.example"] } });
  assert.deepEqual([off.status, off.body.code], [409, "hosting_not_enabled"]);
  assert.equal((await call(h.app, "PUT", HOSTING, { body: { deployFrom: "both" } })).status, 200);
  assert.deepEqual(await h.reached("gameHost"), [BACKEND], "turned on again, it starts with none");
});

test("stored hosts that are not hosts make the settings unreadable: no call goes out with them", async () => {
  const h = await setup();
  const record = (await h.settings.get(OWNER))!;
  const withHosts = (allowedHosts: unknown) => readHostingRecord(JSON.stringify({ ...JSON.parse(record.hosting!), allowedHosts }));
  assert.deepEqual(withHosts(["a.example"]).setting?.allowedHosts, ["a.example"]);
  for (const allowedHosts of [["127.0.0.1"], ["*.example"], "a.example", [], Array.from({ length: 9 }, (_, i) => `h${i}.example`)]) {
    assert.throws(() => withHosts(allowedHosts), String(allowedHosts));
  }
});

test("a token with the most and the longest hosts is still read by the proxy", () => {
  const longest = (i: number) => `${i}${"a".repeat(60)}.${"b".repeat(MAX_ALLOWED_HOST_LENGTH - 69)}.example`.slice(0, MAX_ALLOWED_HOST_LENGTH);
  const hosts = [`${"c".repeat(60)}.example`, ...Array.from({ length: MAX_ALLOWED_HOSTS }, (_, i) => longest(i))];
  assert.equal(hosts[1].length, MAX_ALLOWED_HOST_LENGTH);
  const token = { projectId: "p".repeat(128), scope: "s".repeat(64), callId: `call_${"c".repeat(22)}`, hosts, expiresAt: Date.now() + 10_000 };
  assert.deepEqual(readEgressToken(EGRESS.publicKey, mintEgressToken(EGRESS.privateKey, token), Date.now()), token);
});
