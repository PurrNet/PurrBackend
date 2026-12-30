// Apple App Store: the receipt flow over StoreKit 2. The game buys with StoreKit (Unity IAP) and sends the signed
// transaction it got back (a JWS); we check that Apple signed it and read it. Refunds arrive as App Store Server
// Notifications V2 (a JWS too) on the webhook.
//
// Nothing here calls Apple: a signed transaction is checked offline, the way Apple's App Store Server Library does
// it without its online checks (`SignedDataVerifier.verifyJWT` and `verifyCertificateChainWithoutCaching`):
// - header `alg` ES256 and an `x5c` of exactly three certificates (leaf, intermediate, root);
// - the root is Apple Root CA - G3, embedded below and pinned by its SHA-256 fingerprint;
// - the intermediate is a CA signed by that root and carries Apple's WWDR marker (1.2.840.113635.100.6.2.1); the
//   leaf is signed by the intermediate and carries the App Store receipt-signing marker (1.2.840.113635.100.6.11.1);
// - all three certificates are valid (60 s of skew) at the payload's `signedDate`, as the library does offline;
// - the JWS signature over `header.payload` verifies with the leaf's P-256 key.
// What the library's online mode adds and this does not: OCSP revocation checks of the leaf and the intermediate.
// To make up a little for that, a `signedDate` later than now (beyond the skew) is refused.

import { createHash, verify, X509Certificate } from "node:crypto";
import {
  checkBuyer,
  namedField,
  PaymentError,
  REQUIRE_BUYER_TOKEN_SETTING,
  type PaymentProvider,
  type ProviderContext,
  type ProviderProblem,
  type VerifiedPayment,
  type WebhookResult,
} from "./types.ts";

/**
 * Apple Root CA - G3, from https://www.apple.com/certificateauthority/AppleRootCA-G3.cer (downloaded 2026-11-20).
 * Its SHA-256 fingerprint matches the one Apple publishes in its root certificate lists (support.apple.com 121728).
 */
