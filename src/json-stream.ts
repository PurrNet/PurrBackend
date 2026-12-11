// A JSON answer written out piece by piece: exactly the text JSON.stringify would give, but never as one string. A
// player's export may hold about a hundred megabytes; built as one string it would need that much again on top of the
// values themselves (and twice that as UTF-16).

/** Pieces are gathered up to about this many characters before they are sent. */
const CHUNK_CHARS = 64 * 1024;

/** A plain object or array, walked into; anything else (a Date, a value with toJSON) is written by JSON.stringify. */
function isPlain(value: unknown): value is Record<string, unknown> | unknown[] {
  if (Array.isArray(value)) return true;
  if (typeof value !== "object" || value === null) return false;
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** JSON.stringify's text of `value`, in pieces. Without recursion into the call stack: the depth is the caller's. */
function* pieces(value: unknown): Generator<string> {
  if (!isPlain(value)) {
    yield JSON.stringify(value) ?? "null";
    return;
  }
  // A stack of open containers: each yields its next member's text when asked.
  type Frame = { close: string; next: () => { text: string; child?: unknown } | null };
  const open = (container: Record<string, unknown> | unknown[]): Frame => {
    if (Array.isArray(container)) {
      let i = 0;
      return {
        close: "]",
        next: () => {
          if (i >= container.length) return null;
          const item = container[i];
          const comma = i++ > 0 ? "," : "";
          if (isPlain(item)) return { text: comma, child: item };
          // undefined, a function or a symbol in an array is null, as JSON.stringify writes it.
          return { text: comma + (JSON.stringify(item) ?? "null") };
        },
      };
    }
    const keys = Object.keys(container);
    let i = 0;
    let written = 0;
    return {
      close: "}",
      next: () => {
        while (i < keys.length) {
          const key = keys[i++];
          const item = container[key];
          if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
          const head = `${written++ > 0 ? "," : ""}${JSON.stringify(key)}:`;
          if (isPlain(item)) return { text: head, child: item };
          return { text: head + JSON.stringify(item) };
        }
        return null;
      },
    };
  };
  yield Array.isArray(value) ? "[" : "{";
  const stack: Frame[] = [open(value)];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    const step = frame.next();
    if (step === null) {
      stack.pop();
      yield frame.close;
      continue;
    }
    yield step.text;
    if (step.child !== undefined) {
      const child = step.child as Record<string, unknown> | unknown[];
      yield Array.isArray(child) ? "[" : "{";
      stack.push(open(child));
    }
  }
}

/** `value` as a stream of UTF-8 JSON, the same bytes as JSON.stringify(value), read as the consumer pulls. */
export function jsonStream(value: unknown): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const source = pieces(value);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      let buffered = "";
      while (buffered.length < CHUNK_CHARS) {
        const next = source.next();
        if (next.done) {
          if (buffered) controller.enqueue(encoder.encode(buffered));
          controller.close();
          return;
        }
        buffered += next.value;
      }
      controller.enqueue(encoder.encode(buffered));
    },
  });
}
