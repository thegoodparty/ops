import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { WORKBENCH_ACCOUNT_ID } from "../utils/accounts";
import { createDeployRole, DEPLOY_ROLE_NAME } from "./deploy-role";
import { createPreviewRole } from "./preview-role";
import { createWorkbenchZone } from "./dns";
import {
  BIFROST_UPSTREAM_DIGEST,
  BIFROST_UPSTREAM_REPOSITORY,
  BIFROST_UPSTREAM_TAG,
  createBifrostRepository,
} from "./bifrost-image";
import { createWorkbenchNetwork, REGION } from "./network";
import { createOauth2ProxyRepository } from "./oauth2-proxy-image";
import { createBifrostBootstrapRepository } from "./bootstrap-image";
import { createBifrostGatewayRepository } from "./pg-password-image";
import { BIFROST_HOSTNAME, createBifrostIngress } from "./ingress";
import { createWorkbenchOutboundWebIdentity } from "./outbound-web-identity";
import { createBifrostDatabase } from "./rds";
import { createBifrostEcs } from "./ecs";
import { createBifrostDiscovery } from "./discovery";
import { createBifrostGovernanceParameters } from "./governance-parameters";
import { createModelMetadataOverridesParameter } from "./model-metadata-parameters";
import { createBifrostVkMint } from "./bifrost-vk-mint";
import { createBifrostInferenceProxy, PROXY_HOSTNAME } from "./inference-proxy";
import { createBifrostVkJanitor } from "./bifrost-vk-janitor";
import { WORKBENCH_ALERT_EMAIL } from "./alert-email";
import { createBifrostGatewayAlarms } from "./alarms";
import { createBifrostUsageExport } from "./usage-export";

/**
 * Contents of the `goodparty-workbench` account.
 *
 * Stack: `organization/workbench/main`. Account: 024901689212, reached by
 * assuming a role from the management account. Role running the deploy:
 * `github-actions-workbench-deploy`, via
 * `.github/workflows/deploy-workbench.yml`.
 *
 * No longer empty: step 17's invocation logging arrived first, then step
 * 10's deploy role (bottom of this file) and step 13's spend alerts (just
 * above it). What this file established before any of them is the path into
 * the account, so that each step debugs its own resources rather than the
 * credential chain underneath them.
 *
 * Unlike `deploy/` and `deploy-org/`, everything here takes an explicit
 * provider. Those two run in the account their credentials already belong to;
 * this one does not, and the default provider would quietly land resources in
 * the management account instead. `deploy.sh` disables the default provider
 * so that omitting `{ provider }` fails the apply rather than succeeding in
 * the wrong account.
 */

// The account id is a module constant rather than a read from the `org`
// stack. See "Cross-project dependencies" in the doc: an account id is
// immutable for the life of the account, so a StackReference would buy
// propagation that can never fire, at the cost of backend read access and the
// state passphrase in every consuming project.

/**
 * The way into the account.
 *
 * Step 10's cutover: the provider assumes `pulumi-deploy`, the role this
 * same stack creates in `deploy-role.ts`, which makes this file
 * self-referential in a way worth stating plainly. The apply runs as the
 * role the apply manages. That works because the role is administrator,
 * including over itself; `protect` on the role and its attachment is what
 * keeps an edit from locking CI out of the account, and the Admins
 * Identity Center assignment is the recovery path if that ever fails.
 *
 * Until the cutover this assumed `OrganizationAccountAccessRole`, the
 * administrator role Organizations plants in every member account, whose
 * trust names the management account *root* — any principal there holding
 * `sts:AssumeRole` — rather than a single role. That grant is removed in
 * this same change, and the role itself is deleted from the account as
 * step 10's final act, recorded in the step entry.
 *
 * `defaultTags` lives here rather than in `deploy.sh`. The `aws:defaultTags`
 * stack config the other two projects set applies to the *default* provider,
 * which this project disables, so setting it there would silently tag
 * nothing.
 *
 * `assumeRoles`, plural and an array, is the @pulumi/aws v7 spelling. The
 * singular `assumeRole` in the plan's sketch was v6 and no longer type
 * checks; the array is for role chaining, and one element is the ordinary
 * case.
 *
 * `allowedAccountIds` is the second guard, independent of the disabled
 * default provider. That one catches a resource that names no provider; this
 * one catches this provider resolving to credentials in some other account,
 * which is the same wrong-account create arriving by a different route. The
 * provider refuses to do anything rather than writing to the wrong place.
 */
