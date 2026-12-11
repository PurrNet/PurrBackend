# PurrNet hosting: the AWS side

CDK for PurrNet-hosted functions. It deploys to a dedicated hosting account (us-east-1) that holds nothing else,
never the organization's management account. Its own lockfile; nothing in `src/` imports it.

## What it makes

| Piece | Where | May do |
| --- | --- | --- |
| Hosted functions `purr-fn-<hash>` | functions VPC, made by the deployer | reach the proxy's PrivateLink endpoint on 47614; nothing else, no DNS |
| `purr-hosted-exec` role | | the six VPC actions Lambda needs; everything denied to code (`lambda:SourceFunctionArn`); no logs |
| Builder `purr-sys-builder` | functions VPC, no egress at all | compile; its process exits after each build, so no build shares an environment with another; at most 4 MiB of assembly, so it fits Lambda's 6 MB synchronous answer in base64 (the deployer checks it again, and refuses a build request over that payload before the build) |
| Deployer `purr-sys-deployer` | proxy VPC, isolated subnets | the Lambda API through its endpoint; hosted functions with fixed settings only (256 MB; a timeout per version of its longest `timeoutMs` plus 1 s, rounded up, 16 s at most); denied other networks, URLs, resource policies, layers, IAM writes |
| Egress proxy | Fargate, 2 zones, behind an internal NLB, offered by PrivateLink; each task told `PURR_PROXY_TASKS` (= the task count) and holding that share of each project's caps, but the month's bytes, which every task counts in the ledger | out to 443 through one NAT gateway (the address the backend knows); its task role: `dynamodb:GetItem` and `dynamodb:UpdateItem` on `purr-egress-ledger`, nothing else |
| `purr-egress-ledger` table | DynamoDB, on demand, reached by a gateway endpoint on the proxy's subnets whose policy lets through only those two actions on this table | one item per project and UTC month (`project`, `month`, `bytes`, `expiresAt`): each project's bytes through the proxy, added to by every task (atomic `ADD`, batched every 5 s and at stop) and read when a tunnel opens; old months expire by TTL; no point-in-time recovery; kept (`RETAIN`) if the stack is deleted |
| `purr-backend-invoker` user | | `lambda:InvokeFunction` on hosted versions and the deployer; its key is made by hand |
| Guardrails | | CloudTrail, IAM-change alerts, Lambda/proxy/cost alarms, Cost Anomaly Detection, a monthly budget, reject flow logs |
| `purr-hosting-abuse-watch` role | assumed by GitHub OIDC from the named branches of `watchRepository` | read metrics and costs only |

## Build and check

```bash
# .NET 10 SDK: the builder and the runtime host (PurrServices, next to this repository)
cd ../../PurrServices/dotnet
dotnet publish PurrNet.Functions.BuilderHost -c Release
dotnet publish PurrNet.Functions.LambdaHost -c Release

cd ../../PurrBackend/infra
npm ci
npm run build:deployer    # bundles the deployer with the runtime host in build/deployer/hosted
npm run check && npm test
npx cdk synth --profile purrnet-functions -c hostingAccount=<account id> -c egressPublicKey=<hex> -c alertEmail=<address> -c watchRepository=<owner/name>
```

`synth` runs cdk-nag; a new finding stops it until it is fixed or reviewed in `lib/nag-suppressions.ts`. The
template can be checked before the .NET builds exist with stand-in folders holding a file named `.stub` and
`-c checkOnly=true`; the app refuses stand-ins otherwise.

Context (`-c name=value`, or in a local `cdk.context.json`, which is not tracked): `hostingAccount` (the 12-digit
hosting account id), `egressPublicKey` (the backend's egress public key in hex, `npm run egress-key` in the backend;
public), `alertEmail`, `watchRepository` (`owner/name` of the GitHub repository whose workflow may assume the abuse
watch role) and `watchBranches` (comma-separated, default `dev`), `budgetUsd` (150), `baseline` (1),
`lambdaConcurrencyLimit` (1000: the account's quota as Service Quotas shows it), `reserveSystemConcurrency` (`false`
until the account's Lambda concurrency quota is raised: a new account has 10, and a reservation must leave 100
unreserved). The guardrails app also takes `managementAccount`.

