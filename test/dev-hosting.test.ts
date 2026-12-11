import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp, DEFAULT_LIMITS, type App } from "../src/app.ts";
import { egressKeysFromSeed } from "../src/hosting/egress.ts";
import { createDevHosting, DEV_HOST_DLL } from "../src/local/dev-hosting.ts";
import { createLocalIdentity } from "../src/local/identity.ts";
import { createMemoryRateLimiter } from "../src/local/rate-limiter.ts";
import { openDatabase } from "../src/local/sqlite.ts";
import {
  createMemoryFunctionLogStore,
  createMemoryFunctionSettingsStore,
  createSqlitePlayerDataStore,
  createSqlitePlayerFileIndex,
  createSqlitePolicyStore,
} from "../src/local/stores.ts";
import type { HostingOperation, IdentityService, ObjectStorage } from "../src/ports.ts";

// PurrNet-hosted functions on the developer's own machine (`src/local/dev-hosting.ts`, for `npm run demo`): a deploy is
// compiled by PurrServices' dev host with the hosting's own builder and each version runs through the hosting's own
// Lambda runtime loop in a `dotnet` process that reaches this process over loopback only. These tests drive real C#
// through the real routes; they need the .NET 8 SDK and the dev host built (`dotnet build -c Release` in PurrServices'
// dotnet/PurrNet.Functions.DevHost), and are skipped without them.

const dotnet = spawnSync("dotnet", ["--version"], { encoding: "utf8" }).status === 0;
const skip = !dotnet || !existsSync(DEV_HOST_DLL) ? "needs dotnet and the PurrServices dev host built" : false;

const PUBLIC = "pk_pub_test";
const ADMIN = "ak_test";
const SEALING = Buffer.alloc(32, 31);
const EGRESS = egressKeysFromSeed(Buffer.alloc(32, 32));
const GRANTS: Record<string, HostingOperation> = { akh_deploy: "deploy", akh_rollback: "rollback", akh_versions: "versions", akh_logs: "logs" };
const noStorage: ObjectStorage = { describe: () => "none", put: async () => {}, get: async () => null, del: async () => {} };

const source = (factor: number) => [
  {
    path: "Rewards.cs",
    text: `using PurrNet.Functions;

namespace Studio
{
    public class ClaimArgs { public int day; }

    public static class Rewards
    {
        [PurrFunction("claimDaily")]
        public static int Claim(FunctionContext ctx, ClaimArgs args)
        {
            ctx.Log("claiming day " + args.day);
            return args.day * ${factor};
        }

        [PurrFunction("broken")]
        public static int Broken(FunctionContext ctx)
        {
            ctx.Log("about to throw");
            throw new System.InvalidOperationException("the studio's secret message");
        }
    }
}
`,
  },
];

const directories: string[] = [];
const closers: (() => Promise<void>)[] = [];
after(async () => {
  for (const close of closers) await close();
  for (const dir of directories) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "purr-dev-hosting-"));
  directories.push(dataDir);
  const hosting = createDevHosting({ dataDir });
  closers.push(() => hosting.close());
  const db = openDatabase(":memory:");
  const local = createLocalIdentity({ db, projects: new Map([[PUBLIC, "p1"], [ADMIN, "p1"]]) });
  const identity: IdentityService = {
    ...local,
    describe: () => "test",
    async resolve(request, asked) {
      const operation = GRANTS[request.apiKey];
      if (!operation) return local.resolve(request, asked);
      return {
        project: { projectId: "p1", scope: request.scope, ownerId: `project:p1:scope:${request.scope}`, publisherId: null },
        keyType: "hosting",
        player: null,
        grantOperation: operation,
        actor: { kind: "editor", label: "Dev One (Test PC)" },
      };
    },
  };
  const app = createApp({
    identity,
    data: createSqlitePlayerDataStore(db),
    files: createSqlitePlayerFileIndex(db),
    policies: createSqlitePolicyStore(db),
    storage: noStorage,
    limiter: createMemoryRateLimiter(),
    limits: DEFAULT_LIMITS,
    payments: { key: null, http: async () => { throw new Error("no stores here"); }, publicUrl: "http://127.0.0.1:47613" },
    functions: {
      key: SEALING,
      settings: createMemoryFunctionSettingsStore(),
      logs: createMemoryFunctionLogStore(),
      http: async () => {
        throw new Error("a hosted scope never calls a URL");
      },
      hosted: hosting.runtime,
      platform: hosting.platform,
      egressKey: EGRESS.privateKey,
    },
  });
  return { app, hosting, dataDir };
}

