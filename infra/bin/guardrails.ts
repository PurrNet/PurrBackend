import { App } from "aws-cdk-lib";
import { GuardrailsStack } from "../lib/guardrails-stack.ts";

// The hosting account's service control policy, deployed in the organization's MANAGEMENT account (an organization
// policy lives there) with an administrator's profile: npm run diff:guardrails / deploy:guardrails (infra/README.md).
// Both account ids are cdk context (`managementAccount`, `hostingAccount`), e.g. in the local, untracked
// cdk.context.json.
const REGION = "us-east-1";

const app = new App();
const account = (name: string): string => {
  const value = String(app.node.tryGetContext(name) ?? "");
  if (!/^[0-9]{12}$/.test(value)) throw new Error(`cdk context "${name}" must be a 12-digit AWS account id (infra/README.md)`);
  return value;
};
const MANAGEMENT_ACCOUNT = account("managementAccount");
const HOSTING_ACCOUNT = account("hostingAccount");

new GuardrailsStack(app, "PurrHostingGuardrails", {
  env: { account: MANAGEMENT_ACCOUNT, region: REGION },
  terminationProtection: true,
  description: `Service control policy for the PurrNet hosting account (${HOSTING_ACCOUNT})`,
  hostingAccount: HOSTING_ACCOUNT,
  region: REGION,
});
