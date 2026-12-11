import { existsSync } from "node:fs";
import { join } from "node:path";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as budgets from "aws-cdk-lib/aws-budgets";
import * as ce from "aws-cdk-lib/aws-ce";
import * as cloudtrail from "aws-cdk-lib/aws-cloudtrail";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as events from "aws-cdk-lib/aws-events";
import * as eventsTargets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as route53resolver from "aws-cdk-lib/aws-route53resolver";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sns from "aws-cdk-lib/aws-sns";
import * as snsSubscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as cr from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";

// PurrNet-hosted functions, the AWS side. The account holds nothing else.
//
//   Functions VPC (no internet, no NAT, no AWS endpoints, DNS firewall blocking every name)
//     hosted functions purr-fn-*  ->  the proxy's PrivateLink endpoint, port 47614, and nothing else
//     builder purr-sys-builder    ->  nothing at all
//   Proxy VPC
//     egress proxy (Fargate, 2 zones) behind an internal NLB, offered to the functions VPC by PrivateLink;
//       out through one NAT gateway, whose address the backend knows (PURR_BACKEND_HOSTING_EGRESS_ADDRESSES);
//       each project's month counted in the purr-egress-ledger table, through a DynamoDB gateway endpoint
//     deployer purr-sys-deployer  ->  the Lambda API through an interface endpoint, nothing else
//   Backend (Fly)  ->  IAM user purr-backend-invoker: lambda:InvokeFunction on purr-fn-*:<version> and the deployer

export const PROXY_PORT = 47614;
export const EGRESS_LEDGER_TABLE = "purr-egress-ledger";
/** All the proxy may do with its ledger (src/aws/egress-ledger.ts): add to a month, read a month. */
export const LEDGER_ACTIONS = ["dynamodb:GetItem", "dynamodb:UpdateItem"];
export const EXECUTION_ROLE_NAME = "purr-hosted-exec";
export const DEPLOYER_NAME = "purr-sys-deployer";
export const BUILDER_NAME = "purr-sys-builder";
export const HOSTED_PREFIX = "purr-fn-";
/** The six actions Lambda needs to attach a function to a VPC. */
export const INVOKER_USER_NAME = "purr-backend-invoker";
export const ENI_ACTIONS = [
  "ec2:CreateNetworkInterface",
  "ec2:DescribeNetworkInterfaces",
  "ec2:DescribeSubnets",
  "ec2:DeleteNetworkInterface",
  "ec2:AssignPrivateIpAddresses",
  "ec2:UnassignPrivateIpAddresses",
];

export interface HostingStackProps extends StackProps {
  /** Two zones every piece runs in (Lambda's VPC networking does not support use1-az3). */
  availabilityZones: [string, string];
  /** The backend's egress public key, hex (npm run egress-key): public, never the seed. */
  egressPublicKey: string;
  /** The runtime baseline the deployer builds at. */
  baseline: number;
  /** The builder's published output (PurrServices dotnet/PurrNet.Functions.BuilderHost, linux-arm64). */
  builderDir: string;
  /** The deployer's bundle with the runtime host in hosted/ (npm run build:deployer). */
  deployerDir: string;
  /** Who gets alarms and budget mail. */
  alertEmail: string;
  /** Monthly budget in USD: an alert, late by hours, never a stop. */
  budgetUsd: number;
  /**
   * Reserved concurrency for the deployer and builder. A new account's limit is 10 and a reservation must
   * leave 100 unreserved, so this waits for the quota increase.
   */
  reserveSystemConcurrency: boolean;
  /** The account's Lambda concurrency quota (Service Quotas L-B99A9384); the alarm warns at 80% of it. */
  lambdaConcurrencyLimit: number;
  /** The GitHub repository (`owner/name`) whose hosting abuse watch may assume the read-only watch role. */
  watchRepository: string;
  /** The branches of `watchRepository` the watch runs on: the only refs that may assume the role. */
  watchBranches: string[];
}