const APPLE_ROOT_CA_G3_PEM = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----
`;

/** SHA-256 of Apple Root CA - G3's DER, as Apple publishes it. */
const APPLE_ROOT_CA_G3_SHA256 =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

/** Leaf: Mac App Store / App Store receipt signing (Apple WWDR CPS, 4.11.10). */
const OID_RECEIPT_SIGNING = "1.2.840.113635.100.6.11.1";
/** Intermediate: Apple Worldwide Developer Relations. */
const OID_WWDR_INTERMEDIATE = "1.2.840.113635.100.6.2.1";

/** Apple's own library allows this much clock skew on certificate dates. */
const MAX_SKEW_MS = 60_000;
/** A StoreKit 2 signed transaction is about 4 KB, most of it the three certificates. */
const MAX_TRANSACTION_LENGTH = 16 * 1024;
/** A notification carries its own chain plus a signed transaction and a signed renewal info, each with theirs. */
const MAX_NOTIFICATION_BYTES = 64 * 1024;
const MAX_CERTIFICATE_BASE64 = 4096;

const BUNDLE_ID_PATTERN = "[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+";
const APP_APPLE_ID_PATTERN = "[0-9]{1,20}";
/** App Store Connect: letters, digits, underscores and periods. */
const PRODUCT_ID_PATTERN = "[A-Za-z0-9_.]{1,100}";
const BUNDLE_ID = new RegExp(`^${BUNDLE_ID_PATTERN}$`);
const APP_APPLE_ID = new RegExp(`^${APP_APPLE_ID_PATTERN}$`);
const PRODUCT_ID = new RegExp(`^${PRODUCT_ID_PATTERN}$`);
const TRANSACTION_ID = /^[0-9]{1,64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** `environment` of a transaction or notification → bought in the sandbox. Xcode and local testing never verify. */
const ENVIRONMENTS: Readonly<Record<string, boolean>> = {
  Production: false,
  Sandbox: true,
  Xcode: true,
  LocalTesting: true,
};

const SUPPORTED_TYPES = new Set(["Consumable", "Non-Consumable"]);
/** `inAppOwnershipType`: bought by this Apple account, or shared with it by Family Sharing (refused). */
const OWNERSHIP_TYPES: Readonly<Record<string, true>> = { PURCHASED: true, FAMILY_SHARED: true };
const SUBSCRIPTION_TYPES = new Set(["Auto-Renewable Subscription", "Non-Renewing Subscription"]);
/** Notifications that take a transaction's money back: refund what it granted. */
const REFUND_NOTIFICATIONS = new Set(["REFUND", "REVOKE"]);

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

/** The DER encoding of an OID's value (without tag and length), as hex. */
function encodeOid(oid: string): string {
  const parts = oid.split(".").map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (const part of parts.slice(2)) {
    const groups = [part & 0x7f];
    let rest = Math.floor(part / 128);
    while (rest > 0) {
      groups.unshift((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    bytes.push(...groups);
  }
  return Buffer.from(bytes).toString("hex");
}

const RECEIPT_SIGNING_OID = encodeOid(OID_RECEIPT_SIGNING);
const WWDR_INTERMEDIATE_OID = encodeOid(OID_WWDR_INTERMEDIATE);

interface Tlv {
  tag: number;
  start: number;
  end: number;
}

/** One DER element at `offset`, within `limit`; null when it does not fit. */
function readTlv(buffer: Buffer, offset: number, limit: number): Tlv | null {
  if (offset + 2 > limit) return null;
  const tag = buffer[offset];
  let length = buffer[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 3 || start + count > limit) return null;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + buffer[start + i];
    start += count;
  }
  const end = start + length;
  return end > limit ? null : { tag, start, end };
}

/**
 * The OIDs of a certificate's extensions (hex of their DER values). Node's X509Certificate does not expose arbitrary
 * extensions, so this walks Certificate → tbsCertificate → [3] → Extensions → Extension → extnID.
 */
function extensionOids(der: Buffer): Set<string> {
  const oids = new Set<string>();
  const certificate = readTlv(der, 0, der.length);
  if (!certificate || certificate.tag !== 0x30) return oids;
  const tbs = readTlv(der, certificate.start, certificate.end);
  if (!tbs || tbs.tag !== 0x30) return oids;
  for (let at = tbs.start; at < tbs.end; ) {
    const field = readTlv(der, at, tbs.end);
    if (!field) return oids;
    if (field.tag === 0xa3) {
      const list = readTlv(der, field.start, field.end);
      if (!list || list.tag !== 0x30) return oids;
      for (let e = list.start; e < list.end; ) {
        const extension = readTlv(der, e, list.end);
        if (!extension || extension.tag !== 0x30) return oids;
        const id = readTlv(der, extension.start, extension.end);
        if (id && id.tag === 0x06) oids.add(der.subarray(id.start, id.end).toString("hex"));
        e = extension.end;
      }
    }
    at = field.end;
  }
  return oids;
}

function validAt(certificate: X509Certificate, date: number): boolean {
  return (
    certificate.validFromDate.getTime() <= date + MAX_SKEW_MS && certificate.validToDate.getTime() >= date - MAX_SKEW_MS
  );
}

// ---------------------------------------------------------------------------
// The signed data
// ---------------------------------------------------------------------------

/** Thrown inside the checks; the callers turn it into a PaymentError or a webhook refusal that says nothing more. */
class Unverified extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeJson(part: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw new Unverified("not JSON");
  }
  if (!isRecord(value)) throw new Unverified("not an object");
  return value;
}

/**
 * Checks a JWS the App Store signed and returns its payload. Every failure is `Unverified`: a caller learns only
 * that it was not Apple's.
 */
function verifySignedData(jws: string, roots: readonly X509Certificate[], now: Date): Record<string, unknown> {
  const parts = jws.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL.test(part))) throw new Unverified("not a JWS");
  const header = decodeJson(parts[0]);
  const payload = decodeJson(parts[1]);
  if (header.alg !== "ES256" || "crit" in header) throw new Unverified("algorithm");
  const x5c = header.x5c;
  if (!Array.isArray(x5c) || x5c.length !== 3) throw new Unverified("chain length");
  const chain: X509Certificate[] = [];
  for (const entry of x5c) {
    if (typeof entry !== "string" || entry.length > MAX_CERTIFICATE_BASE64 || !BASE64.test(entry)) {
      throw new Unverified("certificate encoding");
    }
    try {
      chain.push(new X509Certificate(Buffer.from(entry, "base64")));
    } catch {
      throw new Unverified("certificate");
    }
  }
  const [leaf, intermediate, presentedRoot] = chain;

  // The root the JWS names must be one we trust, and the intermediate is checked against our copy of it.
  const root = roots.find((trusted) => trusted.fingerprint256 === presentedRoot.fingerprint256);
  if (!root) throw new Unverified("root");
  if (!intermediate.ca || !intermediate.checkIssued(root) || !intermediate.verify(root.publicKey)) {
    throw new Unverified("intermediate");
  }
  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) throw new Unverified("leaf");
  if (!extensionOids(intermediate.raw).has(WWDR_INTERMEDIATE_OID)) throw new Unverified("intermediate marker");
  if (!extensionOids(leaf.raw).has(RECEIPT_SIGNING_OID)) throw new Unverified("leaf marker");

  const signedDate = payload.signedDate;
  if (typeof signedDate !== "number" || !Number.isSafeInteger(signedDate) || signedDate <= 0) {
    throw new Unverified("signed date");
  }
  if (signedDate > now.getTime() + MAX_SKEW_MS) throw new Unverified("signed in the future");
  if (!validAt(leaf, signedDate) || !validAt(intermediate, signedDate) || !validAt(root, signedDate)) {
    throw new Unverified("validity");
  }

  const key = leaf.publicKey;
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Unverified("leaf key");
  }
  const signature = Buffer.from(parts[2], "base64url");
  if (signature.length !== 64) throw new Unverified("signature length");
  const signed = verify("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: "ieee-p1363" }, signature);
  if (!signed) throw new Unverified("signature");
  return payload;
}

// ---------------------------------------------------------------------------
// The provider
// ---------------------------------------------------------------------------

function invalid(): PaymentError {
  return new PaymentError(400, "receipt_invalid", "the signed transaction is not one the App Store signed");
}

function settingsOf(ctx: ProviderContext): { bundleId: string; appAppleId: number } {
  const bundleId = ctx.settings.bundleId ?? "";
  const appAppleId = ctx.settings.appAppleId ?? "";
  if (!BUNDLE_ID.test(bundleId) || bundleId.length > 155 || !APP_APPLE_ID.test(appAppleId)) {
    // The app only offers a provider whose settings were accepted; this is ours, not the caller's.
    throw new PaymentError(500, "payment_settings_invalid", "the Apple settings of this project are not usable");
  }
  return { bundleId, appAppleId: Number(appAppleId) };
}

/** A verified transaction's fields that the payment needs; throws `Unverified`-like PaymentErrors on bad content. */
function readTransaction(payload: Record<string, unknown>): VerifiedPayment {
  const { productId, quantity, type, environment, inAppOwnershipType } = payload;
  const transactionId = paymentIdOf(payload);
  if (transactionId === null) throw invalid();
  if (typeof inAppOwnershipType !== "string" || !Object.hasOwn(OWNERSHIP_TYPES, inAppOwnershipType)) throw invalid();
  if (inAppOwnershipType === "FAMILY_SHARED") {
    throw new PaymentError(400, "receipt_family_shared", "a purchase shared by Family Sharing is not redeemed: the buyer redeems it");
  }
  if (typeof productId !== "string" || !PRODUCT_ID.test(productId)) throw invalid();
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1000) {
    throw invalid();
  }
  if (typeof environment !== "string" || !Object.hasOwn(ENVIRONMENTS, environment)) throw invalid();
  if (typeof type !== "string") throw invalid();
  if (SUBSCRIPTION_TYPES.has(type)) {
    throw new PaymentError(400, "receipt_type_unsupported", "subscriptions are not supported yet");
  }
  if (!SUPPORTED_TYPES.has(type)) throw invalid();
  // `price` (milliunits) and `currency` are left out: Apple's price is the customer's storefront price, whose minor
  // unit depends on the currency, and nothing is decided from it.
  return { transactionId, storeProductId: productId, sandbox: ENVIRONMENTS[environment], quantity };
}

/**
 * The id one payment is known by, or null when it is missing or malformed. A consumable's is its transaction id. A
 * non-consumable is bought once: every restore on another device (and a reinstall) is signed with a new transaction id
 * but the purchase's `originalTransactionId`, so that is its id, or each restore would grant again. A refund of it names
 * the same id the same way.
 */
function paymentIdOf(payload: Record<string, unknown>): string | null {
  const id = payload.type === "Non-Consumable" ? payload.originalTransactionId : payload.transactionId;
  if (typeof payload.transactionId !== "string" || !TRANSACTION_ID.test(payload.transactionId)) return null;
  return typeof id === "string" && TRANSACTION_ID.test(id) ? id : null;
}

function refused(status: number, reason: string): WebhookResult {
  return { ok: false, status, reason };
}

/**
 * The Apple provider trusting `roots` (PEM). Only tests pass other roots: the registry uses `appleProvider`, which
 * trusts exactly the pinned Apple Root CA - G3.
 */
export function createAppleProvider(options: { roots: readonly string[] }): PaymentProvider {
  const roots = options.roots.map((pem) => new X509Certificate(pem));

  return {
    id: "apple",
    title: "Apple App Store",
    flow: "receipt",
    untried: true,
    // macOS StoreKit 2 signs the same way, but "desktop" also means Windows and Linux builds, which cannot buy here.
    platforms: ["ios"],
    buyerToken: "uuid",
    settings: [
      {
        name: "bundleId",
        title: "Bundle ID",
        description: "The app's bundle identifier in App Store Connect. Only transactions of this app are accepted.",
        secret: false,
        required: true,
        pattern: BUNDLE_ID_PATTERN,
        maxLength: 155,
        example: "com.studio.game",
      },
      {
        name: "appAppleId",
        title: "Apple ID of the app",
        description:
          "The app's numeric Apple ID (App Store Connect, App Information). Production refund notifications must " +
          "name it: Apple's own library refuses to check a production notification without it.",
        secret: false,
        required: true,
        pattern: APP_APPLE_ID_PATTERN,
        maxLength: 20,
        example: "1234567890",
      },
      REQUIRE_BUYER_TOKEN_SETTING,
    ],
    productSchema: {
      type: "object",
      properties: {
        productId: {
          type: "string",
          title: "Product ID",
          description: "The in-app purchase's product ID in App Store Connect (consumable or non-consumable).",
          pattern: `^${PRODUCT_ID_PATTERN}$`,
        },
      },
      required: ["productId"],
      additionalProperties: false,
    },

    validateProduct(entry: unknown): ProviderProblem[] {
      if (!isRecord(entry)) return [{ field: "", message: "must be an object with productId" }];
      const problems: ProviderProblem[] = [];
      for (const field of Object.keys(entry)) {
        if (field !== "productId") problems.push({ field, message: "unknown field" });
      }
      const productId = entry.productId;
      if (typeof productId !== "string" || !PRODUCT_ID.test(productId)) {
        problems.unshift({
          field: "productId",
          message: "required: the App Store product ID (letters, digits, _ and ., at most 100)",
        });
      }
      return problems;
    },

    storeProductId(entry) {
      return String(entry.productId);
    },

    async redeem(ctx, receipt) {
      if (!isRecord(receipt)) throw invalid();
      for (const field of Object.keys(receipt)) {
        if (field !== "signedTransaction") {
          throw new PaymentError(400, "unknown_field", `the receipt takes only signedTransaction, not ${namedField(field)}`);
        }
      }
      const signedTransaction = receipt.signedTransaction;
      if (typeof signedTransaction !== "string") throw invalid();
      if (signedTransaction.length > MAX_TRANSACTION_LENGTH) {
        throw new PaymentError(400, "receipt_too_large", `signedTransaction is longer than ${MAX_TRANSACTION_LENGTH}`);
      }
      const { bundleId } = settingsOf(ctx);
      let payload: Record<string, unknown>;
      try {
        payload = verifySignedData(signedTransaction, roots, ctx.now());
      } catch (error) {
        if (error instanceof Unverified) throw invalid();
        throw error;
      }
      if (payload.bundleId !== bundleId) {
        throw new PaymentError(400, "receipt_not_ours", "the transaction is for another app");
      }
      if (payload.revocationDate !== undefined && payload.revocationDate !== null) {
        throw new PaymentError(402, "receipt_revoked", "the App Store refunded or revoked this transaction");
      }
      const payment = readTransaction(payload);
      // The `appAccountToken` the game set at purchase (`Product.PurchaseOption.appAccountToken`): this player's, or
      // refused. Absent on purchases of games that do not set it.
      const token = payload.appAccountToken;
      if (token !== undefined && token !== null && typeof token !== "string") throw invalid();
      checkBuyer(ctx, token ?? undefined, "uuid");
      return payment;
    },

    async webhook(ctx, body) {
      if (body.length > MAX_NOTIFICATION_BYTES) return refused(413, "notification too large");
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString("utf8"));
      } catch {
        return refused(400, "not JSON");
      }
      if (!isRecord(parsed) || typeof parsed.signedPayload !== "string" || Object.keys(parsed).length !== 1) {
        return refused(400, "not a V2 notification");
      }
      let settings: { bundleId: string; appAppleId: number };
      try {
        settings = settingsOf(ctx);
      } catch {
        return refused(500, "settings");
      }

      let notification: Record<string, unknown>;
      try {
        notification = verifySignedData(parsed.signedPayload, roots, ctx.now());
      } catch {
        return refused(401, "signature");
      }
      // Exactly one of these names the app (Apple's library: data, summary, externalPurchaseToken, appData).
      const about = [notification.data, notification.summary, notification.externalPurchaseToken, notification.appData]
        .find(isRecord);
      if (!about || about.bundleId !== settings.bundleId) return refused(401, "another app");
      const production = about.environment === "Production";
      if (production && about.appAppleId !== settings.appAppleId) {
        return refused(401, "another app");
      }

      if (!REFUND_NOTIFICATIONS.has(String(notification.notificationType))) return { ok: true, events: [] };
      const data = notification.data;
      if (!isRecord(data) || typeof data.signedTransactionInfo !== "string") return refused(400, "no transaction");
      if (data.signedTransactionInfo.length > MAX_TRANSACTION_LENGTH) return refused(413, "transaction too large");
      let transaction: Record<string, unknown>;
      try {
        transaction = verifySignedData(data.signedTransactionInfo, roots, ctx.now());
      } catch {
        return refused(401, "transaction signature");
      }
      if (transaction.bundleId !== settings.bundleId) return refused(401, "another app");
      const transactionId = paymentIdOf(transaction);
      if (transactionId === null) return refused(400, "no transaction id");
      return { ok: true, events: [{ type: "refunded", transactionId }] };
    },

    async testSettings(ctx) {
      const bundleId = ctx.settings.bundleId ?? "";
      const appAppleId = ctx.settings.appAppleId ?? "";
      if (!BUNDLE_ID.test(bundleId) || bundleId.length > 155) {
        return { ok: false, message: "The bundle ID is not one Apple accepts (reverse-DNS: com.studio.game)." };
      }
      if (!APP_APPLE_ID.test(appAppleId)) {
        return { ok: false, message: "The Apple ID of the app is a number (App Store Connect, App Information)." };
      }
      return {
        ok: true,
        message:
          "The bundle ID is well formed. There is nothing to sign in to with a bundle ID alone: each purchase's " +
          "signed transaction is checked against Apple Root CA - G3 and this bundle ID when the game redeems it.",
      };
    },
  };
}

function pinnedAppleRoot(): string {
  // Equal to Apple's published fingerprint, or the module does not load: never trust an edited root.
  const digest = createHash("sha256").update(new X509Certificate(APPLE_ROOT_CA_G3_PEM).raw).digest("hex");
  if (digest !== APPLE_ROOT_CA_G3_SHA256.replaceAll(":", "").toLowerCase()) {
    throw new Error("the embedded Apple root is not Apple Root CA - G3");
  }
  return APPLE_ROOT_CA_G3_PEM;
}

export const appleProvider: PaymentProvider = createAppleProvider({ roots: [pinnedAppleRoot()] });