/**
 * The role the provider assumes into this account.
 *
 * Apply uses the admin deploy role. Preview mode sets this to the read-only
 * `pulumi-preview` in `deploy.sh`, so a PR preview never holds admin here.
 * `deploy.sh` sets it explicitly either way rather than leaving it to the
 * default, so a local preview followed by a local apply cannot leave the
 * preview role in the stack's config and repoint an apply at it.
 *
 * The default is the deploy role, so an apply that predates this config is
 * identical to the hardcoded ARN it replaced. See pr-previews step 8 for the
 * cascade check: changing `roleArn` was an in-place provider update at step
 * 10's cutover, not a replacement of the resources behind it.
 */
const config = new pulumi.Config();
const providerRoleName = config.get("providerRoleName") ?? DEPLOY_ROLE_NAME;

const provider = new aws.Provider("workbench", {
  region: REGION,
  assumeRoles: [
    {
      // The role name comes from config: `pulumi-deploy` for an apply,
      // `pulumi-preview` for a preview, both set in deploy.sh. The name is
      // also spelled in the two role files and the grant in
      // deploy/components/ci-roles/policies.ts has to agree with it.
      roleArn: `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/${providerRoleName}`,
      // Shows up in the workbench account's CloudTrail as the session name.
      // Worth setting for an assume this privileged: it separates the apply
      // from the enable script's assume, which sets its own name.
      sessionName: "pulumi-deploy-workbench",
    },
  ],
  allowedAccountIds: [WORKBENCH_ACCOUNT_ID],
  defaultTags: { tags: { Environment: "workbench", Project: "workbench" } },
});

/**
 * The account this stack actually reached, recorded as an output.
 *
 * Not what forces the assume. Checked rather than assumed: a provider that
 * nothing uses is still registered and still validates its credentials, so
 * the role is assumed either way and a broken chain fails the apply with or
 * without this line. `allowedAccountIds` above is what turns landing in the
 * wrong account into an error.
 *
 * It earns its place as evidence. `pulumi stack output accountId` gives a
 * human, and the step 7 entry in docs/workbench-account.md, something to read
 * that says 024901689212, rather than an absence of errors in a run log.
 * `sts:GetCallerIdentity` needs no permission, so it adds nothing to the
 * grant.
 */
export const accountId = aws.getCallerIdentityOutput({}, { provider }).accountId;

// ---------------------------------------------------------------------------
// Model invocation logging: who used how many tokens.
//
// Step 17 of docs/workbench-account.md, which carries the full design and the
// reasoning for the two things most likely to be questioned here: why the
// bodies are switched off, and why this is not application inference
// profiles.
//
// The short version. Every invocation log record carries `identity.arn`
// automatically, and because engineers reach this account through Identity
// Center that ARN ends in their username. It also carries input and output
// token counts. Between them that is per-user, per-prompt attribution with
// nothing to create per engineer, nothing to configure in pi, and no way for
// a caller to misattribute itself.

const LOG_GROUP_NAME = "/aws/bedrock/modelinvocations";

/**
 * Where the records land.
 *
 * Retention is set rather than left at the default, which is never expire.
 * This log group gets a record per model call for as long as the account is
 * in use, so "never" is the one value that is certainly wrong.
 *
 * One year, raised from the ninety days this shipped with. Ninety answers a
 * question about last quarter; it cannot answer whether this quarter is
 * unusual, which is the question anyone actually asks about spend. A year of
 * records makes the comparison arithmetic rather than memory, and covers a
 * full budget cycle.
 *
 * The records are metadata only, a few hundred bytes each with no bodies, so
 * four times the window is still a negligible amount of stored data. 365 is
 * one of CloudWatch's accepted retention values; arbitrary day counts are
 * rejected.
 *
 * Worth knowing before changing this again: retention applies to events
 * already in the group, so lowering it deletes history immediately, and
 * raising it does not bring back anything that has already expired. This
 * raise lands before the first expiry, since logging began 2026-09-23, so
 * nothing is lost by it.
 */
const invocationLogs = new aws.cloudwatch.LogGroup(
  "modelInvocationLogs",
  { name: LOG_GROUP_NAME, retentionInDays: 365 },
  { provider },
);

/**
 * The role Bedrock assumes to write them.
 *
 * The two conditions are AWS's documented shape for this trust, and they are
 * the confused-deputy guard: without them any account able to induce Bedrock
 * to assume this role could write into our log group. `SourceAccount` pins
 * the caller and `SourceArn` pins it to Bedrock in this account.
 */
const invocationLogsRole = new aws.iam.Role(
  "modelInvocationLogsRole",
  {
    name: "bedrock-model-invocation-logs",
    assumeRolePolicy: pulumi.jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service: "bedrock.amazonaws.com" },
          Action: "sts:AssumeRole",
          Condition: {
            StringEquals: { "aws:SourceAccount": WORKBENCH_ACCOUNT_ID },
            ArnLike: {
              "aws:SourceArn": `arn:aws:bedrock:${REGION}:${WORKBENCH_ACCOUNT_ID}:*`,
            },
          },
        },
      ],
    }),
  },
  { provider },
);