export class HostingStack extends Stack {
  constructor(scope: Construct, id: string, props: HostingStackProps) {
    super(scope, id, props);
    if (!Number.isSafeInteger(props.lambdaConcurrencyLimit) || props.lambdaConcurrencyLimit < 10) throw new Error("lambdaConcurrencyLimit must be the account's quota, 10 or more");
    if (!/^[\w.-]+\/[\w.-]+$/.test(props.watchRepository) || props.watchBranches.length === 0) throw new Error("watchRepository must be owner/name, with at least one branch");
    for (const dir of [props.builderDir, props.deployerDir]) {
      if (!existsSync(dir)) throw new Error(`${dir} does not exist: build it first (infra/README.md)`);
    }

    // ---- Alerts -----------------------------------------------------------------------------------------------------
    const alerts = new sns.Topic(this, "Alerts", { topicName: "purr-hosting-alerts", enforceSSL: true });
    alerts.addSubscription(new snsSubscriptions.EmailSubscription(props.alertEmail));
    const alarmTo = new cwActions.SnsAction(alerts);

    // ---- Functions VPC: no way out but the proxy -------------------------------------------------------------------
    const functionsVpc = new ec2.Vpc(this, "FunctionsVpc", {
      ipAddresses: ec2.IpAddresses.cidr("10.40.0.0/16"),
      availabilityZones: props.availabilityZones,
      natGateways: 0,
      createInternetGateway: false,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [{ name: "functions", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 20 }],
    });
    const functionSubnets = functionsVpc.selectSubnets({ subnetGroupName: "functions" });
    // Refused traffic only: a hosted function trying to go anywhere but the proxy shows here (addresses and ports,
    // never content).
    functionsVpc.addFlowLog("FunctionsFlowLog", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(
        new logs.LogGroup(this, "FunctionsFlowLogs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
      ),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    // Every name blocked: hosted code reaches the proxy by address and has no use for DNS, which would otherwise be a
    // channel out.
    const blockAll = new route53resolver.CfnFirewallDomainList(this, "AllDomains", { name: "purr-all-domains", domains: ["*"] });
    const dnsRules = new route53resolver.CfnFirewallRuleGroup(this, "DnsBlockAll", {
      name: "purr-functions-block-all",
      firewallRules: [{ action: "BLOCK", blockResponse: "NXDOMAIN", firewallDomainListId: blockAll.attrId, priority: 1 }],
    });
    new route53resolver.CfnFirewallRuleGroupAssociation(this, "DnsBlockAllOnFunctions", {
      name: "purr-functions-block-all",
      firewallRuleGroupId: dnsRules.attrId,
      vpcId: functionsVpc.vpcId,
      priority: 101,
      // Off: it refuses CloudFormation's own delete, so a failed deploy cannot roll back. Only the account's
      // administrators reach Route 53 Resolver (the deployer has no permission there), so it guarded nothing else.
      mutationProtection: "DISABLED",
    });

    const functionsSg = new ec2.SecurityGroup(this, "HostedFunctionsSg", {
      vpc: functionsVpc,
      description: "Hosted functions: out to the egress proxy endpoint only",
      allowAllOutbound: false,
    });
    const builderSg = new ec2.SecurityGroup(this, "BuilderSg", {
      vpc: functionsVpc,
      description: "Builder: no traffic at all",
      allowAllOutbound: false,
    });
    const proxyEndpointSg = new ec2.SecurityGroup(this, "ProxyEndpointSg", {
      vpc: functionsVpc,
      description: "Egress proxy endpoint: from hosted functions only",
      allowAllOutbound: false,
    });
    proxyEndpointSg.addIngressRule(functionsSg, ec2.Port.tcp(PROXY_PORT), "hosted functions to the proxy");
    functionsSg.addEgressRule(proxyEndpointSg, ec2.Port.tcp(PROXY_PORT), "to the proxy only");

    // ---- Proxy VPC ------------------------------------------------------------------------------------------------
    const proxyVpc = new ec2.Vpc(this, "ProxyVpc", {
      ipAddresses: ec2.IpAddresses.cidr("10.41.0.0/16"),
      availabilityZones: props.availabilityZones,
      // One NAT: its address is the one the backend knows; a second would be a second address to keep in step.
      natGateways: 1,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24, mapPublicIpOnLaunch: false },
        { name: "proxy", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 },
        { name: "deployer", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    proxyVpc.addFlowLog("ProxyFlowLog", {
      destination: ec2.FlowLogDestination.toCloudWatchLogs(
        new logs.LogGroup(this, "ProxyFlowLogs", { retention: logs.RetentionDays.ONE_MONTH, removalPolicy: RemovalPolicy.DESTROY })
      ),
      trafficType: ec2.FlowLogTrafficType.REJECT,
    });

    // The egress proxy's monthly count per project: one item per project and UTC month,
    // added to by every task with an atomic ADD, so a restart or a second task never starts a project's month again
    // (src/aws/egress-ledger.ts). It holds a project id, a month, a byte count and each proxy task's newest batch number
    // (`w_<writer>`, so a batch sent again counts once): nothing about a player. On demand (a
    // few writes a task every 5 s), old months removed by TTL, no point-in-time recovery (a lost month only lets projects
    // count it again), and kept if the stack is deleted.
    const ledger = new dynamodb.Table(this, "EgressLedger", {
      tableName: EGRESS_LEDGER_TABLE,
      partitionKey: { name: "project", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "month", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // The proxy reaches the table without its NAT (no NAT charge, never the internet), and this endpoint lets through
    // nothing but the ledger's two actions: the proxy's subnets have no other use for DynamoDB.
    proxyVpc.addGatewayEndpoint("DynamoDbEndpoint", {
      service: ec2.GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: [{ subnetGroupName: "proxy" }],
    }).addToPolicy(new iam.PolicyStatement({ principals: [new iam.AnyPrincipal()], actions: LEDGER_ACTIONS, resources: [ledger.tableArn] }));

    // The egress proxy: our own (src/proxy/egress-proxy.ts), holding only the egress public key. Its task
    // role may read and add to its ledger and nothing else, so the credentials its metadata gives reach nothing more.
    // Each task holds 1/PROXY_TASKS of every project's other egress caps (src/proxy/egress-proxy.ts, `partitionLimits`),
    // so the service's task count and what each task is told are one number; the month's bytes
    // are counted in the ledger and so held whole by every task.
    const PROXY_TASKS = 2;
    const cluster = new ecs.Cluster(this, "ProxyCluster", { vpc: proxyVpc, containerInsightsV2: ecs.ContainerInsights.DISABLED });
    const proxyTask = new ecs.FargateTaskDefinition(this, "ProxyTask", {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.ARM64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    proxyTask.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({ actions: LEDGER_ACTIONS, resources: [ledger.tableArn] }));
    proxyTask.addContainer("proxy", {
      image: ecs.ContainerImage.fromAsset(join(__dirname, "..", ".."), {
        file: "infra/proxy/Dockerfile",
        // The build context is the backend's src/ and package.json, and the proxy's own Dockerfile.
        exclude: ["node_modules", "infra/**", "!infra/proxy", "!infra/proxy/Dockerfile", ".data*", "reports", "research_notes", "docs", "test", "tools", "examples", "mcp", ".git", ".claude"],
        platform: Platform.LINUX_ARM64,
      }),
      readonlyRootFilesystem: true,
      user: "node",
      environment: {
        PURR_PROXY_HOST: "0.0.0.0",
        PURR_PROXY_PORT: String(PROXY_PORT),
        PURR_PROXY_EGRESS_PUBLIC_KEY: props.egressPublicKey,
        // Our own networks are never a destination, whatever a name resolves to.
        PURR_PROXY_REFUSED_RANGES: "10.40.0.0/16,10.41.0.0/16",
        PURR_PROXY_TASKS: String(PROXY_TASKS),
        PURR_PROXY_LEDGER_TABLE: ledger.tableName,
        PURR_PROXY_LEDGER_REGION: this.region,
      },
      portMappings: [{ containerPort: PROXY_PORT }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "proxy",
        // Host names and byte counts only (the proxy logs no token and no content).
        logGroup: new logs.LogGroup(this, "ProxyLogs", { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
      }),
    });
    const proxySg = new ec2.SecurityGroup(this, "ProxySg", { vpc: proxyVpc, description: "Egress proxy tasks: in from the NLB, out to 443", allowAllOutbound: false });
    proxySg.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), "tunnels to allowed hosts, and image pulls");
    const proxyService = new ecs.FargateService(this, "ProxyService", {
      cluster,
      taskDefinition: proxyTask,
      desiredCount: PROXY_TASKS,
      minHealthyPercent: 50,
      maxHealthyPercent: 200,
      assignPublicIp: false,
      securityGroups: [proxySg],
      vpcSubnets: { subnetGroupName: "proxy" },
      circuitBreaker: { rollback: true },
    });

    const nlbSg = new ec2.SecurityGroup(this, "ProxyNlbSg", { vpc: proxyVpc, description: "Egress proxy NLB", allowAllOutbound: false });
    nlbSg.addEgressRule(proxySg, ec2.Port.tcp(PROXY_PORT), "to the proxy tasks");
    proxySg.addIngressRule(nlbSg, ec2.Port.tcp(PROXY_PORT), "from the NLB (tunnels and health checks)");
    const nlb = new elbv2.NetworkLoadBalancer(this, "ProxyNlb", {
      vpc: proxyVpc,
      internetFacing: false,
      crossZoneEnabled: true,
      vpcSubnets: { subnetGroupName: "proxy" },
      securityGroups: [nlbSg],
      // Traffic arrives only through the PrivateLink endpoint, whose security group admits hosted functions alone.
      enforceSecurityGroupInboundRulesOnPrivateLinkTraffic: false,
    });
    const listener = nlb.addListener("Proxy", { port: PROXY_PORT, protocol: elbv2.Protocol.TCP });
    const targets = listener.addTargets("ProxyTasks", {
      port: PROXY_PORT,
      protocol: elbv2.Protocol.TCP,
      targets: [proxyService],
      deregistrationDelay: Duration.seconds(35),
      healthCheck: { protocol: elbv2.Protocol.TCP, interval: Duration.seconds(10), healthyThresholdCount: 2, unhealthyThresholdCount: 2 },
    });

    const endpointService = new ec2.VpcEndpointService(this, "ProxyEndpointService", {
      vpcEndpointServiceLoadBalancers: [nlb],
      acceptanceRequired: false,
      allowedPrincipals: [new iam.ArnPrincipal(`arn:aws:iam::${this.account}:root`)],
    });
    const proxyEndpoint = new ec2.InterfaceVpcEndpoint(this, "ProxyEndpoint", {
      vpc: functionsVpc,
      service: new ec2.InterfaceVpcEndpointService(endpointService.vpcEndpointServiceName, PROXY_PORT),
      subnets: functionSubnets,
      securityGroups: [proxyEndpointSg],
      privateDnsEnabled: false,
      open: false,
    });
    // Hosted code has no DNS: the package names the endpoint by address. Read once, from the interface
    // in the first zone.
    const endpointAddress = new cr.AwsCustomResource(this, "ProxyEndpointAddress", {
      onUpdate: {
        service: "EC2",
        action: "describeNetworkInterfaces",
        // Already a list: wrapping it again sends both ids as one joined string.
        parameters: { NetworkInterfaceIds: proxyEndpoint.vpcEndpointNetworkInterfaceIds },
        physicalResourceId: cr.PhysicalResourceId.of(proxyEndpoint.vpcEndpointId),
        outputPaths: ["NetworkInterfaces.0.PrivateIpAddress"],
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({ actions: ["ec2:DescribeNetworkInterfaces"], resources: ["*"] })]),
      installLatestAwsSdk: false,
    });
    const proxyAddress = endpointAddress.getResponseField("NetworkInterfaces.0.PrivateIpAddress");

    // ---- The hosted functions' role: worthless credentials -------------------------------------------------------
    const executionRole = new iam.Role(this, "HostedExecutionRole", {
      roleName: EXECUTION_ROLE_NAME,
      description: "Hosted functions and the builder: VPC attachment only, nothing for code to use",
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": this.account } } }),
      inlinePolicies: {
        vpc: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ sid: "LambdaAttachesToTheVpc", actions: ENI_ACTIONS, resources: ["*"] }),
            // Lambda sets lambda:SourceFunctionArn on calls made with the function's credentials from its code, and not
            // on its own interface management: everything the code tries is denied. Test it in the account by taking the
            // credentials out of a function and trying each action.
            new iam.PolicyStatement({
              sid: "NothingForTheCode",
              effect: iam.Effect.DENY,
              actions: ["*"],
              resources: ["*"],
              conditions: { Null: { "lambda:SourceFunctionArn": "false" } },
            }),
          ],
        }),
      },
    });

    // ---- Builder: compiles studio source, no network, one environment per project ------------------------------------
    const builder = new lambda.Function(this, "Builder", {
      functionName: BUILDER_NAME,
      description: "Compiles hosted functions' source. No network, no permissions, a fresh environment per build.",
      runtime: lambda.Runtime.DOTNET_10,
      architecture: lambda.Architecture.ARM_64,
      handler: "PurrNet.Functions.BuilderHost",
      code: lambda.Code.fromAsset(props.builderDir),
      memorySize: 2048,
      timeout: Duration.seconds(90),
      role: executionRole,
      vpc: functionsVpc,
      vpcSubnets: functionSubnets,
      securityGroups: [builderSg],
      allowPublicSubnet: false,
      // No tenancy setting: Lambda answered "Tenancy configuration is not supported for this account".
      // Instead the builder's process exits after every build, so each build starts in a fresh environment
      // (PurrServices BuilderHost); a test in the account checks that nothing carries over.
      ...(props.reserveSystemConcurrency ? { reservedConcurrentExecutions: 5 } : {}),
    });

    // ---- Deployer: the only thing that creates or changes hosted functions -------------------------------------------
    const deployerSg = new ec2.SecurityGroup(this, "DeployerSg", { vpc: proxyVpc, description: "Deployer: to the Lambda API endpoint only", allowAllOutbound: false });
    const lambdaEndpointSg = new ec2.SecurityGroup(this, "LambdaEndpointSg", { vpc: proxyVpc, description: "Lambda API endpoint: from the deployer", allowAllOutbound: false });
    lambdaEndpointSg.addIngressRule(deployerSg, ec2.Port.tcp(443), "deployer to the Lambda API");
    deployerSg.addEgressRule(lambdaEndpointSg, ec2.Port.tcp(443), "the Lambda API only");
    new ec2.InterfaceVpcEndpoint(this, "LambdaApiEndpoint", {
      vpc: proxyVpc,
      service: ec2.InterfaceVpcEndpointAwsService.LAMBDA,
      subnets: { subnetGroupName: "deployer" },
      securityGroups: [lambdaEndpointSg],
      privateDnsEnabled: true,
      open: false,
    });

    const hostedArn = `arn:aws:lambda:${this.region}:${this.account}:function:${HOSTED_PREFIX}*`;
    const deployerLogs = new logs.LogGroup(this, "DeployerLogs", {
      logGroupName: `/aws/lambda/${DEPLOYER_NAME}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const subnetIds = functionSubnets.subnetIds;
    const deployerRole = new iam.Role(this, "DeployerRole", {
      roleName: "purr-sys-deployer",
      description: "The deployer: hosted functions with fixed settings, never IAM, other networks, URLs or resource policies",
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com", { conditions: { StringEquals: { "aws:SourceAccount": this.account } } }),
      inlinePolicies: {
        deploy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ sid: "OwnVpcAttachment", actions: ENI_ACTIONS, resources: ["*"] }),
            // CreateFunction/UpdateFunctionConfiguration with a VPC check the network as the caller (without them a
            // publish is denied ec2:DescribeSecurityGroups). Read-only; no resource ARN exists for them.
            new iam.PolicyStatement({
              sid: "ReadFunctionsNetwork",
              actions: ["ec2:DescribeSecurityGroups", "ec2:DescribeSubnets", "ec2:DescribeVpcs"],
              resources: ["*"],
            }),
            new iam.PolicyStatement({ sid: "OwnLogs", actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [deployerLogs.logGroupArn] }), // already ends in ":*"
            new iam.PolicyStatement({
              sid: "HostedFunctions",
              actions: [
                "lambda:CreateFunction",
                "lambda:GetFunction",
                "lambda:GetFunctionConfiguration",
                "lambda:UpdateFunctionCode",
                "lambda:UpdateFunctionConfiguration",
                "lambda:PublishVersion",
                "lambda:DeleteFunction",
                "lambda:PutFunctionConcurrency",
                "lambda:DeleteFunctionConcurrency",
                "lambda:TagResource",
                // The sweep's mark (deployer.ts, `sweep`) comes off a function a registry names again.
                "lambda:UntagResource",
                // The sweep reads its marks with ListTags: without it GetFunction answers no tags at all, which read as
                // "unmarked".
                "lambda:ListTags",
                // Pruning (deployer.ts, `prune`) lists a function's versions to delete those no longer kept.
                "lambda:ListVersionsByFunction",
              ],
              resources: [hostedArn, `${hostedArn}:*`],
            }),
            // The sweep compares the account's functions with the registries. ListFunctions takes no resource; it
            // answers names and dates, never code.
            new iam.PolicyStatement({ sid: "ListForTheSweep", actions: ["lambda:ListFunctions"], resources: ["*"] }),
            new iam.PolicyStatement({ sid: "Builder", actions: ["lambda:InvokeFunction"], resources: [builder.functionArn] }),
            new iam.PolicyStatement({
              sid: "PassTheOneRole",
              actions: ["iam:PassRole"],
              resources: [executionRole.roleArn],
              conditions: { StringEquals: { "iam:PassedToService": "lambda.amazonaws.com" } },
            }),
            // Denials hold even if the deployer's code is replaced.
            new iam.PolicyStatement({
              sid: "OnlyOurNetwork",
              effect: iam.Effect.DENY,
              actions: ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"],
              resources: ["*"],
              conditions: { StringNotEquals: { "lambda:VpcIds": functionsVpc.vpcId } },
            }),
            new iam.PolicyStatement({
              sid: "AlwaysInOurNetwork",
              effect: iam.Effect.DENY,
              actions: ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"],
              resources: ["*"],
              conditions: { Null: { "lambda:VpcIds": "true" } },
            }),
            new iam.PolicyStatement({
              sid: "OnlyOurSubnets",
              effect: iam.Effect.DENY,
              actions: ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"],
              resources: ["*"],
              conditions: { "ForAnyValue:StringNotEquals": { "lambda:SubnetIds": subnetIds } },
            }),
            new iam.PolicyStatement({
              sid: "OnlyOurSecurityGroup",
              effect: iam.Effect.DENY,
              actions: ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"],
              resources: ["*"],
              conditions: { "ForAnyValue:StringNotEquals": { "lambda:SecurityGroupIds": [functionsSg.securityGroupId] } },
            }),
            new iam.PolicyStatement({
              sid: "NoLayers",
              effect: iam.Effect.DENY,
              actions: ["lambda:CreateFunction", "lambda:UpdateFunctionConfiguration"],
              resources: ["*"],
              conditions: { Null: { "lambda:Layer": "false" } },
            }),
            new iam.PolicyStatement({
              sid: "NoWayIn",
              effect: iam.Effect.DENY,
              actions: [
                "lambda:CreateFunctionUrlConfig",
                "lambda:UpdateFunctionUrlConfig",
                "lambda:AddPermission",
                "lambda:CreateEventSourceMapping",
                "lambda:UpdateEventSourceMapping",
                "lambda:CreateAlias",
                "lambda:UpdateAlias",
                "lambda:PublishLayerVersion",
                "lambda:AddLayerVersionPermission",
                "lambda:PutFunctionEventInvokeConfig",
                "lambda:UpdateFunctionEventInvokeConfig",
              ],
              resources: ["*"],
            }),
            new iam.PolicyStatement({
              sid: "NoIamWrites",
              effect: iam.Effect.DENY,
              actions: [
                "iam:Add*",
                "iam:Attach*",
                "iam:Change*",
                "iam:Create*",
                "iam:Deactivate*",
                "iam:Delete*",
                "iam:Detach*",
                "iam:Enable*",
                "iam:Put*",
                "iam:Remove*",
                "iam:Reset*",
                "iam:Set*",
                "iam:Tag*",
                "iam:Untag*",
                "iam:Update*",
                "iam:Upload*",
              ],
              resources: ["*"],
            }),
          ],
        }),
      },
    });

    const deployer = new lambda.Function(this, "Deployer", {
      functionName: DEPLOYER_NAME,
      description: "Builds (through the builder) and publishes hosted functions with fixed settings",
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset(props.deployerDir),
      memorySize: 1024,
      timeout: Duration.seconds(285),
      role: deployerRole,
      logGroup: deployerLogs,
      vpc: proxyVpc,
      vpcSubnets: { subnetGroupName: "deployer" },
      securityGroups: [deployerSg],
      allowPublicSubnet: false,
      environment: {
        PURR_EXECUTION_ROLE_ARN: executionRole.roleArn,
        PURR_SUBNET_IDS: subnetIds.join(","),
        PURR_SECURITY_GROUP_ID: functionsSg.securityGroupId,
        PURR_PROXY: `${proxyAddress}:${PROXY_PORT}`,
        PURR_BUILDER_FUNCTION: builder.functionName,
        PURR_BASELINE: String(props.baseline),
      },
      ...(props.reserveSystemConcurrency ? { reservedConcurrentExecutions: 5 } : {}),
    });

    // ---- The backend's credential: invoke, nothing else -------------------------------------------------------------
    // No access key here: one is made by hand after the deploy (infra/README.md) and kept only in Fly's secrets.
    const invoker = new iam.User(this, "BackendInvoker", { userName: INVOKER_USER_NAME });
    invoker.attachInlinePolicy(
      new iam.Policy(this, "BackendInvokerPolicy", {
        policyName: "invoke-only",
        statements: [
          // Qualified ARNs only: calls name a version by number.
          new iam.PolicyStatement({ sid: "HostedVersions", actions: ["lambda:InvokeFunction"], resources: [`${hostedArn}:*`] }),
          new iam.PolicyStatement({ sid: "Deployer", actions: ["lambda:InvokeFunction"], resources: [deployer.functionArn] }),
        ],
      })
    );

    // ---- Guardrails -----------------------------------------------------------------------------------------------
    const trailBucket = new s3.Bucket(this, "TrailBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      versioned: true,
      lifecycleRules: [{ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(30) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new cloudtrail.Trail(this, "Trail", {
      trailName: "purr-hosting",
      bucket: trailBucket,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
    });

    // Any IAM change in this account is news: CDK deploys are the only ones expected.
    new events.Rule(this, "IamChanges", {
      ruleName: "purr-iam-changes",
      eventPattern: {
        source: ["aws.iam"],
        detailType: ["AWS API Call via CloudTrail"],
        detail: {
          eventName: [
            { prefix: "Create" },
            { prefix: "Put" },
            { prefix: "Attach" },
            { prefix: "Update" },
            { prefix: "Delete" },
            { prefix: "Detach" },
            { prefix: "Add" },
            { prefix: "Remove" },
          ],
        },
      },
      targets: [new eventsTargets.SnsTopic(alerts)],
    });

    const alarm = (id: string, metric: cloudwatch.IMetric, threshold: number, description: string, op = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD) =>
      new cloudwatch.Alarm(this, id, {
        alarmName: `purr-${id}`,
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: op,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(alarmTo);
    const accountMetric = (metricName: string, statistic: string) =>
      new cloudwatch.Metric({ namespace: "AWS/Lambda", metricName, statistic, period: Duration.minutes(5) });
    alarm("account-throttles", accountMetric("Throttles", "Sum"), 1, "Lambda throttled calls in the hosting account");
    alarm(
      "account-concurrency",
      accountMetric("ConcurrentExecutions", "Maximum"),
      Math.floor(props.lambdaConcurrencyLimit * 0.8),
      `Lambda concurrency at 80% of the account's limit (${props.lambdaConcurrencyLimit})`
    );
    alarm("deployer-errors", deployer.metricErrors({ period: Duration.minutes(5) }), 1, "The deployer failed");
    alarm("builder-errors", builder.metricErrors({ period: Duration.minutes(5) }), 1, "The builder failed (not a build problem: the builder itself)");
    // The one rule blocks every name, so every query that matches the group is one blocked: hosted code trying DNS,
    // which it has no use for (it reaches the proxy by address), is worth a look.
    alarm(
      "dns-blocked",
      new cloudwatch.Metric({
        namespace: "AWS/Route53Resolver",
        metricName: "FirewallRuleGroupQueryVolume",
        dimensionsMap: { FirewallRuleGroupId: dnsRules.attrId },
        statistic: "Sum",
        period: Duration.minutes(5),
      }),
      1,
      "Hosted code made a DNS query (every one is blocked): a function trying a way out"
    );
    alarm("proxy-unhealthy", targets.metrics.unHealthyHostCount({ period: Duration.minutes(1), statistic: "Maximum" }), 1, "An egress proxy task is unhealthy");
    alarm(
      "proxy-down",
      targets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: "Minimum" }),
      1,
      "No healthy egress proxy task",
      cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD
    );

    // ---- Cost alarms within the hour ---------------------------------------------------------------------------------
    // The budget below is late by hours and sees only the account's total. These see a hosted function's cost the hour
    // it happens. Usage when they were set: one hosted function, about 77 calls a week; the NAT's busiest hour 0.6 MB
    // out; hosted Duration a few seconds an hour; concurrency at most 3. Each line sits about 1000 times above that and
    // still far below a bill worth worrying about, so a trip is news either way.
    const hourly = Duration.hours(1);

    // Egress is billed per byte (NAT processing plus data out, about $0.135/GB) and the proxy lets a call move 4 MiB.
    // 1 GB in an hour is about 1700 times the busiest hour so far and about $3 a day if it held.
    const nats = proxyVpc.publicSubnets.map((s) => s.node.tryFindChild("NATGateway") as ec2.CfnNatGateway | undefined).filter((n) => n !== undefined);
    if (nats.length !== 1) throw new Error(`the proxy's network has ${nats.length} NAT gateways; the egress alarm expects one`);
    alarm(
      "nat-bytes-out",
      new cloudwatch.Metric({
        namespace: "AWS/NATGateway",
        metricName: "BytesOutToDestination",
        dimensionsMap: { NatGatewayId: nats[0].ref },
        statistic: "Sum",
        period: hourly,
      }),
      1_000_000_000,
      "The egress proxy's NAT gateway sent more than 1 GB out in an hour: hosted code sending a lot"
    );

    // Hosted functions are named purr-fn-<hash>, one per scope (src/hosting/owner-name.ts), so they have no shared
    // dimension and SEARCH cannot back an alarm. The account's Duration (no dimension) less the builder's and the
    // deployer's is the hosted functions' (and CDK's own custom-resource functions', which run only during deploys).
    // 3,600,000 ms an hour is one function busy all hour: hosted calls stop at 16 s, so it takes 225 full-length calls
    // an hour, against today's 77 a week; held for a month it is still only some tens of dollars.
    const durationOf = (fn?: lambda.IFunction) =>
      new cloudwatch.Metric({
        namespace: "AWS/Lambda",
        metricName: "Duration",
        statistic: "Sum",
        period: hourly,
        ...(fn ? { dimensionsMap: { FunctionName: fn.functionName } } : {}),
      });
    alarm(
      "hosted-duration",
      new cloudwatch.MathExpression({
        expression: "account - FILL(builder, 0) - FILL(deployer, 0)",
        usingMetrics: { account: durationOf(), builder: durationOf(builder), deployer: durationOf(deployer) },
        period: hourly,
        label: "Hosted functions' Duration (ms per hour)",
      }),
      3_600_000,
      "Hosted functions ran more than one function-hour in an hour"
    );

    // Hosted functions reserve nothing: they share what the builder and the deployer leave. When it runs low, hosted
    // calls and the system functions' neighbours are throttled (the throttles alarm above says when that happens).
    const unreservedPool = props.lambdaConcurrencyLimit - (props.reserveSystemConcurrency ? 10 : 0);
    alarm(
      "unreserved-concurrency",
      accountMetric("UnreservedConcurrentExecutions", "Maximum"),
      Math.floor(unreservedPool * 0.8),
      `Lambda's unreserved concurrency at 80% of the pool hosted functions share (${unreservedPool})`
    );

    // Any service's cost out of line, at most a day late: a $5 impact is noise for a business and a lot for this
    // account (about $1 a day when the alarms were set), which holds nothing but hosting.
    const costMonitor = new ce.CfnAnomalyMonitor(this, "CostAnomalies", {
      monitorName: "purr-hosting-services",
      monitorType: "DIMENSIONAL",
      monitorDimension: "SERVICE",
    });
    new ce.CfnAnomalySubscription(this, "CostAnomalyMail", {
      subscriptionName: "purr-hosting-cost-anomalies",
      frequency: "DAILY",
      monitorArnList: [costMonitor.attrMonitorArn],
      subscribers: [{ type: "EMAIL", address: props.alertEmail }],
      thresholdExpression: JSON.stringify({
        Dimensions: { Key: "ANOMALY_TOTAL_IMPACT_ABSOLUTE", MatchOptions: ["GREATER_THAN_OR_EQUAL"], Values: ["5"] },
      }),
    });

    new budgets.CfnBudget(this, "Budget", {
      budget: { budgetName: "purr-hosting-monthly", budgetType: "COST", timeUnit: "MONTHLY", budgetLimit: { amount: props.budgetUsd, unit: "USD" } },
      notificationsWithSubscribers: [
        {
          notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold: 80, thresholdType: "PERCENTAGE" },
          subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
        },
        {
          notification: { notificationType: "FORECASTED", comparisonOperator: "GREATER_THAN", threshold: 100, thresholdType: "PERCENTAGE" },
          subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
        },
      ],
    });

