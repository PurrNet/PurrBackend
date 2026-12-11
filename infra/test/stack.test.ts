import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { HostingStack } from "../lib/hosting-stack.ts";

// The hosting account's security rules, read from the synthesized template.
// Each test is named for what it prevents.

function stand(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `purr-${name}-`));
  writeFileSync(join(dir, "stand-in.dll"), "x");
  return dir;
}

const app = new App({ context: { "availability-zones:account=111122223333:region=us-east-1": ["us-east-1a", "us-east-1b"] } });
const stack = new HostingStack(app, "Test", {
  env: { account: "111122223333", region: "us-east-1" },
  availabilityZones: ["us-east-1a", "us-east-1b"],
  egressPublicKey: "ab".repeat(32),
  baseline: 1,
  builderDir: stand("builder"),
  deployerDir: stand("deployer"),
  alertEmail: "alerts@example.com",
  budgetUsd: 150,
  reserveSystemConcurrency: false,
  lambdaConcurrencyLimit: 1000,
  watchRepository: "example-org/example-website",
  watchBranches: ["dev", "release"],
});
const template = Template.fromStack(stack);
const resources = template.toJSON().Resources as Record<string, { Type: string; Properties: Record<string, any> }>;
const ofType = (type: string) => Object.entries(resources).filter(([, r]) => r.Type === type);
const logicalId = (prefix: string, type: string) => {
  const found = ofType(type).find(([id]) => id.startsWith(prefix));
  assert.ok(found, `${prefix} (${type})`);
  return found[0];
};

test("hosted code's credentials are worthless: the role allows only the VPC actions and denies everything to code", () => {
  const role = resources[logicalId("HostedExecutionRole", "AWS::IAM::Role")];
  const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const allows = statements.filter((s: any) => s.Effect === "Allow").flatMap((s: any) => [s.Action].flat());
  assert.deepEqual(allows.sort(), [
    "ec2:AssignPrivateIpAddresses",
    "ec2:CreateNetworkInterface",
    "ec2:DeleteNetworkInterface",
    "ec2:DescribeNetworkInterfaces",
    "ec2:DescribeSubnets",
    "ec2:UnassignPrivateIpAddresses",
  ]);
  assert.ok(statements.some((s: any) => s.Effect === "Deny" && s.Action === "*" && s.Condition?.Null?.["lambda:SourceFunctionArn"] === "false"));
  assert.equal(role.Properties.ManagedPolicyArns, undefined, "no managed policy (none may add logging)");
  assert.equal(ofType("AWS::IAM::Policy").filter(([, p]) => JSON.stringify(p.Properties.Roles ?? []).includes(logicalId("HostedExecutionRole", "AWS::IAM::Role"))).length, 0);
});

test("hosted functions reach the proxy endpoint and nothing else; the builder reaches nothing", () => {
  const functionsSg = logicalId("HostedFunctionsSg", "AWS::EC2::SecurityGroup");
  const builderSg = logicalId("BuilderSg", "AWS::EC2::SecurityGroup");
  const endpointSg = logicalId("ProxyEndpointSg", "AWS::EC2::SecurityGroup");
  const egressOf = (sg: string) => ofType("AWS::EC2::SecurityGroupEgress").filter(([, r]) => r.Properties.GroupId["Fn::GetAtt"][0] === sg);
  const fnEgress = egressOf(functionsSg);
  assert.equal(fnEgress.length, 1);
  assert.equal(fnEgress[0][1].Properties.DestinationSecurityGroupId["Fn::GetAtt"][0], endpointSg);
  assert.equal(fnEgress[0][1].Properties.FromPort, 47614);
  assert.equal(fnEgress[0][1].Properties.ToPort, 47614);
  assert.deepEqual(resources[functionsSg].Properties.SecurityGroupEgress ?? [], []);
  assert.equal(egressOf(builderSg).length, 0);
  assert.deepEqual(resources[builderSg].Properties.SecurityGroupEgress.map((r: any) => r.CidrIp), ["255.255.255.255/32"]);
});

