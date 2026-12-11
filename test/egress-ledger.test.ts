import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";
import { containerCredentials, createAwsEgressLedger, ledgerExpiry } from "../src/aws/egress-ledger.ts";
import { signRequest } from "../src/aws/sigv4.ts";
import { createMemoryEgressLedger } from "../src/local/egress-ledger.ts";
import { egressLedgerContract } from "./contracts.ts";

// The egress proxy's shared monthly count: the memory ledger, and the DynamoDB one against
// a stand-in for DynamoDB's JSON API on 127.0.0.1 that checks every request's signature and expression. Nothing here
// reaches AWS.

const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken: "session-token" };
const TABLE = "purr-egress-ledger";

interface Seen {
  target: string;
  body: Record<string, any>;
}

type FakeItem = { bytes: number; expiresAt: number; writers: Record<string, number> };

/**
 * DynamoDB's UpdateItem (ADD, if_not_exists and the batch's condition, as the ledger sends them) and GetItem, for one
 * table, in memory. `lose.next` drops that many answers of committed adds (the connection closes after the write).
 */
async function fakeDynamo(): Promise<{ server: Server; endpoint: string; seen: Seen[]; items: Map<string, FakeItem>; fail: { status: number }; lose: { next: number } }> {
  const items = new Map<string, FakeItem>();
  const seen: Seen[] = [];
  const fail = { status: 0 };
  const lose = { next: 0 };
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const answer = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/x-amz-json-1.0" }).end(JSON.stringify(body));
    if (fail.status) return answer(fail.status, { __type: "com.amazonaws.dynamodb.v20120810#ProvisionedThroughputExceededException", message: "slow down" });
    const target = String(req.headers["x-amz-target"]);
    // The signature as sent must be the one these exact bytes, this host and these headers give.
    const amzDate = String(req.headers["x-amz-date"]);
    const at = new Date(`${amzDate.slice(0, 4)}-${amzDate.slice(4, 6)}-${amzDate.slice(6, 8)}T${amzDate.slice(9, 11)}:${amzDate.slice(11, 13)}:${amzDate.slice(13, 15)}Z`);
    const expected = signRequest({
      method: "POST",
      host: String(req.headers.host),
      path: "/",
      query: [],
      headers: { "content-type": String(req.headers["content-type"]), "x-amz-target": target },
      body: text,
      region: "us-east-1",
      service: "dynamodb",
      credentials: CREDENTIALS,
      at,
    });
    if (req.headers.authorization !== expected.authorization || req.headers["x-amz-security-token"] !== CREDENTIALS.sessionToken) {
      return answer(400, { __type: "com.amazon.coral.service#InvalidSignatureException", message: "The request signature we calculated does not match" });
    }
    const body = JSON.parse(text);
    seen.push({ target, body });
    if (body.TableName !== TABLE) return answer(400, { __type: "com.amazonaws.dynamodb.v20120810#ResourceNotFoundException", message: "Requested resource not found" });
    const key = `${body.Key.project.S}\n${body.Key.month.S}`;
    if (target === "DynamoDB_20120810.UpdateItem") {
      // An add with no batch (as older tasks send): a plain ADD, counted each time it is sent.
      if (body.ConditionExpression === undefined) {
        assert.equal(body.UpdateExpression, "ADD #bytes :bytes SET #expiresAt = if_not_exists(#expiresAt, :expiresAt)");
        const item = items.get(key) ?? { bytes: 0, expiresAt: Number(body.ExpressionAttributeValues[":expiresAt"].N), writers: {} };
        item.bytes += Number(body.ExpressionAttributeValues[":bytes"].N);
        items.set(key, item);
        if (lose.next > 0) {
          lose.next--;
          req.socket.destroy();
          return;
        }
        return answer(200, { Attributes: { bytes: { N: String(item.bytes) }, expiresAt: { N: String(item.expiresAt) } } });
      }
      // The batch's writer is one attribute per proxy task (`w_<16 hex>`), holding the newest batch number it added.
      assert.equal(body.UpdateExpression, "ADD #bytes :bytes SET #expiresAt = if_not_exists(#expiresAt, :expiresAt), #writer = :seq");
      assert.equal(body.ConditionExpression, "attribute_not_exists(#writer) OR #writer < :seq");
      assert.deepEqual(Object.keys(body.ExpressionAttributeNames), ["#bytes", "#expiresAt", "#writer"]);
      assert.deepEqual([body.ExpressionAttributeNames["#bytes"], body.ExpressionAttributeNames["#expiresAt"]], ["bytes", "expiresAt"]);
      const writer = String(body.ExpressionAttributeNames["#writer"]);
      assert.match(writer, /^w_[0-9a-f]{16}$/);
      assert.equal(body.ReturnValues, "UPDATED_NEW");
      assert.equal(body.ReturnValuesOnConditionCheckFailure, "ALL_OLD");
      const seq = Number(body.ExpressionAttributeValues[":seq"].N);
      const held = items.get(key);
      if (held && held.writers[writer] !== undefined && !(held.writers[writer] < seq)) {
        const old: Record<string, unknown> = { project: body.Key.project, month: body.Key.month, bytes: { N: String(held.bytes) }, expiresAt: { N: String(held.expiresAt) } };
        for (const [name, value] of Object.entries(held.writers)) old[name] = { N: String(value) };
        return answer(400, { __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException", message: "The conditional request failed", Item: old });
      }
      const item = held ?? { bytes: 0, expiresAt: Number(body.ExpressionAttributeValues[":expiresAt"].N), writers: {} };
      item.bytes += Number(body.ExpressionAttributeValues[":bytes"].N);
      item.writers[writer] = seq;
      items.set(key, item);
      const answered = { Attributes: { bytes: { N: String(item.bytes) }, expiresAt: { N: String(item.expiresAt) }, [writer]: { N: String(seq) } } };
      // A committed add whose answer is lost on the way back (`lose`): the caller sees a failure.
      if (lose.next > 0) {
        lose.next--;
        req.socket.destroy();
        return;
      }
      return answer(200, answered);
    }
    if (target === "DynamoDB_20120810.GetItem") {
      assert.equal(body.ConsistentRead, true, "a total read is never an old copy");
      const item = items.get(key);
      return answer(200, item ? { Item: { bytes: { N: String(item.bytes) } } } : {});
    }
    return answer(400, { __type: "com.amazonaws.dynamodb.v20120810#UnknownOperationException" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, seen, items, fail, lose };
}

const BATCH = { writer: "0123456789abcdef", seq: 1 };

const servers: Server[] = [];
after(() => {
  for (const server of servers) server.close();
});

async function awsLedger(table = TABLE) {
  const fake = await fakeDynamo();
  servers.push(fake.server);
  const ledger = createAwsEgressLedger({ table, region: "us-east-1", credentials: async () => CREDENTIALS, endpoint: fake.endpoint });
  return { ledger, ...fake };
}

egressLedgerContract("memory egress ledger", () => createMemoryEgressLedger());
egressLedgerContract("DynamoDB egress ledger", async () => (await awsLedger()).ledger);

test("the DynamoDB ledger keys an item by project and month and gives it a TTL at the start of the month after next", async () => {
  const { ledger, seen } = await awsLedger();
  await ledger.add("p1", "2026-12", 42, BATCH);
  assert.equal(seen[0].target, "DynamoDB_20120810.UpdateItem");
  assert.deepEqual(seen[0].body.Key, { project: { S: "p1" }, month: { S: "2026-12" } });
  assert.deepEqual(seen[0].body.ExpressionAttributeValues, { ":bytes": { N: "42" }, ":expiresAt": { N: String(Date.UTC(2027, 1, 1) / 1000) }, ":seq": { N: "1" } });
  assert.deepEqual(seen[0].body.ExpressionAttributeNames["#writer"], "w_0123456789abcdef");
  assert.equal(ledgerExpiry("2026-11"), Date.UTC(2027, 0, 1) / 1000);
  assert.equal(ledgerExpiry("2026-01"), Date.UTC(2026, 2, 1) / 1000);
});

test("the DynamoDB ledger's refusals throw with the error's type only, never a credential or the request", async () => {
  const missing = await awsLedger("purr-other-table");
  await assert.rejects(missing.ledger.add("p1", "2026-12", 1, BATCH), (err: Error) => {
    assert.match(err.message, /UpdateItem answered 400 ResourceNotFoundException$/);
    assert.ok(!err.message.includes(CREDENTIALS.secretAccessKey) && !err.message.includes("p1"), err.message);
    return true;
  });
  const busy = await awsLedger();
  busy.fail.status = 400;
  await assert.rejects(busy.ledger.read("p1", "2026-12"), /GetItem answered 400 ProvisionedThroughputExceededException/);
  busy.fail.status = 500;
  await assert.rejects(busy.ledger.add("p1", "2026-12", 1, BATCH), /answered 500/);
});

// DynamoDB's ADD is atomic, not idempotent. An add that committed but whose
// answer was lost is sent again as the same batch, and the condition on the task's attribute counts it once.
test("a committed add whose answer was lost, sent again as the same batch, is counted once and answers the total", async () => {
  const { ledger, items, lose } = await awsLedger();
  assert.equal(await ledger.add("p1", "2026-12", 100, BATCH), 100);
  lose.next = 1;
  const again = { ...BATCH, seq: 2 };
  await assert.rejects(ledger.add("p1", "2026-12", 40, again), "the answer never came");
  assert.equal(items.get("p1\n2026-12")!.bytes, 140, "but the add was made");
  assert.equal(await ledger.add("p1", "2026-12", 40, again), 140, "sent again: the total, not counted twice");
  assert.equal(await ledger.read("p1", "2026-12"), 140);
});

test("an answer from DynamoDB with no count is no answer: it throws, never reads as 0", async () => {
  for (const body of [{ Attributes: {} }, { Attributes: { bytes: { N: "-1" } } }, { Attributes: { bytes: { S: "5" } } }, { Item: { bytes: { N: "1e3" } } }]) {
    const ledger = createAwsEgressLedger({
      table: TABLE,
      region: "us-east-1",
      credentials: async () => CREDENTIALS,
      endpoint: "http://127.0.0.1:1/",
      fetch: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
    await assert.rejects("Item" in body ? ledger.read("p1", "2026-12") : ledger.add("p1", "2026-12", 1, BATCH), /no count/, JSON.stringify(body));
  }
});

test("a ledger that does not answer in time has not answered", async () => {
  const ledger = createAwsEgressLedger({
    table: TABLE,
    region: "us-east-1",
    credentials: async () => CREDENTIALS,
    endpoint: "http://127.0.0.1:1/",
    timeoutMs: 50,
    fetch: (_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
  });
  await assert.rejects(ledger.read("p1", "2026-12"));
});

test("the proxy's credentials are its ECS task role's, from the container endpoint, kept until 5 minutes before they expire", async () => {
  assert.throws(() => containerCredentials({}), /AWS_CONTAINER_CREDENTIALS_RELATIVE_URI/);
  assert.throws(() => containerCredentials({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "http://evil.example/creds" }), /AWS_CONTAINER_CREDENTIALS_RELATIVE_URI/);
  let at = Date.UTC(2026, 11, 10, 12, 0);
  const asked: string[] = [];
  let serial = 0;
  const credentials = containerCredentials(
    { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc-123" },
    {
      now: () => at,
      fetch: async (url) => {
        asked.push(String(url));
        serial++;
        return new Response(
          JSON.stringify({ AccessKeyId: `ASIA${serial}`, SecretAccessKey: "secret", Token: "token", Expiration: new Date(at + 60 * 60_000).toISOString() }),
          { status: 200 }
        );
      },
    }
  );
  const [first, again] = await Promise.all([credentials(), credentials()]);
  assert.deepEqual(first, { accessKeyId: "ASIA1", secretAccessKey: "secret", sessionToken: "token" });
  assert.equal(again, first, "asked once for both");
  assert.deepEqual(asked, ["http://169.254.170.2/v2/credentials/abc-123"]);
  at += 54 * 60_000;
  assert.equal((await credentials()).accessKeyId, "ASIA1", "still 6 minutes left");
  at += 2 * 60_000;
  assert.equal((await credentials()).accessKeyId, "ASIA2", "renewed 5 minutes before they expire");

  const broken = containerCredentials(
    { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc-123" },
    { fetch: async () => new Response(JSON.stringify({ AccessKeyId: "ASIA" }), { status: 200 }) }
  );
  await assert.rejects(broken(), /no credentials/);
  const missingRole = containerCredentials(
    { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc-123" },
    { fetch: async () => new Response("404 page not found", { status: 404 }) }
  );
  await assert.rejects(missingRole(), /answered 404/);
});