## Deploy (an administrator, by hand)

```bash
aws sso login --profile purrnet-functions
npx cdk bootstrap aws://<hosting account id>/us-east-1 --profile purrnet-functions
npx cdk diff  --profile purrnet-functions -c egressPublicKey=<hex> -c alertEmail=<address>
npx cdk deploy --profile purrnet-functions -c egressPublicKey=<hex> -c alertEmail=<address>
```

(with `hostingAccount` and `watchRepository` in `cdk.context.json`, or passed with `-c` as above)

Then, for the backend (Fly secrets, never this repository):

- `PURR_BACKEND_HOSTING=aws`, `PURR_BACKEND_HOSTING_REGION=us-east-1`, `PURR_BACKEND_HOSTING_DEPLOYER=purr-sys-deployer`,
  `PURR_BACKEND_HOSTING_BASELINE=1`
- `PURR_BACKEND_HOSTING_ACCESS_KEY_ID` / `PURR_BACKEND_HOSTING_SECRET_ACCESS_KEY`:
  `aws iam create-access-key --user-name purr-backend-invoker --profile purrnet-functions`
- `PURR_BACKEND_HOSTING_EGRESS_ADDRESSES`: the stack's `BackendEgressAddress` output

The egress ledger needs nothing set by hand: one deploy makes the table, the gateway endpoint and the task role's grant
before the proxy's new task definition (CloudFormation orders them by reference), and that task definition carries
`PURR_PROXY_LEDGER_TABLE` and `PURR_PROXY_LEDGER_REGION`. A proxy image with the ledger does not start without them
beyond loopback. The `EgressLedgerTable` output names the table.

## Guardrails: the hosting account's service control policy

A second lock on the hosted functions' role, beside its own denies. `lib/guardrails-stack.ts` holds one SCP,
`purr-hosting-guardrails`, attached to the hosting account alone. It denies:

- every region but us-east-1 (global services exempt);
- Lambda function URLs;
- IAM users and access keys other than `purr-backend-invoker`;
- console passwords;
- anything but the six network-interface actions for `purr-hosted-exec`.

An organization policy lives in the management account, so this stack is deployed there, by an administrator. The
management account is not CDK-bootstrapped, so the deploy goes through CloudFormation directly (context
`managementAccount` and `hostingAccount`):

```
npm run diff:guardrails      # cdk diff, profile purrnet-admin
npm run deploy:guardrails    # cdk synth, then aws cloudformation deploy + termination protection
```

To check it after a deploy:

- `list-policies-for-target` shows it next to FullAWSAccess.
- `lambda list-functions` in eu-west-1 is denied by the SCP; in us-east-1 it answers.
- `create-function-url-config` on the deployer is denied by the SCP.

## Kill switch and daily sweep

**Kill switch.** It sets reserved concurrency 0, so the function takes no calls whatever the backend does. It runs
with the operator's own profile, not through the backend or the deployer:

```
node scripts/kill-switch.mjs status                  # every hosted function: running, STOPPED, or capped by the sweep
node scripts/kill-switch.mjs stop  <projectId> <scope>
node scripts/kill-switch.mjs start <projectId> <scope>
node scripts/kill-switch.mjs stop-all                # there is no start-all: start each one you mean to
```

After a stopped function answers once, each backend instance stops invoking it for 5 minutes and answers
`functions_paused` itself (so the throttle alarm calms down). After `start`, calls may stay paused up to 5 minutes; a
deploy of the scope clears that at once.

A deploy never changes reserved concurrency, so a stopped function stays stopped through the studio's deploys. `stop`
also tags the function `purr:stopped` (before the cap), and `start` lifts the cap and then the tag: the sweep never gives
back a function with that tag. The operator's profile needs `lambda:TagResource` and `lambda:UntagResource` on
`purr-fn-*`. A capped function with no tag shows in `status` as "capped, no mark": run `stop` on it again.