test("the functions' network has no way to the internet and no DNS", () => {
  const vpc = logicalId("FunctionsVpc", "AWS::EC2::VPC");
  const inVpc = (type: string) => ofType(type).filter(([, r]) => JSON.stringify(r.Properties).includes(`"${vpc}"`));
  assert.equal(inVpc("AWS::EC2::InternetGateway").length + inVpc("AWS::EC2::VPCGatewayAttachment").length, 0);
  assert.equal(inVpc("AWS::EC2::NatGateway").length, 0);
  assert.equal(inVpc("AWS::EC2::VPCPeeringConnection").length, 0);
  const endpoints = inVpc("AWS::EC2::VPCEndpoint");
  assert.equal(endpoints.length, 1, "the proxy's endpoint only");
  const proxyService = logicalId("ProxyEndpointService", "AWS::EC2::VPCEndpointService");
  assert.ok(JSON.stringify(endpoints[0][1].Properties.ServiceName).includes(`"${proxyService}"`), "our proxy's service, never an AWS service");
  template.hasResourceProperties("AWS::Route53Resolver::FirewallDomainList", { Domains: ["*"] });
  template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroup", { FirewallRules: [Match.objectLike({ Action: "BLOCK" })] });
  template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroupAssociation", { VpcId: { Ref: vpc } });
});

test("the DNS block can be removed by CloudFormation, so a failed deploy rolls back (only admins reach Route 53 Resolver)", () => {
  // Mutation protection refuses DisassociateFirewallRuleGroup, CloudFormation's own delete included: a rollback fails.
  template.hasResourceProperties("AWS::Route53Resolver::FirewallRuleGroupAssociation", { MutationProtection: "DISABLED" });
});

test("the builder runs with the powerless role and no tenancy setting (not offered to this account; it exits after each build instead)", () => {
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "purr-sys-builder",
    TenancyConfig: Match.absent(),
    Role: { "Fn::GetAtt": [logicalId("HostedExecutionRole", "AWS::IAM::Role"), "Arn"] },
  });
});

test("the backend's user may invoke hosted versions and the deployer, nothing else, and has no key from CDK", () => {
  const policy = ofType("AWS::IAM::Policy").find(([id]) => id.startsWith("BackendInvokerPolicy"))![1];
  const statements = policy.Properties.PolicyDocument.Statement;
  assert.deepEqual([...new Set(statements.flatMap((s: any) => [s.Action].flat()))], ["lambda:InvokeFunction"]);
  assert.ok(statements.every((s: any) => s.Effect === "Allow"));
  assert.equal(ofType("AWS::IAM::AccessKey").length, 0);
});

test("the deployer cannot open a function to the world, use another network, attach layers or write IAM", () => {
  const role = resources[logicalId("DeployerRole", "AWS::IAM::Role")];
  const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const denied = new Set(statements.filter((s: any) => s.Effect === "Deny").map((s: any) => s.Sid));
  for (const sid of ["OnlyOurNetwork", "AlwaysInOurNetwork", "OnlyOurSubnets", "OnlyOurSecurityGroup", "NoLayers", "NoWayIn", "NoIamWrites"]) {
    assert.ok(denied.has(sid), sid);
  }
  const noWayIn = statements.find((s: any) => s.Sid === "NoWayIn");
  for (const action of ["lambda:CreateFunctionUrlConfig", "lambda:AddPermission", "lambda:CreateEventSourceMapping"]) assert.ok(noWayIn.Action.includes(action), action);
  const pass = statements.find((s: any) => s.Sid === "PassTheOneRole");
  assert.deepEqual(pass.Resource, { "Fn::GetAtt": [logicalId("HostedExecutionRole", "AWS::IAM::Role"), "Arn"] });
  // No allow reaches IAM but PassRole, and no deny covers what the deployer must do.
  const allowed = statements.filter((s: any) => s.Effect === "Allow").flatMap((s: any) => [s.Action].flat());
  assert.deepEqual(allowed.filter((a: string) => a.startsWith("iam:")), ["iam:PassRole"]);
  const iamDeny = statements.find((s: any) => s.Sid === "NoIamWrites");
  assert.ok(iamDeny.Action.every((a: string) => a.startsWith("iam:")) && !iamDeny.Action.includes("iam:PassRole"), "the IAM deny names IAM actions only");
});

