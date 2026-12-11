import {
  CreateFunctionCommand,
  DeleteFunctionCommand,
  DeleteFunctionConcurrencyCommand,
  GetFunctionCommand,
  GetFunctionConfigurationCommand,
  InvokeCommand,
  LambdaClient,
  ListFunctionsCommand,
  ListTagsCommand,
  ListVersionsByFunctionCommand,
  PublishVersionCommand,
  PutFunctionConcurrencyCommand,
  ResourceNotFoundException,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateFunctionCodeCommand,
  UpdateFunctionConfigurationCommand,
  waitForFunctionActiveV2,
  waitUntilFunctionActiveV2,
  waitUntilFunctionUpdatedV2,
} from "@aws-sdk/client-lambda";
import { join } from "node:path";
import {
  createDeployer,
  createFunctionRequest,
  sweepMarks,
  SWEPT_TAG,
  updateConfigurationRequest,
  type FunctionSetup,
  type LambdaApi,
} from "./deployer.ts";

// The deployer's Lambda entry: its settings from the environment CDK set (never from a request), the SDK as its
// Lambda API. Retries are the SDK's for the control plane only: a deploy is answered by the backend's compare-and-set.

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const client = new LambdaClient({ maxAttempts: 3 });
const HOSTED_PREFIX = "purr-fn-";
const WAIT = { client, maxWaitTime: 240, minDelay: 2, maxDelay: 5 };

/** Whether the function (or the version a qualifier names) is Active within `maxSeconds`. A failed state still throws. */
async function activeWithin(input: { FunctionName: string; Qualifier?: string }, maxSeconds: number): Promise<boolean> {
  // The waiter that answers a timeout instead of throwing it.
  const result = await waitForFunctionActiveV2({ ...WAIT, maxWaitTime: maxSeconds }, input);
  if (result.state === "SUCCESS") return true;
  if (result.state === "TIMEOUT") return false;
  throw new Error(`the function did not become active: ${result.state}`);
}

