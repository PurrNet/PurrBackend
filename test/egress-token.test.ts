import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import {
  EGRESS_TOKEN_PREFIX,
  egressHostsFor,
  egressKeysFromSeed,
  egressPublicKeyFromHex,
  MAX_EGRESS_HOSTS,
  MAX_EGRESS_TTL_MS,
  mintEgressToken,
  readEgressToken,
  type EgressToken,
} from "../src/hosting/egress.ts";

// The egress token: the proxy cannot tell studios apart by
// address, so each hosted call carries a token the backend signed (Ed25519) naming the hosts that call may reach. The
// proxy holds only the public key: broken into, it can check tokens and never make one.

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const SEED = Buffer.alloc(32, 7);
const keys = egressKeysFromSeed(SEED);
const token: EgressToken = {
  projectId: "p1",
  scope: "production",
  callId: "call_abc",
  hosts: ["backend.purrnet.dev"],
  expiresAt: NOW + 10_000,
};

test("a token the backend minted reads back whole with the public key alone", () => {
  const minted = mintEgressToken(keys.privateKey, token);
  assert.ok(minted.startsWith(EGRESS_TOKEN_PREFIX));
  assert.deepEqual(readEgressToken(keys.publicKey, minted, NOW), token);
  // The proxy's copy of the key, as configured: the raw public key in hex.
  assert.deepEqual(readEgressToken(egressPublicKeyFromHex(keys.publicKeyHex), minted, NOW), token);
});

test("a token signed by any other key, or changed in any byte, is not read", () => {
  const minted = mintEgressToken(keys.privateKey, token);
  const other = egressKeysFromSeed(Buffer.alloc(32, 8));
  assert.equal(readEgressToken(other.publicKey, minted, NOW), null);
  const [payload, signature] = minted.slice(EGRESS_TOKEN_PREFIX.length).split(".");
  // Another host put in the payload, the signature kept.
  const widened = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), h: ["evil.example"] })).toString("base64url");
  assert.equal(readEgressToken(keys.publicKey, `${EGRESS_TOKEN_PREFIX}${widened}.${signature}`, NOW), null);
  const flipped = signature.slice(0, -2) + (signature.at(-2) === "A" ? "B" : "A") + signature.at(-1);
  assert.equal(readEgressToken(keys.publicKey, `${EGRESS_TOKEN_PREFIX}${payload}.${flipped}`, NOW), null);
  for (const bad of ["", "et_", `${EGRESS_TOKEN_PREFIX}${payload}`, `${EGRESS_TOKEN_PREFIX}${payload}.${signature}.x`, minted.slice(EGRESS_TOKEN_PREFIX.length), `fg_${payload}.${signature}`]) {
    assert.equal(readEgressToken(keys.publicKey, bad, NOW), null, JSON.stringify(bad));
  }
});

test("a token is read only while it lives, and never one living longer than any call may", () => {
  const minted = mintEgressToken(keys.privateKey, token);
  assert.equal(readEgressToken(keys.publicKey, minted, token.expiresAt), null, "expired");
  assert.equal(readEgressToken(keys.publicKey, mintEgressToken(keys.privateKey, { ...token, expiresAt: NOW + MAX_EGRESS_TTL_MS + 1 }), NOW), null, "too long");
});

test("a correctly signed payload in any other form is still refused", () => {
  // What a key holder could sign that is not a token: the proxy reads only the exact form.
  const signed = (claims: unknown) => {
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${EGRESS_TOKEN_PREFIX}${payload}.${sign(null, Buffer.from(payload), keys.privateKey).toString("base64url")}`;
  };
  const good = { v: 1, p: "p1", s: "production", c: "call_abc", h: ["backend.purrnet.dev"], e: NOW + 10_000 };
  assert.ok(readEgressToken(keys.publicKey, signed(good), NOW), "the form itself reads");
  const forms: [string, unknown][] = [
    ["another version", { ...good, v: 2 }],
    ["hosts not a list", { ...good, h: "backend.purrnet.dev" }],
    ["an address for a host", { ...good, h: ["203.0.113.7"] }],
    ["a wildcard", { ...good, h: ["*.purrnet.dev"] }],
    ["a host with a port", { ...good, h: ["backend.purrnet.dev:443"] }],
    ["upper case", { ...good, h: ["Backend.purrnet.dev"] }],
    ["too many hosts", { ...good, h: Array.from({ length: MAX_EGRESS_HOSTS + 1 }, (_, i) => `h${i}.example.com`) }],
    ["a field more", { ...good, x: 1 }],
    ["no expiry", { ...good, e: undefined }],
  ];
  for (const [what, claims] of forms) assert.equal(readEgressToken(keys.publicKey, signed(claims), NOW), null, what);
});

test("a key of another kind is refused when read from its hex", () => {
  assert.throws(() => egressPublicKeyFromHex("00"), Error);
  assert.throws(() => egressPublicKeyFromHex("zz".repeat(32)), Error);
  assert.throws(() => egressKeysFromSeed(Buffer.alloc(31)), Error);
  // An Ed25519 key made elsewhere reads the same way as one from a seed.
  const made = generateKeyPairSync("ed25519");
  const raw = made.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  assert.equal(egressPublicKeyFromHex(raw).asymmetricKeyType, "ed25519");
});

test("by default a call may reach the backend alone: its own host, when it has a name", () => {
  assert.deepEqual(egressHostsFor("https://backend.purrnet.dev"), ["backend.purrnet.dev"]);
  assert.deepEqual(egressHostsFor("https://Backend.PurrNet.dev/base"), ["backend.purrnet.dev"]);
  // A backend on this machine has no name a proxy could reach: nothing.
  assert.deepEqual(egressHostsFor("http://127.0.0.1:47613"), []);
  assert.deepEqual(egressHostsFor(null), []);
});