async function call(app: App, method: string, path: string, options: { key?: string; session?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { authorization: `Bearer ${options.key ?? PUBLIC}` };
  if (options.session) headers["x-player-session"] = options.session;
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const response = await app.fetch(new Request(`http://127.0.0.1:47613${path}`, { method, headers, body }), { address: "127.0.0.1" });
  const text = await response.text();
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as any };
}

async function signIn(app: App, deviceId: string) {
  const res = await call(app, "POST", "/api/lobby/auth", { body: { provider: "system-uuid", credentials: { deviceId, displayName: deviceId } } });
  assert.equal(res.status, 200, res.text);
  return res.body.sessionToken as string;
}

test("a deploy of real C# is compiled, pinged and goes live, and a player's call runs it", { skip, timeout: 180_000 }, async () => {
  const { app } = setup();
  assert.equal((await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } })).status, 200);
  const deployed = await call(app, "POST", "/api/hosting/deploy", { key: "akh_deploy", body: { files: source(2), replaces: null } });
  assert.equal(deployed.status, 200, deployed.text);
  assert.equal(deployed.body.version, "1");
  const versions = await call(app, "GET", "/api/hosting/versions", { key: "akh_versions" });
  assert.deepEqual(versions.body.versions[0].functions.map((f: any) => f.name).sort(), ["broken", "claimDaily"]);

  const session = await signIn(app, "alice");
  const played = await call(app, "POST", "/api/functions/claimDaily", { session, body: { args: { day: 3 } } });
  assert.deepEqual([played.status, played.body], [200, { result: 6 }], played.text);
  // A function that throws is a failed call: nothing it threw comes back, what it logged before it is kept.
  const broken = await call(app, "POST", "/api/functions/broken", { session, body: {} });
  assert.equal(broken.body.code, "function_failed", broken.text);
  assert.equal(broken.text.includes("secret message"), false);
  const logs = await call(app, "GET", "/api/hosting/logs", { key: "akh_logs" });
  const lines = logs.body.logs.flatMap((entry: any) => entry.lines);
  assert.ok(lines.includes("claiming day 3"), logs.text);
  assert.ok(lines.includes("about to throw"), logs.text);
});

test("a build problem comes back with its file and line, and nothing goes live", { skip, timeout: 180_000 }, async () => {
  const { app } = setup();
  await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } });
  const bad = [{ path: "Bad.cs", text: "namespace Studio {\n  public static class Bad { public static int F() => missing; }\n}\n" }];
  const res = await call(app, "POST", "/api/hosting/deploy", { key: "akh_deploy", body: { files: bad, replaces: null } });
  assert.equal(res.status, 400, res.text);
  assert.equal(res.body.code, "build_failed");
  assert.ok(res.body.problems.some((p: any) => p.file === "Bad.cs" && p.line === 2 && p.code === "CS0103"), res.text);
  assert.equal((await call(app, "GET", "/api/hosting/versions", { key: "akh_versions" })).body.live, null);
});

test("each version runs its own code, a rollback serves the older one, and closing stops every process", { skip, timeout: 180_000 }, async () => {
  const { app, hosting } = setup();
  await call(app, "PUT", "/api/admin/functions/hosting", { key: ADMIN, body: { deployFrom: "editor" } });
  assert.equal((await call(app, "POST", "/api/hosting/deploy", { key: "akh_deploy", body: { files: source(2), replaces: null } })).status, 200);
  const second = await call(app, "POST", "/api/hosting/deploy", { key: "akh_deploy", body: { files: source(10), replaces: "1" } });
  assert.equal(second.status, 200, second.text);
  const session = await signIn(app, "bob");
  const claim = () => call(app, "POST", "/api/functions/claimDaily", { session, body: { args: { day: 4 } } });
  assert.deepEqual((await claim()).body, { result: 40 });
  const back = await call(app, "POST", "/api/hosting/rollback", { key: "akh_rollback", body: { version: "1", replaces: "2" } });
  assert.equal(back.status, 200, back.text);
  assert.deepEqual((await claim()).body, { result: 8 });
  assert.ok(hosting.running() >= 1);
  await hosting.close();
  assert.equal(hosting.running(), 0);
});