test("the proxy's address is read from the endpoint's interfaces as a list of ids, not one joined string", () => {
  const [, read] = ofType("Custom::AWS").find(([id]) => id.startsWith("ProxyEndpointAddress"))!;
  const call = JSON.stringify(read.Properties.Create);
  // The list goes in as JSON of the attribute itself (CDK's stringify helper), never wrapped in a second list.
  assert.match(call, /NetworkInterfaceIds\\":",\{"Fn::GetAtt":\["CdkJsonStringify/, call.slice(0, 300));
  assert.doesNotMatch(call, /NetworkInterfaceIds\\":\[/, "a list inside a list joins the ids");
});

test("the deployer may read the network it puts functions in: Lambda checks it as the caller on CreateFunction", () => {
  const role = resources[logicalId("DeployerRole", "AWS::IAM::Role")];
  const allowed = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement)
    .filter((s: any) => s.Effect === "Allow").flatMap((s: any) => [s.Action].flat());
  for (const action of ["ec2:DescribeSecurityGroups", "ec2:DescribeSubnets", "ec2:DescribeVpcs"]) assert.ok(allowed.includes(action), action);
});

test("the deployer may list the account's functions (the sweep) and change only hosted ones' caps and tags", () => {
  const role = resources[logicalId("DeployerRole", "AWS::IAM::Role")];
  const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const list = statements.find((s: any) => s.Sid === "ListForTheSweep");
  // ListFunctions takes no resource: it reads names and dates, never code or settings.
  assert.deepEqual([list.Action].flat(), ["lambda:ListFunctions"]);
  assert.equal(list.Resource, "*");
  const hosted = statements.find((s: any) => s.Sid === "HostedFunctions");
  for (const action of ["lambda:PutFunctionConcurrency", "lambda:DeleteFunctionConcurrency", "lambda:TagResource", "lambda:UntagResource", "lambda:DeleteFunction"]) {
    assert.ok(hosted.Action.includes(action), action);
  }
  assert.ok(JSON.stringify(hosted.Resource).includes("function:purr-fn-*"), "hosted functions only");
});

// Without lambda:ListTags, GetFunction answers no tags, and the sweep would read every function as unmarked. Pruning lists a function's versions. Both on hosted functions only, like the other grants.
test("the deployer may read hosted functions' tags (the sweep's mark) and list their versions (pruning), hosted ones only", () => {
  const role = resources[logicalId("DeployerRole", "AWS::IAM::Role")];
  const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const granting = (action: string) => statements.filter((s: any) => s.Effect === "Allow" && [s.Action].flat().includes(action));
  for (const action of ["lambda:ListTags", "lambda:ListVersionsByFunction"]) {
    const found = granting(action);
    assert.equal(found.length, 1, action);
    assert.equal(found[0].Sid, "HostedFunctions", action);
  }
});

// A proxy task holding the whole of every project's budget would let a project through two tasks at twice its limits.
// Each task holds 1/N of it, and N must be the service's task count.
test("every egress proxy task is told how many tasks share each project's budget: exactly the service's task count", () => {
  const [, service] = Object.entries(resources).find(([id, r]: [string, any]) => id.startsWith("ProxyService") && r.Type === "AWS::ECS::Service")! as [string, any];
  const [, task] = Object.entries(resources).find(([id, r]: [string, any]) => id.startsWith("ProxyTask") && r.Type === "AWS::ECS::TaskDefinition")! as [string, any];
  const env = task.Properties.ContainerDefinitions[0].Environment as { Name: string; Value: string }[];
  assert.equal(env.find((e) => e.Name === "PURR_PROXY_TASKS")?.Value, String(service.Properties.DesiredCount));
});

// A month counted in each task's memory would start again at a restart. The month is counted in one table every task shares, reached by the proxy's task role and nothing else.
const ledgerId = () => logicalId("EgressLedger", "AWS::DynamoDB::Table");
const proxyTaskRoleId = () => {
  const [, task] = ofType("AWS::ECS::TaskDefinition").find(([id]) => id.startsWith("ProxyTask"))!;
  return task.Properties.TaskRoleArn["Fn::GetAtt"][0] as string;
};

test("the egress ledger is one on-demand table keyed by project and month, its old months expired by TTL, kept when the stack goes", () => {
  const table = template.toJSON().Resources[ledgerId()];
  assert.equal(table.DeletionPolicy, "Retain");
  assert.equal(table.UpdateReplacePolicy, "Retain");
  assert.equal(table.Properties.BillingMode, "PAY_PER_REQUEST");
  assert.equal(table.Properties.TableName, "purr-egress-ledger");
  assert.deepEqual(table.Properties.KeySchema, [
    { AttributeName: "project", KeyType: "HASH" },
    { AttributeName: "month", KeyType: "RANGE" },
  ]);
  assert.deepEqual(table.Properties.TimeToLiveSpecification, { AttributeName: "expiresAt", Enabled: true });
  assert.equal(table.Properties.GlobalSecondaryIndexes, undefined);
  assert.equal(ofType("AWS::DynamoDB::Table").length, 1);
});

test("the proxy's task role may GetItem and UpdateItem on its ledger table, and nothing else anywhere", () => {
  const role = proxyTaskRoleId();
  assert.equal(resources[role].Properties.ManagedPolicyArns, undefined);
  assert.equal(resources[role].Properties.Policies, undefined);
  const policies = ofType("AWS::IAM::Policy").filter(([, p]) => JSON.stringify(p.Properties.Roles ?? []).includes(`"${role}"`));
  const statements = policies.flatMap(([, p]) => p.Properties.PolicyDocument.Statement);
  assert.deepEqual(statements, [
    { Effect: "Allow", Action: ["dynamodb:GetItem", "dynamodb:UpdateItem"], Resource: { "Fn::GetAtt": [ledgerId(), "Arn"] } },
  ]);
});

test("every proxy task is told the ledger's table and region", () => {
  const [, task] = ofType("AWS::ECS::TaskDefinition").find(([id]) => id.startsWith("ProxyTask"))!;
  const env = task.Properties.ContainerDefinitions[0].Environment as { Name: string; Value: unknown }[];
  assert.deepEqual(env.find((e) => e.Name === "PURR_PROXY_LEDGER_TABLE")?.Value, { Ref: ledgerId() });
  assert.equal(env.find((e) => e.Name === "PURR_PROXY_LEDGER_REGION")?.Value, "us-east-1");
});

test("the proxy reaches its ledger through a DynamoDB gateway endpoint on its own subnets, which lets through only the ledger", () => {
  const endpoints = ofType("AWS::EC2::VPCEndpoint").filter(([, r]) => r.Properties.VpcEndpointType === "Gateway");
  assert.equal(endpoints.length, 1);
  const [, endpoint] = endpoints[0];
  assert.match(JSON.stringify(endpoint.Properties.ServiceName), /dynamodb/);
  assert.deepEqual(endpoint.Properties.VpcId, { Ref: logicalId("ProxyVpc", "AWS::EC2::VPC") });
  const proxyRouteTables = ofType("AWS::EC2::RouteTable")
    .filter(([id]) => /^ProxyVpcproxySubnet/.test(id))
    .map(([id]) => ({ Ref: id }));
  assert.equal(proxyRouteTables.length, 2);
  assert.deepEqual(endpoint.Properties.RouteTableIds, proxyRouteTables, "the proxy's subnets only");
  assert.deepEqual(endpoint.Properties.PolicyDocument.Statement, [
    {
      Effect: "Allow",
      Principal: { AWS: "*" },
      Action: ["dynamodb:GetItem", "dynamodb:UpdateItem"],
      Resource: { "Fn::GetAtt": [ledgerId(), "Arn"] },
    },
  ]);
});

test("any DNS query from hosted code raises an alarm: the one rule blocks every name, so each match is a blocked try", () => {
  const [, dns] = ofType("AWS::CloudWatch::Alarm").find(([, r]) => r.Properties.MetricName === "FirewallRuleGroupQueryVolume")!;
  assert.equal(dns.Properties.Namespace, "AWS/Route53Resolver");
  assert.equal(dns.Properties.Statistic, "Sum");
  assert.equal(dns.Properties.Threshold, 1);
  assert.deepEqual(dns.Properties.Dimensions, [{ Name: "FirewallRuleGroupId", Value: { "Fn::GetAtt": [logicalId("DnsBlockAll", "AWS::Route53Resolver::FirewallRuleGroup"), "Id"] } }]);
  assert.ok(dns.Properties.AlarmActions?.length === 1, "it tells someone");
});

test("the deployer may write its own log group's streams (one :* only)", () => {
  const role = resources[logicalId("DeployerRole", "AWS::IAM::Role")];
  const logs = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement).find((s: any) => s.Sid === "OwnLogs");
  // A log group's Arn attribute already ends in ":*" (its streams): anything appended to it matches nothing.
  assert.deepEqual(logs.Resource, { "Fn::GetAtt": [logicalId("DeployerLogs", "AWS::Logs::LogGroup"), "Arn"] });
});

test("the account concurrency alarm warns at 80% of the account's limit, never at a fixed number", () => {
  template.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: "purr-account-concurrency", Threshold: 800 });
});

