# Bifrost model gateway in the Workbench account

> This document is the plan for putting GoodParty's coding harnesses behind a
> single self-hosted model gateway,
> [`maximhq/bifrost`](https://github.com/maximhq/bifrost), running in the
> `goodparty-workbench` account. It records the decisions, the reasoning and
> the few things that still need a human. It changes no infrastructure.

> Today every harness reaches a model provider directly. The container ships
> Fireworks credentials, and the workbench account hands each engineer a
> `WorkbenchAccess` session that invokes Bedrock directly. That means provider
> keys and Bedrock invocations are spread across laptops, containers and
> identity, and there is nowhere to see or cap what the fleet spends. A gateway
> in the middle is one place for routing, credentials, budgets and
> observability.
>
> *(Written before the gateway existed. The Bedrock half of that paragraph is
> now history: `WorkbenchAccess` holds no Bedrock invoke and the gateway's task
> role is the only principal that may call a model. See "Direct Bedrock access
> is gone" below. The Fireworks key is still in the container.)*

This is the gateway's plan. It is the sibling of
[`workbench-account.md`](./workbench-account.md), which is the account's plan
and names "any future shared gateway or metering proxy for those agents" as
something that belongs in the workbench account. Read that first for the
account vocabulary, the SCP and the guardrails this plan has to live under.

## Objective and success criteria

Move coding harnesses off direct provider access and onto one gateway, without
losing the ability to code when the gateway is down.

Success, in the order it should be proven:

1. **One endpoint.** A coding harness reaches a model through
   `https://bifrost.workbench.goodparty.org` with a gateway credential, and
   never with a provider key. `gp-pi`, Claude Code and Codex CLI are the first
   three harnesses to prove it.
2. **One credential model.** A person gets their own gateway virtual key, not
   a Fireworks key and not a Bedrock session. Revoking the key stops that
   person's traffic and nothing else has to be rotated; who gets one, and what
   takes it away, is
   [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md).
3. **Spend per person, visible and capped.** Per-person spend is visible in the
   gateway and attributable, because each key belongs to a person. **The caps
   are per provider**: a per-person Bedrock budget of $1500 per calendar month,
   an Azure budget of $100 per calendar month (added 2026-12-15 with the
   decision-1-1 deployment, serving the Microsoft-Decision-1.1 model; the
   gpt-6-luna decisions deployment followed on 2026-12-16 with the budget
   unchanged), and no budget at all on Fireworks, so
   DeepSeek is uncapped. Those lines live in
   `deploy-workbench/bifrost/vk-mint-template.json` and the reconciler
   converges every key to them
   ([`bifrost-reconciler.md`](./bifrost-reconciler.md), decisions 13 and 18).
   Per-key budgets and rate limits were dropped by agreement on #404; both came
   back once the log store had a quarter of per-key cost data, which is what
   made the numbers evidence rather than a guess, and the deferral is recorded
   in [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), "Deferred". The
   account billing alert is unchanged and still alerts rather than binds.
   A per-*provider* cap has one thing worth knowing: it is bound to the
   provider's name, so a model later served on the uncapped Fireworks provider
   is outside the Bedrock cap.
4. **Metadata only.** Prompt and completion bodies are not persisted by the
   gateway, matching the workbench account's existing Bedrock invocation
   logging posture. See "Observability".
5. **A rollback that does not depend on the gateway.** Direct provider access
   stays in place until the last phase, and a documented break-glass path
   survives it.
6. **No new data boundary.** The gateway runs in the account that already
   exists to keep coding agents away from product and voter data.

Explicitly not a success criterion: high availability. Bifrost OSS is a
single-node product (see "One node, because OSS is one node"), and the
workbench account is deliberately not an SLO-bearing account.

## Where it runs, and why

### The workbench account is this repo's own answer

The account taxonomy in `workbench-account.md` is three buckets: product
environments, operational infrastructure, and the developer inner loop. A
model gateway for coding harnesses is the inner loop. The workbench document's
"What belongs here" lists "any future shared gateway or metering proxy for
those agents" by name, and the infrastructure document's "What belongs here"
excludes "the developer inner loop (that is the workbench account)" in the
same breath. So the placement is not a new decision; it is the one the account
was created to hold.

Two consequences of that placement are worth stating rather than discovering:

- **The workbench SCP binds the gateway, including the pipeline that
  maintains it.** Anything the SCP denies is denied to `pulumi-deploy` and to
  Bifrost. The relevant denies are in "What the policy denies" in
  `workbench-account.md` and in `deploy-org/policies.ts` (`DenyDataStores`,
  `DenyOutsideHomeRegion`, `DenyS3OutsideThisAccount`): `redshift:*`
  (`rds:*` and `dynamodb:*` were carved out for the gateway's database and the
  inference proxy's key table); everything outside `us-west-2` except a
  `NotAction` list of global services plus `bedrock` and `aws-marketplace`;
  and `s3:*` on buckets the account does not own. The gateway needs RDS, so
  the `rds:*` deny is removed in its own small PR before the database is
  created. Everything else the gateway needs — ECS, ECR, ELB, ACM, Route 53,
  CloudWatch, Secrets Manager, KMS — is inside the region and not denied.
- **No product or voter data enters the account.** The gateway must not
  become a way around that. Content logging is off for this reason, not only
  for cost. Relaxing `rds:*` widens what the account can run but not what data
  may live in it; the RDS instance is private and holds gateway configuration
  and request metadata, nothing else.

### One node, because OSS is one node

Bifrost draws its OSS/Enterprise line at clustering. The upstream
`docs/deployment-guides/how-to/multinode.mdx` states it plainly: running
multiple OSS nodes with a Postgres backend is **not supported**, because OSS
keeps provider configs, keys, budgets and usage in memory and does not read
them back; Enterprise synchronizes them with a Raft variant. OSS is sized for
"3,000–5,000 RPS on a single instance", which is orders of magnitude above
this workload.

So the plan is one task, and the only honest HA options are Enterprise
(licensing, out of scope) or a rebuild-and-restore procedure. A second task
behind the same ALB is not a valid configuration and should not be built "just
in case". RDS Multi-AZ protects the database, not the gateway process.

### Compute: ECS Fargate

The gateway is a stateless container once its state is in RDS, so Fargate is
the right shape and the engineer's preference. There is no host to patch, no
EBS volume to snapshot and no SSM host association; the delegate worker's task
definition is the idiom to copy.

Recommended shape, all in `deploy-workbench/` and all taking the explicit
provider that project requires:

- **One `aws.ecs.Cluster`** with container insights enabled.
- **One `aws.ecs.TaskDefinition`**, `requiresCompatibilities: ["FARGATE"]`,
  `networkMode: "awsvpc"`, with the execution role carrying
  `AmazonECSTaskExecutionRolePolicy` plus `secretsmanager:GetSecretValue` on
  the gateway secret, a separate task role, `secrets` injected from Secrets
  Manager, `awslogs` log configuration and `linuxParameters.initProcessEnabled`.
  It runs **two containers**: the Bifrost gateway on 8080 and the
  `oauth2-proxy` sidecar on 4180 (see "Protecting the admin surface"). This
  mirrors `deploy/components/worker.ts`, the delegate's task definition,
  which is the working example in this repo of the same shape.
- **One `aws.ecs.Service`**, `desiredCount: 1`, `launchType: "FARGATE"`,
  registered against both ALB target groups (Bifrost on 8080, oauth2-proxy on
  4180), in the private subnets, with a security group that accepts 8080 and
  4180 only from the ALB security group. The repo has no long-running ECS
  service yet — the delegate dispatches ephemeral tasks — so this is the one
  genuinely new resource, and it should follow the same role and secret
  patterns.
- **Sizing:** 1 vCPU / 2 GB (1024/2048), raised from the 0.5 vCPU / 1 GB
  (512/1024) this started at. Bifrost adds microseconds of overhead and the
  load is per-engineer, but the task turned out not to be idle: see "Sizing was
  raised on measured CPU" at the end of this section. Fargate's valid cpu/memory
  pairs put 1024 CPU at 2048 through 8192 MB, so 1024/2048 is a pair the
  platform accepts.
- **Egress:** the task needs NAT (or VPC endpoints for ECR, Secrets Manager,
  CloudWatch and S3) to pull the image, read secrets, write logs and reach
  the provider APIs.
- **The task role is the Bedrock credential.** Upstream's Bedrock provider
  supports "Inherited AWS Credentials / IAM Role"
  (`docs/providers/supported-providers/bedrock.mdx`), and on Fargate that is
  the task role. No static AWS key is stored anywhere. The role is scoped to
  the model list in `utils/bedrock-models.ts`, plus the one account-wide read
  that renders the provider's model list — `bedrock:ListFoundationModels`,
  which Bedrock gives no resource type to scope and which the dashboard's
  provider page needs — and the SCP's existing `bedrock` exemption keeps
  cross-region profile calls working. That exemption is what makes a `global.`
  profile usable at all: blocking any one destination region fails the request
  outright, so the region deny has to leave the whole service alone (see
  "Inference residency").

Alternatives considered and not chosen: the EC2 + EBS + DLM host pattern in
`deploy-infrastructure/agent-swarm.ts` (the engineer's direction is Fargate,
and RDS removes the reason that pattern exists), and ECS on EC2. Neither is
needed.

**Sizing was raised on measured CPU.** The 0.5 vCPU / 1 GB above was the
starting point, chosen per the upstream ECS guide as the smallest valid Fargate
pair and as a one-line change if the load needed more. The load did need more.
CloudWatch over the 14 days to 2026-11-06, with task CPU a percentage of the
task's 512 units (448 of which Bifrost reserved), showed the median task idle at
p50 1.3% and p95 21%, but daily maxima landing on the ceiling exactly:
100.31% on 2026-11-03, 100.25% on 2026-11-05 and 2026-11-06, 99.57% on
2026-10-24, 100.00% on 2026-10-25, with 3 of 864 five-minute buckets at or above
90% and 4 at or above 75%. Those moments line up with the load balancer's 5XX
bursts (54 at 2026-11-03 16:03-16:33, 58 at 2026-11-04 16:38, 44 at 2026-11-06
08:43-08:48) while target 5XX was zero over the last two days: the application
never returned an error, the load balancer gave up on a briefly pinned task.
Traffic grew about 15x across the window (77 requests on 2026-10-28 to 6,791 on
2026-11-04) without CPU following it up, so this was peak densification rather
than steady saturation. Memory was the healthy dimension — p50 12%, daily maxima
28-32% since 2026-11-01, no sawtooth and no upward creep — and is doubled
anyway, to keep the container reservations a valid Fargate pair and the memory
tripwire far below the limit rather than a few MiB under it. Doubling CPU puts
the observed ceiling at roughly 50% of the task, which is the headroom the
requirement was about: the size has to keep developers from being disrupted, not
postpone the same bursts. The service deploys stop-before-start
(`minimumHealthyPercent: 0` / `maximumPercent: 100`, because two OSS Bifrost
processes against one database is the multi-node configuration upstream does not
support), so the task-size change lands as a brief restart rather than a rolling
deploy.

Sizing up is the only vertical lever here. OSS Bifrost keeps provider configs,
keys, usage and budgets in memory and does not support multi-node, so there is
no scale-out to reach for and `desiredCount` stays 1.

### State: RDS Postgres

Bifrost's `config_store` (providers, virtual keys, teams, budgets) and
`logs_store` (request records) both go in RDS for PostgreSQL, which is the
robust answer and the engineer's direction. Details, backup and upgrade are in
"Persistence, backup and upgrade".

This needs the one SCP change:

- **Prerequisite PR:** remove `rds:*` from `DenyDataStores` in
  `deploy-org/policies.ts`. The grant to `github-actions-org-deploy` is
  already scoped to the `Workbench` OU (`ServiceControlPolicyAttachment` and
  `ServiceControlPolicyListingForTarget`), so no grant PR is needed in front
  of it; the policy edit applies through `deploy-org.yml`. `redshift:*` stays
  denied (`dynamodb:*` was later carved out for the inference proxy's key
  table). This is a deliberate change to the account's data
  boundary, so it is reviewed as one, and the `DenyS3OutsideThisAccount`
  statement that keeps a coding agent off the management account's buckets is
  untouched.

SQLite remains a local-development fallback only; it is not the deployed
store.

### The repository facts this plan is built on

Cited so the next session can check them rather than trust this document:

| Fact | Source |
| --- | --- |
| Workbench account `024901689212`, `us-west-2` | `utils/accounts.ts`, `docs/workbench-account.md` |
| Pulumi project `deploy-workbench/`, stack `organization/workbench/main` | `deploy-workbench/Pulumi.yaml`, `deploy-workbench/index.ts` |
| CI deploy role `github-actions-workbench-deploy`, workflow `.github/workflows/deploy-workbench.yml` | `.github/workflows/deploy-workbench.yml` |
| Explicit provider, `allowedAccountIds`, default provider disabled | `deploy-workbench/index.ts`, `deploy-workbench/deploy.sh` |
| SCP denies `redshift` (`DenyDataStores`; `rds` and `dynamodb` carved out), non-`us-west-2`, cross-account S3 | `deploy-org/policies.ts`, `docs/workbench-account.md` "What the policy denies" |
| ECS Fargate task-definition idiom (execution role, task role, secrets, awslogs) | `deploy/components/worker.ts`, `deploy/index.ts` |
| oauth2-proxy + email-allowlist precedent | `agent-swarm/host/docker-compose.yml`, `agent-swarm/host/allowed-emails.txt`, `agent-swarm/README.md` "Google login" |
| Account budget `workbench-monthly-spend` | `deploy-workbench/index.ts` |
| Bedrock invocation logging, metadata only, 365-day retention | `deploy-workbench/index.ts` |
| Identity Center `WorkbenchAccess`/`Engineers`, `AdministratorAccess`/`Admins` | `deploy/components/identity-center.ts`, `docs/workbench-account.md` |
| Virtual-key admin routes and their search semantics at the pinned tag | `transports/bifrost-http/handlers/governance.go`, `framework/configstore/rdb.go`; the facts are collected in `docs/bifrost-virtual-keys.md` |
| An engineer's container identity is `assumed-role/AWSReservedSSO_WorkbenchAccess_<hash>/<email>` | `aws sts get-caller-identity` in the container; `docs/bifrost-virtual-keys.md` |
| Secrets live in Secrets Manager, written out of band | `docs/workbench-account.md` (`gp-pi/brave-search`, a leftover with no reader and, since 2026-12-14, no grant either), `deploy-infrastructure/agent-swarm.ts` (`DELEGATE_SWARM`) |
| Delegated DNS subzone pattern | `deploy-infrastructure/dns.ts`, `deploy/components/infra-zone-delegation.ts` |
| Delegate image push to ECR | `.github/workflows/deploy.yml` (`delegate-worker`) |

The workbench account has only the default VPC today, and no Route 53 hosted
zone. The plan creates the network it needs; see "VPC" below. The
infrastructure account's `vpc-0930cabea81245d01` /
`subnet-0184e0f40b440ab13` are hardcoded in
`deploy-infrastructure/agent-swarm.ts` and belong to that account, not this
one.

## Network, TLS and ingress

### VPC

The workbench account has only the default VPC. The plan creates what it
needs during implementation rather than treating the network as an open
question:

- Two public subnets across two availability zones for the ALB.
- Two private subnets across the same two zones for the Fargate task and the
  RDS instance, with NAT egress (or VPC endpoints) for the task.
- A DB subnet group spanning the two private subnets, which RDS requires.
- Security groups: ALB → task on 8080, task → RDS on 5432, and nothing
  inbound to the task or the database from anywhere else **except the named
  exceptions below**. Both are group references and never CIDRs, so neither
  admits an address; DNS is not a control and the rule is.

  The task's 8080 ingress is widened twice, by the two VPC-internal callers of
  the admin API: the virtual-key mint and the reconciler. `/api` through the ALB
  is behind oauth2-proxy and Google SSO, which a Lambda cannot pass, so they
  reach the task directly. `bifrost-vk-mint.ts` and `bifrost-vk-janitor.ts` own
  those rules.

  **The usage export adds the database's first two exceptions.** Both are
  readers of the gateway's `logs` table, and until they existed the database
  group admitted one principal: the gateway's own task.

  - The export function holds `SELECT` on **29 named columns**, granted at
    column level in Postgres, so the projection holds at the source and cannot be
    widened to a payload column by a careless query. It cannot write.
  - The bootstrap function, which creates that role and then exists to be
    removed, runs as the master user. It is invoked on **every** workbench deploy
    and returns without touching anything once the export's own secret holds a
    password, so it provisions once and no-ops after that. That is the reason its
    *resource* is temporary rather than a standing part of the deployment: while
    it exists, a deploy gives the master credential a path into the database, and
    removing it is what closes that path for good.

  Neither may read a request or response body: the 29 columns exclude
  `input_history`, `output_message`, `raw_request` and the rest of the payload
  set, and the column-level grant is what enforces that rather than the query
  text. Content logging being off in the gateway is a setting; the grant is a
  permission, and the second is what survives a change to the first.

A new VPC with a private/`/24`-per-AZ layout is the default plan. Using the
default VPC is acceptable for a first apply if it is faster, but the end state
above is the one to build toward, and the SCP's region and cross-account S3
denies do not interfere with any of it.

### TLS and DNS

- An internet-facing Application Load Balancer, HTTPS listener on 443 with an
  ACM certificate in `us-west-2`. No HTTP listener and no port 80: the port is
  closed, because on the inference routes a redirect-to-HTTPS listener turned
  Bifrost's trailing-slash `301 Location: http://…` into a cleartext round trip
  that carried the virtual key. `ingress.ts` records the chain. Two target
  groups: Bifrost on 8080 (health check `/health`) and oauth2-proxy on 4180
  (health check `/ping`).
- A Route 53 alias record for `bifrost.workbench.goodparty.org` pointing at
  the ALB.
- The workbench account owns no zone today, and review settled on giving it
  one. The repo's pattern is a delegated subzone: the infrastructure account
  owns `infra.goodparty.org`, created in `deploy-infrastructure/dns.ts` and
  delegated from the management account by the NS record in
  `deploy/components/infra-zone-delegation.ts`. The workbench account gets the
  same treatment — a `workbench.goodparty.org` zone in `deploy-workbench/`,
  delegated by one NS record added to `deploy/` in the management account.
  `bifrost.workbench.goodparty.org` is then a record the workbench stack owns.
- Reusing `infra.goodparty.org` is rejected: that zone is documented as
  "shared by every service in this account" (the infrastructure account), and
  a workbench record in it would need cross-account Route 53 write or a
  management-account PR for every name. A second delegated subzone is one NS
  record ever.

The NS delegation is the only management-account change this plan needs, and
it is a cross-project dependency in the sense of "Cross-project dependencies"
in `workbench-account.md`: the NS record must exist before ACM validation can
succeed.

### How a coding harness reaches it

Harnesses speak to provider-shaped paths on the same host, which is what makes
Bifrost a drop-in:

| Harness | Base URL | Credential header |
| --- | --- | --- |
| Claude Code / pi (Anthropic shape) | `https://bifrost.workbench.goodparty.org/anthropic` | `ANTHROPIC_AUTH_TOKEN` (virtual key) |
| Codex CLI | `https://bifrost.workbench.goodparty.org/openai/v1` | `OPENAI_API_KEY` (virtual key) |
| OpenCode | `https://bifrost.workbench.goodparty.org/openai` | virtual key |
| Gemini CLI | `https://bifrost.workbench.goodparty.org/genai` | `x-goog-api-key` (virtual key) |
| Cursor | `https://bifrost.workbench.goodparty.org/cursor` | OpenAI-compatible API key (virtual key) |

The upstream `docs/quickstart/cli/coding-agents.mdx` (fetched from the
`main` branch, which is ahead of the pinned tag on this page) documents a
`bifrost` CLI that launches these harnesses against a context and a
credential, and `bifrost configure claude|codex` writes the endpoint and
virtual key into the harness's own config with an `unconfigure` that restores
the previous files. That is the intended ergonomics, and it is also the
migration tool: a harness is moved by configuration, not by code.

How the credential actually reaches an engineer's machine and the `gp-pi`
container is deliberately **not designed here**. Review settled on proving the
gateway out first and closing that loop afterwards; see "Migration", phase E.

### Public, with virtual keys

Review confirmed the public shape: an internet-facing HTTPS endpoint with
virtual-key enforcement, because it works from anywhere a harness runs,
including the cloud container, without depending on private-network
reachability. The threat model to weigh is not "can someone reach port 443";
it is "can someone get a virtual key", and the key is the control.

Inference paths (`/v1/*`, `/anthropic/*`, `/openai/*`, `/genai/*`,
`/cursor/*`) are open at the network layer and gated by virtual keys, and
`/health` is open and unauthenticated because the ALB's health check cannot
present a credential.
Everything else — the dashboard, `/api/*`, `/metrics` and every other route the
gateway registers — is behind `oauth2-proxy`. The rule table in "Protecting the
admin surface" is the authoritative list, and the commentary there records the
route enumeration it was checked against at the pinned tag.

**Revised decision: Bifrost's own dashboard auth is off.** The earlier version
of this plan kept `governance.auth_config` enabled and had the sidecar inject
the shared admin Basic credential, on the claim that a human would then meet
only Google SSO. That claim was wrong in an important way: the dashboard's
gate is a **session cookie**, not a per-request credential, so the injected
Basic header authenticated the proxy's requests rather than a person, and
every allowlisted address still acted as the same admin. The decision is
`is_enabled: false`: oauth2-proxy plus the committed email allowlist is the
only gate on the admin surface, and the edge invariant — no route reaches
Bifrost directly except the enumerated inference prefixes and `/health` — is
what keeps that true. The admin username and password references stay in
`config.json` and the setup token stays, because a store with auth disabled
needs proof of operator control before auth can be turned back on; the section
below is the detail.

### Protecting the admin surface

Bifrost OSS protects its dashboard and management API with a single
admin username and password (`governance.auth_config` in
`docs/deployment-guides/config-json/governance.mdx`). It has **no native
OIDC/SSO in OSS**: OAuth 2.0/OIDC user provisioning, SCIM, role mapping and
the ALB identity-aware-proxy integration are all Enterprise
(`docs/enterprise/user-provisioning.mdx`,
`docs/enterprise/auth-proxy/aws-alb.mdx`; the OSS
`features/sso-with-google-github` page is a "Coming soon" stub). The decision
is to put `oauth2-proxy` in front of the admin paths, following the pattern
`agent-swarm` already runs, rather than an ALB `authenticate-oidc` action.

**Shape: a sidecar in the Bifrost task, not a second ECS service.**
`oauth2-proxy` runs as a second container in the same Fargate task, listening
on 4180 while Bifrost listens on 8080. The ALB routes the admin paths to 4180
and the inference paths to 8080. One task means one lifecycle, no second
service to pay for, and no service discovery: the two containers share the
task network namespace, so oauth2-proxy proxies to `http://127.0.0.1:8080`
with no hop back through the ALB. A separate small ECS service buys nothing
here, because the gateway is single-node OSS and the two containers restart
together either way.

**Routing, and the edge invariant.** The listener rules are:

- `/oauth2/*` → oauth2-proxy (login start, Google callback, sign-out).
- `/` and `/api/*` → oauth2-proxy, so a browser or a script is authenticated
  before Bifrost sees the request.
- The five inference prefixes (`/v1/*`, `/anthropic/*`, `/openai/*`,
  `/genai/*`, `/cursor/*`) → Bifrost directly, so a harness never meets a
  browser redirect.
  Every route under them is gated by a virtual key: the governance plugin's
  `Evaluate` is the funnel every request pipeline passes through, and
  `client.enforce_auth_on_inference: true` makes a missing or unknown key a
  `401` before any provider call (`plugins/governance/main.go`,
  `"virtual key is required"`).
- `/health` → Bifrost directly, unauthenticated. **This is the one allowed
  exception**, and it is allowed because the ALB target group's health check
  is a machine that cannot authenticate; Bifrost whitelists the path itself, in
  both its auth middleware and the OSS setup lock.
- Everything else falls through to oauth2-proxy, which is the HTTPS listener's
  **default action**. That is the half that keeps the failure direction closed:
  a route added at the next Bifrost bump is behind the proxy unless someone
  adds a rule for it.

`/metrics` is deliberately not a direct rule. It used to be, on the strength of
Bifrost's own basic auth; with that auth off the endpoint would have no
credential at all, so the rule was removed rather than left for a future
scraper to inherit as public. Nothing scrapes it yet (metrics wiring is phase 3
item 15), so the cost today is zero. A machine scraper **cannot** authenticate
through Google SSO, so the future scraper has to read `/metrics` over loopback
from a sidecar in the task — not over the ALB, where the default action sends
it to the proxy's sign-in flow.

At `transports/v2.4.0` — the tag this list was read at; the pin is now `v2.9.2`
and the list has not been re-walked at it — the routes Bifrost registers are
`/api/*`, `/v1/*`,
`/anthropic/*`, `/openai/*`, `/genai/*`, `/cohere/*`, `/litellm/*`,
`/langchain/*`, `/pydanticai/*`, `/bedrock/*`, `/typesafe/*`, `/cursor/*`,
`/azure/*`, the eight `*_passthrough/*` prefixes (`openai`, `anthropic`,
`genai`, `azure`, `bedrock`, `runware`, `sagemaker`, `chatgpt`), `/relay/*`,
`/mcp` and `/mcp/{slug}`, `/agents/a2a/*`, `/ws`, `/realtime`, `/.well-known/*`,
`/oauth2/{authorize,register,token}`, `/robots.txt`, `/` and `/{filepath:*}`,
`/metrics` and `/health` (`transports/bifrost-http` route registrations at
`transports/v2.4.0`). Three of those are new since the table was first read at
`v2.3.0`: `/azure/*` (the Azure AI Speech and Azure OpenAI paths of a resource
base URL), `/relay/*` (Relays, `relay/{endpoint}/{path}`) and
`/sagemaker_passthrough/*`. The
per-route table, and which credential each route carries, is in the pull
request that made this change; the only ones any rule sends to Bifrost are the
inference prefixes and `/health`, and `deploy-workbench/ingress.test.ts` fails
if a rule adds another.

None of the three is reachable from the internet: the HTTPS listener's default
action is oauth2-proxy, and the only rules that forward straight to Bifrost are
the five inference prefixes plus `/health` (`ingress.ts`). `/azure/*` and
`/relay/*` therefore land on the proxy's sign-in flow, and
`/sagemaker_passthrough/*` does too — none of them is in the inference rule's
path patterns, which are enumerated rather than wildcarded for exactly this
reason. `/relay/*` is additionally only mounted when at least one relay is
configured (`server.go`, `if s.relays != nil`), and this deployment configures
none.

**Configuration**, following `agent-swarm/host/docker-compose.yml` where the
options survive:

- Google as the provider, with the Google Cloud OAuth consent screen set
  **Internal**, so only `goodparty.org` accounts can sign in at all. The
  provider block lives in the sidecar's alpha configuration (see below), not in
  an environment variable: `provider` is one of the options alpha format
  removes.
- `OAUTH2_PROXY_AUTHENTICATED_EMAILS_FILE: /etc/oauth2-proxy/allowed-emails.txt`,
  backed by a file committed under `deploy-workbench/` (for example
  `deploy-workbench/bifrost/allowed-emails.txt`), one address per line, the
  same shape as `agent-swarm/host/allowed-emails.txt`. Granting and revoking
  access is a PR to that file. The stock oauth2-proxy image has no inline
  email-list flag — `--authenticated-emails-file` is the only form (upstream
  issues #968 and #3391) — so the file reaches the container in a derived
  image: a Dockerfile under `deploy-workbench/bifrost/` whose `FROM` is the same
  pinned digest `agent-swarm` uses
  (`quay.io/oauth2-proxy/oauth2-proxy:v7.15.5@sha256:8498b0d0ef0a7b29686414000a08aee467f02d0299c9ed1e006a8f33fc017916`)
  and whose `COPY` puts the allowlist at that path. CI builds and pushes it
  beside the Bifrost mirror, and Pulumi references it by digest, so a change to
  the list is a reviewed PR and a new digest.
- The upstream is Bifrost in the same task (`http://127.0.0.1:8080`), not the
  swarm's `static://202`: the swarm's Caddy forwards and oauth2-proxy only
  gates, while here the proxy is the reverse proxy for the admin surface. The
  two containers share the task network namespace, so this is a loopback hop
  with no round trip through the ALB.
- The three secrets — `OAUTH2_PROXY_CLIENT_ID`,
  `OAUTH2_PROXY_CLIENT_SECRET`, `OAUTH2_PROXY_COOKIE_SECRET` — go in Secrets
  Manager and reach the sidecar as `secrets`, written out of band the way
  `agent-swarm/host/fill-secrets.sh` writes the swarm's `DELEGATE_SWARM`
  secret. The swarm's `render-env.sh` refuses a partial set; the task
  definition carries all three or none, and the deploy fails closed if the
  admin surface is enabled without them. The client pair is still a secret
  even though the provider moved into the alpha file: alpha config substitutes
  `${OAUTH2_PROXY_CLIENT_ID}` and `${OAUTH2_PROXY_CLIENT_SECRET}` at load time.
- The rest of the swarm's settings carry over as environment variables, since
  all of them survived into the core option set: `OAUTH2_PROXY_REVERSE_PROXY:
  "true"`, `OAUTH2_PROXY_COOKIE_SECURE: "true"`,
  `OAUTH2_PROXY_COOKIE_SAMESITE: lax`, `OAUTH2_PROXY_COOKIE_EXPIRE: 168h`,
  `OAUTH2_PROXY_COOKIE_REFRESH: 1h`,
  `OAUTH2_PROXY_SKIP_PROVIDER_BUTTON: "true"`,
  `OAUTH2_PROXY_WHITELIST_DOMAINS: bifrost.workbench.goodparty.org`, and
  `OAUTH2_PROXY_REDIRECT_URL:
  https://bifrost.workbench.goodparty.org/oauth2/callback`.

**Bifrost's own login is off, and the OSS setup lock is satisfied by the
sidecar.** `governance.auth_config.is_enabled` is false in `config.json`, so
there is no shared admin login to answer and no password on the human path.
That is not the same as "the API is open" at `v2.3.0` (still true at `v2.4.0`),
and this is the detail
a future session will otherwise get wrong:

- The OSS server installs `SetupLockMiddleware` whenever dashboard auth is not
  active — no admin account, *or* an admin account with auth disabled — and it
  refuses every non-public `/api` call that does not carry the operator's setup
  token in `X-Bifrost-Setup-Token` (or the HttpOnly setup-session cookie minted
  from it) (`transports/bifrost-http/handlers/middlewares.go`,
  `SetupLockMiddleware` and `isAPIRouteWhitelisted`). The dashboard's loader
  asks `GET /api/session/is-auth-enabled`, sees `setup_required: true`, and
  renders the setup page — a *second prompt* — unless an API call with the
  cookie or header succeeds.
- So the sidecar still injects one header, and it is the setup token rather
  than a Basic credential: `injectRequestHeaders` sets
  `X-Bifrost-Setup-Token` from `BIFROST_SETUP_TOKEN`, which the task definition
  already injects into the sidecar from `bifrost/gateway`. A human who passes
  Google SSO lands on the dashboard; nothing is typed a second time.
- The token is what proves operator control for re-enabling auth (`PUT
  /api/config` with an `auth_config` block). It is held by the deployment, not
  by a person: it never reaches a browser, and a client-supplied header of that
  name is stripped before the injected one is set. `bootstrap.sh` already sends
  the same header for the first-admin claim and is a no-op once an account
  exists with auth disabled, so the two paths agree.
- The entrypoint wrapper that used to compute `base64(admin_username:
  admin_password)` was removed with the credential it encoded. It was genuinely
  dead weight: with auth off nothing consumes a Basic header, the value the
  setup lock needs is already an environment variable, and the wrapper's Go
  stage, tests and `go.mod` were maintained only for that. Two things break if
  it were left in place — the header it computes would authenticate nothing,
  and the setup lock would still 401 every `/api` call behind the proxy, so
  every allowlisted human would meet the setup page. The alpha configuration
  stays: with `--alpha-config` in use, `provider`, the upstreams and the listen
  address are removed core options and are defined nowhere else.
- The admin username and password `env.` references stay in `config.json`.
  `loadAuthConfig` still hashes the password and writes the admin account at
  boot, which is the account re-enabling auth acts on; removing the references
  would make re-enabling auth a config-shape change with no credential to
  re-enable. Nothing authenticates with them while auth is off.

Three details of the injection, all of them properties of oauth2-proxy v7.15.5
and its alpha format rather than choices of ours, checked against the pinned
image's source:

- The header is **stripped then set**. `PreserveRequestValue` defaults to
  false (`pkg/apis/options/header.go`), so the injector removes any
  client-supplied header of that name before adding its own
  (`pkg/middleware/headers.go`, `newStripHeaders`/`injectRequestHeaders`). A
  caller cannot smuggle a token upstream.
- The value comes from the environment, not the file:
  `secretSource.fromEnv`. The configuration reference for `SecretSource` lists
  `value` (base64), `fromEnv` and `fromFile`, and oauth2-proxy validates the
  `fromEnv` source against a non-empty variable before it will start
  (`pkg/validation/common.go`, `validateSecretSourceEnv`).
- `--alpha-config` is not additive-only. Options the alpha format absorbed are
  *removed* when it is used (`docs/docs/configuration/alpha_config.md`,
  "Removed options"): `provider`, `client-id`, `client-secret`, `upstream`,
  `http-address`, `set-xauthrequest` and `pass-user-headers` among them. So
  the provider, the upstream and the listen address live in
  `deploy-workbench/bifrost/alpha-config.yaml`, and those environment
  variables are gone from the task definition rather than left in place — a
  removed option is silently ignored, which is the kind of failure that looks
  like it deployed. Everything not in that list (the allowlist path, the
  redirect URL, the whitelist domain, the cookie settings, `reverse-proxy`)
  survived into the core option set and still loads from `OAUTH2_PROXY_*`.
  `pass-user-headers` and `set-xauthrequest` are dropped instead of ported:
  Bifrost reads none of the `X-Forwarded-*` or `X-Auth-Request-*` headers, and
  the only header this deployment needs is the setup token.

**Fail-closed.** A task that cannot present the setup token must not run, and
the layers are now:

1. The ECS agent resolves `BIFROST_SETUP_TOKEN` from `bifrost/gateway` before
   the container starts, so a missing key is a task that never starts.
2. oauth2-proxy itself refuses to start when the `fromEnv` variable is empty
   (`pkg/validation/common.go`, `validateSecretSourceEnv`).
3. `--alpha-config` is what supplies the provider, the upstreams and the listen
   address at this tag, so a task definition that dropped the flag gets a proxy
   that refuses to start rather than one that serves the admin paths
   unconfigured.
4. If all of that were bypassed, the direction is still closed: Bifrost's setup
   lock answers `401` or `403` rather than opening `/api`, which is the failure
   the previous design could not fall back on.

The sidecar is `essential: true`, so any of the first three takes the task with
it. That is the intended failure: a gateway whose admin surface has no door is
worse than a task that visibly will not stabilize.

**Risk, and the rollback.** `injectRequestHeaders` is alpha configuration: its
structure may change between minor releases (upstream's own warning, and the
flag's help text), and the wrapper is gone so the injected value is a
single `fromEnv` reference. The pin is what contains that — the digest in
`deploy-workbench/bifrost/Dockerfile` and `oauth2-proxy-image.ts` — and the
image tag is content-addressed over the allowlist, the Dockerfile and the alpha
file, so no input can change under a fixed tag. The image build also runs
`oauth2-proxy --config-test` over the baked alpha file in a stage of its own,
with dummy values including a dummy `BIFROST_SETUP_TOKEN`, so a bump that
renames or removes a key fails the build rather than the deploy: at this tag an
unknown alpha key is an error at container start (`ErrorUnused` in
`pkg/apis/options/load.go`), which would drain the running task and then refuse
to start the new one. The rollback is a `config.json` change, not an image
rollback: set `governance.auth_config.is_enabled: true` and the shared admin
login is back, with the injected setup-token header ignored by
`APIMiddleware` because auth is active. That is a working state rather than an
outage — Google SSO and the allowlist still gate the surface — which is why
this is a rollback rather than a redesign.

**What SSO here is not.** Every allowlisted address signs in and then acts as
the one shared Bifrost admin. There is no per-person attribution in Bifrost's
audit records, no per-person role, and no way to revoke one person without
editing the allowlist — turning the shared password off does not create a user.
That needs Enterprise. A plugin cannot supply it at
this tag either, which the earlier version of this section got wrong: the
plugin interfaces at `v2.4.0` are LLM, MCP, A2A, HTTP-transport and
observability (`core/schemas/plugin.go`), and nothing in that list can
authorise a dashboard or management call — the transport plugin phases are
appended to `inferenceMiddlewares` only (`server.go`), so a plugin can supply
or translate a credential for a model request but is not in the path of
`/api/*`; and the shared-object loader goes through Go's
`plugin.Open` (`framework/plugins/soloader.go`), which cannot load into the
pinned image's `/app/main` — a statically linked executable
(`-extldflags '-static'`) with no dynamically linked Go runtime to share. So the
allowlist plus the proxy is the
whole of what this design gets, and per-person attribution stays an
Enterprise question.

**That is about the admin surface, not about inference.** A model request is
attributable to a person because it carries that person's own virtual key
([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md)), so "who spent what"
does not need Enterprise. What Enterprise would add is a per-person identity
for *dashboard actions* — who changed a provider, who edited a budget — which
is a different question and not the one the cost record answers.

**Prerequisite, manual.** A Google Cloud OAuth client of type Web
application, consent screen Internal, redirect URI
`https://bifrost.workbench.goodparty.org/oauth2/callback`. This is the same
console step `agent-swarm/README.md` documents under "Google login", and it
is the one part of this that cannot be a PR.

**The tradeoff, stated plainly.** The allowlist is a **separate list** from
the Identity Center `Admins` group. `sheriff` mutates `Admins` membership at
runtime (`docs/sheriff.md`), so the two will drift: someone granted admin
through sheriff is not automatically on the Bifrost list, and someone removed
from `Admins` keeps Bifrost admin until the allowlist PR lands. The owner of
the Bifrost admin list is **jagoda for now**, matching the virtual-key
issuance owner; aligning it with `Admins` is a follow-up decision this plan
deliberately does not make. See "Open questions".

**Why not the alternatives.**

- **ALB `authenticate-oidc`.** It authenticates but cannot authorize by
group, and ALB listener rules cannot match claims; they only forward
`x-amzn-oidc-data` and friends to the target, and Bifrost OSS cannot read
those claims. Restricting to an admin group would have to happen at the IdP
by scoping the OAuth app, a weaker and less visible control than a file in
this repo.
- **Google group membership** (`--google-group`) would need a Workspace
service account with domain-wide delegation, which `agent-swarm` explicitly
declined (`agent-swarm/README.md`, "Google login": "would need a Workspace
service account with domain-wide delegation, which we chose not to create").
The email allowlist is the pattern that avoids that.
- **AWS Verified Access with Identity Center as the trust provider** *would*
read the `Admins` group natively, which is the only option that removes the
drift, but it costs roughly $0.27/hr per endpoint (about $200/month) plus
per-GB processing. Kept as a documented future option rather than built.
- **Reading Identity Center groups in oauth2-proxy** is not possible: there
is no Identity Store provider and no generic external-authorizer hook, so the
allowlist cannot be made to track `Admins` in place.

## Configuration as code

Review asked whether the configuration can be managed with IaC. It can, and it
should, in the repo's existing idiom. There are three layers, and only the
third holds secret values:

1. **Infrastructure is Pulumi.** The VPC, ALB, ACM certificate, Route 53
   record, ECS cluster, task definition, ECS service, RDS instance, security
   groups, IAM roles, log group and secret *containers* are all resources in
   `deploy-workbench/`, taking the explicit provider that project requires.
   This is the same project that already holds the account's budget and
   Bedrock logging configuration in `deploy-workbench/index.ts`.
2. **Bifrost's own configuration is a file in the repo.** A non-secret
   `config.json` lives under `deploy-workbench/` (for example
   `deploy-workbench/bifrost/config.json`) and holds the providers, the
   client settings, and the `governance` block — teams and virtual keys, and
   budgets when there are any — with an `env.` reference everywhere a secret
   would otherwise be.
   Pulumi stores it as a plain SSM `String` parameter (`/bifrost/config`) and
   injects it as `BIFROST_CONFIG`; the container entrypoint writes it to
   `/app/data/config.json`, which is the shape the upstream ECS guide
   documents. A change to it is a reviewed PR, not a console edit.
   `String`, not `SecureString`: the file is committed here, so encrypting the
   deployed copy protects nothing, while it would hide the configuration
   production is running from the reviewers who would diff it, and it would
   put `kms:Decrypt` on the account's `aws/ssm` key in the ECS agent's policy.
   No secret lives in the file — every credential in it is an `env.` name
   resolved from Secrets Manager, and the database password reaches the task
   through `secrets` — which `deploy-workbench/bifrost/config.test.ts`
   checks: no credential-shaped literal, and every `env.` name is one the
   deployment actually provides. The mechanism, including a digest of the
   file's contents carried in the task definition so an edit rolls the task,
   is documented in `deploy-workbench/bifrost/README.md`.

   **Amended 2026-11-04:** "an edit rolls the task" is no longer true of the
   whole file, and this paragraph is the one that used to say so. As of step 1
   of [`bifrost-reconciler.md`](./bifrost-reconciler.md) the digest covers only
   the boot-only subset, so an edit to the live subset — a provider alias, a
   model list, a weight — reaches the running task without a new revision and
   without a restart. A `config_store`, `logs_store`, `encryption_key` or
   `providers.*.keys[].value` edit still rolls the task, which is the same
   restart the entry above describes. The README's digest section carries the
   current split, and "Persistence, backup and upgrade" says the same thing in
   the availability section above.
   `source_of_truth: "config.json"` makes the file authoritative for the
   sections it declares, so a redeploy converges to the repo instead of
   preserving UI drift; the upstream "missing vs empty" caveat in
   `docs/deployment-guides/config-json/source-of-truth.mdx` is the thing to
   watch (an omitted section is left alone, an empty one prunes).
3. **Secrets are in Secrets Manager, written out of band.** Provider keys
   (`FIREWORKS_API_KEY`, and any other provider), `BIFROST_ENCRYPTION_KEY`,
   the admin credential and any virtual-key value declared in the file
   (`VK_*`) are secret values. Pulumi creates the secret containers and the
   read grants; the values are written out of band with the same procedure
   `DELEGATE_SWARM` uses (`deploy-workbench/bifrost/fill-secrets.sh` and
   `agent-swarm/fill-secrets.sh`). The older `gp-pi/brave-search` secret is
   the other example, but it is a leftover rather than a model to copy: nothing
   has read it since 2026-12-09, and its read grant was retired on 2026-12-14
   (`docs/workbench-account.md`, step 18), leaving the unread container awaiting
   its own out-of-band deletion. There is no grant left in this repository to
   point at it. Nothing secret is committed, and nothing secret appears in this
   document. A **per-person** key does not
   use this layer at all: it is created through the admin API and its value
   lives in Bifrost, which returns it, so there is no secret for anyone to
   write ([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md)).

The oauth2-proxy admin allowlist is a fourth repo file,
`deploy-workbench/bifrost/allowed-emails.txt`, baked into the sidecar image
rather than injected at runtime; it is described under "Protecting the admin
surface".

The `governance` block supports `value: "env.VK_ENGINEER"` on a virtual key
(`docs/deployment-guides/config-json/governance.mdx`), which is what makes the
structure code and the token a secret: the key's id, provider/model scope and
team live in the file; the `sk-bf-*` value comes from Secrets Manager. Teams,
and budgets when there are any, are declarative in the same block. Rotating a
declared key is
changing one secret value, not editing the file. This is the mechanism for a
key that is *declared* — a shared caller, not a person: per-person keys are
minted and stored in Bifrost, so they appear in neither the file nor Secrets
Manager ([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md)).

## Provider configuration

Bifrost takes providers from `config.json` and its config store. Provider keys
are referenced by name, never written down here or in git.

- **Fireworks** is the provider the fleet uses today. Upstream supports it as
  an OpenAI-compatible provider
  (`docs/providers/supported-providers/fireworks.mdx`), including
  `use_anthropic_endpoints` for harnesses that speak the Anthropic Messages
  shape. The key is `env.FIREWORKS_API_KEY`, injected from Secrets Manager,
  and the config allows only the models the fleet actually uses rather than
  `*`. It is pinned to Fireworks' US-only Serverless endpoint and US router
  ids; see "Inference residency" below.
- **Bedrock** is the second provider. Upstream supports inherited IAM-role
  authentication (`docs/providers/supported-providers/bedrock.mdx`), and on
  Fargate that is the ECS task role, so no static AWS key is stored anywhere.
  The task role is scoped to the model list in `utils/bedrock-models.ts` for
  invoking, and holds `bedrock:ListFoundationModels` on `*` for the model list
  itself: Bifrost's provider renders that page from a signed
  `GET /foundation-models` (AWS's `ListFoundationModels`) and not from the key
  list, so an invoke-only role serves inference and shows the provider warning
  where the models should be. Bedrock defines no resource type for that action,
  which is the one wildcard in the role. Invoking needs more than the profile
  ARN as well: the request names the inference profile, and Bedrock then
  invokes the underlying foundation model in whichever region it routes to, so
  a grant covering only the profile fails the moment routing leaves home.

  The pinned provider calls no `ListInferenceProfiles`/`GetInferenceProfile`:
  the `global.` profiles the config allows are listed from the key's own
  `models` allowlist (the list pipeline backfills allowlist entries the
  foundation-model response does not contain) and invoked through their profile
  ARNs, which the invoke statement already grants. The SCP's existing `bedrock`
  exemption keeps cross-region calls working, and it is a requirement rather
  than a convenience: a blocked destination region fails the request outright.
  This is what lets the gateway take over Bedrock entirely, including the
  per-user attribution the invocation log provides today.
- **Other providers** (Anthropic direct, OpenAI direct) are added only if a
  harness needs them, each with its own `env.` reference. Provider fallback
  between Fireworks and Bedrock is a configuration choice; it is the main
  reliability argument for the gateway, and it should be turned on
  deliberately with a model mapping rather than left to a default.
- **Both providers set `network_config`, and the stream timeout is the one that
  matters.** The provider default closes a stream after 120s of silence. A
  reasoning model at high effort routinely thinks for longer than that before
  its first token, so the default was returning `500`s on requests that had
  simply not started talking yet: 475 of them in the week to 2026-12-07, every
  one at 120.6s on an Anthropic-shaped request, logged against `stream idle
  timeout: no data received within configured window`. The load balancer was
  already waiting an hour (`ALB_IDLE_TIMEOUT_SECONDS`), so the gateway's own
  budget was the binding constraint and the only thing sized wrong. Both
  providers now wait 300s per stream chunk and 900s for response headers, with
  `max_retries: 2`, which was absent outright and made every transient upstream
  fault a user-visible error. `config.test.ts` asserts both, so neither can be
  dropped back to the default by a later edit.

  This is a timeout, not a fix for a slow model. It does not cover the separate
  case of a client replaying reasoning content the upstream will not accept;
  see "Replayed reasoning on Amazon Ergo" under Risks.

### Inference residency

**Decision: Fireworks stays US-only by contract, and Bedrock runs on `global.`
cross-region inference profiles. The enforcement is the provider model lists in
`deploy-workbench/bifrost/config.json`.** The gateway is the only path a harness
has to a model, so the lists are where the rule can be a property of the
deployment rather than a convention: a model not in a key's list is refused
before any provider call, and the virtual-key template that a minted key is
created from carries the same lists (`bifrost-virtual-keys.md`, decision 5), so
a person's key cannot ask for what the gateway would not route. "Only path" is
now an IAM statement rather than a description of the client config; see
"Direct Bedrock access is gone" below.

The two providers are on different rules on purpose, and it is worth saying why
they diverged rather than averaging them:

- **Fireworks is US-only, unchanged and not negotiable.** The provider block
  carries `network_config.base_url: "https://us.api.fireworks.ai/inference"`,
  and the models are Fireworks' US router ids,
  `accounts/fireworks/routers/<model>-us` (for the one class the fleet uses,
  `accounts/fireworks/routers/deepseek-v4p1-flash-1017-us`). Both halves are
  needed: the router id scopes the model and the endpoint scopes the traffic.
  `network_config.base_url` is the only `base_url` in Bifrost's schema at the
  pinned tag — there is no per-key one — and the Fireworks provider uses it
  for every request path, defaulting to the global
  `https://api.fireworks.ai/inference` when it is unset
  (`core/providers/fireworks/fireworks.go`). Setting it is therefore what makes
  the global endpoint unreachable from the gateway rather than merely
  unchosen; leaving it out is how a future edit reintroduces global traffic
  without touching a model list. The one class on this provider is pinned to
  the dated release, `deepseek-v4p1-flash-1017-us`, and that is deliberate: the
  undated `accounts/fireworks/routers/deepseek-v4p1-flash-us` is a separate
  model entry (model library `createTime` 2026-09-10), not a version-tracking
  alias — Fireworks' tracking mechanism is the `*-latest` alias family
  (`deepseek-flash-latest`), and there is no US-only `-latest` router — so
  naming it would freeze the gateway on the September release. `1017` is a
  minor update to V4.1 Flash (`createTime` 2026-10-17, tagged New, the same
  price as the base model: $0.45/$0.009/$1.80 per 1M input/cached/output on
  the US endpoint), it is what the fleet's own container default names
  (`accounts/fireworks/models/deepseek-v4p1-flash-1017`), and it was the newest
  V4.1 Flash release in the model library and the changelog on 2026-10-29.
  `config.test.ts` and `vk-mint-template.test.ts` keep enforcing it from both
  sides: every served Fireworks name must resolve on the wire to
  `accounts/fireworks/routers/<model>-us`, every alias target too, and the
  endpoint must be the US host. The only Spot wire id allowed is
  `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot` (Amended
  2026-12-18 below).

  **Amended 2026-12-15: the pinned dated release is now `1214`.**
  `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us` replaced `1017` one
  day after Fireworks published it (`createTime` 2026-12-14). The reasons are
  price and measured capability, not recency. On the model page 1214 is
  $0.15 / $0.003 / $0.60 per 1M base against 1017's $0.30 / $0.006 / $1.20, so
  the US-only 1.5x policy rate put the router at $0.225 / $0.0045 / $0.90,
  exactly half of 1017's $0.45 / $0.009 / $1.80; the published 1214 US row
  (checked 2026-12-18) is $0.1875 / $0.00375 / $0.75 (1.25x, not 1.5x), and the
  metadata overrides were corrected to it on 2026-12-21. DeepSeek's own coding-agent table,
  run on the Claude Code harness, puts 1214 ahead on every long-horizon and
  tool-use row it reports: Terminal-Bench 4.1 61.1 vs 39.2, Terminal-Bench
  Science 0.1 46.5 vs 11.3, SWE-sweep 13.1 vs 4.9, OSWorld V2.1 83.3 vs 74.9.
  That is a different release, not a re-tag: it is the only V4.1 Flash release
  that uses parallel tool calling, which DeepSeek credits for the shorter
  round trips. The trade this list makes on purpose is unchanged: the dated id
  is pinned, so the next release is a reviewed edit here.

  **Amended again 2026-12-15: the swarm's own pins name the same router.**
  The list above is the gateway's; the Delegate swarm reaches Fireworks
  directly, from its own host files, so it kept serving `1017` after this list
  moved. It now names `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us`
  in `agent-swarm/host/render-env.sh` and prices it at the published 2026-12-18
  US row of $0.1875 / $0.00375 / $0.75 (1.25x, not the older 1.5x policy
  figures of $0.225 / $0.0045 / $0.90) in the `models.json` heredoc in
  `agent-swarm/host/global-setup-script.sh`, which is the only place that pair
  is priced: pi's catalogue carries no `1214` entry at all (checked 1.5.2
  through 1.7.0), so a session would report $0 without it. Two numbers there
  are deliberately unchanged and are a
  question, not a decision: `contextWindow` 1 000 000 / `maxTokens` 384 000,
  where this gateway asserts 1 048 576 / 393 216 for the same release. Nothing
  in the repo says the swarm's pair was chosen; it came from the `1017` row
  that also carried it, and it is left alone in this change.

  **Amended again 2026-12-15: `1214` also needs a `params_patch`, and `/v1/models` still cannot advertise reasoning.**
  A harness discovers a model's capability surface from `/v1/models`, not only
  its price and window: pi's `gp-bifrost` extension reads `entry.reasoning`
  (boolean or object) or `entry.supported_parameters` (`reasoning`,
  `include_reasoning`, `reasoning_effort`, `thinking`) and, when the gateway
  says nothing, falls back to pi's own bundled catalogue. pi's catalogue carries
  Fireworks rows only up to `…-1017`, so on 2026-12-15 `1214` and the two role
  aliases resolved to no catalogue row (`~/.pi/agent/bifrost-models.log`: `no
  catalogue row for 3 models: fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us, fireworks/coordinator-default, fireworks/worker-default`),
  `reasoning` resolved false, and pi clamped the configured `max` thinking level
  to `off`. Checked live on the read-only gateway the same day: `/v1/models`
  entries for the three Fireworks ids carry `id`, `name`, `alias`,
  `context_length`, `max_input_tokens`, `max_output_tokens` and `pricing` and
  **no** `reasoning` field and **no** `supported_parameters` array; the other
  Bedrock entries carry none either.

  What the gateway can and cannot assert with a datasheet override at the pinned
  tag (`transports/v2.7.0`, and unchanged at `transports/v2.9.1`):

  - `pricing_patch` is the only patch `/v1/models` reads. `EnrichListModelsResponse`
    → `enrichModel` → `ApplyModelInfo` copies context/max, price, architecture
    and name from the pricing row; it never sets `SupportedParameters` or
    `Reasoning`. `GetModelInfo` does set `SupportedParameters` from
    `datasheet.GetSupportedParameters(model)`, but it is not on the list-models
    route (`inference.go`, `EnrichListModelsResponse`) and `/v1/models/{model}`
    is refused by Fireworks (`400 unsupported_operation` on 2026-12-15). So there
    is no override today that makes `/v1/models` advertise reasoning for this
    model; a harness needs a catalogue row of its own (or the gateway's list
    enrichment would have to change upstream). Recorded as a gap, not solved
    here.
  - `params_patch` is the second patch the same override accepts at the pinned
    tag (`framework/modelcatalog/datasheet/entryoverrides.go`, `SaveDatasheetOverrideRequest`):
    an RFC 7386 merge patch over the model-parameters capability blob
    (`schemas.ModelCapabilities`). `applyModelParameters` turns
    `supports_reasoning: true` into the `reasoning` entry of the supported-param
    index (`extractSupportedParams`), and `plugins/compat` (`should_drop_params`)
    and the providers' `ModelCaps` read that so the gateway's own request path
    treats the model as a reasoning model. A model absent from the params sheet
    (the datasheet has `fireworks_ai/.../deepseek-v4p1-flash-1214` and the
    `...-1214-us` router row, not the `models/...-1214-us` id the gateway serves)
    gets a params row synthesized from the patch alone; the compat allowlist is
    then derived from those flags, so a patch carrying only `supports_reasoning`
    would drop tools (`tools` requires `supports_function_calling`). Both served
    1214 catalog names (`models/...-1214-us` and `models/...-1214-us-spot`, the
    latter the one the role aliases resolve to via their `model_name`) carry the
    same six-flag `params_patch`, because neither has a params row and the compat
    allowlist is per served name. This is the gateway-side half that is
    supported today.

  **At the next model upgrade, check reasoning explicitly.** A new model not in
  the harness's bundled catalogue lists with no reasoning capability and the
  harness falls back to "reasoning off" unless the gateway advertises it.
  Check, with a virtual key, `curl -s "$GW/v1/models" -H "Authorization: Bearer $VK" | jq '.data[] | select(.id | test("<new-model>")) | {id, reasoning, supported_parameters}'`,
  and check `~/.pi/agent/bifrost-models.log` for a `no catalogue row for N
  models:` line naming the new id and its aliases. If the model has no pricing
  row, add a `pricing_patch`; if the datasheet has no params row for the served
  id and the model reasons (or tools must keep working), add a `params_patch`
  with every flag the model supports, and know that neither will make
  `/v1/models` report reasoning until Bifrost changes `ApplyModelInfo`.

  **Amended 2026-12-18: the role defaults prefer the US-only Spot router.**
  `worker-default` and `coordinator-default` now resolve to
  `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot` with the served
  catalog-named Spot alias
  `accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot` as their
  `model_name` and metadata sibling. A `governance.routing_rules` entry matching
  the two role names targets `fireworks` (keeping the incoming name, so its key
  alias resolves to Spot) with a fallback naming
  `fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us`; the
  complexity-pilot router's SIMPLE target (`worker-default`) carries the same
  fallback chain because a router target's fallbacks replace the rule's. The US
  Spot router is a US-only router on the same US endpoint and is priced at 50%
  of Standard; capacity is best-effort and returns 429 or 503, which Bifrost
  classifies as retryable and falls over after the provider retry budget
  (`max_retries: 2`). Both served catalog names carry the same six-flag
  `params_patch` described above. Their `pricing_patch` values are the
  published 2026-12-18 rows (standard $0.1875 / $0.00375 / $0.75 per 1M, Spot
  $0.09375 / $0.001875 / $0.375 per 1M), corrected on 2026-12-21 from the stale
  1.5x policy figures ($0.225 / $0.0045 / $0.90 and half of those).

  **Amended 2026-12-22: the swarm names both US-only routers and prefers Spot
  through its own model-profile fallback, not through Bifrost.** The Delegate
  swarm still reaches Fireworks directly (no gateway in its path), so the
  per-request `governance.routing_rules` fallback above does not cover it. It
  now lists both US-only routers in its `models.json` heredoc in
  `agent-swarm/host/global-setup-script.sh` (Standard
  `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us` and Spot
  `.../deepseek-v4p1-flash-1214-us-spot`, priced at the published 2026-12-18
  rows, $0.1875 / $0.00375 / $0.75 and half of those per 1M), and
  `agent-swarm/host/sync-agent-config.sh` writes two agent-swarm model profiles
  (`pi-deepseek-spot` with `pi-deepseek-standard` as its fallback, and the
  seeded `pi-regular` tier profile pointed at Spot the same way) and PATCHes
  each agent's runtime default profile to Spot. On a provider error the swarm
  supersedes the task onto Standard via upstream's model-profile fallback
  (v2.21.1, migration 284). Three caveats stay with this deployment: the
  fallback is per task lineage, so a task that hops to Standard stays on
  Standard and only a new task prefers Spot again; there is no time-based
  re-preference (Bifrost's failover is also per request, but not per task); and
  only the error classes `classifyProviderError` emits trigger a hop
  (`rate_limit`, `credits`, `model_window`, `seat`, `overloaded`,
  `server_error`, `auth`, `pool_empty`) — a task failure, tool error, budget
  refusal or cancellation never does, and neither does a pure slow-response
  timeout (pi's `HTTP idle timeout: ...` carries no 5xx, so it fails the task
  rather than hopping). The container env floor
  (`LEAD_MODEL_OVERRIDE` / `WORKER_MODEL_OVERRIDE` in
  `agent-swarm/host/render-env.sh`) stays on Standard. The US-only rule is
  unchanged: both router ids are US-only routers on the US endpoint only.

- **Bedrock moved to `global.` profiles on 2026-11-04, reversing the earlier
  US-geo convention.** Every entry in the list is a `global.` cross-region
  inference profile. The outgoing `us.` geo profile of each was permitted
  through `transitionalInvokeIds` while the fleet rolled over
  (`utils/bedrock-models.ts`), and that field has since been removed, so nothing
  is permitted but the `global.` profile of each model. This is a deliberate
  reversal of the decision
  recorded in `docs/workbench-account.md`, not a drift, and the reasoning is
  below. What it replaced, for the record: until this change every Bedrock
  entry was a `us.` geo profile, chosen for residency, and `global.` was the
  rejected exception that Sonnet 5.5 briefly carried when AWS offered no `us.`
  profile for it.

- **`global.` is exactly what it says, and it cannot be narrowed.** A `global.`
  profile routes by capacity to any commercial region that offers the model.
  The destination list is not frozen — AWS may add commercial regions to it —
  and it cannot be pruned with an SCP. AWS's own inference-profile
  documentation states that if any destination region in a cross-region
  inference profile is blocked in the SCP, the request fails even if the other
  regions remain allowed. So there is no "global but US-only" middle setting: a
  `global.` profile is either allowed whole or unusable. The SCP's existing
  `bedrock` exemption (see below) means nothing at the account boundary
  distinguishes a `global.` profile from a `us.` one either, so the model list
  is the only control, and it is now a control over *which models*, not over
  geography.

- **Prompts and outputs may leave the United States.** With a `global.`
  profile, prompts and outputs can be stored in destination regions, including
  opt-in regions that are not enabled in the account, for abuse detection. That
  is the actual cost, stated without softening: the residency guarantee on
  Bedrock is gone, and what is left is the geographic argument below.

- **No Bedrock destination region is in a restricted country, and that check is
  what makes this acceptable.** Verified in a compliance review of the
  providers: China is a separate partition (`aws-cn`) and is unreachable from a
  commercial-partition account, Hong Kong (`ap-east-1`) is not a Bedrock
  region at all, and `ap-east-2` is Taipei rather than Hong Kong. So the
  geography a `global.` profile can reach does not include the countries this
  account must not send data to. The destination list can still grow, which is
  why the review is the basis of the decision rather than a region list in
  code: a new region would have to be reviewed, and nothing here would notice
  it on its own.

- **Why it is acceptable here specifically.** This decision is scoped to the
  workbench account and is **not** a general permission for product workloads.
  The workbench account exists so coding agents run somewhere other than the
  account holding product and voter data, and coding traffic carries none of
  it: the prompts are source code and tool output. A `global.` profile for a
  coding agent therefore raises a much smaller question than the same setting
  would for a voter-facing service, and that difference in scope is the whole
  argument. Nothing here should be read as a residency decision for `serve`'s
  product Bedrock usage, which stays where its own review puts it.

- **Every Bedrock id in the list is a real, active `global.` inference
  profile.** Checked against the account on 2026-11-04 with
  `bedrock:ListInferenceProfiles` and `GetInferenceProfile` in `us-west-2`: all
  seven (checked before Terra joined; Terra is unverified until the enabling run) are `SYSTEM_DEFINED` and `ACTIVE`. `ListFoundationModels` also reports
  each of the seven as `inferenceTypesSupported: [INFERENCE_PROFILE]`, so the
  profile is not an option for these models — it is the only way to invoke
  them, which is why a bare id would be a dead entry. The `us.` sibling exists
  for all seven, so the rollover is available in both directions.

- **DeepSeek V3.2 is removed from the gateway and from the IAM list**, and that
  is unrelated to residency: it has no `global.` inference profile, and no
  `us.` one either. `bedrock:ListInferenceProfiles` in `us-west-2` returns
  `us.deepseek.r1-v1:0` as the only DeepSeek profile, and `GetFoundationModel`
  reports `deepseek.v3.2` as `inferenceTypesSupported: [ON_DEMAND]`, invocable
  in-region only. It was the single class kept region-pinned, and it is the
  class this change retires rather than converts. It is gone from
  `utils/bedrock-models.ts` as well as from `config.json`: it cannot be a global
  model, so there is nothing left for it to be, and a test asserts it is absent
  from both the list and the composed ARNs so it cannot come back silently.

Two consequences are accepted with the decision:

- **The Fireworks premium.** US-only Serverless models are priced at 1.5x the
  base model's serverless price from 2026-09-01
  (https://docs.fireworks.ai/serverless/us-only-serverless.md), and that is
  accepted as the price of the residency guarantee. It also puts pressure on
  the cost record, which is the one number the per-provider budget enforces
  against: Bifrost's catalog either prices the base model or does not know the
  router id at all, so item 16's reconciliation against a week of real billing
  is what proves the per-key numbers and produces the override. The DeepSeek
  V4.1 Flash class above is the only one on this provider today, so the premium
  is one model's worth. Bedrock does not have this problem any more, which is
  the point of the change: the `global.` profile is the cheaper side of the
  table, so the gateway's catalog prices are now the ones the bill shows.

- **Fireworks Enterprise data residency is deliberately not enabled.** The
  endpoint and the router ids scope the gateway's traffic; they do not scope
  the account. The same `FIREWORKS_API_KEY`, used outside Bifrost, can still
  call global models, so this decision binds the gateway and not the account's
  residency posture. Making it an account property is Fireworks' Data Residency
  setting (an Enterprise feature and a procurement step), which is out of scope
  here in the same way Bifrost Enterprise is. Stated once, here, so the residual
  is a known one: if account-wide residency is ever needed, it is a Fireworks
  contract change, not another edit to this file.

**What the Bedrock change costs, in numbers.** Global cross-region inference is
roughly 10% cheaper than the geographic profile. For Sonnet 5.5, one million
tokens each way: geo is 2.2 input, 11 output, 2.75 for a five-minute cache
write and 0.22 cache read; global is 2, 10, 2.5 and 0.2. A gateway that logs
geo prices while the call routes globally (or the reverse) overstates or
understates spend by that factor, and Bifrost's catalog has to agree with the
profile the config selects — which is now `global.`.

**What is left of the residency posture, stated plainly.** Fireworks is US-only
in practice and by contract on this deployment, and it is the provider the
fleet's default model runs on. Bedrock is not: it is globally routed, and the
only account-level control that would differentiate it from a globally routed
Fireworks call does not exist, because the SCP exempts `bedrock` wholesale — and
it has to, since a `global.` profile's destination set is not a region list this
account controls and blocking any one of them fails the request. The line is held
by the model list, and
since 2026-11-04 that list is a decision about models rather than about
geography. `config.test.ts` asserts both halves, separately, so neither can go
soft by being rewritten into the other.

### Direct Bedrock access is gone

**Decision: `WorkbenchAccess` holds no Bedrock invoke, and Bifrost's task role
is the only principal in the workbench account that may invoke a model.** This
is the shape the phased task list's tighten item and phase F both described as
the end state; it is recorded here as a decision rather than as progress, so a
later change has something to disagree with.

What it replaces. Until this change an engineer's SSO session carried the same
four invoke actions on the same model list as the gateway's task role, as
`InvokeSelectedBedrockModels` in `deploy/components/identity-center/policies.ts`.
That grant existed because `pi` reached Bedrock directly, as the engineer, with
the engineer's credentials: the inner loop predates the gateway. The gateway's
whole argument is that a request should reach AWS as one identity, so the
models it may call are one list and the person is authorised by a virtual key
rather than by an SSO session (`bifrost-virtual-keys.md`). Keeping the direct
grant would have made that argument half true: every key scoped to a model list
would have sat beside a session that could call every model in the list
without one, and the per-person attribution the key exists to produce would
have had a hole in it nobody could close from the gateway side.

What made it safe to remove, checked rather than assumed:

- **`gp-pi` retired its built-in Bedrock provider.** `etc/pi/extensions/gp-bifrost.ts`
  in `thegoodparty/gp-pi` carries `RETIRED_PROVIDERS = ["amazon-bedrock", "fireworks"]`
  and replaces both providers' model lists with an empty one, so the image the
  fleet runs has no direct Bedrock route to fall back to. The image served its
  models through the gateway before this PR, not after it.
- **Nothing else in this repo invokes Bedrock as an engineer.** The only two
  readers of the Bedrock APIs are the gateway's own task role (`deploy-workbench/ecs.ts`)
  and `scripts/enable-bedrock-models.ts`, which creates model agreements rather
  than invoking models and runs as `pulumi-deploy` — an admin role in the
  account, not a person's session. There is no boto3, no notebook, no Lambda,
  and no CI job anywhere in this repository that makes a Bedrock invoke call.
  `deploy-workbench/scripts/verify-service.ts` and `verify-convergence.ts`
  touch the gateway's HTTP surface and Lambda, not Bedrock. Recorded because
  the next such caller has to be a decision rather than an assumption, and
  `deploy/bedrock-invoke-principals.test.ts` fails if a new file starts naming
  an invoke action.
- **There is no assume-the-gateway's-role path.** The task role trusts only
  `ecs-tasks.amazonaws.com` (`deploy-workbench/ecs.ts`), and `WorkbenchAccess`
  holds no `sts:AssumeRole` at all. Both halves are asserted in
  `deploy/identity-center-workbench.test.ts`, because removing the group grant
  while leaving an assume path would have been cosmetic.

What an engineer keeps:

- the Bedrock catalog reads (`bedrock:Get*`, `bedrock:List*`), so the console,
  the model list, and "why is my agent slow" still work;
- the CloudWatch reads the workbench account already granted, which is how a
  gateway-side failure is diagnosed;
- the virtual-key mint function URL, which is how a person gets a key;
- the AWS-managed AgentCore web search tool, one action on the tool's ARN, which
  `gp-pi`'s `web_search` tool calls (it moved there from Brave). That is not a
  model invoke and does not weaken the decision above. **Corrected
  2026-12-14:** the `gp-pi` half of the migration is no longer a draft PR, it
  landed on 2026-12-09 and this grant applied with it (ops #667), so the tool
  reads no secret and calls AgentCore directly. The Brave secret and its read
  grant stayed in `workbenchAccess` as an additive step, but nothing read the
  secret: `gp-pi` stopped on 2026-12-09, and the org's other Brave consumers
  (`omni`, `gp-seo`) each carry their own `BRAVE_API_KEY` and never read this
  one. **The read grant has since been retired** (2026-12-14), so what an
  engineer keeps here is the search grant and nothing secret: the last secret
  read in `workbenchAccess` is gone, and the unread secret container is being
  deleted out of band.

Break-glass is deliberately unaffected. `AdministratorAccess` in this account
still invokes anything, and that is the recovery path rather than a gap: the
Admins assignment is the one identity that does not depend on CI or on the
gateway being up. What changed is the standing grant every engineer held, not
the exceptional one.

**The failure mode, stated plainly, because it is the reason this is a separate
PR from the gateway work.** An engineer running a `gp-pi` image built before
the provider retirement, or any harness still pointed at Bedrock directly, gets
an AccessDenied on the first model call. That is the intended outcome — the
access is gone, not degraded — and the fix is to update the image or point the
harness at the gateway. The AccessDenied names the action and the resource, which
is the same shape a missing model subscription used to produce, so this is not
distinguishable from an outage by the message alone. What distinguishes it is
which action is named: an explicit `Deny` in the session's own inline policy
reports the action the request was refused on, where a missing agreement reports
the model. Anyone diagnosing this should read the action first and the model
second.

### Prompt caching

**Decision: the Bedrock provider carries a `prompt_cache` block, and Fireworks
deliberately does not.** Measured on the gateway before this: zero cache reads
on Bedrock Claude sessions across thousands of turns and roughly 38M input
tokens. Every turn was billed as fresh input, which is the whole cost of an
agent loop paid repeatedly.

Two causes, both fixed:

- **No markers.** Bifrost never injects a cache breakpoint on its own: a
  provider with no `prompt_cache` block is one whose operator expressed no
  opinion (`PromptCacheInjectionEnabled`, `core/providers/utils/promptcache.go`).
  A harness that sends no `cache_control` therefore got no Bedrock `cachePoint`
  at all. `config.json` sets, on `providers.bedrock`:

  ```json
  "prompt_cache": {
    "auto_inject": true,
    "cache_control_injection_points": [
      { "location": "message", "role": "system" },
      { "location": "message", "index": -1 }
    ]
  }
  ```

  `auto_inject` stays `true` because the points *replace* the default
  first-cacheable-block strategy rather than adding to it; a point list with
  `auto_inject: false` injects nothing. The two points are the two regions an
  agent loop replays: the system prompt, which is the prefix identical on every
  turn, and the last message, which caches everything up to the newest turn. No
  `ttl` is set: the only accepted value is `"1h"`, which doubles the cache-write
  cost and buys nothing when turns are seconds apart.
- **A converter that dropped the marker.** At `v2.3.0` the Bedrock converter
  discarded a top-level `cache_control` and nested a `cachePoint` inside
  `toolResult.content` instead, which Bedrock accepts while caching nothing
  (maximhq/bifrost#8541, fixed by #8595 in `v2.3.1`). The image is pinned at
  `v2.9.2`, so the marker that reaches the converter becomes a `cachePoint`
  after the last cacheable block. A config-only fix on `v2.3.0` would have
  looked applied and cached nothing.

**Fireworks needs no block, and gets none.** Its serverless endpoint caches a
repeated request prefix automatically, so there is no marker to place and
nothing for Bifrost to inject; a block there would be a no-op at best.
`config.test.ts` asserts the absence, so adding one later reads as the mistake
it is.

What is verified and what is not: the block is schema-valid at the pinned tag,
`config.test.ts` pins its shape, and the upstream fix is in the pinned image.
Whether cache reads actually appear is not provable from this repo. The probe
that ends the investigation is a second turn through the gateway on a Bedrock
Claude model with `x-bf-send-back-raw-request: true`, checking for
`usage.prompt_tokens_details.cached_read_tokens > 0` (and
`cached_write_tokens` on the first turn). It needs a deployed task, so it
follows the deploy rather than this change.

Note that Bifrost's own **AWS Secrets Manager vault integration
(`vault_store`) is an Enterprise feature** requiring a Postgres config store
(`docs/deployment-guides/config-json/secret-management.mdx`). On OSS the
supported pattern is `env.` references injected by the platform, which is what
this plan uses. Do not plan around `vault.*` references unless Enterprise is
on the table.

### Model metadata and pricing freshness

`/v1/models` is what a coding harness reads to learn a model's context window and
its price, and both come from Bifrost's pricing datasheet
(`https://getbifrost.ai/datasheet`, `DefaultURL`) through the model catalog. A
model the datasheet has no row for is not refused: it is listed **bare**, with no
`context_length` and no `pricing` block, and the harness falls back to its own
defaults. `gp-pi` showed a 128K window and $1M/$0, and every request on that model
logged at $0.

That happened on 2026-12-01 to `global.amazon.ergo-1.0`, which `#600` had just
added to the workbench model set: `deploy-workbench` went green at 19:14Z, the
gateway's next datasheet sync was up to 24 hours away, and the datasheet had the
`bedrock/global.amazon.ergo-1.0` row the whole time. The cause was not the row
and not the config — it was when the catalog is read.

**The freshness ladder, four rungs, newest last in order of latency:**

| When | What reads the datasheet | Bound |
|---|---|---|
| Task start | `framework/modelcatalog` startup sync, from the injected `config.json` | at boot |
| Every `deploy-workbench` apply | the reconciler's `POST /api/pricing/force-sync`, in the same invoke as config convergence | one deploy |
| Every 5-minute janitor tick | the same endpoint, **unconditionally**, once per run | one tick (5 minutes) |
| Otherwise | the gateway's own sync worker | `framework.pricing.pricing_sync_interval`, 3600s |

The last rung is the ceiling, not a choice, and at the pinned tag
(`v2.9.2`) it only applies when the reconciler is off. `MinimumPricingSyncIntervalSec`
(3600) refuses anything smaller on `PUT /api/config` (`handlers/config.go`,
plus the framework resolver's clamp), the sync worker's ticker is five minutes
but the effective frequency is `max(syncWorkerTickerPeriod, SyncInterval)`, and
the unset default is 24 hours. With the janitor running, rung 3 is the bound.

**Rung 3 is unconditional on purpose, and that was a reversal.** It used to pull
only when a served model was bare, on the argument that 288 datasheet pulls a day
is not a price worth paying. A conditional pull can only ever *discover* a
missing row: it can never notice that upstream corrected the price or the window
on a model that already looked right, and being wrong for up to an hour after
upstream moves is the thing this ladder exists to remove. So every tick pulls
once. The datasheet is 5.1 MB, measured 2026-12-01, so the cost is real and is accepted;
the bare check after the pull stays, because a pull that silently changed
nothing is exactly the failure the 2026-12-01 incident was, and the check is what
turns a pull into a verdict.

**What the resulting worst case is.** A model newly added to the workbench model
set is correct at the deploy that adds it (rung 2, plus the committed metadata
below if upstream has no row at all). An upstream change to any existing model is
correct within five minutes (rung 3). The one-hour clamp is only the bound when
the janitor is not running, because nothing else in the gateway can be told to
read the datasheet more often than that.

**Rung 2 is what `config.json` cannot do on its own.** The database row wins over
the file — `ResolveFrameworkPricingConfig`, "DB > config.json > built-in
defaults" — so `framework.pricing.pricing_sync_interval: 3600` in the file is a
silent no-op on a store that already has a row, and a plain redeploy would not
have shortened anything. The reconciler therefore converges it through
`PUT /api/config` with `framework_config`, merged onto `GET /api/config`'s own
view (`bifrost/config-convergence-core.ts`), and the deploy's forced sync follows
in the same run.

**Rung 3 is the one a deploy cannot substitute for.** Row 2 covers a model *this
repository* adds. It cannot cover a row upstream publishes for a model already in
the set, which is the direction the incident ran in. The janitor already runs
every five minutes, has the gateway's address over Cloud Map and the setup token,
and reads the model set from `/bifrost/config`; each run pulls the datasheet once
and then reads `GET /api/models/details` for every served name, and reports the
counts as `pricing.bareAfter` / `pricing.synced` plus `pricing.ids` and
`pricing.sources` in the run summary (`bifrost/pricing-refresh-core.ts`). The
pull is unconditional, so the gap forces a 5.1 MB datasheet pull every five
minutes (up to 288 a day, some 1.5 GB of egress, measured 2026-12-01) whatever
the catalog says. A bare group is bounded by the thirty-minute
`bifrost-vk-janitor-pricing-bare` alarm rather than by `Errors`, and the
unconditional cadence is accepted because the alternative is the gateway's own
hourly sync worker, which is up to a day of $0 requests.

Names that inherit their metadata are one group. `config.json` serves four
Fireworks catalog-named rows for two wire ids — the standard US id
`models/...-1214-us` (with `router-default` sharing its wire id) and the US Spot
id `models/...-1214-us-spot` (with the two role aliases `worker-default` and
`coordinator-default` sharing its wire id) — and only the catalog-named row of
each wire id is enriched; the role aliases are bare by design and `gp-pi`
copies the window and price across from the sibling sharing their alias target
([`bifrost-fireworks-model-metadata.md`](./bifrost-fireworks-model-metadata.md),
decision 9 of [`bifrost-model-aliases.md`](./bifrost-model-aliases.md)). So the
check groups ids by the row they are expected to inherit (an alias's
`model_name`, which is also what `resolvePricing` uses for cost) and calls a group
bare only when no member carries metadata. A check that required every listed
name to be enriched would fail every tick for a state the deployment intends.

**What fails, and what only reports.** A refused force-sync on the deploy path
fails the invocation (`pricing-sync-failed`): the deploy has just said this
configuration is live, and a stale datasheet is wrong cost attribution. On the
tick, a refused sync is reported (`synced: 0`) and the re-read decides, because a
datasheet without the row yet is upstream lag rather than our breakage. A bare row
that **survives** its sync is **also** reported, not thrown: the run converges and
logs `bifrost-pricing-refresh` with `bareAfter` and the affected ids, plus a
`bifrost-pricing-bare` marker line that a metric filter counts. The marker is a
bare phrase so the filter tokenises the line the runtime wrote, prefix and all.
The metric drives its own alarm (`bifrost-vk-janitor-pricing-bare`, thirty minutes
of the same gap, decision 20 of
[`bifrost-reconciler.md`](./bifrost-reconciler.md)). Throwing it was the earlier
behaviour and it was wrong: a permanent gap in upstream's table would hold the
reconciler's single `Errors` alarm in ALARM, and a real governance failure behind
it would notify nobody.

### Committed model metadata

The ladder closes the timing half of "a model is served bare". It cannot close
the other half: upstream may not carry the row **at all** for a while, and until
it does the gateway has nothing to list. So the deployment asserts the values it
knows itself, from a committed file, and retires them when upstream carries them.

- **Where it lives.** `deploy-workbench/bifrost/model-metadata-overrides.json`,
  published as the SSM parameter `/bifrost/model-metadata-overrides` on every
  apply (`deploy-workbench/model-metadata-parameters.ts`). The file is the
  source; a console edit to the parameter is overwritten by the next apply. One
  entry per `(provider, model, mode)` with `is_custom` (true means the datasheet
  has no row for this model), a `reason` for the reviewer, a `pricing_patch`
  of the fields asserted (`context_length`, `max_input_tokens`,
  `max_output_tokens` and the cost fields) and an optional `params_patch` of
  capability flags (`supports_reasoning`, `supports_function_calling`,
  `supports_tool_choice`, `supports_parallel_function_calling`,
  `supports_response_schema`, `supports_prompt_caching`) for the gateway's
  request path. A `params_patch` is not retired while the datasheet carries no
  params row for the target, since the override is what supplies the capability
  record. Empty is where the deployment wants to be; the state today is two
  entries, for the Fireworks 1214 standard and US Spot catalog names, neither of
  which the datasheet carries under the served `models/...` name
  (`docs/bifrost-fireworks-model-metadata.md`, last section), and both carry
  the six-flag `params_patch`. `azure/gpt-6-luna`, added 2026-12-16, carries a
  `chat` datasheet row and a decision lookup retries that row, so it needs no
  override; it is served as `azure/gpt-6-luna-decisions`, a name pi's catalogue
  knows only as a classifier, with `gpt-6-luna` as its alias `model_name` so
  pricing still resolves to that row. What the gateway can and cannot put on
  `/v1/models` — and why a coding harness reads `/v1/models` for
  `reasoning`/`supported_parameters`, not only price and window — is recorded
  under "Amended again 2026-12-15" above.
- **When it is applied.** On every deploy-workbench convergence and on every
  five-minute janitor tick, by `deploy-workbench/bifrost/model-metadata.ts`
  over the datasheet override routes below. A deploy is the moment a model enters
  the set; a tick is the moment upstream catches up.
- **How it retires.** The reconciler reads the gateway's own view of the entry
  each run. If upstream now carries the row **and every asserted field equals
  ours**, it deletes the override and logs `upstream-adopted`: upstream is the
  source again, and a later upstream correction lands on the next sync instead of
  fighting the file. If upstream carries the row and **disagrees**, ours stays
  applied and the run logs `drift` naming the model and the fields.
- **Removing an override is a separate, declared act.** Deleting an entry stops
  asserting it and nothing else: nothing in the gateway records that an override
  was ours, so the stored row would keep applying. The document therefore has a
  `retired` list — one `{ provider, model, mode, reason }` per target to remove —
  and the reconciler deletes exactly the overrides on those targets, one list call
  per run, logging `retired`. Nothing else is ever deleted, so a hand-made override
  on a target the file never named survives. The reconciler never edits the
  committed file.
- **Why not `config.json`'s own `datasheet_overrides`.** Bifrost can take these
  from the gateway file at boot (`loadDatasheetOverridesFromFile`), and this
  deployment deliberately does not: the file is 3,689 bytes against a 4 KiB tier,
  and a file entry is applied and then stands, which cannot express "retire this
  once upstream agrees".
- **A failed apply fails the run.** `metadata-unavailable` for a read and
  `metadata-override-failed` for a write or a delete. The whole point is that the
  model is wrong until the override lands, so a silently failed apply is the bug
  with a log line.

**Reading it as a person.** The gateway's own datasheet view shows upstream
against effective, which is what makes an assertion auditable:

```sh
# the entries that carry an override, with upstream and effective side by side
curl -s "$GW/api/models/datasheet?overridden_only=true" \
  -H "X-Bifrost-Setup-Token: $TOKEN" | \
  jq '.entries[] | {provider, model, mode, is_custom, upstream, effective, drifted_fields}'

# one target, including the model-parameters blob and the same drift list
curl -s "$GW/api/models/datasheet/entry?provider=bedrock&model=global.amazon.ergo-1.0&mode=chat" \
  -H "X-Bifrost-Setup-Token: $TOKEN" | jq '{upstream, effective, overrides, drifted_fields}'
```

`drifted_fields` is Bifrost's own comparison against the baseline it recorded
when the override was saved, and the reconciler's `drift` log line is the same
question asked again on every run.

**Residual risk, and the parts only an engineer can check.**

- **Upstream can drop or rename a row for a model that is already deployed.** No
  deploy would notice; the tick would, within five minutes, and it pages on its
  own alarm after half an hour, naming the model. The fix is on their side, an
  entry in `bifrost/model-metadata-overrides.json` with `is_custom: true` (the
  supported way now, and it works whether or not upstream ever publishes the
  row), or removing the model from the set — in that order of preference.
- **The fetch carries no cache-buster.** `SyncFromURL` GETs the configured URL
  as-is, so a stale CDN edge can answer with the old body. The 2026-12-01
  investigation needed `?<something>` on the datasheet URL to see the Ergo row
  at all. `force-sync` cannot tell that apart from a row that does not exist yet.
- **A `200` is not a freshness proof.** On a failed fetch `SyncFromURL` falls
  back to the rows already in the database and still returns success, so
  "pricing synced successfully" means the catalog reloaded, not that the
  datasheet moved.
- **A slow datasheet can cost the Lambda its run, unless the client bounds it.**
  The fetch is bounded at 60s inside the gateway and the janitor's own timeout is
  120s, so a pull stalled behind a busy gateway would otherwise become an
  invocation the platform kills. Instead every admin call is abandoned at 60s
  (`GATEWAY_REQUEST_TIMEOUT_MS`, `vk-janitor-handler.ts`) and the two model
  halves share one 95s clock armed at handler entry (`GATEWAY_HALVES_BUDGET_MS`,
  capped further by Lambda's own `getRemainingTimeInMillis()` less a 25s failure
  margin), so a stalled pull in a run whose earlier phases were already slow
  becomes a reported refused sync or a named `metadata-deadline` rather than a
  kill.
- **The pull costs the task that serves requests.** It runs in the gateway
  process, so the tick's unconditional pull is gateway CPU. Measured on
  2026-12-01: the datasheet is 5.09 MB and 8,489 rows, and it parses in 16.5 ms
  of CPU (V8, best of five); 288 pulls a day is under six seconds of parse CPU a
  day. The unmeasured part is one forced sync's wall time against the live
  database, which is the gateway's own hourly upsert run twelve times as often.
  After the first deploy, read the sync's duration off the gateway's task
  metrics and its log lines. If it turns out to be a problem, the fix is to pull
  on every Nth tick instead of every tick — a code change in
  `runPricingRefresh` in `vk-janitor-handler.ts`, not a config knob — which
  trades the five-minute bound on an upstream price correction for a longer one.
  Nothing here has been measured against a live gateway.
- **A commit that adds a model without an entry, and an upstream that has no row
  for it, now fails the tick rather than serving 128K / $0.** That is the
  intended direction, and it means the failure shows up as a red reconciler
  within five minutes of the deploy, naming the served ids.

**Confirming it by hand.** It needs a virtual key, which is minted through the
gateway's admin API by someone with a `WorkbenchAccess` SSO session
([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md)); a swarm container
cannot mint one, and this document does not claim anyone did.

```sh
# the bare check's own read: no context_length and no input_cost_per_token means bare
curl -s "$GW/api/models/details?provider=bedrock&query=global.amazon.ergo-1.0" \
  -H "X-Bifrost-Setup-Token: $TOKEN" | jq '.models[] | {name, context_length, input_cost_per_token}'

# force a sync by hand (the reconciler does this on every apply)
curl -s -X POST "$GW/api/pricing/force-sync" -H "X-Bifrost-Setup-Token: $TOKEN"

# what a harness sees, through the inference surface and a virtual key
curl -s "$GW/v1/models" -H "Authorization: Bearer $VK" | \
  jq '.data[] | select(.id | test("ergo")) | {id, context_length, pricing}'
```

The admin calls are proxied to oauth2-proxy from a laptop (`ingress.ts`,
`ADMIN_PATH_PATTERNS`), so they need the setup token as above or a session from
inside the task; `/v1/models` is the inference surface and takes the key.

## Virtual keys and the credential model

Virtual keys are Bifrost's primary governance entity
(`docs/features/governance/virtual-keys.mdx`). The model:

- **Inference auth is mandatory.** Set
  `client.enforce_auth_on_inference: true`, so a request with no virtual key
  is refused. The OSS default is permissive, and a gateway that forwards
  anonymous traffic to a provider key is worse than no gateway.
- **One virtual key per person**, named with the person's lowercase email —
  not their username, and not one per harness. A non-human caller (a CI job, a
  shared worker) is deliberately not a case here: it has no person to
  attribute to, and a key per tool for one person divides the number the key
  exists to produce. The key is `sk-bf-*` and is presented via the header each
  harness expects — the same key can be used as `x-bf-vk`,
  `Authorization: Bearer`, `x-api-key` or `x-goog-api-key`, which is why one
  key works across Claude Code, Codex and Gemini CLI.
- **A team per group of humans.** An `engineering` team owns the human keys, so
  the gateway can total them. It was to carry a monthly budget with per-key
  budgets under it; per-key budgets and rate limits were dropped by agreement on
  #404 ([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), "Deferred"), and
  per-key budgets have since come back on the individual key rather than under a
  team ([`bifrost-reconciler.md`](./bifrost-reconciler.md), decisions 13 and 18).
  The team therefore carries no budget and the caps live on each key's provider
  entries; the team stays because it is what totals the fleet. Budget enforcement
  is a rationing tool: it stops one engineer starving the others, and it caps the
  fleet's spend. It does not raise the provider ceiling, which is the account and
  quota argument `workbench-account.md` already makes.
- **Expiry and offboarding.** Offboarding is "deactivate the virtual key",
  which is one action and does not touch a provider. Who does it, and when,
  is [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md): a scheduled
  janitor deactivates a key whose owner has left the Identity Center group,
  and sets `expires_at` plus `delete_after_expire` so the key is removed after
  a retention window rather than losing its spend history on the day someone
  leaves.
- **Admin auth is off; the proxy is the gate.** `governance.auth_config` is
  present with `is_enabled: false`. Turning the shared OSS login off is what
  makes oauth2-proxy plus the allowlist the only gate a human passes (see
  "Protecting the admin surface"); the credential references and the setup
  token stay so operator control to re-enable it is provable. Both are gateway
  secrets and belong in Secrets Manager, not in the repo.
- **The encryption key is load-bearing.** Provider keys stored in the config
  store are encrypted with `encryption_key`
  (`env.BIFROST_ENCRYPTION_KEY`). Losing it means re-entering every provider
  key. It is the single most important secret in this deployment and belongs
  in Secrets Manager with versioning, and in the restore runbook.
- **Ownership.** No human issues or revokes a per-person key: minting is an
  on-demand call from the engineer's own session and revocation is the
  janitor's reconcile loop, both designed in
  [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md). The Bifrost admin
  allowlist is still a human's list, owned by jagoda for now.

## Persistence, backup and upgrade

- **Store.** RDS for PostgreSQL, `config_store` and `logs_store` both
  `type: "postgres"` with `ssl_mode: "require"`. The instance is private, in
  the DB subnet group, encrypted at rest, with automated backups enabled and
  deletion protection on. The master credential is generated, stored and
  rotated by RDS in Secrets Manager (`manageMasterUserPassword`), never
  populated by hand, and reaches the task as an `env.` reference.
- **Availability.** Multi-AZ is the robust choice and protects the database
  against an AZ failure, but it does not make the gateway highly available:
  the OSS app is a single Fargate task, and a task replacement is still an
  outage. Multi-AZ is therefore a cost/benefit decision rather than an
  HA claim. **Item 7 chooses single-AZ**, which is defensible for the
  inner loop; the DB subnet group already spans both private subnets, so
  `multiAz: true` in `deploy-workbench/rds.ts` is the whole of that change if
  the budget ever justifies it.

  **Amended 2026-11-03:** "a task replacement is still an outage" stays true,
  but it is no longer the whole story. A task replacement happens for an image
  upgrade, for a boot-only configuration change, and for a credential or health
  event, and most configuration and governance changes no longer need one at
  all: they converge on the running task. The restarts that remain, what still
  needs one, and why are
  [`bifrost-reconciler.md`](./bifrost-reconciler.md), decisions 1 and 2. This
  entry's HA claim is unchanged.
- **Content.** `client.disable_content_logging: true` on the client, and audit
  every virtual key for `disable_content_logging: false`. Keep
  `client.allow_per_request_content_storage_override` at its default (`false`)
  so the `x-bf-disable-content-logging: false` header cannot turn content back
  on for one request. Upstream is explicit that the layers compose and that a
  key with `false` overrides the global setting
  (`docs/features/observability/content-logging.mdx`).
- **Retention.** There are two settings at the pinned tag and they are not
  interchangeable. `client.log_retention_days` is the cleanup job's window and
  the one `PUT /api/config` validates — it rejects anything below `1`
  (`handlers/config.go`, "log_retention_days must be at least 1") — while
  `logs_store.retention_days` is the store's own purge window, whose valid
  range starts at `0`. A store that has never saved the first one reports `0`
  on `GET /api/config`, so anything that round-trips the server's own config
  back (the first-admin claim does) gets a `400` until it raises the value.
  `deploy-workbench/bifrost/config.json` sets both to 90 days, so there is one
  retention story rather than two. The account's
  Bedrock invocation log uses 365 days because it is the durable
  cost-attribution record; the gateway log is an operational and budget
  record, and 90 days covers a budget cycle. Raise it, or offload to object
  storage, if the cost history needs to outlive the budget window.
- **Backup.** RDS automated backups plus manual snapshots before an upgrade,
  with a documented restore. The encryption key and provider keys are in
  Secrets Manager and are not part of a database snapshot; a restore is
  "snapshot into the same VPC plus the same Secrets Manager values". A
  restore must be rehearsed once, because a backup nobody has restored is a
  belief.
- **Upgrade.** Pin the image by tag and digest (`maximhq/bifrost:v2.9.2` at
  the time of writing) and update it in a PR that also bumps the digest. The
  procedure is: RDS snapshot, register a new task definition, update the
  service, watch `/health` and the logs. Bifrost runs store migrations at
  startup, so the snapshot is the rollback, not the previous image alone.
  Rollback is previous digest plus snapshot if the schema moved; previous
  digest alone if it did not. RDS engine upgrades are separate and follow
  RDS's own version windows.

  **Amended 2026-11-03:** the procedure above is the image-upgrade path, and it
  is unchanged for a schema-breaking bump. What is narrower now is how often it
  is reached, and what a rollback means for a change that is not an image. A
  configuration or governance change is reverted, not restored: revert the
  committed file and the reconciler converges the running task back within one
  tick (5 minutes for governance) or one deploy run (for config), with the task
  definition and the task untouched. The snapshot remains the rollback of last
  resort, which is what a migration that touched the data needs. The old
  alternative, repointing a per-colour database, is gone with the archived
  plan. See [`bifrost-reconciler.md`](./bifrost-reconciler.md), decision 14 and
  "Failure, rollback, observability". The restore rehearsal above still stands.

## Observability, usage and cost

- **Per-request records.** The built-in log store captures model, provider,
  latency, tokens and cost per request, keyed by virtual key and team
  (`docs/features/observability/default.mdx`). With content logging off, what
  remains is metadata — the same posture as the account's Bedrock invocation
  logging, and for the same reason.
- **Metrics.** Bifrost exposes `/metrics` (Prometheus) when the telemetry
  plugin is on, which it is by default. There is no Prometheus in the
  workbench account today, so the low-friction path is the CloudWatch agent
  scraping `/metrics` on the task and publishing selected series, plus
  container logs in a CloudWatch log group. A real Prometheus/Grafana stack is
  a larger decision and is not required for phase one. `/metrics` has no
  direct ALB rule (see "Routing, and the edge invariant"), and a machine
  scraper cannot pass Google SSO, so the scraper must run **inside the task or
  a sidecar and read it over loopback**, with the setup token the OSS setup
  lock requires. Any credential a scraper needs is not a human's SSO session,
  so it cannot be scraped through the proxy.
- **Cost tracking.** Bifrost computes cost from its model catalog. Fireworks
  pricing should be checked against the catalog and overridden with
  `custom_pricing`/pricing overrides if it is wrong or missing — a gateway
  whose per-key cost numbers are wrong is worse than one with none, because
  those numbers are the whole answer to "who spent what" and what the per-key
  and per-provider budgets are enforced against.
- **Budgets and alerts.** The account already has `workbench-monthly-spend` in
  `deploy-workbench/index.ts` with actual and forecasted email notifications.
  It is no longer the only guardrail: since
  [`bifrost-reconciler.md`](./bifrost-reconciler.md) decisions 13 and 18 the
  reconciler converges a per-person budget onto every Lambda-managed key — $1500
  a calendar month on the Bedrock provider entry and $100 on the Azure entry,
  and nothing on Fireworks, so DeepSeek stays uncapped. Per-key and per-team budgets inside Bifrost were
  dropped by agreement on #404
  ([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), "Deferred") and the
  key-level ones have since come back; what is still true is that the AWS budget
  is an alert rather than a rationer — it lags hours and stops nothing — so the
  gateway's own cap is now the thing that actually refuses a request. RDS adds
  its own storage and instance cost, which the account budget already covers.
- **Audit.** CloudTrail for the account covers infrastructure actions. The
  gateway's own log is the record of model traffic. Neither is a content log,
  by design.

## Migration from direct provider access, and rollback

The migration is configuration on the harness side, so it is reversible for as
long as the direct path is kept.

- **Phase A — stand up and prove out.** Deploy the gateway, and verify it
  end-to-end: `/health` green through the ALB over TLS; an inference request
  succeeds with a virtual key and fails without one; a Bedrock request
  succeeds through the task role; content logging is off; cost numbers match
  a small set of known calls. Nothing depends on it yet. This phase is the
  gate for everything after it.
- **Phase B — shadow.** Route one engineer's harnesses through it while their
  direct provider credentials stay in place. Compare cost and token numbers
  between the gateway and the provider's own billing for a week. Fix routing,
  model aliases and pricing before more people depend on it.
- **Phase C — pilot.** Move a handful of engineers and the `gp-pi` container
  to the gateway. Keep the direct Fireworks key in the container's secrets
  during this phase, unused, so a gateway outage is a one-line env change, not
  an outage.
- **Phase D — default.** Make the gateway the default for every harness.
  Remove direct provider keys from engineer environments and from the
  container's default env. Keep the break-glass direct key in Secrets Manager,
  documented and audited, for the duration of one full cycle.
- **Phase E — close the credential loop.** How virtual keys reach a person's
  harnesses and the `gp-pi` container, and how offboarding takes them away.
  **Designed** in [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md): a key
  is minted on demand from Identity Center membership and deactivated by a
  scheduled janitor when that membership ends. Rotation is deferred there and
  recorded, not designed. Implementation is still gated on the gateway proving
  out in phase A and being exercised in phases B–D.
- **Phase F — tighten.** Narrow `WorkbenchAccess`'s Bedrock invoke to what the
  gateway's task role needs (or remove it from engineers entirely), which is
  the payoff the workbench document's open question about removing
  `bedrock:*` from `EngineerAccess` is pointing at. This is a follow-up with
  its own PR.

**Rollback, at each phase:**

- Phases A–D: revert the harness base URL and restore the direct key. The
  direct path is still there; the gateway is bypassed, not dismantled.
- Phase E and later: the break-glass key in Secrets Manager is the path back.
  Re-issuing per-engineer direct keys is the manual fallback if that fails.
- Data rollback: the RDS snapshot. Config rollback: the repo's `config.json`
  and Secrets Manager versions.

The failure to plan around is not "the gateway returns errors" — Bifrost's
provider fallback handles a single provider being down. It is "the single OSS
task is down", at which point every harness stops. That is the reason
break-glass survives the later phases, and it is the honest cost of choosing
OSS over Enterprise clustering.

## Risks, open questions and out-of-scope

### Risks

- **Single point of failure.** OSS is single-node, so the gateway is one
  Fargate task and a choke point for all coding. RDS Multi-AZ protects the
  database, not the app. Mitigated by break-glass, not eliminated.
- **A public endpoint and an admin UI.** Inference is protected by virtual
  keys; the admin surface is protected by oauth2-proxy with a static email
  allowlist and Bifrost's OSS setup lock (the shared admin password no longer
  gates a request; it is only the credential a re-enabled auth would use). The
  allowlist is separate from the
  Identity Center `Admins` group that `sheriff` mutates, so the two drift; the
  most likely incident is an admin who was removed from `Admins` but not from
  the Bifrost list, or a new admin who cannot get in. The list is the control,
  and its owner is named above.
- **Replayed reasoning on Amazon Ergo.** `global.amazon.ergo-1.0` returns a bare
  `400 The provided request is not valid` when a client replays an encrypted
  reasoning block, which is what any multi-turn Ergo session accumulates: the
  model mints a `reasoning.encrypted` detail on every reasoning turn and the
  client sends it straight back. The same history answers **200** on
  `/anthropic/v1/messages` and **400** on `/v1/chat/completions`, so this is a
  translation bug in the chat path, not a property of the model. On the chat
  path `converseReasoningShape` falls back to `BedrockReasoningShapeText`
  because ergo is not an Anthropic model, and the text branch drops a detail
  that carries no signature (`converseRequiresSignedReasoning` is likewise false
  for ergo). The encrypted block is discarded rather than replayed as
  `redactedContent`, and Bedrock rejects the turn. Claude models are spared by
  the name check that Ergo misses.

  Bifrost's fail-soft path ("retrying once without it") does not cover it
  either, for a second and independent reason: it is gated on the 400 naming a
  reasoning token — `encrypted`, `reasoning`, `thinking` or `thought`
  (`core/encryptedreasoning.go`, `shouldStripReasoningAfterClientError`) — and
  Ergo's verdict sentence names none of them. Verified against the failing
  history: stripping `reasoning_details` by hand returns 200.

  The fix belongs upstream and is small (give Ergo the redacted reasoning shape
  and signed-reasoning requirement, or publish it in the datasheet caps). Until
  it lands, an Ergo session that carries a reasoning block fails on the chat
  endpoint, and the choice on our side is to serve Ergo over the Anthropic
  shape or to drop it from the served set.
- **The mint path holds an admin-level credential.** The per-user key Lambda
  and the janitor
  ([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md)) both read the setup
  token from Secrets Manager and call the admin API from inside the VPC. They
  are the second and third holders of that token after the oauth2-proxy
  sidecar, and the first holders that *write* with it — the sidecar only
  presents it on a request a human already made — which is why that design
  keeps both functions small, forbids logging request or response bodies, and
  scopes the secret read to one grant each. A bug there is an admin-surface
  bug, not an inference one.
- **The SCP relaxation.** Removing `rds:*` from `DenyDataStores` widens what
  the workbench account can run. It is deliberate and reviewed, and the
  remaining denies (`redshift`, cross-account S3, non-`us-west-2`; `dynamodb`
  was carved out later for the inference proxy) are untouched, but the
  data-boundary argument in `workbench-account.md` is
  weakened by exactly this much and should be re-read before the PR merges.
- **The encryption key.** Losing it invalidates stored provider keys. It must
  be in Secrets Manager, versioned, and in the restore runbook.
- **Content logging defaults to on.** Every layer must be turned off
  explicitly, and a virtual key created with `false` silently overrides the
  global setting. The plan treats this as a data-boundary control, not a
  preference.
- **RDS backup and upgrade.** A gateway whose database cannot be restored is a
  gateway with no configuration. The snapshot-before-upgrade rule and the
  restore rehearsal are the controls; RDS engine upgrades are their own
  maintenance window.
- **Upstream velocity.** Bifrost ships frequently and the image tag moves
  weekly. Pinning by digest and upgrading deliberately is the control; `latest`
  is not acceptable for a component every harness depends on.
- **Cost attribution accuracy.** If the model catalog's pricing is wrong for
  Fireworks, budgets enforce against wrong numbers.
- **The SCP as a surprise.** The workbench SCP denies services and regions,
  and it binds the deploy pipeline too. The workbench document's own lesson —
  `aws-marketplace` broke the pipeline on its first apply — is the precedent:
  check a new action against `deploy-workbench.yml`, not only against a
  person.

### Open questions a human has to answer

What genuinely remains open:

- **The Bifrost admin allowlist versus `Admins`.** The allowlist under
  `deploy-workbench/` is maintained by hand (jagoda for now) and is a
  different list from the Identity Center `Admins` group that `sheriff`
  mutates. Decide whether to keep them separate, generate the Bifrost list
  from `Admins` (which needs an Identity Store reader oauth2-proxy does not
  have, so a small job would have to write the file), or move to Verified
  Access, which reads `Admins` natively at roughly $200/month.
- **RDS size and Multi-AZ: answered by item 7.** Single-AZ, `db.m5.large`,
  20 GiB gp3 (RDS's minimum), no storage autoscaling, 7-day automated backup
  retention, and a master password RDS manages and rotates in Secrets Manager
  rather than one a human types. PostgreSQL 16, which is the version
  upstream's installation guide states as the minimum and the version its own
  guides run (`postgres:16-alpine`); 17 is documented as supported but never
  exercised upstream. What remains is not a decision but a test: item 23
  rehearses the restore.

  **Amended 2026-11-23:** the class is `db.m5.large`, not the `db.t4g.micro`
  item 7 shipped, and item 7's "start as small as reasonable" no longer
  describes it. The gateway took a database IO saturation outage — the
  instance's storage could not serve the gateway's reads and writes — and the
  class was raised in the console to `db.m5.large`, x86 where `t4g` was
  ARM/Graviton, to end it. `deploy-workbench/rds.ts` now declares that class so
  a refresh and apply cannot reconcile the instance back onto the class that
  saturated. This is a
  stopgap sized on one incident, not a measured steady state: the volume's
  provisioned IOPS and throughput, retention and Multi-AZ are still open
  decisions, and 20 GiB gp3 with autoscaling off is unchanged.
- **Model allowlist: answered under "Inference residency" in "Provider
  configuration".** The Bedrock list is eight `global.` profiles and the
  Fireworks list is one US-only router on the US-only host, and the Bedrock
  half is no longer a residency control. What is left of this question is the
  pricing half, and it is sharper rather than smaller: US-only Serverless is 1.5x
  the base price from 2026-09-01, so a catalog entry that prices the base model
  is wrong by that factor and every per-key cost number inherits the error,
  while the Bedrock entries moved from the geo table to the global one and must
  agree with it. Wrong pricing makes a budget wrong, and there is one now on the
  Bedrock entry. Item 16.
- **How a person is designated for a higher tier.** One key per person and one
  default tier are designed; "who may reach the higher-grade models" is
  deliberately deferred, with the two candidate shapes — a second Identity
  Center group, or an edited per-person record — recorded in
  [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), "Deferred, recorded
  and not designed".
- **Does the Bedrock invocation log stay?** Once the gateway routes Bedrock,
  the workbench step 17 log still records the calls, but attribution moves
  from `identity.arn` to the virtual key. Decide whether the log is kept for
  defense in depth, or retired.

### Out of scope

- Deploying anything. This is a plan.
- Buying or evaluating Bifrost Enterprise. **The plan is OSS for now.**
  Enterprise is a documented future option: it would add native OIDC/SSO and
  SCIM, `vault_store` secret references, clustering (real multi-node HA) and
  access profiles, at a licensing cost and a procurement step. Nothing here
  depends on it.
- Implementing virtual-key distribution and `gp-pi` wiring. The design is
  [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md) (phase E) and this
  document stops at naming it; the implementation is gated on the gateway
  being proven out.
- Replacing or re-scoping `WorkbenchAccess`, removing `bedrock:*` from
  `EngineerAccess`, or changing the workbench SCP beyond the `rds:*` relaxation
  described above. Those are follow-ups with their own PRs.
- Any change to the `delegate` worker, the `ops` delegate pipeline, or
  production traffic. The gateway is for the developer inner loop.
- A Prometheus/Grafana buildout. CloudWatch plus the built-in UI is the phase
  one answer.
- Multi-region, multi-account or multi-node gateway topologies.

## Phased task list

Rough sequencing; each numbered item is a PR unless it says otherwise. The
dependencies that matter are called out: nothing that assumes a name, a
network or a permission can land before the item that creates it.

**Phase 0 — prerequisites**

1. **Relax the workbench SCP for RDS.** Remove `rds:*` from `DenyDataStores`
   in `deploy-org/policies.ts`, leaving `redshift:*` denied (`dynamodb:*` was
   later carved out for the inference proxy's key table).
   Applied by `deploy-org.yml`. This must merge and finish applying before the
   RDS instance can be created. Record the decision in
   `docs/workbench-account.md`'s open questions so the account's plan stays
   true.
2. **DNS delegation.** Add the `workbench.goodparty.org` zone to
   `deploy-workbench/` and the NS record to `deploy/`, in the
   infra-zone-delegation shape. The NS record must exist before ACM
   validation.
3. **Mirror the image.** Mirror `maximhq/bifrost:v2.4.0` into an ECR
   repository in the workbench account, pinned by digest, following the
   delegate image's build/push pattern in `.github/workflows/deploy.yml`.
   Decide the digest upgrade cadence.
4. **Google OAuth client and the admin allowlist.** Create the Google Cloud
   OAuth client (Web application, consent screen Internal, redirect URI
   `https://bifrost.workbench.goodparty.org/oauth2/callback`) — a manual
   console step, the same one `agent-swarm/README.md` documents — and commit
   the initial `deploy-workbench/bifrost/allowed-emails.txt`. Neither is a
   deploy; both block the phase 1 oauth2-proxy component.

**Phase 1 — network and compute**

5. Add the network to `deploy-workbench/`: VPC, two public subnets, two
   private subnets across two AZs, NAT (or VPC endpoints), route tables, the
   DB subnet group and the security groups.
6. Add the ALB, its target groups and listeners, the ACM certificate and
   validation, and the Route 53 alias, all taking the explicit provider.
7. Add the RDS Postgres instance, private and encrypted, with automated
   backups and deletion protection, and its credentials in Secrets Manager, in
   `deploy-workbench/rds.ts`. PostgreSQL 16, single-AZ
   `db.m5.large`, 20 GiB gp3 with autoscaling off, 7-day automated backups,
   deletion protection, no public access, and the RDS-managed master password
   whose secret ARN is exported as `bifrostDatabaseSecretArn`. It consumes the
   DB subnet group and the task-only security group from item 5, which is not
   touched; the ECS task definition and the read grant on that secret arrive in
   item 8, so the database is created and consumed by nothing until then.

   **Amended 2026-11-23:** item 7 shipped `db.t4g.micro`; it is `db.m5.large`
   now, x86 rather than ARM/Graviton, after an IO saturation outage. The
   reasoning and the still-open sizing levers are in the open-questions entry
   "RDS size and Multi-AZ" above.
8. Add the ECS cluster, task definition and service, copying the
   task-definition idiom in `deploy/components/worker.ts` (execution role with
   the managed ECS policy plus secrets read, a separate task role scoped to the
   Bedrock model list, `secrets` from Secrets Manager, `awslogs`,
   `initProcessEnabled`), and the CloudWatch log group, in
   `deploy-workbench/ecs.ts`. One cluster with container insights; one Fargate
   task definition at 1 vCPU / 2 GB (item 8 shipped it at 0.5 vCPU / 1 GB, the
   starting size raised on measured CPU ceilings — see "Sizing was raised on
   measured CPU"), `awsvpc`, x86_64 because the mirror pulls
   `linux/amd64`; one task, `desiredCount: 1`, with
   `minimumHealthyPercent: 0` / `maximumPercent: 100` so a deploy stops the old
   task before starting the new one rather than briefly running two — ECS's
   defaults (200/100) permit that overlap, and two OSS Bifrost processes against
   one database is the multi-node configuration upstream does not support; the
   `/aws/ecs/bifrost` log group at 30 days. It consumes item 5's private subnets
   and task security group and item 7's database secret, and declares neither
   again. It deliberately did **not** name a target group; item 9 adds the
   rules and the registration together, and its entry below supersedes this
   sentence.

   The task definition is `deploy/components/worker.ts`'s idiom, with two
   deliberate differences. The task role is a separate identity holding only
   `bedrock:Converse`, `bedrock:ConverseStream`, `bedrock:InvokeModel` and
   `bedrock:InvokeModelWithResponseStream` on `bedrockInvokeResources()`
   (`utils/bedrock-models.ts`), plus `bedrock:ListFoundationModels` on `*` so
   the provider's model list renders (see "Compute: ECS Fargate" and "Provider
   configuration"; that action has no resource type, so it is the single
   wildcard in the role), where the delegate's task role carries five
   AWS-managed read policies and wildcard resources, because the gateway is a
   proxy rather than an agent that explores the account. And the execution
   role reads three secrets, not one: `bifrost/gateway`, `bifrost/oauth2-proxy`
   (so item 9 is not also an IAM change) and the RDS-managed master secret,
   which is the `PG_PASSWORD` item 7 handed over.

   The two secret containers are **not** Pulumi resources. `fill-secrets.sh`
   created them out of band and they hold real values, so a Pulumi-owned
   container could be replaced and delete them. The task definition references
   them by the names and JSON keys that script writes —
   `bifrost/gateway`'s four into the Bifrost container — and `preview` reads
   nothing from Secrets Manager at all, which is what keeps it working without
   `secretsmanager:GetSecretValue`. At item 8 the three `OAUTH2_PROXY_*` keys
   were named in the module and read-granted but not injected; item 9 injects
   them into the sidecar. `BIFROST_CONFIG` and the rest of the runtime
   configuration are item 10, so **the container cannot answer `/health` until
   then**; the plan's staging, not a defect.

   The service's load-balancer registration is constrained by the sequencing
   rather than by either item. ECS's `CreateService` rejects a target group
   that no listener or listener rule references — `InvalidParameterException:
   The target group with targetGroupArn ... does not have an associated load
   balancer` — and item 6 attaches neither group to a routing rule: the HTTPS
   listener's default action points at oauth2-proxy, deliberately fail-closed.
   So item 8 cannot register against either group, and the plan's "registered
   against both ALB target groups" cannot hold until the rules exist. The
   association and the attachment therefore belong to item 9, with the rules;
   until then the task runs with no target registered, which is the safe
   direction — the ALB's default action answers 503, and a container cannot
   fail a health check nobody is asking for. `ingress.ts` records item 8 as the
   one that could not register and item 9 as the one that supplies the rules
   and the registration together.
9. Add the oauth2-proxy sidecar to the task definition and the
   admin/inference ALB routing: the `/oauth2/*` and admin-path rules to the
   oauth2-proxy target group on 4180, the inference-prefix rule to the Bifrost
   target group on 8080, the derived oauth2-proxy image with the allowlist
   baked in, and the three `OAUTH2_PROXY_*` secret containers, in
   `deploy-workbench/ecs.ts` and `deploy-workbench/ingress.ts`.

   The task definition runs two containers: Bifrost on 8080 unchanged, and
   the derived oauth2-proxy image (`oauth2-proxy-image.ts`) on 4180 with the
   three `OAUTH2_PROXY_*` keys from `bifrost/oauth2-proxy`, the
   Google/cookie/upstream settings from "Protecting the admin surface"
   (`OAUTH2_PROXY_UPSTREAMS: http://127.0.0.1:8080`, the allowlist at
   `/etc/oauth2-proxy/allowed-emails.txt`, the redirect URL and whitelist
   domain derived from the ingress hostname), `awslogs` into the same log group
   and `initProcessEnabled`. Both containers are essential, and their cpu/memory
   reservations split the task's 1 vCPU / 2 GB — the sidecar's 64 CPU / 128 MB
   unchanged, Bifrost taking the rest — rather than growing the task again,
   because Fargate rejects reservations that exceed the task.

   The HTTPS listener gains four rules, none of which re-points the default
   action: `/oauth2/*` to oauth2-proxy (priority 10), `/` and `/api/*` to
   oauth2-proxy (20), the five inference prefixes to Bifrost (30), and
   `/health` and `/metrics` to Bifrost (40). An unmatched path still falls to
   the oauth2-proxy default, and the only paths that reach the gateway directly
   are the enumerated inference and telemetry ones, so no admin or login path
   bypasses the proxy. `/health` is on Bifrost because item 12 proves it through
   the ALB, and `/metrics` stays on Bifrost's own basic auth; they are a
   separate rule because an ALB `path-pattern` condition accepts at most five
   values.

   **Superseded by the proxy-only auth change.** Dashboard auth is off, and
   the direct rules are the inference prefixes plus `/health`; `/metrics` is no
   longer routed directly. See "Routing, and the edge invariant" and "Bifrost's
   own login is off" above; this entry describes the routing as item 9 first
   shipped it.

   The service registers the single task as a target in both groups, with the
   listener rules as an explicit `dependsOn` so the groups are associated
   before `CreateService` runs. That is the registration item 8 could not make,
   and the reason moves with it; `ingress.ts` does not claim item 8 registers
   a target.

   One consequence to know before item 12: the sidecar names all three
   `OAUTH2_PROXY_*` keys, so the ECS agent will not start the task until item 11
   has written them to `bifrost/oauth2-proxy`. That is the plan's sequence —
   nothing can serve traffic before item 10 supplies `BIFROST_CONFIG` anyway —
   and it fails closed rather than starting a proxy without its credentials.
   This item changes no secret value, no `config.json` and no image pin.

**Phase 2 — the gateway itself**

10. Commit the non-secret `config.json` under `deploy-workbench/` with
    providers, client settings and the `governance` block, using `env.`
    references; have Pulumi store it as a plain SSM `String` parameter and
    inject it as `BIFROST_CONFIG`. Set `source_of_truth: "config.json"` for
    the sections the repo owns.
11. Add the secret containers and the read grants, and write the secret
    values out of band (provider keys, `BIFROST_ENCRYPTION_KEY`, admin
    credential, `OAUTH2_PROXY_CLIENT_ID`, `OAUTH2_PROXY_CLIENT_SECRET`,
    `OAUTH2_PROXY_COOKIE_SECRET`, and `VK_*` only for a key declared here —
    per-person keys are minted, not written, so they have no `VK_*`).
12. Bring the service up and prove phase A: `/health` green through the ALB
    over TLS, inference succeeds with a virtual key and fails without one, a
    Bedrock request succeeds through the task role, and the admin path
    redirects to Google sign-in and rejects an address not on the allowlist.
13. Confirm content logging is actually off end-to-end: make a request with a
    known marker string and show it is absent from the log store and any
    connector. The upstream docs are explicit that the layers compose, so this
    is a test, not a reading.
14. Create the `engineering` team declaratively in `config.json` — the team and
    no budget of its own, since the caps live on each key's provider entries
    rather than under a team ([`bifrost-reconciler.md`](./bifrost-reconciler.md),
    decisions 13 and 18) — and write the issue/rotate/revoke runbook next to the
    other runbooks. **Superseded in part** by
    [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md): a per-person key is
    minted from Identity Center membership rather than declared here, so this
    file carries the team and no key per person, and the runbook becomes the
    design document beside `gp-pi bifrost-key`.

**Phase 3 — observability and cost**

15. Wire `/metrics` into CloudWatch (agent scrape) or the chosen metrics path.
    It is no longer reachable over the ALB and cannot be scraped through Google
    SSO, so the scraper reads it over loopback from the task or a sidecar, with
    the setup token the OSS setup lock requires.
16. Reconcile gateway cost numbers against a week of provider billing for the
    pilot, and add pricing overrides if they disagree. The US-only premium is
    the expected first disagreement: Fireworks' US-only Serverless is 1.5x the
    base model's price, and Bifrost's catalog may price the base model or have
    no entry for the router id at all, so the override is the multiplier and
    the check is that the gateway's number matches the bill rather than the
    catalog.
17. Confirm the account budget is wired and that a threshold crossing is
    actually delivered (the workbench document's warning about alerts that only
    prove the wire exists). It is not the only guardrail any more — the
    reconciler enforces a per-person Bedrock cap of $1500 a calendar month on
    every Lambda-managed key ([`bifrost-reconciler.md`](./bifrost-reconciler.md),
    decision 18) — but it is the one whose delivery is worth proving independently
    of the gateway.

**Phase 4 — migration**

18. Shadow: move one engineer's harnesses to the gateway, direct path intact.
    Run for a week.
19. Pilot: move a handful of engineers and the `gp-pi` container, direct key
    still present but unused.
20. Default: move every harness, keep the break-glass key, and document the
    rollback in the runbook.

**Phase 5 — close the loop and harden**

21. Credential distribution and `gp-pi` wiring (phase E above), gated on the
    gateway having proven out. **Designed** in
    [`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), whose own numbered
    steps 1–6 are the implementation plan for it; a PR implementing one of
    them names that document and its step, not this item.
22. Tighten `WorkbenchAccess`/`EngineerAccess` Bedrock invoke and remove
    direct provider keys, in a separate PR, after a full cycle on the gateway.
23. A restore rehearsal from an RDS snapshot, recorded with its date and the
    evidence.
24. A digest-upgrade rehearsal, including a migration rollback, recorded the
    same way.

## Upstream basis and version

The plan is based on the upstream repository at tag **`transports/v2.3.0`**
(2026-10-13) and the matching container image
**`docker.io/maximhq/bifrost:v2.3.0`** (published 2026-10-13). The image the
gateway runs is pinned at **`v2.9.2`** (`transports/v2.9.2`), which keeps the
datasheet entry overrides the reconciler's metadata half uses and the v2.9.0
security fixes (Go 1.27.4, `golang.org/x/net` 0.62.0, and the
passthrough/origin tightening that this deployment's config already satisfies),
and adds v2.9.2's governance-sync deadlock/atomic-sync fixes, Pi per-message
effort forwarding and the Bedrock, Kimi, Ergo and Claude stream/tool fixes;
`deploy-workbench/bifrost-image.ts` records the digest resolution and the
migration-by-migration comparison from the previous pin (`v2.9.1`, and before
that `v2.7.0` and `v2.4.0`, which carried the v2.3.1 Bedrock cache-point fix
and the v2.3.2 `crypto/x509` security release). The store migrations the jumps
add are additive or widenings (v2.9.1 -> v2.9.2 adds nullable columns, nullable
sequence-numbered log columns and concurrent indexes) — not one drops a table
or column an earlier version created, and none deletes or rewrites stored rows
this deployment holds. An older binary therefore ignores what it did not
write, and the pin can be rolled back on the previous digest alone — the
mechanism is that `framework/migrator` does not reject a migration ledger
ahead of the binary's list (`ValidateUnknownMigrations` defaults to false at
`v2.4.0`, `v2.7.0`, `v2.9.1` and `v2.9.2`). The RDS snapshot stays item 24's
rollback of last resort, and that rehearsal is still outstanding. The facts
this plan states were read at `v2.3.0` and re-checked at `v2.4.0`, `v2.7.0`,
`v2.9.1` and `v2.9.2` where a bump could have changed them: the injected
`config.json` against `transports/config.schema.json`, and the Bedrock
cache-point functions behind the two `prompt_cache` blocks, neither of which
moved at v2.9.2. See "Prompt caching" under Provider configuration. Its docs
under `docs/`. The Helm chart at `transports/v2.9.2` is `2.1.54` with a stale
`appVersion: 2.4.0`; the image
tag, not the chart `appVersion`, is the version that matters. The repository's default branch is `dev`, and the
`docs/quickstart/cli/coding-agents.mdx` page cited above was fetched from
`main`, which is ahead of the tag; the harness table is stable but should be
re-checked at implementation time.

Specific upstream pages this plan leans on, all under
`docs/` at the pinned tag unless noted:

- `deployment-guides/ecs.mdx`, `deployment-guides/docker-tuning.mdx` —
  container deployment, ports, health check.
- `deployment-guides/how-to/multinode.mdx` — the OSS single-node limit.
- `deployment-guides/config-json.mdx`,
  `deployment-guides/config-json/storage.mdx`,
  `deployment-guides/config-json/governance.mdx`,
  `deployment-guides/config-json/source-of-truth.mdx`,
  `deployment-guides/config-json/secret-management.mdx` — config, SQLite vs
  Postgres, declarative governance, reconciliation, and the Enterprise-only
  vault integration.
- `features/governance/virtual-keys.mdx` — virtual keys, teams, budgets,
  expiry, mandatory auth.
- `features/observability/default.mdx`,
  `features/observability/prometheus.mdx`,
  `features/observability/content-logging.mdx` — logging, metrics, and the
  content-logging layers.
- `providers/supported-providers/fireworks.mdx`,
  `providers/supported-providers/bedrock.mdx` — provider auth, including
  Bedrock's inherited IAM role.
- `enterprise/user-provisioning.mdx`,
  `enterprise/auth-proxy/aws-alb.mdx` — the Enterprise OIDC/SCIM and ALB IAP
  features that OSS does not have.
- `quickstart/cli/coding-agents.mdx` (from `main`) — harness paths and the
  `bifrost` CLI.

Bifrost is Apache-2.0. The features this plan deliberately does not use —
clustering, SSO, access profiles, AWS Secrets Manager `vault_store` — are
Enterprise-only, and the plan is written to stand on OSS alone.
