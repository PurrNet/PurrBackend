// Which GitHub workflows may deploy a project scope's functions: set with
// the admin key, never by a deploy. A workflow proves itself with GitHub's OIDC token (`src/github/oidc.ts`); it is
// trusted only when the token's repository id, repository name and ref (and environment, when the entry names one) are
// exactly an entry's. The id is what makes it safe: a repository that is deleted and whose name someone else takes has
// another id.
//
// Like the other configuration, the schema below is what the service publishes and what the validator enforces.

export interface DeployTrustEntry {
  /** `owner/name`, as GitHub's `repository` claim. */
  repository: string;
  /** GitHub's numeric id of the repository, as its `repository_id` claim (a string of digits). */
  repositoryId: string;
  /** The exact ref, as the `ref` claim: `refs/heads/<branch>` or `refs/tags/<tag>`. No patterns. */
  ref: string;
  /** When set, the job's GitHub environment must be exactly this (GitHub's own approvals apply to it). */
  environment?: string;
}

export interface DeployTrust {
  version: 1;
  repositories: DeployTrustEntry[];
}

export const MAX_TRUSTED_REPOSITORIES = 5;
const REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const REPOSITORY_ID_RE = /^[1-9][0-9]{0,19}$/;
// A branch or a tag, spelled out: no wildcard, no pull request ref (a fork's code runs there).
const REF_RE = /^refs\/(heads|tags)\/[A-Za-z0-9._\/-]{1,200}$/;
const ENVIRONMENT_RE = /^[A-Za-z0-9._ -]{1,255}$/;

export const DEPLOY_TRUST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "GitHub deploy trust",
  description:
    `The GitHub workflows that may deploy this scope's functions with GitHub's OIDC token instead of a stored key: at most ${MAX_TRUSTED_REPOSITORIES}. A token is trusted only when its repository id, repository and ref (and environment, when set) are exactly one entry's. Set with the admin key only; a deploy can read and replace the functions and nothing else.`,
  type: "object",
  additionalProperties: false,
  required: ["version", "repositories"],
  properties: {
    version: { const: 1, title: "Version", description: "The version of this format. Always 1." },
    repositories: {
      type: "array",
      title: "Repositories",
      maxItems: MAX_TRUSTED_REPOSITORIES,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["repository", "repositoryId", "ref"],
        properties: {
          repository: { type: "string", title: "Repository", description: "owner/name, as on GitHub.", pattern: REPOSITORY_RE.source, examples: ["studio/game"] },
          repositoryId: {
            type: "string",
            title: "Repository id",
            description: "GitHub's numeric id of the repository (gh api repos/<owner>/<name> --jq .id). A repository deleted and re-created under the same name by anyone has another id, and is not trusted.",
            pattern: REPOSITORY_ID_RE.source,
          },
          ref: {
            type: "string",
            title: "Ref",
            description: "The exact branch or tag the workflow runs on: refs/heads/<branch> or refs/tags/<tag>. No patterns, no pull requests.",
            pattern: REF_RE.source,
            examples: ["refs/heads/main"],
          },
          environment: {
            type: "string",
            title: "Environment",
            description: "Optional: the GitHub environment the job must run in, so its protection rules (required reviewers) apply.",
            pattern: ENVIRONMENT_RE.source,
          },
        },
      },
    },
  },
};

export type DeployTrustValidation = { ok: true; trust: DeployTrust } | { ok: false; problems: { path: string; message: string }[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateDeployTrust(input: unknown): DeployTrustValidation {
  const problems: { path: string; message: string }[] = [];
  if (!isObject(input)) return { ok: false, problems: [{ path: "", message: "must be an object" }] };
  for (const field of Object.keys(input)) {
    if (field !== "version" && field !== "repositories") problems.push({ path: `/${field}`, message: "is not a field of this format" });
  }
  if (input.version !== 1) problems.push({ path: "/version", message: "must be 1" });
  const repositories: DeployTrustEntry[] = [];
  if (!Array.isArray(input.repositories)) {
    problems.push({ path: "/repositories", message: "must be an array" });
  } else if (input.repositories.length > MAX_TRUSTED_REPOSITORIES) {
    problems.push({ path: "/repositories", message: `must hold at most ${MAX_TRUSTED_REPOSITORIES} entries` });
  } else {
    input.repositories.forEach((entry: unknown, index: number) => {
      const path = `/repositories/${index}`;
      if (!isObject(entry)) {
        problems.push({ path, message: "must be an object" });
        return;
      }
      for (const field of Object.keys(entry)) {
        if (!["repository", "repositoryId", "ref", "environment"].includes(field)) problems.push({ path: `${path}/${field}`, message: "is not a field of this format" });
      }
      const { repository, repositoryId, ref, environment } = entry;
      const ok = [
        typeof repository === "string" && REPOSITORY_RE.test(repository) ? null : { path: `${path}/repository`, message: "must be owner/name" },
        typeof repositoryId === "string" && REPOSITORY_ID_RE.test(repositoryId) ? null : { path: `${path}/repositoryId`, message: "must be GitHub's numeric repository id, as a string" },
        typeof ref === "string" && REF_RE.test(ref) ? null : { path: `${path}/ref`, message: "must be refs/heads/<branch> or refs/tags/<tag>, spelled out" },
        environment === undefined || (typeof environment === "string" && ENVIRONMENT_RE.test(environment)) ? null : { path: `${path}/environment`, message: "must be a GitHub environment name" },
      ].filter((p): p is { path: string; message: string } => p !== null);
      problems.push(...ok);
      if (ok.length === 0) {
        repositories.push({
          repository: repository as string,
          repositoryId: repositoryId as string,
          ref: ref as string,
          ...(environment === undefined ? {} : { environment: environment as string }),
        });
      }
    });
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, trust: { version: 1, repositories } };
}

/**
 * The workflow events a deploy may come from: each runs the repository's own code on the ref it names, started by
 * someone with write access (or its schedule). Never `pull_request_target`, `workflow_run`, `issue_comment` and the
 * like: they run on the trusted branch's ref, so the ref matches, but what they act on comes from outside the
 * repository (a fork's pull request, a comment anyone may write). A token that names no event is refused too.
 */
export const DEPLOY_EVENTS: ReadonlySet<string> = new Set(["push", "workflow_dispatch", "release", "schedule"]);

/** The entry a token's claims match exactly, or null; null too for a job not started by one of `DEPLOY_EVENTS`. */
export function trustedEntry(
  trust: DeployTrust | null,
  claims: { repository: string; repositoryId: string; ref: string; environment: string | null; eventName: string | null }
): DeployTrustEntry | null {
  if (claims.eventName === null || !DEPLOY_EVENTS.has(claims.eventName)) return null;
  return (
    trust?.repositories.find(
      (e) =>
        e.repositoryId === claims.repositoryId &&
        e.repository === claims.repository &&
        e.ref === claims.ref &&
        (e.environment === undefined || e.environment === claims.environment)
    ) ?? null
  );
}
