import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadConfig, statementTimeoutMs } from "../src/config.ts";

const SECRET = "s".repeat(32);

test("with nothing set, everything is local and only this machine can reach it", () => {
  const config = loadConfig({});
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.port, 47613);
  assert.equal(config.clientIpHeader, null);
  assert.ok(config.identity.mode === "local");
  assert.deepEqual([...config.identity.projects.keys()], ["pk_pub_local", "sk_local", "ak_local"]);
});

test("sealing key: none means no payments or functions; a key of the wrong size stops the start and is never echoed", () => {
  assert.equal(loadConfig({}).sealingKey, null);
  assert.equal(loadConfig({}).publicUrl, null);
  const key = "ab".repeat(32);
  assert.deepEqual(loadConfig({ PURR_BACKEND_SEALING_KEY: key }).sealingKey, Buffer.from(key, "hex"));
  assert.deepEqual(loadConfig({ PURR_BACKEND_SEALING_KEY: Buffer.alloc(32, 1).toString("base64") }).sealingKey, Buffer.alloc(32, 1));
  for (const name of ["PURR_BACKEND_SEALING_KEY", "PURR_BACKEND_PAYMENTS_KEY"]) {
    for (const bad of ["ab".repeat(31), "ab".repeat(33), "not a key at all"]) {
      assert.throws(() => loadConfig({ [name]: bad }), (e: Error) => /32 bytes/.test(e.message) && e.message.includes(name) && !e.message.includes(bad), bad);
    }
  }
});

// Payments used to be on wherever the sealing key was set, and cloud code needs that key too, so turning cloud code on
// also opened /api/admin/payments to any project's admin key. Payments are their own deployment switch, off unless `PURR_BACKEND_PAYMENTS=on`.
test("payments are off unless PURR_BACKEND_PAYMENTS=on, whatever the sealing key; another value stops the start", () => {
  const key = "ab".repeat(32);
  const sealed = loadConfig({ PURR_BACKEND_SEALING_KEY: key });
  assert.deepEqual(sealed.sealingKey, Buffer.from(key, "hex"), "cloud code keeps its sealing key");
  assert.equal(sealed.paymentsKey, null, "the sealing key alone turns payments on no more");
  assert.equal(loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: "off" }).paymentsKey, null);
  assert.equal(loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: "" }).paymentsKey, null);
  assert.deepEqual(loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: "on" }).paymentsKey, Buffer.from(key, "hex"));
  assert.equal(loadConfig({}).paymentsKey, null);
  for (const bad of ["true", "1", "ON", "yes", "on "]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: bad }), (e: Error) => e.message.includes("PURR_BACKEND_PAYMENTS"), bad);
  }
  // On without a key to seal the stores' secrets with is a setting that cannot work: it stops the start.
  assert.throws(() => loadConfig({ PURR_BACKEND_PAYMENTS: "on" }), (e: Error) => /PURR_BACKEND_PAYMENTS=on/.test(e.message) && e.message.includes("PURR_BACKEND_SEALING_KEY"));
  // The service turns payments on with this key alone, never the sealing key.
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /payments: \{ key: config\.paymentsKey,/, "main.ts gives payments the switch's key");
  assert.doesNotMatch(main, /payments: \{ key: config\.sealingKey/);
});

test("payments can be closing: new checkouts stop, and the key stays so what was started still finishes", () => {
  const key = "ab".repeat(32);
  const closing = loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: "closing" });
  assert.deepEqual([closing.paymentsKey, closing.paymentSales.closing], [Buffer.from(key, "hex"), true]);
  assert.equal(loadConfig({ PURR_BACKEND_SEALING_KEY: key, PURR_BACKEND_PAYMENTS: "on" }).paymentSales.closing, false);
  assert.throws(() => loadConfig({ PURR_BACKEND_PAYMENTS: "closing" }), (e: Error) => e.message.includes("PURR_BACKEND_SEALING_KEY"));
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.match(main, /sales: config\.paymentSales/, "main.ts gives the app the operator's switches");
});

