import { checkedBatch, checkedLedgerEntry } from "../local/egress-ledger.ts";
import type { EgressLedger } from "../ports.ts";
import { signRequest, type AwsCredentials } from "./sigv4.ts";

// The egress proxy's monthly count, shared by every proxy task: one DynamoDB item per
// project and UTC month in the hosting account's `purr-egress-ledger` table (infra/lib/hosting-stack.ts), added to with
// an atomic `ADD`, so tasks never lose each other's bytes and a restarted task reads the month where it was. Signed by
// hand with `signRequest` (no AWS SDK: the proxy takes no dependency). The task role may GetItem and UpdateItem on this
// table and nothing else; its credentials come from the ECS task's credential endpoint (`containerCredentials`).
//
// Item: { project: S (key), month: S (sort key, YYYY-MM), bytes: N, expiresAt: N (TTL, epoch seconds), w_<writer>: N (a
// task's newest batch number, one per task: `add`) }. No table change: DynamoDB keys only `project` and `month`. A month's item
// expires at the start of the month after next: it is never read after its month, and kept one month to look at.

export interface AwsEgressLedgerConfig {
  table: string;
  region: string;
  /** Asked for on each request, so rotated credentials are picked up. */
  credentials: () => Promise<AwsCredentials>;
  /** Tests only: where requests go instead of `https://dynamodb.<region>.amazonaws.com`. */
  endpoint?: string;
  /** Tests only. */
  fetch?: typeof fetch;
  /** How long one request may take; past it the ledger has not answered (the proxy then fails closed). */
  timeoutMs?: number;
}

/** When a month's item is removed by DynamoDB's TTL: the start of the month after the next, in epoch seconds. */
export function ledgerExpiry(month: string): number {
  const [year, index] = [Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1];
  return Date.UTC(year, index + 2, 1) / 1000;
}