// Scoped to the one log stream Bedrock writes, not to the log group, which is
// the resource shape AWS documents for this. No CreateLogGroup: the group is
// the Pulumi resource above, and a service that can create its own log groups
// can create them outside anything we manage.
new aws.iam.RolePolicy(
  "modelInvocationLogsRolePolicy",
  {
    role: invocationLogsRole.name,
    policy: pulumi.jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["logs:CreateLogStream", "logs:PutLogEvents"],
          Resource: pulumi.interpolate`${invocationLogs.arn}:log-stream:aws/bedrock/modelinvocations`,
        },
      ],
    }),
  },
  { provider },
);

/**
 * Logging itself, metadata only.
 *
 * **Every one of these flags defaults to `true`.** This is opt-out, not
 * opt-in, so omitting them logs the full prompt and completion of every call
 * a coding agent makes, which in this account means repository contents in a
 * log group. They are listed exhaustively and explicitly for that reason:
 * a reader should not have to know the default to see what this does.
 *
 * What survives is what we want. AWS describes each flag as controlling
 * whether that modality's *data* is included in the delivery, and the record
 * format keeps `input.inputTokenCount` as a sibling of `input.inputBodyJson`
 * rather than inside it. So the record, its `identity.arn` and its token
 * counts are expected to remain.
 *
 * Expected, not confirmed: no AWS page states that a record is still written
 * when every modality is off, and the failure mode is silent, an enabled
 * configuration over an empty log group. Step 17's acceptance criterion is
 * one real invocation followed by reading this group, for exactly that
 * reason.
 *
 * Known gap: the API has a fifth flag, `audioDataDeliveryEnabled`, and the
 * provider does not expose it, so it cannot be set here and presumably stays
 * on. No model in `utils/bedrock-models.ts` accepts audio today, so nothing
 * is delivered. Adding one reopens this, and the fix would be a
 * `PutModelInvocationLoggingConfiguration` call outside Pulumi.
 *
 * Singleton per region by AWS's design, which the provider warns about: this
 * resource must not be declared in a second stack or the two will overwrite
 * each other.
 */
new aws.bedrockmodel.InvocationLoggingConfiguration(
  "modelInvocationLogging",
  {
    loggingConfig: {
      cloudwatchConfig: {
        logGroupName: invocationLogs.name,
        roleArn: invocationLogsRole.arn,
      },
      textDataDeliveryEnabled: false,
      imageDataDeliveryEnabled: false,
      embeddingDataDeliveryEnabled: false,
      videoDataDeliveryEnabled: false,
    },
  },
  { provider },
);

/** Where to look, so the step 17 check does not start with a console hunt. */
export const invocationLogGroup = invocationLogs.name;

// ---------------------------------------------------------------------------
// Spend threshold alerts, by email.
//
// Step 13 of docs/workbench-account.md, reshaped in review: no budget
// actions (nothing here stops spend), no anomaly detection, no Slack for
// now — an email when actual or forecasted monthly spend crosses a
// threshold. The reasoning, and the deferred Slack paths, are in the step
// entry.
//
// `ABSOLUTE_VALUE` thresholds, so each number below is simply dollars and
// the budget's limit is only the console's reference bar; it is set to the
// highest threshold. The amounts are jeff's, arbitrary-but-reviewable, and
// each is a one-line change — the wire is the point here, not the values.
//
// Two honest caveats. Forecasted alerts need weeks of usage history before
// AWS can compute a forecast at all, so on this young account they are
// silent until then by construction, not by failure. And every budget alert
// lags billing data by hours: a runaway measured in minutes would want a
// token-rate alarm on the step 17 log group instead, which the step entry
// records as the known gap rather than something to build now.
//
// Budgets is account-global — its ARNs carry no region — so the provider's
// region is immaterial here, and `budgets:*` is one of the SCP's region
// exemptions, added with this step in mind.

/**
 * The step 1 group alias, imported rather than restated: the reconciler's
 * alarm and the gateway-health topic subscribe the same address, and one
 * constant is what keeps a typo from becoming a page nobody receives. See
 * `alert-email.ts`.
 */
const SPEND_ALERT_EMAIL = WORKBENCH_ALERT_EMAIL;

const spendNotification = (
  notificationType: "ACTUAL" | "FORECASTED",
  dollars: number,
) => ({
  comparisonOperator: "GREATER_THAN",
  notificationType,
  threshold: dollars,
  thresholdType: "ABSOLUTE_VALUE",
  subscriberEmailAddresses: [SPEND_ALERT_EMAIL],
});