test("payment stores and projects: a name that is not one stops the start, so a typo never leaves a store selling", () => {
  assert.deepEqual(loadConfig({}).paymentSales, { closing: false, providers: null, closedProjects: [] });
  const set = loadConfig({ PURR_BACKEND_PAYMENTS_PROVIDERS: "steam, stripe", PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS: "p1,p2" }).paymentSales;
  assert.deepEqual([set.providers, set.closedProjects], [["steam", "stripe"], ["p1", "p2"]]);
  for (const bad of ["stripes", "steam;stripe", "Steam"]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_PAYMENTS_PROVIDERS: bad }), (e: Error) => e.message.includes("PURR_BACKEND_PAYMENTS_PROVIDERS"), bad);
  }
  assert.throws(() => loadConfig({ PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS: "p 1" }), (e: Error) => e.message.includes("PURR_BACKEND_PAYMENTS_CLOSED_PROJECTS"));
});

test("egress key: none means no hosted calls; a key of the wrong size, or the sealing key reused, stops the start", () => {
  assert.equal(loadConfig({}).egressKey, null);
  const key = "ef".repeat(32);
  assert.deepEqual(loadConfig({ PURR_BACKEND_EGRESS_KEY: key }).egressKey, Buffer.from(key, "hex"));
  for (const bad of ["ef".repeat(31), "not a key at all"]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_EGRESS_KEY: bad }), (e: Error) => e.message.includes("PURR_BACKEND_EGRESS_KEY") && !e.message.includes(bad), bad);
  }
  // One key, one job: the sealing key signing tokens for the internet-facing proxy is refused.
  assert.throws(
    () => loadConfig({ PURR_BACKEND_EGRESS_KEY: key, PURR_BACKEND_SEALING_KEY: key }),
    (e: Error) => /must not be the sealing key/.test(e.message) && !e.message.includes(key)
  );
});

test("hosting egress addresses: a list of addresses, anything else stops the start", () => {
  assert.deepEqual(loadConfig({}).hostingEgressAddresses, []);
  assert.deepEqual(loadConfig({ PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: " 203.0.113.7, 2001:db8::5 " }).hostingEgressAddresses, ["203.0.113.7", "2001:db8::5"]);
  for (const bad of ["203.0.113.7,", "203.0.113.0/24", "proxy.purrnet.dev", "203.0.113.7;198.51.100.1"]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: bad }), /PURR_BACKEND_HOSTING_EGRESS_ADDRESSES/, bad);
  }
});

test("sealing key: the older name PURR_BACKEND_PAYMENTS_KEY still works, so a live deployment keeps its secrets", () => {
  const key = "cd".repeat(32);
  assert.deepEqual(loadConfig({ PURR_BACKEND_PAYMENTS_KEY: key }).sealingKey, Buffer.from(key, "hex"));
  assert.deepEqual(loadConfig({ PURR_BACKEND_PAYMENTS_KEY: key, PURR_BACKEND_SEALING_KEY: key }).sealingKey, Buffer.from(key, "hex"), "both, the same key");
});

test("local function endpoints are for a backend on this machine only: anywhere else the setting stops the start", () => {
  assert.equal(loadConfig({}).functionsLocalEndpoints, false);
  assert.equal(loadConfig({ PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS: "on" }).functionsLocalEndpoints, true);
  assert.equal(loadConfig({ PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS: "on", HOST: "localhost" }).functionsLocalEndpoints, true);
  for (const host of ["0.0.0.0", "::", "10.0.0.5", "backend.purrnet.dev"]) {
    assert.throws(
      () => loadConfig({ PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS: "on", HOST: host, PURR_BACKEND_IDENTITY: "local", PURR_BACKEND_LOCAL_PROJECTS: `${"k".repeat(30)}=p1` }),
      /PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS/,
      host
    );
  }
  assert.throws(() => loadConfig({ PURR_BACKEND_FUNCTIONS_LOCAL_ENDPOINTS: "yes" }), /"on" or unset/);
});