// The budget alone is late (hours) and coarse (the whole account). These alarms
// see a hosted function's cost in the hour it happens.
const alarmNamed = (name: string) => {
  const found = ofType("AWS::CloudWatch::Alarm").find(([, r]) => r.Properties.AlarmName === name);
  assert.ok(found, name);
  const alarm = found[1].Properties;
  assert.equal(alarm.AlarmActions?.length, 1, `${name} tells someone`);
  assert.deepEqual(alarm.AlarmActions[0], { Ref: logicalId("Alerts", "AWS::SNS::Topic") }, `${name} goes to the alerts topic`);
  return alarm;
};

test("the egress NAT gateway's bytes out are summed per hour and alarm at 1 GB (egress is billed per byte)", () => {
  const alarm = alarmNamed("purr-nat-bytes-out");
  assert.equal(alarm.Namespace, "AWS/NATGateway");
  assert.equal(alarm.MetricName, "BytesOutToDestination");
  assert.equal(alarm.Statistic, "Sum");
  assert.equal(alarm.Period, 3600);
  assert.equal(alarm.Threshold, 1_000_000_000);
  const nat = logicalId("ProxyVpc", "AWS::EC2::NatGateway");
  assert.deepEqual(alarm.Dimensions, [{ Name: "NatGatewayId", Value: { Ref: nat } }]);
});

