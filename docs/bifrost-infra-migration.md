# Moving the Bifrost model gateway into the infrastructure account

> This is the plan for moving the running Bifrost model gateway out of the
> workbench account and into the infrastructure account. The first half is the
> short version for a reader; everything an implementing agent or a reviewer
> needs — state inventory, secrets, old-to-new mapping, numbered steps with
> acceptance criteria, verification and rollback, and what consistency means for
> this plan — is below the line under "Detail for execution and review". The
> document changes no code and no infrastructure; the pull requests that name a
> step do. It lives under `docs/`, which stays human-owned. Where the plan makes
> a call of its own it says **decided here** and gives the reasoning; what
> genuinely remains for the engineer is listed at the end.

## The short version

The Bifrost gateway started as a developer convenience: one shared doorway
through which coding tools reach the model providers. It lives in the workbench
account because that account was created to hold developer-side tools that
nobody is on call for. It has outgrown that description. Every engineer's daily
tools now go through it, a few small jobs keep it and its keys in order without
a person involved, and its record of requests is where the finance team's
spend numbers come from. That is an internal machine with people depending on it —
the kind of thing the infrastructure account exists to hold — and moving it
there also lets it run under that account's ordinary rules, which never needed
the special allowances the workbench account had to make for it.

So this plan moves the gateway to the infrastructure account with as little
interruption and risk as we can manage. The awkward part is that the gateway
keeps its keys, budgets and provider settings in memory and cannot safely run
as two copies against one database, so there is no way to switch over with
zero downtime. Instead we build everything that can be built in advance, stop
the gateway for one short planned window, copy its database and secrets
across, start the new one, and only then remove the old. That is worse than a
seamless handover, but the only seamless version would run two gateways at
once, which the product does not support and which would lose people's budgets
and limits; and the alternative of recreating the configuration by hand would
throw away the per-person keys and the spending history, which nobody wants to
ask people to repeat.

We copy the database with a storage snapshot rather than dumping and reloading
it, for the same reason: the snapshot carries every key, budget and request
record, and the read-only permission the spending report uses, exactly as they
are. Rebuilding from the files in the repository would only restore the static
configuration; a hand-rolled export and import would add new tooling whose
failure modes we would have to learn. The secrets that protect the data — the
one that decrypts the stored provider keys above all — are copied exactly and
never regenerated, because reissuing the encryption key would force every
provider key to be typed in again.

The gateway gets a new address in the infrastructure account's own domain.
Keeping its old workbench address would mean rearranging the production name
records so two places briefly share a name, and it would leave the gateway living
at a "workbench" address after it had left the workbench account. A new address
costs one configuration change in the container image we have to release
anyway, one line added to the existing Google sign-in application, and a note
to engineers — and it makes going back easy, because the old gateway and its
address can stay untouched until the new one is trusted.

The spending report reaches across the account boundary, so it gets its own
attention. Today a scheduled job in the workbench account reads the gateway's
request log and writes one new file per run to a storage bucket; a nightly job
in the data platform picks up any file it has not seen and feeds the reporting
tables, which are careful to count each request once even when it is seen
again. That design — files are never rewritten, loading the same file twice
changes nothing — is what lets the move be safe. Rather than let the moved job
keep writing back into the old account's bucket, we create a bucket in the new
account, copy every file across under the same names, and point the data
platform at the new bucket. The copy is cheap and easy to check, and the spend
figures must match what they showed before the switch. That last check is the
gate: the old bucket and the old database are not touched until it passes.

Finally, nothing old is removed until the new gateway has served real traffic
and one complete day of spending has been checked against the old numbers.
Until then, going back is restarting the old gateway and changing the clients
back.

## Detail for execution and review

Everything below is for the agent implementing a step and for `delegate`
judging whether an implementation PR matches this plan. A PR that implements a
step names this document and the step in its body, and progress is derived from
those pull requests rather than written here (decision 11 of
[`plan-gated-merges.md`](./plan-gated-merges.md)):

```
Plan: docs/bifrost-infra-migration.md
Step: 3
```

### Why move the gateway, precisely

The gateway started in the workbench account because the account taxonomy in
[`workbench-account.md`](./workbench-account.md) puts developer inner-loop
tooling there and the workbench document names "any future shared gateway or
metering proxy for those agents" as belonging there. It is no longer only
inner-loop tooling: the virtual-key mint and reconciler run without a human,
and its `logs_store` feeds the finance spend mart (steps 13–16). That is the
"internal process, no human in the loop, no product data" case that
[`infrastructure-account.md`](./infrastructure-account.md) describes as
belonging in the infrastructure account. Two smaller facts point the same way:
workbench had to remove `rds:*` from its `DenyDataStores` and exempt `bedrock`
from its `DenyOutsideHomeRegion` for the gateway, neither of which the
infrastructure SCP denies; and `workbench.goodparty.org` exists only for the
gateway's name.

### What has to move

The gateway's state is split three ways, and only one of the three is in the
database.

### 1. The database: RDS Postgres `bifrost-db`

- **`config_store`** — providers, provider keys (encrypted with
  `BIFROST_ENCRYPTION_KEY`), virtual keys and teams, budgets, the admin
  account, model-datasheet overrides. This is the state that is not in git.
- **`logs_store`** — the `logs` table, one row per model request, metadata only
  (`client.disable_content_logging: true`, 90-day retention). This is the
  finance source for the usage export.
- **Database roles and grants** — the master user `bifrost` (RDS-managed) and
  the read-only export role `bifrost_usage_export` with a column-level `SELECT`
  on exactly the 29 exported columns of `logs`. The role and its grant are
  inside the database and travel with a snapshot; the role's password is in the
  `bifrost/usage-export` secret and is regenerated in the new account.
- Instance shape to reproduce: `bifrost-db`, PostgreSQL 16, `db.m5.large`,
  20 GiB gp3, single-AZ, 7-day automated backups, encrypted, not publicly
  accessible, deletion protection on, `manageMasterUserPassword: true`.

### 2. Secrets Manager: not in a snapshot