test("dev hosting runs the developer's code unsandboxed, so only a backend on this machine may turn it on", () => {
  assert.equal(loadConfig({}).devHosting, false);
  assert.equal(loadConfig({ PURR_BACKEND_DEV_HOSTING: "on" }).devHosting, true);
  for (const host of ["0.0.0.0", "::", "10.0.0.5", "backend.purrnet.dev"]) {
    assert.throws(
      () => loadConfig({ PURR_BACKEND_DEV_HOSTING: "on", HOST: host, PURR_BACKEND_IDENTITY: "local", PURR_BACKEND_LOCAL_PROJECTS: `${"k".repeat(30)}=p1` }),
      /PURR_BACKEND_DEV_HOSTING/,
      host
    );
  }
  assert.throws(() => loadConfig({ PURR_BACKEND_DEV_HOSTING: "yes" }), /"on" or unset/);
});

test("aws hosting: every setting is needed together, the key never shows in an error, and dev hosting excludes it", () => {
  const secret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
  const full = {
    PURR_BACKEND_HOSTING: "aws",
    PURR_BACKEND_HOSTING_REGION: "us-east-1",
    PURR_BACKEND_HOSTING_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE12",
    PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY: secret,
    PURR_BACKEND_HOSTING_DEPLOYER: "purr-sys-deployer",
    PURR_BACKEND_HOSTING_BASELINE: "1",
    PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: "203.0.113.7",
    // Local identity (the default): a compute ceiling of its own (below).
    PURR_BACKEND_STANDALONE_HOSTED_HOURS: "20",
  };
  assert.equal(loadConfig({}).awsHosting, null);
  assert.deepEqual(loadConfig(full).awsHosting, {
    region: "us-east-1",
    accessKeyId: "AKIAEXAMPLEEXAMPLE12",
    secretAccessKey: secret,
    deployerFunction: "purr-sys-deployer",
    baseline: 1,
  });
  for (const name of Object.keys(full).slice(1)) {
    assert.throws(() => loadConfig({ ...full, [name]: "" }), (e: Error) => e.message.includes("PURR_BACKEND_HOSTING") && !e.message.includes(secret), name);
  }
  for (const [name, bad] of [
    ["PURR_BACKEND_HOSTING", "lambda"],
    ["PURR_BACKEND_HOSTING_REGION", "us-east-1.evil.example"],
    ["PURR_BACKEND_HOSTING_ACCESS_KEY_ID", "AKIA EXAMPLE"],
    ["PURR_BACKEND_HOSTING_DEPLOYER", "purr-fn-deployer"],
    ["PURR_BACKEND_HOSTING_BASELINE", "0"],
  ]) {
    assert.throws(() => loadConfig({ ...full, [name]: bad }), (e: Error) => e.message.includes(name) && !e.message.includes(secret), `${name}=${bad}`);
  }
  assert.throws(() => loadConfig({ ...full, PURR_BACKEND_DEV_HOSTING: "on" }), /PURR_BACKEND_DEV_HOSTING/);
});

// AWS hosting with local identity has no website allowance or admission. It is a supported setup (standalone keys), so
// it is not refused: it needs a compute ceiling of its own.
test("aws hosting with local identity needs PURR_BACKEND_STANDALONE_HOSTED_HOURS, a ceiling per project and month", () => {
  const aws = {
    PURR_BACKEND_HOSTING: "aws",
    PURR_BACKEND_HOSTING_REGION: "us-east-1",
    PURR_BACKEND_HOSTING_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE12",
    PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    PURR_BACKEND_HOSTING_DEPLOYER: "purr-sys-deployer",
    PURR_BACKEND_HOSTING_BASELINE: "1",
    PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: "203.0.113.7",
  };
  for (const bad of [undefined, "", "0", "-1", "2.5", "twenty", "100001"]) {
    assert.throws(
      () => loadConfig({ ...aws, ...(bad === undefined ? {} : { PURR_BACKEND_STANDALONE_HOSTED_HOURS: bad }) }),
      (e: Error) => e.message.includes("PURR_BACKEND_STANDALONE_HOSTED_HOURS") && e.message.includes("hours"),
      String(bad)
    );
  }
  const config = loadConfig({ ...aws, PURR_BACKEND_STANDALONE_HOSTED_HOURS: "20" }) as ReturnType<typeof loadConfig> & { standaloneHostedHours: number | null };
  assert.equal(config.standaloneHostedHours, 20);
  // Anywhere else it would be ignored: refused, so nobody thinks it holds.
  assert.throws(() => loadConfig({ PURR_BACKEND_STANDALONE_HOSTED_HOURS: "20" }), /PURR_BACKEND_STANDALONE_HOSTED_HOURS/);
  assert.equal((loadConfig({}) as typeof config).standaloneHostedHours, null);
});