new aws.budgets.Budget(
  "workbenchMonthlySpend",
  {
    name: "workbench-monthly-spend",
    budgetType: "COST",
    timeUnit: "MONTHLY",
    limitAmount: "20000",
    limitUnit: "USD",
    notifications: [
      // Actual spend: "this is real" early, then loud.
      spendNotification("ACTUAL", 5000),
      spendNotification("ACTUAL", 10000),
      // Forecasted: the mid-month runaway tripwires. Silent until the
      // account has enough history for a forecast to exist; see above.
      spendNotification("FORECASTED", 10000),
      spendNotification("FORECASTED", 20000),
    ],
  },
  { provider },
);

// ---------------------------------------------------------------------------
// The deploy role: what applies everything above, after step 10's cutover.
// In its own file because the comment there is the design record for the
// door into this account — what the role may do matters less than who can
// assume it, and the why takes some explaining. Created while the provider
// above still uses the bootstrap role — the apply that creates a role cannot
// assume it — and the provider repoints in the cutover PR, when the grant
// added alongside this in deploy/components/ci-roles/policies.ts has already
// been applied.
const deployRole = createDeployRole({ provider });

/** Evidence for the step 10 entry: the apply log should show this ARN. */
export const deployRoleArn = deployRole.arn;

// ---------------------------------------------------------------------------
// The preview role: what a `pulumi preview` assumes after step 8, so a PR
// never reaches this account as the admin apply role. In its own file for the
// same reason as the deploy role: the trust is the design record.
const previewRole = createPreviewRole({ provider });

/** Evidence for the step 8 entry: the apply log should show this ARN. */
export const previewRoleArn = previewRole.arn;

// ---------------------------------------------------------------------------
// The account's own DNS zone: workbench.goodparty.org.
//
// Phase 0 item 2 of docs/bifrost-gateway.md. The delegation is a deliberate
// follow-up PR in `deploy/`, naming `workbenchZoneNameServers` below as
// constants once this zone has been applied; see "Cross-project dependencies"
// in docs/workbench-account.md. That record must be in place before the phase
// 1 ACM certificate for `bifrost.workbench.goodparty.org` can validate;
// nothing else in this account needs a name in the production zone.
const workbenchOutboundWebIdentity = createWorkbenchOutboundWebIdentity({ provider });

export const workbenchIssuer = workbenchOutboundWebIdentity.issuerIdentifier;

const workbenchZone = createWorkbenchZone({ provider });

export const workbenchZoneId = workbenchZone.zoneId;
export const workbenchZoneNameServers = workbenchZone.nameServers;

// ---------------------------------------------------------------------------
// The ECR repository the Bifrost gateway image is mirrored into.
//
// Phase 0 item 3 of docs/bifrost-gateway.md. The image is upstream's, so this
// stack only creates the repository; the mirror in
// `.github/workflows/deploy-workbench.yml` pulls the pinned digest and pushes
// it here. The pin and the upgrade cadence are documented in
// `bifrost-image.ts`.
const bifrostRepository = createBifrostRepository({ provider });

/** The push target, for a human reading `pulumi stack output`. */
export const bifrostRepositoryUrl = bifrostRepository.repositoryUrl;

/** The pinned upstream reference the mirror copies from. */
export const bifrostUpstreamImage = `${BIFROST_UPSTREAM_REPOSITORY}:${BIFROST_UPSTREAM_TAG}@${BIFROST_UPSTREAM_DIGEST}`;

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The ECR repository the derived oauth2-proxy image is built into.
//
// The image half of phase 1 item 9 of `docs/bifrost-gateway.md`. The stock
// oauth2-proxy image has no inline email-list flag, so the admin allowlist is
// baked into a derivative under `bifrost/`; the build and push live in
// `.github/workflows/deploy-workbench.yml`. The pin and the content-addressed
// tag are documented in `oauth2-proxy-image.ts`. A separate repository from
// `bifrost` on purpose: this image is ours and rebuilt when the list changes,
// while the Bifrost mirror is an upstream release pulled by digest.
const oauth2ProxyRepository = createOauth2ProxyRepository({ provider });

/** The push target, for a human reading `pulumi stack output`. */
export const oauth2ProxyRepositoryUrl = oauth2ProxyRepository.repositoryUrl;

