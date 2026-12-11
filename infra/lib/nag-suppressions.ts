import { Validations, type Stack } from "aws-cdk-lib";

// cdk-nag findings reviewed and accepted, each with its reason. A new finding stops the synth until it is
// fixed or reviewed here.

const PREFIX = "AwsSolutions::AwsSolutions-";

export function suppressReviewed(stack: Stack): void {
  const accept = (path: string, rule: string, reason: string) => {
    const node = stack.node.tryFindChild(path.split("/")[0]);
    const target = path.split("/").slice(1).reduce((n, id) => n?.node.tryFindChild(id), node);
    if (!target) throw new Error(`nag-suppressions: no construct at ${path}: update this list`);
    Validations.of(target).acknowledge({ id: `${PREFIX}${rule}`, reason });
  };
  const account = stack.account;
  const region = stack.region;
  const hosted = `arn:aws:lambda:${region}:${account}:function:purr-fn-*`;

  accept("HostedExecutionRole", "IAM5[Resource::*]",
    "The six EC2 network-interface actions Lambda needs to attach a function to a VPC take no resource ARN (AWS docs, configuration-vpc). Everything else is denied to the code by the lambda:SourceFunctionArn deny in the same policy.");
  accept("DeployerRole", "IAM5[Resource::*]",
    "Resource * appears in the deployer's own VPC-attachment actions (no resource ARN exists for them) and in Deny statements, which only narrow.");
  accept("DeployerRole", `IAM5[Resource::${hosted}]`,
    "The deployer manages hosted functions, one per project scope, named purr-fn-<hash>: the prefix is the narrowest ARN.");
  accept("DeployerRole", `IAM5[Resource::${hosted}:*]`, "The same functions' published versions.");
  accept("BackendInvokerPolicy", `IAM5[Resource::${hosted}:*]`,
    "The backend invokes any hosted function by version number; nothing but InvokeFunction is allowed.");
  accept("ProxyTask/ExecutionRole/DefaultPolicy", "IAM5[Resource::*]",
    "ECS's execution role: ecr:GetAuthorizationToken takes no resource ARN. This is the agent's role, not the proxy's (the task role may only GetItem and UpdateItem on its ledger table).");
  accept("EgressLedger", "DDB3",
    "The egress proxy's monthly byte counts per project: point-in-time recovery would restore numbers that only matter this month; a lost table lets projects count their month again, which the per-call caps and the NAT alarm still bound.");
  accept("ProxyEndpointAddress/CustomResourcePolicy", "IAM5[Resource::*]",
    "ec2:DescribeNetworkInterfaces takes no resource ARN; read-only, used once per deploy to learn the endpoint's address.");
  accept("AWS679f53fac002430cb0da5b7982bd2287/ServiceRole", "IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
    "CDK's own provider for AwsCustomResource: logs only.");
  accept("AWS679f53fac002430cb0da5b7982bd2287", "L1", "CDK's own provider for AwsCustomResource picks its runtime.");
  accept("ProxyTask", "ECS2",
    "The proxy's environment holds public values only: the egress public key, a port, our own address ranges. No secret.");
  accept("ProxyCluster", "ECS4", "Container Insights costs per metric; the proxy is watched by the NLB's health alarms.");
  accept("ProxyNlb", "ELB2", "Network Load Balancer access logs exist only for TLS listeners; this one is TCP (the tunnels are end to end).");
  accept("HostingAbuseWatchRole", "IAM5[Resource::*]",
    "cloudwatch:GetMetricData, cloudwatch:ListMetrics and ce:GetCostAndUsage take no resource ARN (AWS service authorization reference). Read-only, assumed only from the watch repository's named branches.");
  accept("TrailBucket", "S1", "The CloudTrail bucket: CloudTrail is the record of access; logging its bucket would need a second bucket for no gain here.");
}