test("aws hosting without the egress proxy's addresses stops the start: the hosting network's limits would be off", () => {
  const aws = {
    PURR_BACKEND_HOSTING: "aws",
    PURR_BACKEND_HOSTING_REGION: "us-east-1",
    PURR_BACKEND_HOSTING_ACCESS_KEY_ID: "AKIAEXAMPLEEXAMPLE12",
    PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
    PURR_BACKEND_HOSTING_DEPLOYER: "purr-sys-deployer",
    PURR_BACKEND_HOSTING_BASELINE: "1",
  };
  for (const missing of [{}, { PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: "" }, { PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: "  " }]) {
    assert.throws(
      () => loadConfig({ ...aws, ...missing }),
      (e: Error) => e.message.includes("PURR_BACKEND_HOSTING_EGRESS_ADDRESSES") && e.message.includes("BackendEgressAddress"),
      JSON.stringify(missing)
    );
  }
  assert.deepEqual(
    loadConfig({ ...aws, PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: "203.0.113.7", PURR_BACKEND_STANDALONE_HOSTED_HOURS: "20" }).hostingEgressAddresses,
    ["203.0.113.7"]
  );
  // Without AWS hosting the list stays optional (no hosted code runs on AWS, so nothing reaches the backend from it).
  assert.deepEqual(loadConfig({}).hostingEgressAddresses, []);
});

test("sealing key: both names set to different keys stops the start (secrets sealed under one never open under the other)", () => {
  const one = "ab".repeat(32);
  const other = "cd".repeat(32);
  assert.throws(
    () => loadConfig({ PURR_BACKEND_SEALING_KEY: one, PURR_BACKEND_PAYMENTS_KEY: other }),
    (e: Error) => /different keys/.test(e.message) && !e.message.includes(one) && !e.message.includes(other)
  );
});

test("payments: the public URL webhooks are made from is https, except on this machine, with no credentials or query", () => {
  assert.equal(loadConfig({ PURR_BACKEND_PUBLIC_URL: "https://backend.purrnet.dev/" }).publicUrl, "https://backend.purrnet.dev");
  assert.equal(loadConfig({ PURR_BACKEND_PUBLIC_URL: "https://purrnet.dev/backend/" }).publicUrl, "https://purrnet.dev/backend");
  assert.equal(loadConfig({ PURR_BACKEND_PUBLIC_URL: "http://localhost:47613" }).publicUrl, "http://localhost:47613");
  assert.equal(loadConfig({ PURR_BACKEND_PUBLIC_URL: "http://127.0.0.1:47613" }).publicUrl, "http://127.0.0.1:47613");
  assert.throws(() => loadConfig({ PURR_BACKEND_PUBLIC_URL: "http://backend.purrnet.dev" }), /https/);
  assert.throws(() => loadConfig({ PURR_BACKEND_PUBLIC_URL: "https://u:p@backend.purrnet.dev" }), /credentials/);
  assert.throws(() => loadConfig({ PURR_BACKEND_PUBLIC_URL: "https://backend.purrnet.dev/?x=1" }), /query/);
  assert.throws(() => loadConfig({ PURR_BACKEND_PUBLIC_URL: "nope" }), /not a URL/);
});

test("local identity refuses to listen off this machine with a well-known or short key", () => {
  for (const host of ["0.0.0.0", "::", "192.168.1.20", "backend.example.com"]) {
    assert.throws(() => loadConfig({ HOST: host }), /Refusing to listen/, host);
    assert.throws(() => loadConfig({ HOST: host, PURR_BACKEND_LOCAL_PROJECTS: "pk_short=p1" }), /Refusing to listen/, host);
  }
  const exposed = loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `pk_pub_${"x".repeat(24)}=p1` });
  assert.equal(exposed.host, "0.0.0.0");
  for (const host of ["localhost", "127.0.0.1", "127.8.8.8", "::1"]) assert.equal(loadConfig({ HOST: host }).host, host);
});