| Secret | Keys | How it moves |
| --- | --- | --- |
| `bifrost/gateway` | `BIFROST_ENCRYPTION_KEY`, `BIFROST_ADMIN_USERNAME`, `BIFROST_ADMIN_PASSWORD`, `BIFROST_SETUP_TOKEN`, `FIREWORKS_API_KEY`, `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` (and `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` if set) | Copied byte-for-byte, out of band, into the infrastructure account. Never regenerated. |
| `bifrost/oauth2-proxy` | `OAUTH2_PROXY_CLIENT_ID`, `OAUTH2_PROXY_CLIENT_SECRET`, `OAUTH2_PROXY_COOKIE_SECRET` | Copied byte-for-byte. The same Google client gains the new redirect URI and origin. |
| `bifrost/usage-export` | `password` | Not copied. Pulumi creates the empty container in the new account and the bootstrap Lambda writes a fresh password and re-applies the role and grant. |
| RDS-managed master secret (`rds!db-…`) | `username`, `password` | Not copied. RDS creates its own secret in the new account when the instance is restored; the task role and `pg-password.sh` follow the new ARN. |

`BIFROST_ENCRYPTION_KEY` is the load-bearing one: it decrypts every provider
key stored in `config_store`. Losing it or writing a different value in the new
account means re-entering every provider key by hand.

### 3. VPC-internal callers that hold grants into the gateway or its database

These reach the task or database over security-group references and Cloud Map
DNS, so each has to be re-created in the new network and re-granted:

- **`bifrost-vk-mint`** — Function URL (`AWS_IAM`), in the private subnets; calls
  `http://bifrost.<namespace>.local:8080`; reads `BIFROST_SETUP_TOKEN` from
  `bifrost/gateway`, reads the governance template and overrides SSM parameters,
  assumes the management-account `bifrost-vk-reader` role, and checks live
  `Engineers` membership. The caller of the Function URL is still a person's
  `WorkbenchAccess` session in the workbench account — the check on the caller
  is about where the person signs in, not where the function lives.
- **`bifrost-vk-janitor`** — the virtual-key janitor and the reconciler, one
  function on a 5-minute rule plus a deploy invoke; same secrets, SSM
  parameters, reader role, and private 8080 path as the mint.
- **`bifrost-usage-export`** and **`bifrost-usage-export-db-bootstrap`** — the
  nightly export that reads `logs` and writes Parquet to the bucket, and the
  one-purpose function that creates the role and writes its password. Both are
  VPC-attached and their groups are the database group's only ingress besides
  the task.

### Everything else is Pulumi and is rebuilt, not moved

The VPC, subnets, NAT, route tables, DB subnet group and security groups; the
Cloud Map namespace and service; the four ECR repositories and the image
build/push steps; the ALB, target groups, listener rules, ACM certificate and
Route 53 record; the ECS cluster, task definition and service; the execution
and task roles, the Lambda roles and policies; the log groups; the SNS topics
and their email subscriptions; the EventBridge rules; the alarms and metric
filter; the four SSM parameters; and the zone. Nothing is imported into Pulumi
state: the new resources are created in the `deploy-infrastructure` stack and
the old ones are deleted at decommission.

## Decisions

**Decided here: no blue/green, one planned freeze.** OSS Bifrost is single-node
and keeps provider configs, keys, budgets and usage in memory without reading
them back; running two tasks against one Postgres is the multi-node
configuration upstream does not support. `minimumHealthyPercent: 0` /
`maximumPercent: 100` stays as it is. The cutover is stand-up-a-twin,
freeze-and-copy, cut over, decommission. The freeze is expected to be roughly
30–45 minutes (snapshot copy, restore and task start), and step 8 gives the
exact commands and the rollback.