// ---------------------------------------------------------------------------
// The ECR repository the derived bootstrap image is built into.
//
// The automation half of phase 2 item 11 of `docs/bifrost-gateway.md`: the
// one-shot container that creates the first admin account from inside the
// task, so a fresh deploy needs no human claim. Derived from the same pinned
// Bifrost release plus curl and jq; the build and push live in
// `.github/workflows/deploy-workbench.yml`, and the pin and the
// content-addressed tag are documented in `bootstrap-image.ts`. A third
// repository for the same reason as the oauth2-proxy one: ours and rebuilt
// when the claim changes, not an upstream release pulled by digest.
const bifrostBootstrapRepository = createBifrostBootstrapRepository({
  provider,
});

/** The push target, for a human reading `pulumi stack output`. */
export const bifrostBootstrapRepositoryUrl =
  bifrostBootstrapRepository.repositoryUrl;

// ---------------------------------------------------------------------------
// The ECR repository the derived gateway image is built into.
//
// Step 6 of `docs/bifrost-zero-downtime-deploys.md` (decision 20): the task's
// image is now a derivative of the pinned Bifrost release that carries `aws-cli`
// and `jq`, because Bifrost resolves its database password with a
// `password_command` on every new physical connection rather than reading an
// injected `PG_PASSWORD` once. The command and its Dockerfile live in
// `bifrost/`; the build and push live in `.github/workflows/deploy-workbench.yml`,
// and the pin and the content-addressed tag are documented in
// `pg-password-image.ts`. A fourth repository, for the same reason as the other
// two derived images: ours and rebuilt when the command changes, not an upstream
// release pulled by digest. The mirror in `bifrost` stays, because the derived
// Dockerfile is built `FROM` the digest it pins.
const bifrostGatewayRepository = createBifrostGatewayRepository({
  provider,
});

/** The push target, for a human reading `pulumi stack output`. */
export const bifrostGatewayRepositoryUrl =
  bifrostGatewayRepository.repositoryUrl;

// ---------------------------------------------------------------------------
// The network the gateway runs in.
//
// Phase 1 item 5 of docs/bifrost-gateway.md: the VPC, its public and private
// subnets, NAT egress, route tables, the DB subnet group and the three
// security groups. The ALB (item 6), RDS (item 7) and the ECS cluster, task
// definition and service (item 8) are deliberately not here; each will
// consume the object returned below, which is why it is bound to a name.
const network = createWorkbenchNetwork({ provider });

// ---------------------------------------------------------------------------
// A stable name for the gateway task inside the VPC.
//
// Step 3 of `docs/bifrost-virtual-keys.md`: the vk-mint Lambda has to reach the
// gateway's admin API on 8080, and `/api` through the ALB is behind oauth2-proxy
// and Google SSO. The task's address changes on every replacement, so the
// scheduler registers the task in a private Cloud Map namespace and the
// function calls `bifrost.workbench.local:8080`. `discovery.ts` has the
// alternatives that were considered and why they lost.
const discovery = createBifrostDiscovery({ provider, vpcId: network.vpc.id });

// ---------------------------------------------------------------------------
// The ingress the gateway is reached through.
//
// Phase 1 item 6 of docs/bifrost-gateway.md: the internet-facing ALB, its two
// target groups and listeners, the ACM certificate and its DNS validation, and
// the Route 53 alias for `bifrost.workbench.goodparty.org`. It consumes the
// network from item 5 and the zone from phase 0 item 2 rather than creating
// either again.
//
// The path rules that split inference from the admin surface are item 9's and
// live in `ingress.ts`: `/oauth2/*` and the admin paths to oauth2-proxy, the
// inference prefixes and `/health` to Bifrost. The HTTPS listener's default
// action still points at oauth2-proxy, the plan's catch-all, and the rules do
// not re-point it: an unmatched path is authenticated by the proxy, never sent
// straight to Bifrost. `/metrics` is deliberately not a direct rule, so it
// falls to that default too. See the design record in `ingress.ts`.
const ingress = createBifrostIngress({
  provider,
  zone: workbenchZone,
  network,
});

/** The name harnesses and the certificate both use. */
export const bifrostHostname = BIFROST_HOSTNAME;

/**
 * The workbench NAT's elastic IP.
 *
 * Exported for `deploy-azure/`: the Foundry account's `networkAcls` allows
 * exactly this address and nothing else, and that project reads it from here
 * into its own `egressIp` config rather than carrying a literal. The reason is
 * §11's rotated-EIP risk: the address changes if the NAT is recreated, and a
 * literal in another repository does not.
 */
export const natEgressIp = network.natEipPublicIp;

/** The ALB's own DNS name, for a human debugging the alias. */
export const bifrostAlbDnsName = ingress.loadBalancer.dnsName;