test("website identity needs its own privacy key, so rotating the website secret never lifts deletions, blocks or receipt marks", () => {
  const base = { PURR_BACKEND_IDENTITY: "website", PURR_WEBSITE_URL: "https://purrnet.dev", PURR_WEBSITE_SECRET: SECRET };
  assert.throws(() => loadConfig(base), (e: Error) => /PURR_BACKEND_PRIVACY_KEY/.test(e.message) && !e.message.includes(SECRET));
  assert.throws(() => loadConfig({ ...base, PURR_BACKEND_PRIVACY_KEY: "" }), /PURR_BACKEND_PRIVACY_KEY/);
  assert.equal(loadConfig({ ...base, PURR_BACKEND_PRIVACY_KEY: "p".repeat(32) }).privacyKey, "p".repeat(32));
  // Local identity on this machine still makes its own key in the data dir.
  assert.equal(loadConfig({}).privacyKey, null);
});

test("only website identity (PurrNet's own deployment, holding the website's secret) sends callers to PurrNet support", () => {
  const website = { PURR_BACKEND_IDENTITY: "website", PURR_WEBSITE_URL: "https://purrnet.dev", PURR_WEBSITE_SECRET: SECRET, PURR_BACKEND_PRIVACY_KEY: "p".repeat(32) };
  assert.equal(loadConfig(website).support, "purrnet");
  assert.equal(loadConfig({}).support, "operator");
  assert.equal(loadConfig({ PURR_BACKEND_IDENTITY: "local" }).support, "operator");
});

test("a shared database reachable from a network needs the privacy key, so every instance hashes players the same", () => {
  const exposed = { HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `pk_pub_${"x".repeat(24)}=p1`, PURR_BACKEND_DATABASE_URL: "postgres://u:p@db.internal/purr" };
  assert.throws(() => loadConfig(exposed), (e: Error) => /PURR_BACKEND_PRIVACY_KEY/.test(e.message) && !e.message.includes("u:p@"));
  assert.equal(loadConfig({ ...exposed, PURR_BACKEND_PRIVACY_KEY: "p".repeat(32) }).privacyKey, "p".repeat(32));
  // On this machine, one instance: its own key in the data dir still does.
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: "postgres://u:p@127.0.0.1/purr" }).privacyKey, null);
});

test("a refused project key is never printed whole", () => {
  const key = `pk_pub_short_but_secret`;
  assert.throws(() => loadConfig({ HOST: "0.0.0.0", PURR_BACKEND_LOCAL_PROJECTS: `${key}=p1` }), (e: Error) => /Refusing to listen/.test(e.message) && !e.message.includes(key));
});

test("website identity needs https and a real secret", () => {
  const base = {
    PURR_BACKEND_IDENTITY: "website",
    PURR_WEBSITE_URL: "https://purrnet.dev/some/path",
    PURR_WEBSITE_SECRET: SECRET,
    PURR_BACKEND_PRIVACY_KEY: "p".repeat(32),
  };
  const config = loadConfig(base);
  assert.deepEqual(config.identity, { mode: "website", websiteUrl: "https://purrnet.dev", sharedSecret: SECRET });

  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_URL: "http://purrnet.dev" }), /must be https/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_URL: "ftp://purrnet.dev" }), /must be https/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_URL: "https://user:pw@purrnet.dev" }), /credentials/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_URL: "not a url" }), /not a URL/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_URL: undefined }), /needs PURR_WEBSITE_URL/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_SECRET: "s".repeat(31) }), /at least 32/);
  assert.throws(() => loadConfig({ ...base, PURR_WEBSITE_SECRET: undefined }), /at least 32/);
  // A website on this machine (development) may be plain http.
  assert.ok(loadConfig({ ...base, PURR_WEBSITE_URL: "http://localhost:5173" }));
});