test("hosted functions' Duration is summed per hour, the builder's and the deployer's taken out, and alarms at one function-hour", () => {
  const alarm = alarmNamed("purr-hosted-duration");
  assert.equal(alarm.Threshold, 3_600_000);
  const metrics = alarm.Metrics as any[];
  const returned = metrics.filter((m) => m.ReturnData !== false);
  assert.equal(returned.length, 1);
  const stats = metrics.filter((m) => m.MetricStat);
  for (const m of stats) {
    assert.equal(m.MetricStat.Metric.Namespace, "AWS/Lambda");
    assert.equal(m.MetricStat.Metric.MetricName, "Duration");
    assert.equal(m.MetricStat.Stat, "Sum");
    assert.equal(m.MetricStat.Period, 3600);
  }
  // One account-wide series (no dimension) and one for each system function, subtracted.
  assert.equal(stats.filter((m) => !m.MetricStat.Metric.Dimensions).length, 1, "the account's Duration");
  const named = stats.flatMap((m) => m.MetricStat.Metric.Dimensions ?? []).map((d: any) => JSON.stringify(d.Value));
  assert.equal(named.length, 2);
  assert.ok(named.some((v) => v.includes(logicalId("Builder", "AWS::Lambda::Function"))), "the builder is taken out");
  assert.ok(named.some((v) => v.includes(logicalId("Deployer", "AWS::Lambda::Function"))), "the deployer is taken out");
  assert.match(returned[0].Expression, /-/);
});

test("the unreserved concurrency pool alarms at 80% of what the reservations leave, and throttles alarm at the first", () => {
  const pool = alarmNamed("purr-unreserved-concurrency");
  assert.equal(pool.Namespace, "AWS/Lambda");
  assert.equal(pool.MetricName, "UnreservedConcurrentExecutions");
  assert.equal(pool.Statistic, "Maximum");
  assert.equal(pool.Threshold, 800);
  assert.equal(alarmNamed("purr-account-throttles").Threshold, 1);

  const reserved = new App({ context: { "availability-zones:account=111122223333:region=us-east-1": ["us-east-1a", "us-east-1b"] } });
  const withReservations = new HostingStack(reserved, "Reserved", {
    env: { account: "111122223333", region: "us-east-1" },
    availabilityZones: ["us-east-1a", "us-east-1b"],
    egressPublicKey: "ab".repeat(32),
    baseline: 1,
    builderDir: stand("builder"),
    deployerDir: stand("deployer"),
    alertEmail: "alerts@example.com",
    budgetUsd: 150,
    reserveSystemConcurrency: true,
    lambdaConcurrencyLimit: 1000,
    watchRepository: "example-org/example-website",
    watchBranches: ["dev", "release"],
  });
  // The builder and the deployer reserve 5 each: hosted functions share the other 990.
  Template.fromStack(withReservations).hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: "purr-unreserved-concurrency", Threshold: 792 });
});