export function createAwsEgressLedger(config: AwsEgressLedgerConfig): EgressLedger {
  const url = new URL(config.endpoint ?? `https://dynamodb.${config.region}.amazonaws.com/`);
  const send = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 3_000;
  const key = (projectId: string, month: string) => ({ project: { S: projectId }, month: { S: month } });

  async function call(operation: "UpdateItem" | "GetItem", payload: unknown): Promise<Record<string, any>> {
    const body = JSON.stringify(payload);
    const headers = signRequest({
      method: "POST",
      host: url.host,
      path: "/",
      query: [],
      headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `DynamoDB_20120810.${operation}` },
      body,
      region: config.region,
      service: "dynamodb",
      credentials: await config.credentials(),
      at: new Date(),
    });
    const response = await send(new URL("/", url), { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    if (response.status !== 200) {
      // The error's type only (`ResourceNotFoundException`, ...): never the request, never a credential.
      let type = "";
      let parsed: Record<string, any> | null = null;
      try {
        parsed = JSON.parse(text);
        type = String(parsed?.__type ?? "").split("#").pop() ?? "";
      } catch {}
      // The batch was already counted (sent again after a lost answer): the item as it is, to answer its total.
      if (operation === "UpdateItem" && response.status === 400 && type === "ConditionalCheckFailedException" && parsed) {
        return { counted: true, Item: parsed.Item };
      }
      throw new Error(`the egress ledger's ${operation} answered ${response.status}${/^[A-Za-z]{1,80}$/.test(type) ? ` ${type}` : ""}`);
    }
    return JSON.parse(text);
  }

  /** A count as DynamoDB answers it: a whole number, never negative; anything else is no answer. */
  function countOf(value: unknown): number {
    const text = (value as { N?: unknown } | undefined)?.N;
    const n = typeof text === "string" && /^[0-9]{1,15}$/.test(text) ? Number(text) : NaN;
    if (!Number.isSafeInteger(n)) throw new Error("the egress ledger answered no count");
    return n;
  }

  return {
    async add(projectId, month, bytes, batch) {
      checkedLedgerEntry(projectId, month, bytes);
      checkedBatch(batch);
      // ADD is atomic, not idempotent: each task keeps the newest batch number
      // it added in its own attribute of the item, and the add is made only above it. A batch sent again after a lost
      // answer then fails the condition and the item's total is answered. One small attribute per task that served the
      // project that month: bounded by the tasks started in a month, far under the item's 400 KB.
      const answer = await call("UpdateItem", {
        TableName: config.table,
        Key: key(projectId, month),
        UpdateExpression: "ADD #bytes :bytes SET #expiresAt = if_not_exists(#expiresAt, :expiresAt), #writer = :seq",
        ConditionExpression: "attribute_not_exists(#writer) OR #writer < :seq",
        ExpressionAttributeNames: { "#bytes": "bytes", "#expiresAt": "expiresAt", "#writer": `w_${batch.writer}` },
        ExpressionAttributeValues: {
          ":bytes": { N: String(bytes) },
          ":expiresAt": { N: String(ledgerExpiry(month)) },
          ":seq": { N: String(batch.seq) },
        },
        ReturnValues: "UPDATED_NEW",
        ReturnValuesOnConditionCheckFailure: "ALL_OLD",
      });
      return countOf(answer.counted === true ? answer.Item?.bytes : answer.Attributes?.bytes);
    },
    async read(projectId, month) {
      checkedLedgerEntry(projectId, month);
      const answer = await call("GetItem", {
        TableName: config.table,
        Key: key(projectId, month),
        ConsistentRead: true,
        ProjectionExpression: "#bytes",
        ExpressionAttributeNames: { "#bytes": "bytes" },
      });
      return answer.Item === undefined ? 0 : countOf(answer.Item.bytes);
    },
  };
}

/** Where ECS serves a task's role credentials (the container credential provider of every AWS SDK). */
export const ECS_CREDENTIALS_HOST = "http://169.254.170.2";
const RELATIVE_URI_RE = /^\/[A-Za-z0-9\-._~\/?=&]{1,512}$/;

/**
 * The ECS task role's temporary credentials, from `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` (set by ECS in the task),
 * kept until five minutes before they expire. Refused at start without that variable: the proxy is given no stored key.
 */
export function containerCredentials(
  env: Record<string, string | undefined>,
  options: { fetch?: typeof fetch; now?: () => number; base?: string } = {}
): () => Promise<AwsCredentials> {
  const relative = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim();
  if (!relative || !RELATIVE_URI_RE.test(relative)) {
    throw new Error("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI is required for the egress ledger: the proxy uses its ECS task role, never a stored key");
  }
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const target = `${options.base ?? ECS_CREDENTIALS_HOST}${relative}`;
  let held: { credentials: AwsCredentials; renewAt: number } | null = null;
  let asking: Promise<AwsCredentials> | null = null;

  async function ask(): Promise<AwsCredentials> {
    const response = await send(target, { signal: AbortSignal.timeout(2_000) });
    if (response.status !== 200) throw new Error(`the task's credential endpoint answered ${response.status}`);
    const body = (await response.json()) as Record<string, unknown>;
    const { AccessKeyId, SecretAccessKey, Token, Expiration } = body;
    const expires = typeof Expiration === "string" ? Date.parse(Expiration) : NaN;
    if (typeof AccessKeyId !== "string" || !AccessKeyId || typeof SecretAccessKey !== "string" || !SecretAccessKey || !Number.isFinite(expires)) {
      throw new Error("the task's credential endpoint answered no credentials");
    }
    const credentials: AwsCredentials = { accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, ...(typeof Token === "string" && Token ? { sessionToken: Token } : {}) };
    held = { credentials, renewAt: expires - 5 * 60_000 };
    return credentials;
  }

  return async () => {
    if (held && now() < held.renewAt) return held.credentials;
    asking ??= ask().finally(() => (asking = null));
    return asking;
  };
}