**Daily sweep.** Each backend instance sends the deployer the functions every registry names
(`FunctionSettingsStore.hostedOwners`), ten minutes after start and then daily. The deployer (`op: "sweep"`) handles
every other `purr-fn-` function:

- It tags the function `purr:swept` and then caps it to 0, at most 5 in one sweep, so a short list stops a few games,
  not all of them. The tag goes first because it is the sweep's record of what it meant to do: a cap whose tag call
  failed would leave a function that took no calls with nothing saying why, and no later sweep would give it back.
- It deletes the function a day after the tag, and only once it is capped. A tagged function that is not capped (the
  cap after the tag failed) and still named by no registry is capped by the next sweep and tagged again with that
  time, so its day starts when its calls stop; this counts toward the 5.
- If a registry names a tagged function again, it removes the cap (only if there is one) and then the tag, so a
  give-back stopped in between is still tagged and the next sweep finishes it. Whether a function is capped is read
  from `GetFunction`'s reserved concurrency, which the deployer already may call: no IAM change.
- It skips any function changed in the last hour, because a first deploy is published before it is saved.
- It never undoes a cap it did not tag, so a function stopped with the kill switch stays stopped. The kill switch's
  `status` lists such a function as "capped, no mark", and `start` with its project and scope gives it back.
- A function tagged `purr:stopped` is never given back, even one the sweep had capped itself before the operator
  stopped it: when a registry names it again the sweep only takes its own `purr:swept` tag off.
- It reads the tags with `lambda:ListTags` (granted on `purr-fn-*` only). A function whose tags cannot be read is
  skipped, never capped, given back or deleted, and counted as `skipped` in the answer and the backend's log line.

A store that cannot answer means no sweep runs.

**Version reconciliation.** After each deploy is saved, the backend asks the deployer to prune (`op: "prune"`): it
deletes the function's versions older than the newest kept one that no kept version names, at most 50 per call, so
a version whose delete failed after an earlier deploy (a timeout, a throttle) is deleted by the next one. Versions
newer than the newest kept one are left alone: they may belong to a deploy still in flight. It needs
`lambda:ListVersionsByFunction` on `purr-fn-*`. A deployer without `prune` makes the backend delete only the versions
that deploy dropped.

**Deleting a purged project's function.** The backend's teardown of a purged project sends
`op: "deleteFunction"` with `functionName` for each hosted scope it tore down; the name is derived by the backend from
the owner id, and the deployer takes only an exact `purr-fn-<40 hex>` name and no other field (never the deployer, the
builder, a version or an alias). A function already gone answers ok. Otherwise the deployer tags it `purr:swept` and
caps it to 0 (so a delete that fails leaves a function that takes no calls, which the sweep deletes a day after the
tag), then deletes it with `DeleteFunction` and no qualifier, which removes every version and alias. It uses only
grants the deployer already holds on `purr-fn-*` (`GetFunction`, `GetFunctionConfiguration`, `PutFunctionConcurrency`,
`TagResource`, `DeleteFunction`): no IAM change. Where it fails, the sweep no longer names the function, caps it and
deletes it a day later.

**DNS alarm**: `purr-dns-blocked` fires on any query matching the block-all rule group, which means hosted code tried
DNS.

**Cost alarms within the hour** (the budget is hours late and account-wide). All to the `purr-hosting-alerts` topic.
Set when usage was one hosted function, about 77 calls a week, the NAT's busiest hour 0.6 MB out and concurrency at
most 3: each line is roughly 1000 times that and still a small bill.

| Alarm | Fires at |
| --- | --- |
| `purr-nat-bytes-out` | the NAT gateway's `BytesOutToDestination` over 1 GB in an hour (about $0.14 of egress) |
| `purr-hosted-duration` | hosted functions' `Duration` over 3,600,000 ms in an hour (one function busy all hour). Account-wide `Duration` less the builder's and the deployer's: hosted functions are one per scope with no shared dimension, and SEARCH cannot back an alarm |
| `purr-unreserved-concurrency` | `UnreservedConcurrentExecutions` at 80% of the pool hosted functions share (the limit less the builder's and deployer's 5 each) |
| `purr-account-throttles` | any throttle (existing) |