**Decided here: cross-account snapshot copy with a customer-managed key.**
`bifrost-db` is encrypted with the account's default `aws/rds` key, and RDS
will not share a snapshot encrypted with a default key across accounts. The
path is: stop the old task, take a manual snapshot, copy it in the workbench
account to a customer-managed KMS key whose policy admits the infrastructure
account, share the snapshot with account `394495727159`, copy it in the
infrastructure account under a customer-managed KMS key there (which becomes
the restored instance's key, `bifrost-db-migration`), and restore the Pulumi
resource from that snapshot. A logical dump and reload was rejected: it needs
a runner inside each private VPC, custom tooling, and care to reproduce roles,
grants and ownership that a snapshot preserves for free.

**Decided here: the new hostname is `bifrost.infra.goodparty.org`.** It lives
in the infrastructure account's existing `infra.goodparty.org` zone, which is
documented as shared by every service in that account. The old name
`bifrost.workbench.goodparty.org` stays live on the old stack until
decommission and then goes. Rejected: re-delegating `workbench.goodparty.org`
to a new zone in the infrastructure account (keeps a "workbench" name in the
wrong account, requires two same-named zones during propagation, and turns the
cutover into a DNS change with a 3600s TTL that cannot be cleanly flipped back;
and the new mint Function URL has to ship in a new container image anyway, so
the harness base URL change rides the same release). The client changes are:
`gp-pi`'s default base URL and mint URL, the Google OAuth client's redirect URI
`https://bifrost.infra.goodparty.org/oauth2/callback` and JavaScript origin,
`config.json`'s `allowed_origins`, and each engineer's local harness configs.

**Decided here: a new usage-export bucket, copied key-for-key.** New bucket
`goodparty-infrastructure-bifrost-usage` with the same prefix `bifrost/logs`,
versioning, SSE-S3, public-access block, no lifecycle rule, and a bucket policy
whose principal is unchanged — `arn:aws:iam::333022194791:role/bifrost-usage-export-reader`,
which lives in the management account and is managed by
`gp-terraform-dataplatform`. Only the bucket ARN changes on both sides. The old
bucket stays read-only and is not deleted in this plan.

**Decided here: no SCP change is needed.** Checked against `deploy-org/policies.ts`
and `docs/infrastructure-account.md`: the Infrastructure SCP denies only
`organizations:LeaveOrganization`, IAM users and long-lived keys
(`Create`/`Update` actions, not `iam:CreateRole`), and CloudTrail tampering.
It has no region deny (so Bedrock cross-region inference profiles work with no
exemption at all; the workbench SCP needed its `bedrock:*` exemption only for
its own region deny), no data-store deny (RDS is permitted), and no
cross-account S3 deny (so the export's S3 access needs no exemption). It
applies to the in-account `pulumi-deploy` role, which is AdministratorAccess;
the gateway's actions are ECS, ECR, ELB, ACM, Route 53, CloudWatch, Secrets
Manager, SSM, KMS, RDS, Lambda, SNS, IAM roles, Bedrock invoke and
`aws-marketplace` subscribe for the model-agreement script. None is denied.
The workbench SCP's `rds:*` relaxation is not undone here; restoring it is a
follow-up once the gateway has left.

**Decided here: names are kept where they are not global.** Cluster, service,
task family, container names, Lambda and role names, ECR repository names,
secret names, SSM parameter names, alarm and topic names, and the private DNS
service name stay identical in the new account — accounts are separate
namespaces, and keeping them means the runbooks and the ops vocabulary do not
change. What changes is the account-scoped ARNs inside policies (all become
`INFRASTRUCTURE_ACCOUNT_ID`) and the private DNS namespace name, which becomes
`infrastructure.local` (`bifrost.infrastructure.local:8080`). The alert email
becomes `aws-infrastructure@goodparty.org`, the infrastructure account's group
alias that its other alarms and its budget already use; the SNS subscription
needs a human to click the confirmation email. Two deliberate exceptions to the
blind workbench-to-infrastructure account replacement when the gateway code is
copied: `workbenchAccessCaller` in `vk-mint-core.ts` keeps checking the caller
against `WORKBENCH_ACCOUNT_ID` and the `WorkbenchAccess` role prefix (the
person still signs in there), and the usage export's bucket-policy principal
stays `MANAGEMENT_ACCOUNT_ID`.

**Decided here: model access is enabled in the infrastructure account before
the cutover.** The gateway's Bedrock model list (`utils/bedrock-models.ts`,
eight `global.` profiles) is subscribed in the workbench account today.
`scripts/enable-bedrock-models.ts` only has an `infrastructure` target with
delegate's two models, and no workflow runs it for that account. The
`infrastructure` target's model list becomes `WORKBENCH_MODELS` (which already
contains both of delegate's), and `deploy-infrastructure.yml` runs the script
after the apply. That accepts the Marketplace terms for the same reviewed list
in a second account; it is not a new product decision. There is no separate
`bifrost` target because the target table is one per account.

**Decided here: secrets are copied with a script mode that never puts a value
in argv.** `fill-secrets.sh` gains an account selector and a `--copy-from
<account-id>` mode that reads each source container into a mode-600 temp file
and writes it to the target account, reporting only key names and a canonical
SHA-256 for verification. The script's existing `ACCOUNT_ID` guard becomes a
warning-free check against the selected target account.

**Decided here: the Foundry network ACL allows both NAT addresses during the
transition.** The Azure Foundry account's network ACL allows exactly one
address, the workbench VPC's NAT elastic IP, read from the workbench stack's
`natEgressIp` output. The moved gateway egresses from the infrastructure VPC's
NAT, so the ACL would refuse it with a network-layer 403. During the migration
the Foundry account allows both NAT addresses (the new one from the
infrastructure stack, the old one from the workbench stack), and decommission
removes the old one. `deploy-azure` gains read access to the infrastructure
state paths for that one output.

**Decided here: the gateway's four build images, config and handler code are
copied into `deploy-infrastructure/` rather than shared across projects.** Each
Pulumi project in this repo is self-contained (the Azure project mirrors a
constant rather than importing the workbench tree). The workbench copies stay
in place until decommission, so from step 3 until step 17 the workbench
gateway's configuration is frozen: any model, alias, template or config change
lands in `deploy-infrastructure/` only. `deploy-infrastructure/bifrost/` and
the managed-key guard call chain must be re-owned in `.github/CODEOWNERS`,
because `deploy-infrastructure/` is a de-owned tree and moving the validator,
governance documents, mint and janitor cores into it would otherwise hand them
to the reviewer bot. This is a security change and needs a human.

**Decided here: decommission waits for the reconciliation test.** Step 16 is
the proof that no spend history was lost; step 17 (deletion) does not merge
until it has passed. The old database's final snapshot and the old bucket are
kept after deletion; removing them is a recorded follow-up, not part of this
plan.

**Open for the engineer.**

- **Bedrock invocation logging in the new account.** The workbench account
  configures `aws.bedrockmodel.InvocationLoggingConfiguration` into
  `/aws/bedrock/modelinvocations`, metadata only, 365 days. It is a per-region
  singleton; nothing recreates it in the infrastructure account by default.
  Default here: do not recreate it — the gateway's own request log and the
  usage export are the spend record, and the workbench log stays untouched for
  comparison. If the identity-ARN record is wanted in the new account it is a
  small separate step, and it would also cover delegate's Bedrock calls there.
- **Removing the old `workbench.goodparty.org` zone and its delegation.** Step
  17 removes them once nothing is using the name. If a longer grace period is
  wanted, split those two resources out into a follow-up PR.
- **Restoring `rds:*` to the workbench SCP's `DenyDataStores`** after the
  gateway leaves: a follow-up, deliberately not part of this plan.
- **Who runs the freeze.** Step 8's operational half needs an admin session in
  both accounts (`/breakglass` in Slack, one approval per account) and takes
  about half an hour; the plan can be rehearsed and scripted but the window is
  a human's to run.

## Old to new resource mapping

| Thing | Workbench today (`deploy-workbench/`) | Infrastructure after (`deploy-infrastructure/`) |
| --- | --- | --- |
| Account | `024901689212` | `394495727159` |
| Stack | `organization/workbench/main` | `organization/infrastructure/main` |
| CI role / workflow | `github-actions-workbench-deploy` / `deploy-workbench.yml` | `github-actions-infrastructure-deploy` / `deploy-infrastructure.yml` |
| VPC | `workbenchVpc`, `10.0.0.0/16` | new `bifrost` VPC, non-overlapping CIDR (e.g. `10.20.0.0/16`; check the existing VPC `vpc-0930cabea81245d01` first) |
| Subnets | two public `/24`, two private `/24` in `us-west-2a/2b` | same layout in the new CIDR |
| NAT | one NAT gateway + EIP | one NAT gateway + EIP; `natEgressIp` exported for the Foundry ACL |
| DB subnet group / SGs | `bifrost-db`, plus ALB, task, database, mint, janitor, export, bootstrap groups | same names and the same group-reference rule set |
| Cloud Map | `workbench.local` / `bifrost` | `infrastructure.local` / `bifrost` (`bifrost.infrastructure.local:8080`) |
| ECR + images | `bifrost`, `bifrost-oauth2-proxy`, `bifrost-bootstrap`, `bifrost-gateway`, pushed by `deploy-workbench.yml` | same four repository names, pushed by `deploy-infrastructure.yml` with the same tags/digests |
| ALB / target groups | `bifrost`; `bifrost`, `bifrost-oauth2-proxy` | same names |
| DNS / TLS | `bifrost.workbench.goodparty.org` in the workbench zone | `bifrost.infra.goodparty.org` in `infra.goodparty.org` (already delegated) |
| Database | `bifrost-db` (`db.m5.large`, PG16, 20 GiB gp3, single-AZ, 7-day backups, deletion protection, RDS-managed master) | `bifrost-db` restored from snapshot `bifrost-db-migration`, same shape, encrypted with an infrastructure-account CMK, its own RDS-managed master secret |
| Compute | cluster `bifrost`, service `bifrost`, family `bifrost`, containers `bifrost` / `oauth2-proxy` / `bifrost-bootstrap` | same names; task role built with `bedrockInvokeResources(INFRASTRUCTURE_ACCOUNT_ID)` |
| IAM roles | `bifrost-task-execution`, `bifrost-task`, `bifrost-vk-mint`, `bifrost-vk-janitor`, `bifrost-usage-export`, `bifrost-usage-export-db-bootstrap` | same names; every `WORKBENCH_ACCOUNT_ID` resource ARN becomes `INFRASTRUCTURE_ACCOUNT_ID`, except the mint's caller check and the export bucket policy principal |
| Secrets | `bifrost/gateway`, `bifrost/oauth2-proxy` (out of band), `bifrost/usage-export` (Pulumi container), RDS master secret | same names; first two copied byte-for-byte, third written by the new bootstrap, RDS secret created by the restored instance |
| SSM parameters | `/bifrost/config` (Advanced), `/bifrost/vk-mint-template`, `/bifrost/governance-overrides`, `/bifrost/model-metadata-overrides` | same four names and format |
| Virtual-key functions | `bifrost-vk-mint` (Function URL, `AWS_IAM`), `bifrost-vk-janitor` (5-minute rule + deploy invoke) | same names and schedules; mint's Function URL has a new hostname id and a cross-account resource policy for `WorkbenchAccess` |
| Usage export | `bifrost-usage-export` (daily 09:00 UTC, monthly 09:30 UTC on the 1st), `bifrost-usage-export-db-bootstrap`, role `bifrost_usage_export` | same functions, schedules, role and 29-column grant in the restored database |
| Usage bucket | `goodparty-workbench-bifrost-usage` / `bifrost/logs` | `goodparty-infrastructure-bifrost-usage` / `bifrost/logs`, same versioning/SSE-S3/no-lifecycle, policy admitting the same management-account `bifrost-usage-export-reader` principal |
| Alarms and topics | `bifrost-gateway-health` + 4 alarms; `bifrost-vk-janitor-not-converging`, `bifrost-vk-janitor-pricing-bare`; `bifrost-usage-export-alerts` + 2 alarms | same names, subscribed to `aws-infrastructure@goodparty.org` |
| Budget | `workbench-monthly-spend` covers it in the workbench account | no new budget: `infrastructure-monthly-spend` already exists with the same thresholds and now carries this spend |
| Bedrock invocations | `/aws/bedrock/modelinvocations`, metadata only, 365 days | not recreated (open decision above) |
| Management-account reader role | `bifrost-vk-reader` trusts `arn:aws:iam::024901689212:role/bifrost-vk-{mint,janitor}` | trusts the infrastructure-account ARNs too; workbench ARNs removed at decommission |
| `WorkbenchAccess` invoke grant | on `arn:aws:lambda:us-west-2:024901689212:function:bifrost-vk-mint` | on `arn:aws:lambda:us-west-2:394495727159:function:bifrost-vk-mint` |
| Foundry network ACL | workbench stack `natEgressIp` | both addresses during the transition; infrastructure stack's `natEgressIp` after |
| `gp-pi` | old base URL and mint URL | `https://bifrost.infra.goodparty.org/v1`, new mint URL |
| `gp-terraform-dataplatform` | external location on the old bucket | external location on the new bucket; Airflow `bifrost_export_bucket` updated, `bifrost_export_prefix` unchanged |

## Implementation plan

One step per pull request unless the step says it is operational. Steps are
ordered; where a later step cannot start until an earlier one's apply has
finished, the dependency is named. A PR names this plan and its step in its
body.

1. **Bedrock model access in the infrastructure account.** In
   `utils/bedrock-targets.ts`, set the `infrastructure` target's models to
   `WORKBENCH_MODELS` (which contains delegate's two) and update
   `utils/bedrock-targets.test.ts` accordingly — including its "distinct
   account" assertion, since one account still has one target. In
   `.github/workflows/deploy-infrastructure.yml`, add `utils/bedrock-models.ts`,
   `scripts/enable-bedrock-models.ts` and `utils/bedrock-targets.ts` to the
   path filters, and run `TARGET=infrastructure APPLY=1 npm run script
   enable-bedrock-models` after the deploy step (same placement and reasoning as
   `deploy-workbench.yml`). **Acceptance:** the workflow run after merge is
   green and the script reports the gateway's models subscribed in account
   `394495727159` (delegate's two already are). **Rollback:** revert the file;
   agreements already created are inert and cost nothing.

2. **Gateway network, discovery namespace, ECR repositories and image pushes in
   `deploy-infrastructure/`.** Add `deploy-infrastructure/bifrost-network.ts`
   (VPC in a non-overlapping CIDR — check `vpc-0930cabea81245d01`'s CIDR first —
   two public and two private `/24` across `us-west-2a`/`2b`, internet gateway,
   one NAT gateway and EIP, route tables, DB subnet group `bifrost-db`, ALB,
   task, database and Lambda security groups, all rules as group references;
   export `natEgressIp`), `deploy-infrastructure/bifrost-discovery.ts` (Cloud
   Map private namespace `infrastructure.local`, service `bifrost`, A records,
   TTL 10s), the four ECR repositories, and the four image steps in
   `deploy-infrastructure.yml` plus the `--exclude` service/task-definition
   constrained pre-apply the workbench workflow uses to create repositories
   before pushing. Copy the four image modules with `INFRASTRUCTURE_ACCOUNT_ID`
   and update their tag/digest tests. **Acceptance:** `npm test` green;
   `pulumi preview` for `infrastructure` creates only the new resources; the
   apply is green and all four images exist in the infrastructure account's ECR
   with the tags the task definition will name; the VPC has no CIDR overlap
   with any existing VPC in the account. **Rollback:** revert; the VPC and ECR
   repositories delete cleanly while empty or unused.

3. **Gateway configuration and handler code, SSM parameters, and the CODEOWNERS
   carve-out in `deploy-infrastructure/`.** Copy the repo-owned files into
   `deploy-infrastructure/bifrost/` (`config.json` with `allowed_origins`
   `["https://bifrost.infra.goodparty.org"]`, `allowed-emails.txt`,
   `alpha-config.yaml`, the four `Dockerfile`s and `pg-password.sh`,
   `bootstrap.sh`, `vk-mint-template.json`, `governance-overrides.json`,
   `model-metadata-overrides.json`, the mint/janitor/usage-export handlers and
   cores, `governance-desired-state.ts`, `vk-governance-observed.ts`,
   `model-metadata.ts`, `pricing-refresh-core.ts`, `reconciler-summary.ts`,
   `vk-marker.ts`, `key-name.ts`, `usage-export-contract.ts`,
   `usage-export-db-bootstrap.ts`, `README.md`, and their tests), and add
   `deploy-infrastructure/governance-parameters.ts`,
   `model-metadata-parameters.ts` and the `ecs.ts` config-parameter publication
   for `/bifrost/config` (Advanced tier, 8,192 bytes) with the same validation.
   Replace `WORKBENCH_ACCOUNT_ID` with `INFRASTRUCTURE_ACCOUNT_ID` everywhere it
   named a deployed resource, keeping the two deliberate exceptions named under
   "Decisions". In `.github/CODEOWNERS`, add the managed-key guard carve-out for
   `deploy-infrastructure/bifrost/`, `deploy-infrastructure/governance-parameters.ts`,
   `deploy-infrastructure/bifrost-vk-mint.ts`,
   `deploy-infrastructure/bifrost-vk-janitor.ts`, `deploy-infrastructure/index.ts`
   and the corresponding tests, after the owner-less lines, and update
   `delegate/review/codeowners.test.ts` to pin both the new entries and that the
   workbench carve-out entries remain. The workbench files are frozen from
   here. **Acceptance:** `npm test` green; `pulumi preview` shows the four SSM
   parameters created and no other resource; the CODEOWNERS test resolves every
   guard path to owned; the apply is green. **Rollback:** revert; the
   parameters delete, and the CODEOWNERS revert restores the previous
   ownership.

4. **Gateway public ingress in the infrastructure account.** Add
   `deploy-infrastructure/bifrost-ingress.ts` copied from the workbench
   `ingress.ts`: internet-facing ALB `bifrost`, target groups `bifrost` (8080,
   `/health`) and `bifrost-oauth2-proxy` (4180, `/ping`), the HTTPS-only
   listener with TLS 1.2+ policy and the same listener rules and fail-closed
   default, the ACM certificate for `bifrost.${INFRA_ZONE_NAME}`, its DNS
   validation record in the infrastructure zone, and the alias record
   `bifrost.infra.goodparty.org`. **Acceptance:** apply green; the certificate
   is `ISSUED`; `https://bifrost.infra.goodparty.org/health` answers 503 (the
   listener exists with no healthy target) rather than a DNS or TLS failure.
   **Rollback:** revert; ALB, certificate and record delete.

5. **Secrets and the Google sign-in client for the infrastructure account.**
   Make `deploy-infrastructure/bifrost/fill-secrets.sh` account-aware (a
   `--account-id`/default pair and a `--copy-from <account-id>` mode that reads
   a source container into a mode-600 temp file and writes it with
   `--secret-string file://`, printing only key names and a canonical
   `jq -S . | sha256sum` per container), with its tests. Then, with an admin
   session in each account (in `024901689212` `/breakglass` first; in
   `394495727159` the Admins Identity Center assignment), copy `bifrost/gateway`
   and `bifrost/oauth2-proxy` from the workbench account into the infrastructure
   account. Add `https://bifrost.infra.goodparty.org/oauth2/callback` and the
   origin `https://bifrost.infra.goodparty.org` to the existing Google OAuth
   client (same client id and secret; a console step). Do not copy or create
   `bifrost/usage-export`. **Acceptance:** `--check` in the infrastructure
   account reports every required key present; the canonical SHA-256 of each of
   the two containers matches the workbench account's; no secret value was
   printed; the mode-600 temp file is removed. **Rollback:** delete the
   two containers in the infrastructure account and the added redirect URI;
   nothing reads them until step 8.

6. **The new usage-export bucket in the infrastructure account.** In
   `deploy-infrastructure/`, create `goodparty-infrastructure-bifrost-usage`
   with public-access block, SSE-S3, versioning enabled, no lifecycle rules,
   and the bucket policy admitting `arn:aws:iam::333022194791:role/bifrost-usage-export-reader`
   with the same three statements (object read on `bifrost/logs/*`, prefix-
   conditioned `ListBucket`, `GetBucketLocation`); export the bucket name and
   prefix. **Acceptance:** apply green; `get-bucket-versioning` reports
   `Enabled`; no lifecycle configuration exists; the policy names the
   management-account role and the new bucket ARN. **Rollback:** the bucket is
   empty at this point; delete it.

7. **Pre-cutover final usage export from the old database (operational).**
   Immediately before the freeze, invoke the old `bifrost-usage-export` in the
   workbench account with `{"window_days": 90}` (the scheduled daily run uses
   7; the full 90-day window guarantees the last observation covers every day
   still in the old database up to the freeze). **Acceptance:** the invoke
   returns `rows > 0` and an object key whose timestamp is at or after the
   invocation; `head-object` on that key in the old bucket succeeds; its
   `windowEnd` is the invocation time and its window spans the old database's
   full retention (`logs` keeps 90 days). **Rollback:** none needed; the
   object is immutable and adding another run is harmless.

8. **Freeze and restore the gateway into the infrastructure account.** Two PRs
   merged before the window, then the operational half inside it.
   - PR (workbench): add a customer-managed KMS key in `deploy-workbench/`
     whose policy admits account `394495727159` to decrypt and create grants,
     for the migration snapshot only; applied before the window.
   - PR (infrastructure): `bifrost-rds.ts` (instance `bifrost-db` created with
     `snapshotIdentifier: "bifrost-db-migration"`, an infrastructure-account
     CMK, `manageMasterUserPassword: true`, `deletionProtection: true`,
     `skipFinalSnapshot: false`, `finalSnapshotIdentifier:
     "bifrost-db-final"`, the snapshot's class/storage/retention left as
     restored; do not set `dbName`/`username` with a snapshot), `bifrost-ecs.ts`
     (cluster, execution role with `bifrost/gateway`, `bifrost/oauth2-proxy` and
     the RDS secret read, task role with
     `bedrockInvokeResources(INFRASTRUCTURE_ACCOUNT_ID)`,
     `ListFoundationModels`, and the DB secret read, the two-container task
     definition plus the non-essential bootstrap container, task definition
     `bifrost`, service `bifrost` `desiredCount: 1` with stop-before-start
     bounds, log group `/aws/ecs/bifrost`, Cloud Map registration), the
     `deploy-infrastructure/deploy.sh` preflight checks and the workflow's
     `verify-service` / `verify-convergence` steps adapted to
     `INFRASTRUCTURE_ACCOUNT_ID`. Merge these before the window; they do not
     apply until the snapshot exists.
   - Operational, in the window (admin in both accounts): announce the freeze;
     disable the old `bifrost-vk-janitor` rule, the two old
     `bifrost-usage-export` rules and the old gateway alarm actions so the
     stopped old task does not page; `aws ecs update-service --cluster bifrost
     --service bifrost --desired-count 0` in the workbench account and wait for
     running 0; take a manual snapshot `bifrost-db-migration-<date>`; copy it in
     the workbench account with `copy-db-snapshot --kms-key-id <workbench CMK>`;
     share it (`modify-db-snapshot-attribute --attribute-name restore
     --values-to-add 394495727159`); copy it in the infrastructure account with
     `copy-db-snapshot --source-db-snapshot-identifier <shared snapshot ARN>
     --kms-key-id <infrastructure CMK> --target-db-snapshot-identifier
     bifrost-db-migration`; merge the infrastructure PR; wait for the
     workflow's apply, service verify and reconciler convergence.
   - Rehearse the copy-and-restore beforehand from a snapshot taken while the
     gateway is running, into a scratch identifier that is not `bifrost-db`, so
     the CMK sharing and the timing are proven without the freeze.
   **Acceptance:** the new service has `runningCount == desiredCount` and a
   `COMPLETED` rollout; `https://bifrost.infra.goodparty.org/health` is 200; the
   admin API (with the setup token from the new `bifrost/gateway`) lists the
   same providers and the same count of virtual keys as the old gateway had;
   the reconciler returns `converged`; the reconciler's first tick and a
   Bedrock and a Fireworks request succeed through the new gateway with an
   existing key. **Rollback:** re-enable the old task (`desired-count 1`) and
   the old rules and alarms; the old database was not modified; the new stack
   can be left in place or removed afterwards. **Note:** `deploy-workbench`
   must not be applied while frozen; a `pulumi preview` of the new RDS after it
   exists may need `rds:DescribeDBInstances` added to the infrastructure
   preview role on observed failure.

9. **Point the Foundry network ACL at both NAT addresses.** In
   `deploy-infrastructure/index.ts` export the new `natEgressIp`; in
   `deploy-azure/foundry.ts` and `index.ts`, accept a list of allowed addresses,
   reading the infrastructure stack's `natEgressIp` and keeping the workbench
   stack's as a second value. Add read access on the infrastructure state paths
   to `githubActionsAzureDeploy` in `deploy/components/ci-roles/policies.ts`
   (a `deploy/` change) and update `deploy-azure` tests. Apply `deploy-azure`
   by its manual dispatch workflow. **Acceptance:** the Foundry account's
   `networkAcls.ipRules` lists both NAT addresses; a request through the new
   gateway that routes to the Azure provider succeeds; the old gateway can
   still reach Azure until step 17. **Rollback:** revert and re-apply
   `deploy-azure`; the old address remains allowed.

10. **Management-account grants for the moved virtual-key Lambdas.** In
    `deploy/components/bifrost-vk-reader.ts`, add the infrastructure-account
    `bifrost-vk-mint` and `bifrost-vk-janitor` role ARNs to the trust's
    `GRANTEE_ROLE_ARNS` alongside the workbench ARNs; in
    `deploy/components/identity-center/policies.ts`, point
    `BIFROST_VK_MINT_FUNCTION_ARN` at `arn:aws:lambda:us-west-2:394495727159:function:bifrost-vk-mint`;
    update `deploy/bifrost-vk-reader.test.ts` and
    `deploy/identity-center-workbench-vk-mint.test.ts`. Applied by `deploy.yml`
    before step 11's Lambdas run. **Acceptance:** `deploy.yml` apply green; the
    reader trust names both accounts' ARNs; the `WorkbenchAccess` grant names
    only the new function ARN. **Rollback:** revert; the old ARNs are restored.

11. **The virtual-key mint, the janitor and the gateway alarms in
    `deploy-infrastructure/`.** Add `bifrost-vk-mint.ts` (function, role, VPC
    config in the new private subnets and security group, 8080 ingress on the
    task group from the mint group, Function URL `AWS_IAM`, SSM read grants on
    template and overrides, `bifrost/gateway` read, `bifrost-vk-reader` assume,
    log group, and the cross-account resource-based policy admitting
    `arn:aws:iam::024901689212:root` with an `ArnLike` on
    `aws:PrincipalArn` to `arn:aws:iam::024901689212:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_WorkbenchAccess_*`
    and the two statements from AWS's cross-account function-URL example:
    `lambda:InvokeFunctionUrl` with `lambda:FunctionUrlAuthType = AWS_IAM`, and
    `lambda:InvokeFunction` with `Bool lambda:InvokedViaFunctionUrl = true`),
    `bifrost-vk-janitor.ts` (function, role, VPC, 8080 ingress, 5-minute rule,
    both alarms, topic subscribed to `aws-infrastructure@goodparty.org`), and
    `bifrost-alarms.ts` (the `bifrost-gateway-health` topic and four gateway
    alarms, subscribed to the same address). Copy the handlers without changing
    `workbenchAccessCaller`'s account check. **Acceptance:** apply green; an
    anonymous or unsigned request to the new Function URL is refused; a signed
    call from an engineer's `WorkbenchAccess` session
    (`BIFROST_MINT_URL=<new url> gp-bifrost-key --refresh`) returns a key the
    new gateway accepts; the janitor's first scheduled run logs `converged` and
    the key count matches the restored database; the gateway's four alarms and
    the janitor's two exist, and the SNS email subscription is confirmed.
    **Rollback:** revert and disable the janitor rule; the old functions and
    their grants are untouched.

12. **Switch harnesses and the `gp-pi` container to the new address.** In
    `thegoodparty/gp-pi` (cross-repo PR): `DEFAULT_BASE_URL` in
    `etc/pi/extensions/gp-bifrost.ts` becomes
    `https://bifrost.infra.goodparty.org/v1`, `etc/bifrost-mint-url` becomes the
    new Function URL, and the scripts/tests that name the old hostname are
    updated and released as a new image. Update any local harness configs
    (Claude Code, Codex, OpenCode, Cursor) to the new base URL; existing
    virtual keys stay valid because the restored database and the copied
    encryption key are the same. Note the `GP_PI_BIFROST_BASE_URL` and
    `BIFROST_MINT_URL` environment overrides as the per-container escape hatch.
    **Acceptance:** the fleet's requests appear in the new gateway's log and
    none reach the old host; a fresh container mints against the new function;
    the old gateway stays stopped. **Rollback:** revert the image and local
    configs, restart the old service (step 8 rollback). Rollback is clean until
    the new gateway has served requests that matter; after that, spend rows
    written since cutover exist only in the new database.

13. **The usage export and its database grant in the infrastructure account.**
    Add `usage-export.ts` to `deploy-infrastructure/`: the export Lambda, role,
    security group and the two ingress rules on the database group, the
    `bifrost/usage-export` secret container, the bootstrap Lambda, role and
    group, the daily 09:00 UTC and monthly 09:30 UTC rules, the two alarms and
    topic subscribed to `aws-infrastructure@goodparty.org`, with
    `EXPORT_BUCKET=goodparty-infrastructure-bifrost-usage`,
    `EXPORT_PREFIX=bifrost/logs`, `PG_*` pointing at the restored instance. Add
    the post-apply `verify-usage-export-bootstrap` step to
    `deploy-infrastructure.yml`. **Acceptance:** the workflow run after merge
    invokes the bootstrap and it reports `provisioned` (or
    `already-provisioned`); `bifrost_usage_export` holds a password in the new
    secret; the role has `SELECT` on exactly the 29 columns of `logs`; a manual
    invoke of `bifrost-usage-export` returns `rows > 0` and a key, and
    `head-object` on that key in the new bucket succeeds; the two alarms exist
    and the subscription is confirmed. **Rollback:** revert the module; the
    database role can remain (harmless) or be dropped.

14. **Copy the usage-export objects key-for-key into the new bucket
    (operational).** With an admin session in each account, copy
    `s3://goodparty-workbench-bifrost-usage/bifrost/logs/` to
    `s3://goodparty-infrastructure-bifrost-usage/bifrost/logs/`
    (`aws s3 sync`, no delete). The old export's schedule is already disabled
    from step 8, so the old bucket receives no new writes. **Acceptance:** the
    key sets are identical; every key's size matches; ETags match (each file is
    a single PUT, so the ETag is the MD5); the object from step 7 is present;
    the old bucket has had no new object since the final export. **Rollback:**
    the copy does not touch the source; delete the new objects if needed.

15. **Repoint the finance pipeline at the new bucket (cross-repo, separate
    PRs).** In `thegoodparty/gp-terraform-dataplatform`, change
    `bifrost_usage_storage.tf`'s `bifrost_usage_bucket` to
    `goodparty-infrastructure-bifrost-usage` (prefix `bifrost/logs` unchanged)
    and update its comments, and apply Terraform. Then, in Astro Environment
    Manager, set the Airflow variable `bifrost_export_bucket` to the new bucket
    (keep `bifrost_export_prefix` `bifrost/logs`). These are two separate
    repositories; an ops PR cannot do either. Order: Terraform first, because
    the external location validates read access at apply, then the variable.
    **Acceptance:** the Terraform apply is green; the first 10:30 UTC run of
    `load_bifrost_usage` after the variable change logs
    `N new row(s) landed` with `N > 0` — the whole copied history re-lands once
    because COPY INTO's bookkeeping is per path, and dbt staging collapses it —
    and `airflow_source.bifrost_request_log` has rows with `loaded_at` after
    the change. **Rollback:** revert the variable and the Terraform; the old
    bucket is untouched. **Sharp edge:** a wrong bucket or prefix makes COPY
    INTO report 0 rows and the DAG log "no new rows", which is the same message
    as a normal steady-state re-run — no error and no alarm. The cutover
    checklist therefore requires the positive `N > 0` and an advancing
    `max(loaded_at)`, not merely a green DAG; a PR that changes the variable or
    the external location without that check is not done.

16. **Reconciliation test (operational gate on step 17).** Before the cutover
    (or from the old database before it is deleted), record for the last
    complete day — the day before the cutover, using `mart_finance.ai_usage_daily`'s
    `source_complete_through`: row count and `sum(cost_usd)`, `sum(total_tokens)`
    and `sum(request_count)` from `mart_finance.bifrost_daily_usage` for that
    day and its per-`(provider, model, person_email)` breakdown, and the
    `source = 'bifrost'` row count, cost and `source_complete_through` from
    `ai_usage_daily`. After the post-switch `load_bifrost_usage` run and a dbt
    rebuild of the affected models, assert those numbers are identical and that
    `source_complete_through` advanced to include the day. **Acceptance:** exact
    equality of row count and cost for the last complete day, and the anchor
    advancing; any mismatch blocks step 17. **Rollback:** the old database and
    old bucket are still intact, so the pipeline can be pointed back while the
    difference is investigated.

17. **Decommission the gateway in the workbench account, and update the
    runbooks.** First take the old database's final snapshot and turn its
    deletion protection off (one apply, or a console change, before the removal
    apply can succeed). Then remove the gateway from `deploy-workbench/`: the
    ECS service/cluster/task definition, ALB and target groups, certificate,
    Route 53 alias, the workbench zone and the NS delegation in
    `deploy/components/workbench-zone-delegation.ts`, the gateway total, RDS
    (`skipFinalSnapshot` off so the final snapshot is kept), the VK and export
    Lambdas and rules, alarms, SNS topics, SSM parameters, ECR repositories
    (`forceDelete` for non-empty ones) and the CMK (schedule deletion); and
    delete the old gateway's configuration and tests. In `deploy/`, remove the
    workbench ARNs from the `bifrost-vk-reader` trust; in `deploy-azure`, drop
    the workbench NAT rule and the workbench state read grant; update
    `deploy/bedrock-invoke-principals.test.ts` so the gateway's task-role allow
    is the infrastructure file; update `docs/runbooks.md` (gateway URL, mint
    URL, usage-export bucket, alarms and admin commands) and any non-frozen
    runbook text. The old bucket is left in place and read-only; deleting it and
    its objects is a recorded follow-up. The workbench SCP's `rds:*` relaxation
    is left as it is (also a follow-up). **Acceptance:** `deploy-workbench`,
    `deploy`, `deploy-azure` applies green and `pulumi preview` shows no
    gateway resources; the old hostname no longer resolves; the final snapshot
    exists; `npm test` green; `grep` for the old hostname finds it only in
    frozen `docs/bifrost-*.md` plans and history. **Rollback:** restore from
    the final snapshot and re-apply the reverted PRs if anything is ever needed
    — the old bucket and snapshot are the safety net.

## What consistency means for this plan

For `delegate` to judge an implementation PR against a named step, this is
what this plan asks of it.

**A PR is consistent when** it does one of the numbered steps above, in the
trees the step names (`deploy-infrastructure/`, `deploy-azure/`, `deploy/`,
`.github/`, `utils/`, and the copy under `deploy-infrastructure/bifrost/`), and
every resource, grant or file it adds is what that step's goal needs. A piece
the step's enumeration did not literally name but the step cannot work without
— a security-group rule, a log group, an IAM read, a test — is a consistent
addition, and the reviewer should list it in "additions". The same applies to
editing the workbench tree only in the steps that say so (step 8's KMS key,
step 17's removal).

**Out of scope for this plan:**

- Anything that changes Bifrost itself, pins, model lists, or the workbench
  gateway's configuration before step 17. The workbench tree is frozen from
  step 3; model and config changes go to `deploy-infrastructure/` only.
- Undoing the workbench SCP's `rds:*` relaxation, changing the workbench
  account's other guardrails, or removing the workbench account, its budget or
  Bedrock logging.
- Recreating the Bedrock invocation log in the infrastructure account; it is an
  open decision, not a step.
- Deleting the old usage-export bucket, its objects, or the final database
  snapshot. They are kept after decommission.
- Buying or evaluating Bifrost Enterprise, adding a second gateway task or
  running a blue/green cutover.
- Any change to `gp-data-platform`, `gp-terraform-dataplatform` or `gp-pi` from
  this repository. Steps 12 and 15 are cross-repo PRs; an ops PR cannot do
  them, and citations of them here are dependencies, not authorisation.
- Replacing or re-granting the virtual-key model beyond what step 11 changes:
  no new caller account, no removal of the live membership check, no sharing
  the setup token.

**A reviewer should flag as inconsistent:**

- A PR that regenerates or changes `BIFROST_ENCRYPTION_KEY`, writes a fresh
  `bifrost/gateway` in the infrastructure account instead of copying it, or
  passes secret values on a command line or into argv/log output.
- A PR that removes, disables or deletes any workbench gateway resource before
  step 16's reconciliation test has passed, or deletes the old bucket or final
  snapshot at all.
- A PR that leaves the usage-export pipeline permanently straddling accounts
  (the moved Lambda writing into the old bucket, or the old Lambda remaining
  live after step 13), or that repoints `bifrost_export_bucket` or the
  Terraform external location without the positive-landing assertion (the
  `N > 0` row count and advancing `max(loaded_at)`), or repoints only one side
  (the bucket or the external location/variable) without the other.
- A PR that changes only the prefix or bucket on one side while the other side
  still names the old one, or that leaves the Terraform external location and
  the Airflow variables disagreeing.
- A PR that widens a grant beyond the step: a CIDR where the step asks for a
  security-group reference, a wildcard resource or account-root trust where
  the step names an ARN or role, a mint Function URL resource policy that
  admits any account or any role other than the workbench `WorkbenchAccess`
  SSO role with the `aws:PrincipalArn` condition, or an expansion of the
  mint's caller check to another account.
- A PR that puts the gateway's managed-key guard files (`bifrost/` validator,
  governance documents, mint/janitor cores and handlers, the two Lambda
  modules, `index.ts`, and their tests) under `deploy-infrastructure/` without
  the matching human-owned carve-out in `.github/CODEOWNERS` and without
  updating `delegate/review/codeowners.test.ts`, or that removes the workbench
  carve-out before step 17.
- A PR that changes the hostname away from `bifrost.infra.goodparty.org`,
  re-delegates `workbench.goodparty.org`, or edits the old zone before
  decommission.
- A PR that adds a blue/green or second task, or sets `desiredCount` above 1.
- A PR that edits this frozen plan, or claims a step while touching an
  unrelated tree. A PR that edits `docs/` always goes to a human regardless of
  the consistency answer.
- A PR that adds an SCP statement or changes `deploy-org/policies.ts`; the
  plan's check found nothing to change there.

## Verification and rollback

- Per-step acceptance is above. The whole-migration gates are the new gateway's
  `/health`, an existing virtual key on a Bedrock and a Fireworks request, the
  admin API listing the same providers and key count, the reconciler reporting
  `converged`, the usage export writing a readable object to the new bucket,
  the loader's first run reporting `N > 0` rows, and step 16's exact
  reconciliation of the last complete day.
- Rollback is layered. Before step 12's traffic switch, every step is additive
  and is reverted by its own revert; the old gateway is restarted by scaling
  its service back to 1 and re-enabling its rules and alarms, with the old
  database untouched. After the traffic switch, going back loses any requests
  written only to the new database; that is why the switch is a separate step
  and is announced. After step 17 the old stack exists only as its final
  snapshot and the old bucket.
- `npm test` must be green on every implementation PR, and the preview
  workflows must show no unintended changes (the `deploy-workbench` preview
  should stay empty during the migration while its tree is frozen).

## What this document could not verify

- The CIDR of the infrastructure account's existing `vpc-0930cabea81245d01`
  and its `subnet-0184e0f40b440ab13` was not read here; step 2 checks it before
  choosing the new VPC's CIDR.
- The cross-account snapshot copy has not been run in these accounts: the
  workbench CMK policy admitting the infrastructure account to decrypt and
  create grants, and the restore from a shared encrypted snapshot, are
  documented AWS behaviour and are what step 8 rehearses before the freeze.
- Whether `aws.rds.Instance` in Pulumi accepts `manageMasterUserPassword: true`
  together with `snapshotIdentifier` without conflicts was not checked against
  the provider version here; the step 8 PR resolves that in preview, and the
  fallback is to restore with the snapshot's original master credential and
  enable RDS-managed rotation on the instance afterwards.
- The exact effect of `scripts/enable-bedrock-models.ts` against the
  infrastructure account (which gateways models need Marketplace agreements
  there, and whether its walk creates any) has not been run; step 1's first
  workflow run is the read.
- `deploy-infrastructure.yml`'s 60-minute timeout and the preview role's read
  grants have not been exercised with the gateway resources; step 8 notes the
  observed-failure path for the preview role.
- The Astro Environment Manager variable change in step 15 is a manual UI step
  in `gp-data-platform`, not an automated resource in any repository here; the
  exact operator and value need to be confirmed there when the PR lands.
- The Google OAuth client's current redirect URIs and origins were not listed
  here; step 5 adds the new ones to whichever existing web client the current
  pair belongs to (it must be the same one whose credentials are in
  `bifrost/oauth2-proxy`).
