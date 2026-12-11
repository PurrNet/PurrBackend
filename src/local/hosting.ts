import { HostedRuntimeError, type HostedAnswer, type HostedInvocation, type HostedRuntime } from "../ports.ts";
import { HOSTED_FUNCTION_NAME_RE, HOSTED_VERSION_RE } from "../hosting/names.ts";

// Hosted functions in this process, for development and tests. It runs handlers it was given: trusted code only. It
// is no sandbox and must never run a studio's code.

/** A version's handler: the call's JSON in, the answer's bytes out. Throwing is the function failing. */
export type LocalHostedHandler = (payload: string) => Promise<{ body: string | Buffer }>;

export interface LocalHostedRuntime extends HostedRuntime {
  install(functionName: string, version: string, handler: LocalHostedHandler): void;
  remove(functionName: string, version?: string): void;
}

export function createLocalHostedRuntime(): LocalHostedRuntime {
  const versions = new Map<string, LocalHostedHandler>();
  const key = (functionName: string, version: string) => `${functionName}:${version}`;

  return {
    install(functionName, version, handler) {
      if (!HOSTED_FUNCTION_NAME_RE.test(functionName) || !HOSTED_VERSION_RE.test(version)) throw new Error("Invalid hosted function name or version");
      versions.set(key(functionName, version), handler);
    },
    remove(functionName, version) {
      for (const name of [...versions.keys()]) {
        if (version === undefined ? name.startsWith(`${functionName}:`) : name === key(functionName, version)) versions.delete(name);
      }
    },
    async invoke(call: HostedInvocation): Promise<HostedAnswer> {
      if (!HOSTED_FUNCTION_NAME_RE.test(call.functionName) || !HOSTED_VERSION_RE.test(call.version)) {
        throw new HostedRuntimeError("failed", "no");
      }
      const handler = versions.get(key(call.functionName, call.version));
      if (!handler) throw new HostedRuntimeError("not_found", "no");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), call.timeoutMs);
      });
      // A handler that throws is a function error, whatever it threw: its message is never kept.
      const ran = handler(call.payload).then(
        (answer) => ({ answer }),
        () => "function_error" as const
      );
      let outcome: Awaited<typeof ran> | "timeout";
      try {
        outcome = await Promise.race([ran, timedOut]);
      } finally {
        clearTimeout(timer);
      }
      if (outcome === "timeout") throw new HostedRuntimeError("timeout", "maybe");
      if (outcome === "function_error") return { kind: "function_error" };
      const body = Buffer.from(outcome.answer.body);
      if (body.byteLength > call.maxBytes) throw new HostedRuntimeError("too_large", "maybe");
      return { kind: "answer", body };
    },
  };
}
