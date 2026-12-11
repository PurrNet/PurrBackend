import { existsSync } from "node:fs";
import { join } from "node:path";
import { App, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { HostingStack } from "../lib/hosting-stack.ts";
import { suppressReviewed } from "../lib/nag-suppressions.ts";

const REGION = "us-east-1";

const app = new App();
const context = (name: string, fallback?: string): string => {
  const value = app.node.tryGetContext(name) ?? fallback;
  if (value === undefined || value === "") throw new Error(`cdk context "${name}" is required (infra/README.md)`);
  return String(value);
};

// The hosting account only (an account that holds nothing else): never the organization's management account.
const HOSTING_ACCOUNT = context("hostingAccount");
if (!/^[0-9]{12}$/.test(HOSTING_ACCOUNT)) throw new Error("hostingAccount must be a 12-digit AWS account id");

const egressPublicKey = context("egressPublicKey");
if (!/^[0-9a-f]{64}$/.test(egressPublicKey)) throw new Error("egressPublicKey must be the 32-byte public key in hex (npm run egress-key)");

const services = join(__dirname, "..", "..", "..", "PurrServices", "dotnet");
const deployerDir = join(__dirname, "..", "build", "deployer");
// Stand-in builds (a file named .stub) let the template be checked before the .NET parts exist; never deployed.
const builderDirValue = context("builderDir", join(services, "PurrNet.Functions.BuilderHost", "bin", "Release", "net10.0", "linux-arm64", "publish"));
if ((existsSync(join(builderDirValue, ".stub")) || existsSync(join(deployerDir, "hosted", ".stub"))) && context("checkOnly", "false") !== "true") {
  throw new Error("Stand-in builds are for checking only (-c checkOnly=true): build the builder and the runtime host first");
}
const stack = new HostingStack(app, "PurrHosting", {
  env: { account: HOSTING_ACCOUNT, region: REGION },
  terminationProtection: true,
  description: "PurrNet-hosted functions: builder, deployer, egress proxy, network and guardrails",
  availabilityZones: ["us-east-1a", "us-east-1b"],
  egressPublicKey,
  baseline: Number(context("baseline", "1")),
  builderDir: builderDirValue,
  deployerDir,
  alertEmail: context("alertEmail"),
  budgetUsd: Number(context("budgetUsd", "150")),
  reserveSystemConcurrency: context("reserveSystemConcurrency", "false") === "true",
  // Set to what Service Quotas shows for the account.
  lambdaConcurrencyLimit: Number(context("lambdaConcurrencyLimit", "1000")),
  watchRepository: context("watchRepository"),
  watchBranches: context("watchBranches", "dev").split(",").map((b) => b.trim()).filter(Boolean),
});

suppressReviewed(stack);
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
