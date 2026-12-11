import { createHash, createHmac } from "node:crypto";

// AWS Signature Version 4 for AWS APIs other than S3, on Node's standard library: the backend takes no AWS SDK
// (fewer dependencies in the request path). Checked against AWS's published examples in
// test/hosting.test.ts. `src/s3/storage.ts` keeps its own copy of the same steps for S3, in step with the website's
// driver; S3's path encoding and payload hash header differ from other services.

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  /** Temporary credentials only. */
  sessionToken?: string;
}

export interface SignableRequest {
  method: string;
  host: string;
  /**
   * The path as sent. Every segment must already be made of unreserved characters only (`A-Z a-z 0-9 - . _ ~`): for
   * such a path, encoding once or twice (what non-S3 services expect) gives the same string, so it is signed as is.
   */
  path: string;
  query: [string, string][];
  /** Extra headers to send and sign, names in lower case. */
  headers: Record<string, string>;
  body: Buffer | string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  at: Date;
}

const UNRESERVED_PATH_RE = /^(\/[A-Za-z0-9\-._~]+)*\/?$/;

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

// RFC 3986, as SigV4's UriEncode: everything but the unreserved characters, hex in upper case.
function uriEncode(part: string): string {
  return encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The query string as signed and as sent: every name and value encoded, sorted by name, then by value. */
export function canonicalQuery(query: [string, string][]): string {
  return query
    .map(([name, value]) => [uriEncode(name), uriEncode(value)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

export function signingKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
}

/**
 * The headers to send with the request: the caller's, `x-amz-date`, `x-amz-security-token` for temporary credentials,
 * and `authorization`. `host` is signed but not returned: fetch sets it from the URL, which must use the same host.
 */
export function signRequest(request: SignableRequest): Record<string, string> {
  if (!UNRESERVED_PATH_RE.test(request.path)) throw new Error("A path to sign must be made of unreserved characters");
  const amzDate = request.at.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...request.headers, host: request.host, "x-amz-date": amzDate };
  if (request.credentials.sessionToken) headers["x-amz-security-token"] = request.credentials.sessionToken;
  const names = Object.keys(headers).sort();
  if (names.some((name) => name !== name.toLowerCase())) throw new Error("Header names to sign must be in lower case");
  const canonicalHeaders = names.map((name) => `${name}:${headers[name].trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    request.method,
    request.path || "/",
    canonicalQuery(request.query),
    canonicalHeaders,
    signedHeaders,
    sha256Hex(request.body),
  ].join("\n");
  const scope = `${dateStamp}/${request.region}/${request.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = hmac(signingKey(request.credentials.secretAccessKey, dateStamp, request.region, request.service), stringToSign).toString("hex");
  const sent: Record<string, string> = {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${request.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  delete sent.host;
  return sent;
}
