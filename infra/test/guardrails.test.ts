import assert from "node:assert/strict";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { GuardrailsStack } from "../lib/guardrails-stack.ts";

// The hosting account's service control policy (a second lock on the hosted functions' role), set from the
// organization's management account. Each test is named for what it prevents.

const HOSTING = "111122223333";
const app = new App();
const stack = new GuardrailsStack(app, "Test", { env: { account: "999988887777", region: "us-east-1" }, hostingAccount: HOSTING, region: "us-east-1" });
const resources = (Template.fromStack(stack).toJSON().Resources ?? {}) as Record<string, { Type: string; Properties: Record<string, any> }>;
const policies = Object.values(resources).filter((r) => r.Type === "AWS::Organizations::Policy");
const policy = policies[0]?.Properties;
const statements = (policy?.Content?.Statement ?? []) as any[];
const sid = (id: string) => {
  const found = statements.find((s) => s.Sid === id);
  assert.ok(found, id);
  return found;
};

test("one service control policy, attached to the hosting account alone (never the root or the management account)", () => {
  assert.equal(policies.length, 1);
  assert.equal(policy.Type, "SERVICE_CONTROL_POLICY");
  assert.deepEqual(policy.TargetIds, [HOSTING]);
  assert.ok(statements.every((s) => s.Effect === "Deny"), "deny statements only: FullAWSAccess stays the allow");
});

test("nothing runs outside the hosting region, but global services still answer", () => {
  const s = sid("OnlyTheHostingRegion");
  assert.deepEqual(s.Condition, { StringNotEquals: { "aws:RequestedRegion": ["us-east-1"] } });
  for (const global of ["iam:*", "sts:*", "organizations:*", "support:*", "budgets:*", "cloudfront:*", "route53:*"]) {
    assert.ok(s.NotAction.includes(global), global);
  }
  assert.ok(!s.NotAction.includes("lambda:*") && !s.NotAction.includes("ec2:*"), "regional compute is never exempt");
});

test("no function URLs: a hosted function is never on the internet by itself", () => {
  const s = sid("NoFunctionUrls");
  assert.deepEqual([...s.Action].sort(), ["lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"]);
  assert.equal(s.Resource, "*");
});

test("no IAM user or access key but the backend's invoker, and no console password for anyone", () => {
  const s = sid("OnlyTheInvokerUser");
  assert.deepEqual([...s.Action].sort(), ["iam:CreateAccessKey", "iam:CreateUser"]);
  assert.equal(s.NotResource, `arn:aws:iam::${HOSTING}:user/purr-backend-invoker`);
  const passwords = sid("NoConsolePasswords");
  assert.deepEqual([...passwords.Action].sort(), ["iam:CreateLoginProfile", "iam:UpdateLoginProfile"]);
  assert.equal(passwords.Resource, "*");
});

test("hosted code's role does the six network-interface actions and nothing else, whatever a policy in the account says", () => {
  const s = sid("HostedCodeRoleNothingElse");
  assert.deepEqual([...s.NotAction].sort(), [
    "ec2:AssignPrivateIpAddresses",
    "ec2:CreateNetworkInterface",
    "ec2:DeleteNetworkInterface",
    "ec2:DescribeNetworkInterfaces",
    "ec2:DescribeSubnets",
    "ec2:UnassignPrivateIpAddresses",
  ]);
  assert.deepEqual(s.Condition, { ArnLike: { "aws:PrincipalArn": `arn:aws:iam::${HOSTING}:role/purr-hosted-exec` } });
});

test("the stack needs no bootstrap in the management account: no assets, no bootstrap version check", () => {
  const json = Template.fromStack(stack).toJSON();
  assert.equal(json.Parameters?.BootstrapVersion, undefined);
  assert.equal(json.Rules?.CheckBootstrapVersion, undefined);
});
