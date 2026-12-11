// The real `PaymentHttp`: how providers reach their stores. `main.ts` gives it to the app; tests give a fake.
//
// https only (a store's answer decides whether money was paid), no credentials in the URL, redirects never
// followed (a provider calls fixed hosts; a redirect would be someone else's host), a timeout, and the answer read
// no further than its cap, so a store that hangs or answers without end costs one request and nothing more.

import type { PaymentHttp, PaymentHttpRequest } from "./types.ts";

export const PAYMENT_HTTP_TIMEOUT_MS = 10_000;
export const PAYMENT_HTTP_MAX_BYTES = 1024 * 1024;

export function createPaymentHttp(
  options: { fetch?: typeof fetch; timeoutMs?: number; maxBytes?: number } = {}
): PaymentHttp {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? PAYMENT_HTTP_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? PAYMENT_HTTP_MAX_BYTES;
  return async (request: PaymentHttpRequest) => {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw new Error("payment http: not a URL");
    }
    if (url.protocol !== "https:") throw new Error("payment http: https only");
    if (url.username || url.password) throw new Error("payment http: no credentials in the URL");
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await doFetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body === undefined ? undefined : typeof request.body === "string" ? request.body : new Uint8Array(request.body),
      redirect: "manual",
      signal,
    });
    const declared = response.headers.get("content-length");
    if (declared !== null && Number(declared) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error("payment http: the answer is too large");
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body) {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        total += chunk.byteLength;
        if (total > maxBytes) throw new Error("payment http: the answer is too large");
        chunks.push(chunk);
      }
    }
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) };
  };
}