// ---------------------------------------------------------------------------
// The Postgres instance the gateway keeps its config and request log in.
//
// Phase 1 item 7 of docs/bifrost-gateway.md: a private, encrypted, single-AZ
// RDS Postgres with automated backups, deletion protection, and a master
// password RDS generates and rotates in Secrets Manager. It consumes the DB
// subnet group and the task-only security group from item 5 rather than
// creating either again; those live in `network.ts`, which this item does not
// touch.
//
// Nothing consumes it yet beyond the injected password. The ECS task
// definition's `secrets` injection and its read grant on
// `bifrostDatabaseSecretArn` are item 8's; `config.json`'s store settings are
// item 10, so this item's apply creates an instance and leaves it otherwise
// idle. That is deliberate: the store is the plan's one expensive irreversible
// resource, and creating it before the task that uses it means a failed first
// boot is a task problem rather than a database one.
const database = createBifrostDatabase({ provider, network });

/**
 * The secret RDS owns, for item 8 to inject and to grant read on. Exported as
 * an output so `pulumi stack output` can show it without a console hunt.
 */
export const bifrostDatabaseSecretArn = database.secretArn;

/** Where Bifrost's `config_store`/`logs_store` will point (item 8). */
export const bifrostDatabaseEndpoint = database.endpoint;

// ---------------------------------------------------------------------------
// The gateway's compute.
//
// Phase 1 items 8 and 9 of docs/bifrost-gateway.md: one ECS cluster with
// container insights, one Fargate task definition with two containers and one
// service, the `/aws/ecs/bifrost` log group, and the two IAM roles. The task
// definition copies the idiom in `deploy/components/worker.ts` — `secrets` from
// Secrets Manager, `awslogs`, `linuxParameters.initProcessEnabled` — with a
// separate task role scoped to the Bedrock model list in
// `utils/bedrock-models.ts` — plus the account-wide `ListFoundationModels` read
// that renders that list in the dashboard — rather than the delegate's five
// broad read policies.
//
// It consumes item 5's private subnets and task security group, item 7's
// database secret and item 6's ingress rather than declaring any of them again.
// The sidecar (oauth2-proxy on 4180) and the service's registration in both
// target groups are item 9's, with the listener rules that make the groups
// attachable; the ingress object is passed in below for exactly that reason.
// `BIFROST_CONFIG` is item 10's, and it lands in that module: the task
// definition injects the repo's `config.json` from an SSM parameter and the
// container's entry point writes it to `/app/data/config.json`. The two secret
// containers (`bifrost/gateway`, `bifrost/oauth2-proxy`) are
// **not** Pulumi resources. They were created out of band by
// `bifrost/fill-secrets.sh` and hold real values, so declaring them here would
// put their lifecycle — and a possible replace — in this stack. The task
// definition references them by name and JSON key only, and nothing in this
// project reads a secret's value, which is what keeps `pulumi preview` working
// without `secretsmanager:GetSecretValue`.
const ecs = createBifrostEcs({
  provider,
  network,
  database,
  ingress,
  gatewayRepositoryUrl: bifrostGatewayRepository.repositoryUrl,
  oauth2ProxyRepositoryUrl: oauth2ProxyRepository.repositoryUrl,
  bootstrapRepositoryUrl: bifrostBootstrapRepository.repositoryUrl,
  // The task's own name in the VPC, registered by the service below.
  discovery,
});

/** The service's task family, for a human reading `pulumi stack output`. */
export const bifrostTaskDefinitionFamily = ecs.taskDefinition.family;

/** The container log group, so item 12's first boot starts with a known name. */
export const bifrostLogGroupName = ecs.logGroup.name;

// ---------------------------------------------------------------------------
// The governance desired state.
//
// Step 2 of `docs/bifrost-reconciler.md`: the key template and the per-person
// overrides, published as two SSM `String` parameters from two committed files.
// The reconciler (step 3) converges the running node to the merge of them, and
// the minter (step 5) creates from the same desired state, so neither may hold
// its own copy of the documents.
//
// It is created before the mint because the mint's read grant names the
// template parameter's ARN rather than declaring the parameter itself. That
// moved the resource out of `bifrost-vk-mint.ts` in this step; the parameter's
// name, tier and value are unchanged, so the apply is an update in place for
// anyone reading the diff.
const governance = createBifrostGovernanceParameters({
  provider,
  tags: { Project: "bifrost-virtual-keys" },
});

/** The template parameter's name, for a human reading the console. */
export const vkBifrostMintTemplateParameterName =
  governance.template.name;

/** The overrides parameter's name, beside the template's. */
export const bifrostGovernanceOverridesParameterName =
  governance.overrides.name;