test("local identity: every provider on this machine, only devices once player data is in a shared database", () => {
  const remote = "postgres://user:pw@db.internal.example:5432/purr";
  const providers = (env: Record<string, string>) => {
    const config = loadConfig(env);
    assert.ok(config.identity.mode === "local");
    return config.identity.providers;
  };
  assert.deepEqual(providers({}), ["system-uuid", "username-password"]);
  assert.deepEqual(providers({ PURR_BACKEND_LOCAL_PROVIDERS: " system-uuid " }), ["system-uuid"]);
  assert.deepEqual(providers({ PURR_BACKEND_DATABASE_URL: remote }), ["system-uuid"]);

  // Local accounts live in this machine's SQLite while the data is in PostgreSQL: a username registered again
  // after that file is lost (a redeploy without a volume) would get the old account's player id and its data.
  assert.throws(
    () => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_LOCAL_PROVIDERS: "system-uuid,username-password" }),
    /username-password/
  );
  assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROVIDERS: "steam" }), /"steam" is not a local provider/);
  assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROVIDERS: " , " }), /names no provider/);
});

test("malformed settings stop the start instead of being guessed at", () => {
  assert.throws(() => loadConfig({ PORT: "eighty" }), /not a port/);
  assert.throws(() => loadConfig({ PORT: "70000" }), /not a port/);
  assert.throws(() => loadConfig({ PURR_BACKEND_IDENTITY: "postgres" }), /"local" or "website"/);
  assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROJECTS: "justakey" }), /not key=projectId/);
  assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROJECTS: "k=../../etc" }), /not key=projectId/);
  assert.throws(() => loadConfig({ PURR_BACKEND_LOCAL_PROJECTS: " , " }), /names no project/);
  assert.throws(() => loadConfig({ PURR_BACKEND_CLIENT_IP_HEADER: "x forwarded" }), /not a header name/);
  assert.equal(loadConfig({ PURR_BACKEND_CLIENT_IP_HEADER: "Fly-Client-IP" }).clientIpHeader, "fly-client-ip");
});

test("postgres: TLS is verified off this machine unless the operator says otherwise in so many words", () => {
  const remote = "postgres://user:pw@db.internal.example:5432/purr";
  assert.equal(loadConfig({}).database, null);
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote }).database?.tls, "verify");
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_TLS: "no-verify" }).database?.tls, "no-verify");
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_TLS: "off" }).database?.tls, "off");
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: "postgres://u:p@127.0.0.1/purr" }).database?.tls, "off");
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_TLS: "disable" }), /"verify", "no-verify" or "off"/);
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: "mysql://u:p@h/d" }), /postgres:\/\//);
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_SCHEMA: "public; drop" }), /not a schema name/);
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_POOL_MAX: "0" }), /between 1 and 100/);
});

test("postgres: the database's capacity for the operators' size alerts is a whole number of bytes, or no alert at all", () => {
  const remote = "postgres://user:pw@db.internal.example:5432/purr";
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote }).database?.capacityBytes, null);
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CAPACITY_BYTES: "8589934592" }).database?.capacityBytes, 8_589_934_592);
  for (const bad of ["0", "-1", "8GB", "1.5", ""]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CAPACITY_BYTES: bad }), /PURR_BACKEND_DATABASE_CAPACITY_BYTES/, bad);
  }
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_CAPACITY_BYTES: "1000" }), /is set without PURR_BACKEND_DATABASE_URL/);
});

test("postgres: a database URL set empty, or database settings without one, stop the start instead of falling back to SQLite", () => {
  // 2026-11-28: a secret set to "" (a failed shell substitution) made production start on a throwaway SQLite file
  // next to its fly.toml pooler and pool settings, and pass its health check. Players' writes then vanish on restart.
  for (const blank of ["", "   "]) {
    assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: blank }), /PURR_BACKEND_DATABASE_URL is set but empty/);
  }
  for (const name of [
    "PURR_BACKEND_DATABASE_SCHEMA",
    "PURR_BACKEND_DATABASE_POOL_MAX",
    "PURR_BACKEND_DATABASE_TLS",
    "PURR_BACKEND_DATABASE_CA",
    "PURR_BACKEND_DATABASE_POOLER",
  ]) {
    assert.throws(
      () => loadConfig({ [name]: "x" }),
      (error: Error) => error.message.includes(`${name} is set without PURR_BACKEND_DATABASE_URL`) && !error.message.includes('"x"'),
      name,
    );
    assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: "", [name]: "x" }), /set but empty/, name);
  }
  // Unset everywhere is still the SQLite default, and the test suites' own variables are not the service's.
  assert.equal(loadConfig({}).database, null);
  assert.equal(loadConfig({ PURR_BACKEND_TEST_DATABASE_URL: "postgres://u:p@127.0.0.1/t" }).database, null);
});

