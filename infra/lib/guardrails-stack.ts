import { CliCredentialsStackSynthesizer, Stack, type StackProps } from "aws-cdk-lib";
import * as organizations from "aws-cdk-lib/aws-organizations";
import type { Construct } from "constructs";
import { ENI_ACTIONS, EXECUTION_ROLE_NAME, INVOKER_USER_NAME } from "./hosting-stack.ts";

// The hosting account's service control policy (a second lock on the hosted functions' role, beside its own denies).
// An organization policy lives in the management account, so this stack is deployed there, by an
// administrator (infra/README.md, "Guardrails"); it holds only the policy and needs no bootstrap (no assets). It denies,
// and attaches to the hosting account alone: FullAWSAccess stays the allow, and the management account is never bound
// by SCPs anyway.

/**
 * Services that answer from one global endpoint (or that the console calls there), exempt from the region rule. From
 * AWS's own example (aws-samples/service-control-policy-examples, Region-controls, read 2026-12-04).
 */
const GLOBAL_SERVICES = [
  "a4b:*", "acm:*", "aws-marketplace-management:*", "aws-marketplace:*", "aws-portal:*", "budgets:*", "ce:*", "chime:*",
  "cloudfront:*", "config:*", "cur:*", "directconnect:*", "ec2:DescribeRegions", "ec2:DescribeTransitGateways",
  "ec2:DescribeVpnGateways", "fms:*", "globalaccelerator:*", "health:*", "iam:*", "importexport:*", "kms:*",
  "mobileanalytics:*", "networkmanager:*", "organizations:*", "pricing:*", "route53:*", "route53domains:*",
  "route53-recovery-cluster:*", "route53-recovery-control-config:*", "route53-recovery-readiness:*",
  "s3:GetAccountPublic*", "s3:ListAllMyBuckets", "s3:ListMultiRegionAccessPoints", "s3:PutAccountPublic*", "shield:*",
  "sts:*", "support:*", "trustedadvisor:*", "waf-regional:*", "waf:*", "wafv2:*", "wellarchitected:*",
];

export interface GuardrailsStackProps extends StackProps {
  /** The account the policy binds: the hosting account. */
  hostingAccount: string;
  /** The one region it may use. */
  region: string;
}

export class GuardrailsStack extends Stack {
  constructor(scope: Construct, id: string, props: GuardrailsStackProps) {
    super(scope, id, { ...props, synthesizer: new CliCredentialsStackSynthesizer() });
    const account = props.hostingAccount;
    new organizations.CfnPolicy(this, "HostingAccountGuardrails", {
      name: "purr-hosting-guardrails",
      description: "PurrNet hosting account: one region, no function URLs, no IAM users but the invoker, hosted code's role VPC-only",
      type: "SERVICE_CONTROL_POLICY",
      targetIds: [account],
      content: {
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "OnlyTheHostingRegion",
            Effect: "Deny",
            NotAction: GLOBAL_SERVICES,
            Resource: "*",
            Condition: { StringNotEquals: { "aws:RequestedRegion": [props.region] } },
          },
          {
            // A function URL would put a hosted function on the internet without the backend in front of it.
            Sid: "NoFunctionUrls",
            Effect: "Deny",
            Action: ["lambda:CreateFunctionUrlConfig", "lambda:UpdateFunctionUrlConfig"],
            Resource: "*",
          },
          {
            // People come in through Identity Center roles; the backend's key is the one long-lived credential.
            Sid: "OnlyTheInvokerUser",
            Effect: "Deny",
            Action: ["iam:CreateUser", "iam:CreateAccessKey"],
            NotResource: `arn:aws:iam::${account}:user/${INVOKER_USER_NAME}`,
          },
          {
            Sid: "NoConsolePasswords",
            Effect: "Deny",
            Action: ["iam:CreateLoginProfile", "iam:UpdateLoginProfile"],
            Resource: "*",
          },
          {
            // Whatever a policy in the account says, hosted code's role does what Lambda needs for the VPC and nothing
            // else (its own deny by lambda:SourceFunctionArn takes even those from the code).
            Sid: "HostedCodeRoleNothingElse",
            Effect: "Deny",
            NotAction: ENI_ACTIONS,
            Resource: "*",
            Condition: { ArnLike: { "aws:PrincipalArn": `arn:aws:iam::${account}:role/${EXECUTION_ROLE_NAME}` } },
          },
        ],
      },
    });
  }
}