// ---------------------------------------------------------------------------
// The committed model metadata.
//
// The context window, output cap and price this deployment asserts for a model
// Bifrost's pricing datasheet does not describe yet, published as one SSM
// `String` parameter from one committed file. The reconciler applies each entry
// to the running gateway as a datasheet entry override, on every deploy and on
// every tick, and retires it when upstream carries the same values
// (`bifrost/model-metadata.ts`).
//
// It is its own parameter rather than a section of `config.json` because the two
// documents have different lifecycles — this one is reconciled against the
// running gateway and retired entry by entry, the gateway file is boot
// configuration — and because Bifrost's own `datasheet_overrides` block is
// applied at boot and cannot express "retire this once upstream agrees"
// (`model-metadata-parameters.ts` records both reasons). The gateway file's
// 4 KiB ceiling used to be the third reason; step 1 of
// `docs/foundry-backup-provider.md` moved that parameter to the Advanced tier,
// and this one stays on standard, so it is the lifecycle that separates them
// now. The reconciler's read grant names it rather than declaring it, which is
// why it is created here, beside the other three documents that loop reads.
const modelMetadataOverrides = createModelMetadataOverridesParameter({
  provider,
  tags: { Project: "bifrost-virtual-keys" },
});

/** The parameter's name, for a human reading the console. */
export const bifrostModelMetadataOverridesParameterName =
  modelMetadataOverrides.name;

// ---------------------------------------------------------------------------
// The virtual-key mint.
//
// Step 3 of `docs/bifrost-virtual-keys.md`: the Lambda a `WorkbenchAccess`
// session calls to get its own Bifrost key. IAM-gated Function URL, attached to
// the gateway's private subnets, one new 8080 ingress rule on the task group,
// the template in SSM, and read on the dedicated setup-token secret. It consumes
// the network, the discovery record above and the template parameter step 2
// publishes rather than declaring a second copy of either.
//
// The invoke grant for people is step 4's, in `deploy/`, and is deliberately not
// here: decision 2 shapes it as `lambda:InvokeFunctionUrl` plus a
// `InvokedViaFunctionUrl`-conditioned `lambda:InvokeFunction`, and this stack
// must never carry a bare `InvokeFunction` on the function.
const vkMint = createBifrostVkMint({
  provider,
  network,
  discovery,
  templateParameter: governance.template,
  // Both governance documents, because the mint computes the caller's desired
  // state from them before it creates the key (step 5 of
  // `docs/bifrost-reconciler.md`). Two arguments rather than one object keeps the
  // grant's ARNs bound to the parameters this apply actually creates.
  overridesParameter: governance.overrides,
});

// ---------------------------------------------------------------------------
// The inference proxy.
//
// The door a caller's identity token goes through: an API Gateway REST API
// (v1) with response streaming, on its own hostname, in front of a Lambda that
// verifies the token, resolves the role from the identities document, and
// forwards the request to Bifrost with a server-side virtual key. See
// `inference-proxy.ts` for why a REST API and why its own hostname.
const inferenceProxy = createBifrostInferenceProxy({
  provider,
  network,
  zone: workbenchZone,
  identitiesParameter: governance.identities,
});

/** The inference proxy's hostname, for a harness config. */
export const bifrostInferenceProxyHostname = PROXY_HOSTNAME;

/** The proxy API's stage, for a human debugging a 5xx from the console. */
export const bifrostInferenceProxyStageArn = inferenceProxy.stage.arn;

/** The IAM-gated endpoint step 4 grants people permission to call. */
export const vkBifrostMintUrl = vkMint.functionUrl;

/**
 * The ARN step 4's `WorkbenchAccess` grant names, spelled out so the parallel
 * stream does not re-derive it: `arn:aws:lambda:<region>:<account>:function:<name>`.
 */
export const vkBifrostMintFunctionArn = vkMint.function.arn;

/** The task's private DNS name, so a human can resolve it from inside the VPC. */
export const bifrostPrivateHostname = vkMint.bifrostHostname;

// ---------------------------------------------------------------------------
// The virtual-key janitor.
//
// Step 5 of `docs/bifrost-virtual-keys.md` and steps 3 and 4 of
// `docs/bifrost-reconciler.md`: the reconcile loop that deactivates a
// Lambda-managed key whose owner has left `Engineers` and converges both the
// keys' governance and the gateway's live configuration. It runs every five
// minutes on one rule, and the deploy workflow invokes it once more after every
// apply ("Two triggers, for two different bounds" in the reconciler plan). It
// consumes the network and the same setup-token secret the mint reads, and it
// assumes the read-only role step 2 created rather than carrying any directory
// permission of its own. The marker that decides which keys it may touch is the
// shared constant in `bifrost/vk-marker.ts`; the governance loop is
// `bifrost/vk-janitor-core.ts` and the config loop is
// `bifrost/config-convergence-core.ts`.
//
// It adds one more 8080 ingress rule on the task group, from its own security
// group, because it is the second caller of the VPC-internal admin API. That is
// the same exception the mint's module documents, not a new one.
const vkJanitor = createBifrostVkJanitor({ provider, network });

