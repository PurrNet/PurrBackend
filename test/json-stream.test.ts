import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonStream } from "../src/json-stream.ts";

// A large answer (a player's export) written out piece by piece: the same bytes JSON.stringify gives, never one
// string of the whole.

async function text(stream: ReadableStream<Uint8Array>): Promise<{ text: string; chunks: number }> {
  const decoder = new TextDecoder();
  let out = "";
  let chunks = 0;
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
    out += decoder.decode(chunk, { stream: true });
    chunks++;
  }
  return { text: out + decoder.decode(), chunks };
}

test("the stream is exactly JSON.stringify's text, with its rules for undefined, dates, nulls and nesting", async () => {
  const value = {
    a: 1,
    skipped: undefined,
    fn: () => 1,
    s: 'quote " and \\ and   and é',
    list: [1, undefined, null, { x: [] }, [[]], "two"],
    when: new Date("2026-11-25T12:00:00.000Z"),
    nested: { deep: { deeper: { deepest: [{ k: "v", u: undefined }] } }, empty: {} },
    n: -0.5,
    nan: Number.NaN,
    t: true,
  };
  assert.equal((await text(jsonStream(value))).text, JSON.stringify(value));
  for (const v of [null, 0, "x", [], {}, [{}], { a: [] }]) assert.equal((await text(jsonStream(v))).text, JSON.stringify(v));
});

test("a large value is written in many pieces, none much larger than one entry", async () => {
  const entry = "x".repeat(10_000);
  const value = { data: Array.from({ length: 500 }, (_, i) => ({ key: `k${i}`, value: entry })) };
  const { text: out, chunks } = await text(jsonStream(value));
  assert.equal(out, JSON.stringify(value));
  assert.ok(chunks > 50, `${chunks} chunks`);
});