test("cost anomalies of any service are mailed daily from $5 of impact", () => {
  template.hasResourceProperties("AWS::CE::AnomalyMonitor", { MonitorType: "DIMENSIONAL", MonitorDimension: "SERVICE" });
  const [, subscription] = ofType("AWS::CE::AnomalySubscription")[0] ?? assert.fail("an anomaly subscription");
  assert.equal(subscription.Properties.Frequency, "DAILY");
  assert.deepEqual(subscription.Properties.Subscribers, [{ Type: "EMAIL", Address: "alerts@example.com" }]);
  assert.deepEqual(subscription.Properties.MonitorArnList, [{ "Fn::GetAtt": [logicalId("CostAnomalies", "AWS::CE::AnomalyMonitor"), "MonitorArn"] }]);
  assert.deepEqual(JSON.parse(subscription.Properties.ThresholdExpression), {
    Dimensions: { Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE", MatchOptions: ["GREATER_THAN_OR_EQUAL"], Values: ["5"] },
  });
});

test("the website's abuse watch assumes a read-only role from its own branches only, by GitHub OIDC (no stored key)", () => {
  template.hasResourceProperties("AWS::IAM::OIDCProvider", { Url: "https://token.actions.githubusercontent.com", ClientIdList: ["sts.amazonaws.com"] });
  const role = resources[logicalId("HostingAbuseWatchRole", "AWS::IAM::Role")];
  const trust = role.Properties.AssumeRolePolicyDocument.Statement;
  assert.equal(trust.length, 1);
  assert.equal(trust[0].Action, "sts:AssumeRoleWithWebIdentity");
  assert.deepEqual(trust[0].Principal, { Federated: { Ref: logicalId("GitHubOidc", "AWS::IAM::OIDCProvider") } });
  // Exact matches only: no StringLike, no wildcard, no pull request or tag ref, no other repository.
  assert.deepEqual(Object.keys(trust[0].Condition), ["StringEquals"]);
  assert.deepEqual(trust[0].Condition.StringEquals, {
    "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    "token.actions.githubusercontent.com:sub": [
      "repo:example-org/example-website:ref:refs/heads/dev",
      "repo:example-org/example-website:ref:refs/heads/release",
    ],
  });
  const statements = role.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  assert.ok(statements.every((s: any) => s.Effect === "Allow"));
  assert.deepEqual(statements.flatMap((s: any) => [s.Action].flat()).sort(), ["ce:GetCostAndUsage", "cloudwatch:GetMetricData", "cloudwatch:ListMetrics"]);
  assert.equal(role.Properties.ManagedPolicyArns, undefined);
  assert.equal(ofType("AWS::IAM::Policy").filter(([, p]) => JSON.stringify(p.Properties.Roles ?? []).includes(logicalId("HostingAbuseWatchRole", "AWS::IAM::Role"))).length, 0);
  assert.ok(template.toJSON().Outputs.HostingAbuseWatchRoleArn, "the role's ARN is an output");
});

test("nothing of ours is in a hosted function's environment: the deployer's settings are its own", () => {
  const deployer = ofType("AWS::Lambda::Function").find(([, r]) => r.Properties.FunctionName === "purr-sys-deployer")![1];
  const names = Object.keys(deployer.Properties.Environment.Variables).sort();
  assert.deepEqual(names, ["PURR_BASELINE", "PURR_BUILDER_FUNCTION", "PURR_EXECUTION_ROLE_ARN", "PURR_PROXY", "PURR_SECURITY_GROUP_ID", "PURR_SUBNET_IDS"]);
  assert.ok(!JSON.stringify(template.toJSON()).match(/fks_|sk_live|ak_live|PURR_BACKEND_EGRESS_KEY/), "no secret in the template");
});