/** The function the five-minute rule invokes, for a human reading the console. */
export const vkBifrostJanitorFunctionArn = vkJanitor.function.arn;

/** The EventBridge rule's name, so step 5's check does not start with a hunt. */
export const vkBifrostJanitorScheduleRuleName = vkJanitor.rule.name;

/**
 * The failure alarm and the topic it publishes to, exported so the stack's
 * outputs name them: an alarm nobody can find is an alarm nobody answers, and
 * the runbook entry quotes the topic's subscription address.
 */
export const vkBifrostJanitorAlarmName = vkJanitor.janitorAlarm.name;
export const vkBifrostJanitorAlertTopicArn = vkJanitor.alertTopic.arn;

// ---------------------------------------------------------------------------
// The gateway's capacity and availability alarms.
//
// The gap `ecs.ts` recorded twice ("the Logs Insights / metric-filter alarm
// that would make it a page ... there is no alerting target in this account
// yet"), closed. Four alarms on the one signal set that describes whether the
// gateway is serving: the task's CPU and memory, the load balancer's own 5XX
// count, and whether a task is running at all. Each is tuned against a
// fortnight of measured CloudWatch data rather than a round number, and the
// measuring is in `alarms.ts` beside the constant it justifies.
//
// It consumes the ingress object rather than the load balancer's name, because
// `HTTPCode_ELB_5XX_Count`'s `LoadBalancer` dimension is the ARN suffix
// (`app/bifrost/<id>`) and a copied literal would break on the ALB's next
// replacement. Email only, to the same group alias the spend alerts and the
// reconciler use: `index.ts` records "no Slack for now" as a reviewed decision
// for this account, and this is not the change that reverses it.
//
// The alarms import `TASK_CPU` and `TASK_MEMORY` from `ecs.ts` so their
// descriptions state the task size they are actually measuring. The thresholds
// are percentages and survive a resize on their own; the prose would not, and
// #484's move to 1024/2048 is the case that proves it.
const alarms = createBifrostGatewayAlarms({ provider, ingress });

/** The one topic every gateway alarm publishes to, for the console and a human. */
export const bifrostGatewayAlertTopicArn = alarms.alertTopic.arn;

/** The four alarm names, so a reader of `pulumi stack output` can find them. */
export const bifrostGatewayAlarmNames = [
  alarms.cpuSaturationAlarm.name,
  alarms.memoryPressureAlarm.name,
  alarms.alb5xxAlarm.name,
  alarms.availabilityAlarm.name,
];

// ---------------------------------------------------------------------------
// The Bifrost usage export.
//
// The job that reads the gateway's own `logs` table and writes one Parquet
// object per run into a bucket this account owns, for the finance mart. The
// warehouse half had to exist first and does (the loader in
// `thegoodparty/gp-data-platform`), so this is the writer the contract was
// written for.
//
// It consumes the network for the private subnets and the database group, and
// the database for its endpoint and the master secret's ARN. It adds the
// database group's first two ingress exceptions, both group references, in its
// own module rather than in `network.ts` — the same placement the two 8080
// exceptions use, because a rule belongs with the job that needs it.
//
// The bucket policy admits a role in the **management** account, not this one:
// under the approved design the Databricks storage-credential role lives in the
// account `gp-terraform-dataplatform` deploys into. `usage-export.ts`'s header
// records why that distinction is load-bearing and what breaks if it is wrong.
const usageExport = createBifrostUsageExport({ provider, network, database });

/** Where the export writes, for a human and for the loader's Airflow Variables. */
export const bifrostUsageExportBucket = usageExport.bucketName;
export const bifrostUsageExportPrefix = usageExport.exportPrefix;

/** The function, so the first run does not start with a console hunt. */
export const bifrostUsageExportFunctionName = usageExport.functionName;

/**
 * The bootstrap function the deploy invokes after every apply. Its resource is
 * deleted once the export has run; this output is how `verify-usage-export-bootstrap.ts`
 * and a human find it until then.
 */
export const bifrostUsageExportBootstrapFunctionName = usageExport.bootstrapFunctionName;

/**
 * The IAM role the terraform repo creates, spelled out so its PR reads the name
 * from here rather than retyping it. A drift is a bucket policy that admits
 * nothing.
 */
export const bifrostUsageExportReaderRoleArn = usageExport.readerRoleArn;

/** The two alarm names, so the runbook entry and a reader find them. */
export const bifrostUsageExportAlarmNames = [
  usageExport.failureAlarm.name,
  usageExport.neverRanAlarm.name,
];