const api: LambdaApi = {
  async invokeBuilder(functionName, payload) {
    const answer = await client.send(
      new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", LogType: "None", Payload: Buffer.from(payload) })
    );
    return { functionError: Boolean(answer.FunctionError), payload: Buffer.from(answer.Payload ?? []).toString("utf8") };
  },
  async getFunction(functionName) {
    try {
      const answer = await client.send(new GetFunctionCommand({ FunctionName: functionName }));
      return { exists: true, state: answer.Configuration?.State };
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return { exists: false };
      throw err;
    }
  },
  async waitUntilActive(functionName, maxSeconds) {
    return activeWithin({ FunctionName: functionName }, maxSeconds);
  },
  async waitUntilVersionActive(functionName, version, maxSeconds) {
    return activeWithin({ FunctionName: functionName, Qualifier: version }, maxSeconds);
  },
  async createFunction(input) {
    await client.send(
      new CreateFunctionCommand({
        ...createFunctionRequest(input),
        Code: { ZipFile: input.zip },
        Publish: false,
        Tags: { "purr:hosted": "1" },
      })
    );
  },
  async updateConfiguration(input) {
    await client.send(new UpdateFunctionConfigurationCommand(updateConfigurationRequest(input)));
  },
  async updateCode(functionName, zip) {
    const answer = await client.send(new UpdateFunctionCodeCommand({ FunctionName: functionName, ZipFile: zip, Publish: false }));
    if (!answer.CodeSha256 || !answer.RevisionId) throw new Error("the code update gave no hash");
    return { codeSha256: answer.CodeSha256, revisionId: answer.RevisionId };
  },
  async waitUntilReady(functionName) {
    // Active after creation (the network interface), then no update in progress.
    await waitUntilFunctionActiveV2(WAIT, { FunctionName: functionName });
    await waitUntilFunctionUpdatedV2(WAIT, { FunctionName: functionName });
    const answer = await client.send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
    if (answer.LastUpdateStatus !== "Successful") throw new Error("the function's update did not finish");
    if (!answer.CodeSha256 || !answer.RevisionId) throw new Error("the function gave no hash");
    return { codeSha256: answer.CodeSha256, revisionId: answer.RevisionId };
  },
  async publishVersion(functionName, codeSha256, revisionId) {
    const answer = await client.send(new PublishVersionCommand({ FunctionName: functionName, CodeSha256: codeSha256, RevisionId: revisionId }));
    return { version: answer.Version ?? "" };
  },
  async deleteVersion(functionName, version) {
    try {
      await client.send(new DeleteFunctionCommand({ FunctionName: functionName, Qualifier: version }));
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
    }
  },
  async listHosted() {
    const found: { functionName: string; lastModified: string }[] = [];
    let marker: string | undefined;
    do {
      const page = await client.send(new ListFunctionsCommand({ Marker: marker, MaxItems: 50 }));
      for (const f of page.Functions ?? []) {
        if (f.FunctionName?.startsWith(HOSTED_PREFIX) && f.LastModified) found.push({ functionName: f.FunctionName, lastModified: f.LastModified });
      }
      marker = page.NextMarker;
    } while (marker);
    return found;
  },
  async marks(functionName) {
    // GetFunction for the ARN and the reserved concurrency (its `Concurrency`, absent when none is reserved); ListTags for
    // the tags, never GetFunction's Tags: GetFunction leaves them out without lambda:ListTags, which read as "no mark".
    // An answer without tags throws in `sweepMarks`, and the sweep skips the function.
    const fn = await client.send(new GetFunctionCommand({ FunctionName: functionName }));
    const arn = fn.Configuration?.FunctionArn;
    if (!arn) throw new Error("the function gave no ARN");
    const answer = await client.send(new ListTagsCommand({ Resource: arn }));
    return { ...sweepMarks(answer.Tags), capped: fn.Concurrency?.ReservedConcurrentExecutions === 0 };
  },
  // The deployer orders these (`capAndMark` in deployer.ts): the mark before the cap, the cap lifted before the mark.
  async mark(functionName, at) {
    await client.send(new TagResourceCommand({ Resource: await arnOf(functionName), Tags: { [SWEPT_TAG]: at } }));
  },
  async cap(functionName) {
    await client.send(new PutFunctionConcurrencyCommand({ FunctionName: functionName, ReservedConcurrentExecutions: 0 }));
  },
  async uncap(functionName) {
    await client.send(new DeleteFunctionConcurrencyCommand({ FunctionName: functionName }));
  },
  async unmark(functionName) {
    await client.send(new UntagResourceCommand({ Resource: await arnOf(functionName), TagKeys: [SWEPT_TAG] }));
  },
  async listVersions(functionName) {
    const versions: string[] = [];
    let marker: string | undefined;
    do {
      const page = await client.send(new ListVersionsByFunctionCommand({ FunctionName: functionName, Marker: marker, MaxItems: 50 }));
      for (const v of page.Versions ?? []) if (v.Version) versions.push(v.Version);
      marker = page.NextMarker;
    } while (marker);
    return versions;
  },
  async deleteFunction(functionName) {
    try {
      await client.send(new DeleteFunctionCommand({ FunctionName: functionName }));
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) throw err;
    }
  },
};

/** Tagging takes the function's ARN, not its name. */
async function arnOf(functionName: string): Promise<string> {
  const answer = await client.send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
  if (!answer.FunctionArn) throw new Error("the function gave no ARN");
  return answer.FunctionArn;
}

const deployer = createDeployer(
  {
    executionRoleArn: required("PURR_EXECUTION_ROLE_ARN"),
    subnetIds: required("PURR_SUBNET_IDS").split(","),
    securityGroupId: required("PURR_SECURITY_GROUP_ID"),
    proxy: required("PURR_PROXY"),
    builderFunction: required("PURR_BUILDER_FUNCTION"),
    baseline: Number(required("PURR_BASELINE")),
    hostedRuntimeDir: join(process.env.LAMBDA_TASK_ROOT ?? ".", "hosted"),
  },
  api
);

export async function handler(event: unknown) {
  const op = event && typeof event === "object" ? String((event as Record<string, unknown>).op ?? "") : "";
  const started = Date.now();
  try {
    const answer = await deployer.handle(event);
    // Operation and outcome only: never the source, the key or what the builder said.
    console.log(JSON.stringify({ op, ok: answer.ok, ms: Date.now() - started }));
    return answer;
  } catch (err) {
    console.log(JSON.stringify({ op, ok: false, failed: err instanceof Error ? err.name : "error", ms: Date.now() - started }));
    throw new Error("the deploy failed");
  }
}