    // ---- The website's weekly hosting abuse watch: read-only, by GitHub OIDC -----------------------------------------
    // The website's scheduled GitHub workflow compares AWS's own counters with the backend's counted compute. No AWS key is stored in GitHub: the job's OIDC token is exchanged
    // for this role, and only from the two branches it runs on (a schedule runs on the default branch, dev). Exact
    // matches only: never a pull request, tag, environment or other repository.
    const github = new iam.OidcProviderNative(this, "GitHubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIds: ["sts.amazonaws.com"],
    });
    const watchRole = new iam.Role(this, "HostingAbuseWatchRole", {
      roleName: "purr-hosting-abuse-watch",
      description: "The website's hosting abuse watch: reads metrics and costs, nothing else",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.WebIdentityPrincipal(github.oidcProviderArn, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": props.watchBranches.map((b) => `repo:${props.watchRepository}:ref:refs/heads/${b}`),
        },
      }),
      inlinePolicies: {
        read: new iam.PolicyDocument({
          statements: [
            // Neither action takes a resource ARN. Metrics and costs only: no logs, no function, no configuration.
            new iam.PolicyStatement({ sid: "Metrics", actions: ["cloudwatch:GetMetricData", "cloudwatch:ListMetrics"], resources: ["*"] }),
            new iam.PolicyStatement({ sid: "Costs", actions: ["ce:GetCostAndUsage"], resources: ["*"] }),
          ],
        }),
      },
    });
    new CfnOutput(this, "HostingAbuseWatchRoleArn", {
      description: "The website: the Actions variable the hosting abuse watch assumes (aws-actions/configure-aws-credentials role-to-assume)",
      value: watchRole.roleArn,
    });

    // ---- What the backend needs -------------------------------------------------------------------------------------
    new CfnOutput(this, "BackendEgressAddress", {
      description: "PURR_BACKEND_HOSTING_EGRESS_ADDRESSES: the proxy's way out (the NAT gateway's address)",
      value: proxyVpc.publicSubnets.map((s) => (s as ec2.PublicSubnet).node.tryFindChild("EIP") as ec2.CfnEIP | undefined).find(Boolean)?.attrPublicIp ?? "none",
    });
    new CfnOutput(this, "ProxyAddress", { description: "The proxy as hosted packages name it", value: `${proxyAddress}:${PROXY_PORT}` });
    new CfnOutput(this, "EgressLedgerTable", { description: "Where the egress proxy counts each project's month (nothing to set: the proxy is told by CDK)", value: ledger.tableName });
    new CfnOutput(this, "DeployerFunction", { description: "PURR_BACKEND_HOSTING_DEPLOYER", value: deployer.functionName });
    new CfnOutput(this, "InvokerUser", { description: "Make its access key by hand: PURR_BACKEND_HOSTING_ACCESS_KEY_ID", value: invoker.userName });
  }
}