**Cost Anomaly Detection**: monitor `purr-hosting-services` (per service) and subscription `purr-hosting-cost-anomalies`,
mailed to `alertEmail` daily from $5 of impact. The budget `purr-hosting-monthly` alerts at 80% actual and 100%
forecast.

**Abuse watch role** `purr-hosting-abuse-watch` (output `HostingAbuseWatchRoleArn`): a scheduled GitHub workflow in
`watchRepository` assumes it by GitHub OIDC (provider `token.actions.githubusercontent.com`, made by this stack), only
from `repo:<watchRepository>:ref:refs/heads/<branch>` for each of `watchBranches` exactly, audience
`sts.amazonaws.com`. It may `cloudwatch:GetMetricData`, `cloudwatch:ListMetrics` and `ce:GetCostAndUsage`, nothing
else (no logs; add `logs:StartQuery`/`GetQueryResults` on the proxy's log group only if a watch needs them). The
workflow needs `permissions: id-token: write` and `aws-actions/configure-aws-credentials` with `role-to-assume` set to
the output and `aws-region: us-east-1`.

## Monthly cost, and how to bring it down

Estimated from us-east-1 list prices: about **$90-110 a month fixed**, before any function call. Calls cost on top
(Lambda duration, NAT data processing per GB).

| Piece | About | Cheaper option, and what it gives up |
| --- | --- | --- |
| NAT gateway (1) | $33 + $0.045/GB | A NAT instance on a t4g.nano (~$3-4), or the proxy on EC2 with its own Elastic IP and no NAT. You run and patch the instance; one instance is one zone. |
| Proxy NLB | $16 + LCUs | Only needed for PrivateLink. Goes away if the proxy moves into the functions VPC (then the DNS firewall needs an allowlist for the proxy's own lookups instead of blocking everything). |
| PrivateLink endpoint (2 zones) | $15 | One zone: half the price, hosted calls fail if that zone does. Gone with the option above. |
| Lambda API endpoint (2 zones) | $15 | One zone: half. Or the deployer outside a VPC: free, but it then has an internet path. |
| Fargate proxy tasks (2) | $15-18 | Fargate Spot (~70% less, tasks can be taken back with 2 minutes' notice), or one task (no redundancy). |
| Public IPv4 (NAT's EIP) | $3.60 | Needed while the backend allows the proxy by address. |
| Alarms, budget, SNS, CloudTrail management events, flow logs (rejects only) | a few dollars | |

The largest single saving is the NAT gateway. Moving the proxy into the functions VPC removes three lines (NLB,
PrivateLink, and with the deployer moved too, possibly the Lambda endpoint) but changes the network isolation design.

## Design limits

- The execution role's denies are worth checking after any change to it: take the credentials out of a probe
  function and try each action from outside AWS; every one should be refused by the `NothingForTheCode` deny.
- The proxy endpoint is named by one address, in the first zone: if that zone fails, hosted calls fail until it is
  back.
- While the proxy service rolls out a new task definition (max healthy 200%), old and new tasks run together, each with
  1/N of a project's egress caps: for those minutes a project may get up to twice its caps. Not its month's bytes: those
  are counted in `purr-egress-ledger`, which every task, old or new, shares. Tasks may pass a project's month together
  by what they move between two batches (5 s; each tunnel by at most its call's bytes).
- If `purr-egress-ledger` cannot be reached (throttled, an outage, a policy mistake), every task refuses new tunnels
  with 503 (`refused 503 egress_ledger_unavailable` and `egress ledger read|add failed: ...` in the proxy's log, at
  most once every 10 s): hosted calls that reach out fail until it is back. Fail closed on purpose: the month's budget
  is a cost limit, and an unknown count must not mean an unlimited one.
- The backend's credential is a stored access key of `purr-backend-invoker`, not federation.