// A throwaway self-signed CA, only ever used as test data.
const TEST_CA = [
  "-----BEGIN CERTIFICATE-----",
  "MIIBhDCCASugAwIBAgIUJHWAb30gZzZnXgDRpq/4VC7D3swwCgYIKoZIzj0EAwIw",
  "FzEVMBMGA1UEAwwMcHVyci10ZXN0LWNhMCAXDTI2MTExOTIwMTU1NFoYDzIxMjYx",
  "MDI2MjAxNTU0WjAXMRUwEwYDVQQDDAxwdXJyLXRlc3QtY2EwWTATBgcqhkjOPQIB",
  "BggqhkjOPQMBBwNCAAR8tTWyt03RIIEelibsbWtzuYouFCNP71XqvOPUheFYsOCq",
  "fMoSc9rnxf6mAh6hVZDCDhDTmxQZVHphYIaAS9PCo1MwUTAdBgNVHQ4EFgQUHzvc",
  "dqn3hFVp1ewtb9zqoZRxX9AwHwYDVR0jBBgwFoAUHzvcdqn3hFVp1ewtb9zqoZRx",
  "X9AwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNHADBEAiAS5OwNK/+6pRi0",
  "SvVEqrnBHVsARnotxDMtPgPv3qMaZAIgLu3NrCPOakF5qbPv6fCe60mnJ5n+aCJR",
  "errRII6BcTA=",
  "-----END CERTIFICATE-----",
].join("\n");

test("postgres: a provider's own CA can be trusted, so its certificate is checked rather than skipped", () => {
  // Hosted Postgres (Supabase) signs its certificate with its own root, which Node does not trust: without this
  // the only way to connect would be no-verify.
  const remote = "postgres://user:pw@db.internal.example:5432/purr";
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote }).database?.ca, null);
  const config = loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CA: TEST_CA });
  assert.equal(config.database?.tls, "verify");
  assert.equal(config.database?.ca, TEST_CA);
  // Pasted into a one-line field, the newlines arrive as \n.
  const flattened = loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CA: TEST_CA.replaceAll("\n", "\\n") });
  assert.equal(flattened.database?.ca, TEST_CA);
  // Not a certificate: refused, and the value is not echoed.
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CA: "hunter2" }), (error: Error) =>
    /PURR_BACKEND_DATABASE_CA is not a PEM certificate/.test(error.message) && !error.message.includes("hunter2"));
  const broken = TEST_CA.replace("MIIBhDCC", "MIIBhDXX");
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_CA: broken }), /not a PEM certificate/);
  // A CA only means something when the certificate is checked.
  for (const tls of ["no-verify", "off"]) {
    assert.throws(
      () => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_TLS: tls, PURR_BACKEND_DATABASE_CA: TEST_CA }),
      /PURR_BACKEND_DATABASE_CA needs PURR_BACKEND_DATABASE_TLS "verify"/,
    );
  }
});

test("postgres: behind a transaction pooler the statement timeout must come from the role, and is checked", () => {
  // Supabase's pooler refuses statement_timeout as a startup parameter, so the service cannot set it when it
  // connects. Without a timeout one slow query holds a connection for good; the start refuses that.
  const remote = "postgres://user:pw@db.internal.example:5432/purr";
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote }).database?.pooler, "none");
  assert.equal(loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_POOLER: "transaction" }).database?.pooler, "transaction");
  assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: remote, PURR_BACKEND_DATABASE_POOLER: "pgbouncer" }), /"none" or "transaction"/);

  for (const [shown, ms] of [["10s", 10_000], ["500ms", 500], ["1min", 60_000], ["15000", 15_000]] as const) {
    assert.equal(statementTimeoutMs(shown), ms, shown);
  }
  for (const shown of ["0", "2min", "1h", "1d", "", "ten seconds", "-5s"]) {
    assert.throws(() => statementTimeoutMs(shown), /statement_timeout/, shown);
  }
});

