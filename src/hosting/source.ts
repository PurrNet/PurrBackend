import { createHash } from "node:crypto";
import type { HostedBuildProblem, HostedSourceFile } from "../ports.ts";

// The source a hosted deploy sends: bounded and checked here before the platform
// sees a byte of it. The builder bounds it again (it is the one that counts); these checks keep work we
// would refuse anyway off the platform, and give the editor a precise answer.

export const MAX_SOURCE_FILES = 200;
/** All the files' text together, in UTF-8 bytes. */
export const MAX_SOURCE_BYTES = 1024 * 1024;
/** A request with the largest source: its text escaped as JSON may grow, and paths and fields come with it. */
export const MAX_DEPLOY_BODY_BYTES = 3 * MAX_SOURCE_BYTES;
const MAX_PATH_LENGTH = 200;
/** Relative, forward slashes, `.cs`, no `.` or `..` segment, no hidden file: what the builder takes as a path. */
const SOURCE_PATH_RE = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_][A-Za-z0-9_.-]*\.cs$/;
export const MAX_BUILD_PROBLEMS = 50;
const MAX_PROBLEM_MESSAGE = 500;
const PROBLEM_CODE_RE = /^[A-Z]{2,8}[0-9]{1,6}$/;

export type SourceCheck = { ok: true; files: HostedSourceFile[]; sha256: string } | { ok: false; field: string; message: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The files as sent, checked, in the order sent; `field` names the first problem (`files/3/path`). */
export function checkSource(files: unknown): SourceCheck {
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_SOURCE_FILES) {
    return { ok: false, field: "files", message: `must be a list of 1 to ${MAX_SOURCE_FILES} files` };
  }
  const seen = new Set<string>();
  const checked: HostedSourceFile[] = [];
  let bytes = 0;
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (!isObject(file) || Object.keys(file).some((k) => k !== "path" && k !== "text")) {
      return { ok: false, field: `files/${i}`, message: "must be { path, text } and nothing else" };
    }
    const { path, text } = file;
    if (typeof path !== "string" || path.length > MAX_PATH_LENGTH || !SOURCE_PATH_RE.test(path) || path.split("/").some((s) => s === "." || s === "..")) {
      return { ok: false, field: `files/${i}/path`, message: "must be a relative path to a .cs file, with / between folders" };
    }
    // Paths compared without case: two that differ only in case would be one file on Windows and macOS.
    if (seen.has(path.toLowerCase())) return { ok: false, field: `files/${i}/path`, message: "is sent twice" };
    seen.add(path.toLowerCase());
    if (typeof text !== "string") return { ok: false, field: `files/${i}/text`, message: "must be the file's text" };
    bytes += Buffer.byteLength(text, "utf8");
    if (bytes > MAX_SOURCE_BYTES) return { ok: false, field: "files", message: `must hold at most ${MAX_SOURCE_BYTES} bytes together` };
    checked.push({ path, text });
  }
  return { ok: true, files: checked, sha256: sourceSha256(checked) };
}

/**
 * The source's hash, the same whatever order the files came in: paths sorted (by code unit), each path and text
 * length-prefixed, so no two different sources hash alike by moving bytes between a path and a text.
 */
export function sourceSha256(files: HostedSourceFile[]): string {
  const hash = createHash("sha256").update("purr-hosted-source-v1\n");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const path = Buffer.from(file.path, "utf8");
    const text = Buffer.from(file.text, "utf8");
    hash.update(`${path.length}:`).update(path).update(`${text.length}:`).update(text);
  }
  return hash.digest("hex");
}

/**
 * What a failed build answers: at most `MAX_BUILD_PROBLEMS`, each message cut, a file only when it is one that was
 * sent, a code only in the compiler's shape. The builder never sees a player and its words are about the studio's own
 * code, but it is still the platform's text: bounded and shaped before it goes out.
 */
export function boundedProblems(problems: unknown, sent: HostedSourceFile[]): HostedBuildProblem[] {
  if (!Array.isArray(problems)) return [];
  const paths = new Set(sent.map((f) => f.path));
  return problems.slice(0, MAX_BUILD_PROBLEMS).map((p: unknown) => {
    const { file, line, code, message } = isObject(p) ? p : {};
    return {
      file: typeof file === "string" && paths.has(file) ? file : null,
      line: typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null,
      code: typeof code === "string" && PROBLEM_CODE_RE.test(code) ? code : "BUILD",
      message: typeof message === "string" ? message.slice(0, MAX_PROBLEM_MESSAGE) : "",
    };
  });
}