test("postgres: a query string in the database URL cannot switch TLS off, change the host or lift the statement timeout", () => {
  // pg reads these parameters over the options it is given: sslmode=disable connected in plain text while the log
  // said "verify", and host= sent a URL that passed the loopback check (TLS off) to another machine.
  for (const query of ["?sslmode=disable", "?ssl=0", "?sslmode=no-verify", "?host=db.remote.example", "?options=-c%20statement_timeout%3D0"]) {
    for (const base of ["postgres://u:p@db.internal.example/purr", "postgres://u:p@localhost/purr"]) {
      assert.throws(() => loadConfig({ PURR_BACKEND_DATABASE_URL: base + query }), /no query string/, base + query);
    }
  }
});

test("postgres: a malformed URL is refused without echoing it, since it holds the password", () => {
  try {
    loadConfig({ PURR_BACKEND_DATABASE_URL: "postgres://user:hunter2@[bad" });
    assert.fail("accepted a malformed URL");
  } catch (err) {
    assert.ok(!String(err).includes("hunter2"));
  }
});

test("object storage: all five settings or none, over https unless it is this machine", () => {
  const s3 = {
    PURR_BACKEND_S3_ENDPOINT: "https://s3.eu-central-003.backblazeb2.com/ignored/path",
    PURR_BACKEND_S3_REGION: "eu-central-003",
    PURR_BACKEND_S3_BUCKET: "purr-backend",
    PURR_BACKEND_S3_ACCESS_KEY_ID: "id",
    PURR_BACKEND_S3_SECRET_ACCESS_KEY: "secret",
  };
  assert.equal(loadConfig({}).s3, null);
  assert.equal(loadConfig(s3).s3?.endpoint, "https://s3.eu-central-003.backblazeb2.com");
  assert.throws(() => loadConfig({ ...s3, PURR_BACKEND_S3_SECRET_ACCESS_KEY: "" }), /half configured.*SECRET_ACCESS_KEY/);
  assert.throws(() => loadConfig({ PURR_BACKEND_S3_BUCKET: "only-this" }), /half configured/);
  assert.throws(() => loadConfig({ ...s3, PURR_BACKEND_S3_ENDPOINT: "http://s3.example.com" }), /must be https/);
  assert.throws(() => loadConfig({ ...s3, PURR_BACKEND_S3_ENDPOINT: "https://id:secret@s3.example.com" }), /credentials/);
  assert.throws(() => loadConfig({ ...s3, PURR_BACKEND_S3_BUCKET: "../other" }), /not a bucket name/);
  assert.ok(loadConfig({ ...s3, PURR_BACKEND_S3_ENDPOINT: "http://127.0.0.1:9000" }).s3);

  assert.equal(loadConfig({}).objectCacheBytes, 64 * 1024 * 1024);
  assert.equal(loadConfig({ PURR_BACKEND_OBJECT_CACHE_MB: "0" }).objectCacheBytes, 0);
  assert.throws(() => loadConfig({ PURR_BACKEND_OBJECT_CACHE_MB: "lots" }), /between 0 and 16384/);
});

test("fly.toml sets the shutdown wait at its top level, where Fly reads it, not inside a table", () => {
  // TOML puts a key under the last [table] above it: a kill_timeout written after [deploy] is deploy.kill_timeout,
  // which Fly ignores, and machines get the 5 s default instead of the time src/main.ts needs to close the pool.
  const lines = readFileSync(new URL("../fly.toml", import.meta.url), "utf8").split(/\r?\n/);
  let table = "";
  const found: Array<{ table: string; value: string }> = [];
  for (const line of lines) {
    const header = /^\s*\[\[?([^\]]+)\]\]?\s*(#.*)?$/.exec(line);
    if (header) table = header[1].trim();
    const kill = /^\s*kill_timeout\s*=\s*(.+?)\s*(#.*)?$/.exec(line);
    if (kill) found.push({ table, value: kill[1] });
  }
  assert.deepEqual(found, [{ table: "", value: '"10s"' }]);
});
