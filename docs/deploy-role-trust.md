# Narrowing the shared deploy role's trust

`github-actions-pulumi-deploy` is the CI role seven repositories deploy with.
Since PR #102 attached `AdministratorAccess` it carries admin outright, on
the reasoning recorded in `workbench-account.md` under "The deploy role": the
enumerated policy was never a boundary, because the role could already grant
itself anything through `iam:PutRolePolicy` and `sso:*`.

That makes the trust policy the whole control, and today it is not one. Eight
repository subjects are still `repo:thegoodparty/<name>:*`. The wildcard
matches `refs/pull/N/merge`, so a pull request in any of them can assume an
administrator role, running code nobody has reviewed.

This document is the plan for reducing those eight to main-only, and for
giving the workflows that genuinely need credentials on a pull request roles
sized to what they actually do. It is the sibling of
[`pr-previews.md`](./pr-previews.md), which did the same job for this repo's
own subject, and it reuses that plan's roles, helpers and workflow shape
wherever they fit.

## One deploy role, one pull-request role

**Decided (2026-11-12, swain).** There is one deploy role and one
pull-request role, and every workflow assumes one of them:

- `github-actions-pulumi-deploy`, the deploy role: `main` runs and
  production-environment runs.
- `github-actions-preview-deploy`, the pull-request role: omni
  `pull_request` runs.

A new workflow does not get a role of its own. If it needs access its role
lacks, widen that role's policy, and move part of it to a managed policy when
the inline document is near the 10,240-character limit.

This supersedes the approach the rest of this plan takes, of giving each
workflow that needs credentials a role "sized to what they actually do". The
steps and findings below are left as the record of that approach and are not
rewritten. Step 5b had already moved toward the rule: the gp-api diff runs on
the preview deploy role instead of a role of its own.

The first change made under it is omni's `vercel-config.yml`, which applies
the `vercel-config` Pulumi stack in omni's `production` environment, where
the Vercel token lives. Instead of a new role, the deploy role now trusts
`repo:thegoodparty/omni:environment:production` beside omni's main ref, and
the stack's pull request diff reads its one checkpoint under the preview
deploy role. omni's `production` environment, checked against the GitHub API
on 2026-11-12, has a custom deployment branch policy naming the one branch
`main`, no tag pattern and no required reviewer, so a job in it is a `main`
job and the subject grants nothing the main ref does not.
`can_admins_bypass` is on, as it is on gp-terraform-dataplatform's.

Roles that predate the rule, and are candidates for folding into one of the
two. None is consolidated yet; each is its own change.

- `github-actions-org-deploy`: ops `deploy-org.yml` on `main`.
- `github-actions-workbench-deploy`: ops `deploy-workbench.yml` on `main`,
  chaining into the workbench account's `pulumi-deploy`.
- `github-actions-infrastructure-deploy`: ops `deploy-infrastructure.yml` on
  `main`, chaining into the infrastructure account.
- `github-actions-pulumi-preview`: ops `pull_request` runs, `pulumi-preview.yml`
  and the ECR Public login in `deploy.yml`.
- `github-actions-pulumi-plan`: gp-terraform-dataplatform's pull request
  plan. No omni workflow assumes it.
- `github-actions-delegate-eval`: ops `delegate-eval.yml` on `main`.
- `github-actions-delegate-eval-cache-push`: ops
  `delegate-eval-cache-push.yml`.

Exceptions made after the rule, each argued where it was made:

- `github-actions-data-platform-ecr-push`: gp-data-platform's
  `vpc-jobs-container.yml` on `main` only, allowed to push to the one ECR
  repository `data-platform-jobs` and nothing else. Its image runs Airflow
  steps inside the gp-master-api VPC. Following the rule would mean
  trusting gp-data-platform's `main` on the deploy role, which carries
  `AdministratorAccess`, so every workflow on that branch could assume admin
  for the sake of one image push. Its policy and trust are in
  `deploy/components/ci-roles/policies.ts` and pinned by
  `deploy/ci-roles-data-platform-ecr-push.test.ts`. Fold it in if the deploy
  role ever stops being admin.

### Folding omni's E2E, judge and ECR Public login roles

omni also assumed two roles this repo does not define, `web-app-e2e-tests`
(made in the console) and `github-actions-judge-sweep` (omni gp-ai's
`universal-judge-sweep-policy` Terraform), and borrowed the plan role for
its pull request ECR Public logins. Each moves onto one of the two roles, in
three changes, so nothing loses access in between:

1. This repo grants first. The pull-request role gets a managed policy,
   `GitHubActionsPullRequestJobs`, because its inline document is within a
   few hundred characters of the quota. It holds what the old roles granted
   and the jobs still call: the pull request E2E report upload and the
   judge's dev staging, records and dispatch. The ECR Public login needs
   nothing new: `RegistryLogin` already grants it.
2. omni switches its workflows. Pull request E2E and the ECR Public logins
   assume the pull-request role, and the pull request E2E shards drop
   credentials, since the one spec that calls AWS is `@dev-only`. The main
   E2E in `release.yml` assumes the deploy role.
3. The old roles go once nothing assumes them. The plan role loses its
   `EcrPublicLogin` statement here. omni stops managing
   `github-actions-judge-sweep` in its Terraform, and both it and
   `web-app-e2e-tests` are deleted by hand, since CI refuses to apply a
   destroy and the E2E role was never in code.

**The judge goes to the pull-request role, not the deploy role.** judge.yml
starts from omni's main (a dispatch, a `/judge` comment or the guard's
`pull_request_target`), so it presents the main ref, but its sweep job runs
the judged branch's code with the credentials in its environment. On the
deploy role that would be `AdministratorAccess` for unreviewed code. So the
pull-request role trusts omni's main ref as well, pinned by
`job_workflow_ref` to `judge.yml` on main, and allows a four-hour session,
which the sweep asks for so its credentials outlast the background runs it
polls.

**gp-ai's Terraform plan follows, the same three steps.** The plan reads
whatever gp-ai's dev roots manage, which is why the plan role was built on
`ReadOnlyAccess` rather than an enumerated list, and the pull-request role
now carries it too. The plan role's denies come with it, adjusted for a role
that also runs Pulumi previews. Each takes back what `ReadOnlyAccess` adds
and the role's own allows do not grant: object reads outside a list derived
from the allows, every object version, every secret value but GP_API_DEV,
and every parameter but the passphrase and the diff's two Grafana tokens.
Any omni pull request could already assume both roles, so the combined role
reads no more than the two did between them. The plan role keeps
gp-terraform-dataplatform, which is not an omni workflow, and no longer
trusts omni or reads omni's state.

## Progress

One step at a time, one pull request per step. A step's status is derived from
the pull requests that name it, not written here: a merged PR naming the step
is `done` with its merge date and PR link as the evidence, an open PR naming it
is `doing` with its author and open date, and a step with neither is `todo`,
whether it never had a PR or its only one was closed unmerged. The convention
is spelled out under "Progress" in
[`workbench-account.md`](./workbench-account.md) and decided in decision 11 of
[`plan-gated-merges.md`](./plan-gated-merges.md). A pull request names them in
its body, each on its own line:

```
Plan: docs/deploy-role-trust.md
Step: 4
```

The `Step:` line is deliberately not part of the merge gate. The checklist
below keeps the statuses and evidence it was written with, and is not updated:
where one of them reads `doing` it is the record of a claim under the old
convention, not a derived status, and a step whose PRs are all closed or absent
reads `todo` however its entry below is worded. The claim/push convention this
preamble used to cite, and its rule that `who` name the session rather than the
model, retire with it: `who` is now the PR author.

Ordering matters, and in the same way it matters in the other two plans. A
step that grants a permission must merge **and finish applying** before the
step that uses it. Here the hazard is sharper than usual, because the grant
lands in this repo and the consumer lands in another one entirely, with
nothing sequencing the two. Narrowing a subject before its replacement role
exists breaks that repo's pull requests; creating the role and pointing the
workflow at it before narrowing breaks nothing. So every repo is done in that
order: role, then workflow, then trust.

- [x] 1. Record this plan: `done` (2026-09-25, PR #104, which carried step 2
      as well after its stacked PR was merged into this branch).
- [x] 2. Drop the five archived repositories from the trust list: `done`
      (2026-09-25, role-assumption-workflow. `gp-api`, `people-api`,
      `election-api`, `runbooks` and `campaign-plan-service`, all confirmed
      archived against the GitHub API rather than from this table. An archived
      repository cannot run a workflow, so the entries granted nothing. The
      stale notes in `ci-roles/policies.ts` are corrected in the same change,
      and the regression test now names the five so re-adding one is
      deliberate).
- [x] 3. Remove credentials from the three workflows that should not hold
      them: `done` (2026-09-27. `verify-vercel-registrar-token.yml` pulled
      forward as thegoodparty/omni#2138; `gp-ai.yml`'s unexercised ECR push
      and `election-api.yml`'s unused `id-token: write` as
      thegoodparty/omni#2146).
- [ ] 4. Create `github-actions-pulumi-plan` for the **Terraform** planners:
      `doing` (role-assumption-workflow, 2026-09-28). Split out from the
      original step 4; see "What step 4 found".
      Covers `gp-ai.yml`'s `terraform-plan` job and
      `gp-terraform-dataplatform`. Needs no Pulumi state and no secrets.
- [ ] 5. Point those two planners at it: `todo`. Depends on 4 applying.
- [ ] 4b. Stop `gp-api`'s Pulumi program reading secret **values** at program
      time: `todo`. Prerequisite for any read-only role covering
      `gp-api-infrastructure-diffs.yml`. This is omni's version of
      `pr-previews.md` step 3 and needs its own design; see "What step 4
      found".
- [ ] 5b. Create the gp-api plan role and point the diff workflow at it:
      `todo`. Depends on 4b.
- [ ] 4c. Stop gp-ai's Terraform reading dev secret values at plan time:
      `todo`. The same problem as 4b in a different tool, found while
      building step 4 and not fixed by it. Three secrets, not one:
      `AI_SECRETS_DEV` through a data source, and `broker-dev` and
      `broker-service-tokens-dev` because a managed
      `aws_secretsmanager_secret_version` is refreshed during plan. Until it
      lands, those three `GetSecretValue` grants are the role's whole
      residual risk.
- [ ] 6. Create `github-actions-preview-deploy`: `todo`. The audit is done;
      see "What the preview audit found". Blocked on 6a, because the role
      cannot safely hold `iam:PutRolePolicy` until the roles it writes are
      bounded.
- [ ] 6a. Attach a permissions boundary to the roles the preview stack
      creates: `todo`. Prerequisite for 6.
- [ ] 6b. Scope the gp-api execution role's inline policy: `todo`. It grants
      `secretsmanager:GetSecretValue` and `ssm:GetParameter*` on `*` in
      **every** environment including prod. Independent of this plan and
      worth doing on its own; it also removes the worst case in 6.
- [ ] 6c. Stop the preview path reading the two Grafana tokens: `todo`.
      `infra-cli.ts` reads them on every run, but preview creates no Grafana
      resources. Removes two grants from the step 6 role before it is written.
- [ ] 7. Point `gp-api.yml` and `gp-api-teardown-preview.yml` at it: `todo`.
      Depends on 6 applying.
- [ ] 8. Narrow `omni` and `gp-terraform-dataplatform` to main: `todo`.
      Depends on 5 and 7.
- [ ] 9. Narrow `gpvpn` to main: `todo`. Independent of 4 through 8; its
      workflow is push-only already.

## What actually uses the role

Verified against GitHub on 2026-09-25, by resolving workflow files and
repository variables rather than by code search.

| Repo | State | How it references the role | Credentials on `pull_request`? |
| --- | --- | --- | --- |
| `omni` | live | `vars.AWS_ROLE_ARN`, plus two literal ARNs | Yes, five workflows |
| `gp-terraform-dataplatform` | live | `vars.AWS_ROLE_ARN` | Yes, one workflow |
| `gpvpn` | live | literal ARN in `main.yml` | No, push only |
| `gp-api` | archived | `secrets.AWS_ROLE_ARN` | n/a |
| `people-api` | archived | literal ARN | n/a |
| `election-api` | archived | literal ARN | n/a |
| `runbooks` | archived | literal ARN | n/a |
| `campaign-plan-service` | archived | `secrets.AWS_ROLE_ARN` | n/a |

`vars.AWS_ROLE_ARN` resolves to this role's ARN in both live repositories.

### Two claims this corrects

Both appear in `ci-roles/policies.ts` and `workbench-account.md`, and both
were load bearing for the decision to leave the other eight wildcarded. They
are wrong, and the notes should be fixed in step 2 rather than left to be
believed again.

**"Only `ops` and `omni` reference the role."** Six of the eight do. The
undercount came from searching for the literal ARN: most references go
through `vars.AWS_ROLE_ARN`, which a string search does not see.

**"`omni`'s `publish-experiments.yml` needs it on `pull_request`."** It does
not, and has not since the single-trunk cutover in August. Its `publish` job
is gated `if: (push && ref == refs/heads/main) || workflow_dispatch`. Only the
`validate` job runs on a pull request, and it touches no AWS. This was the
single stated reason for keeping `omni` wildcarded.

The real pull-request consumers are five other `omni` workflows and one in
`gp-terraform-dataplatform`, and one of them applies infrastructure.

## Two classes of consumer

The distinction that shapes every role below is whether a job **plans** or
**changes** things. It is not the same as whether the job is important.

### Plan only

Nothing in these creates, mutates or destroys an AWS resource. They are the
case [`pr-previews.md`](./pr-previews.md) already solved.

| Workflow | Deciding command | Note |
| --- | --- | --- |
| `omni/gp-api-infrastructure-diffs.yml` | `pulumi preview --json`, `ecs:DescribeServices`, `ecs:DescribeTaskDefinition` | `infra-cli.ts` runs `stack select --create` on every command, including `diff`. A write capability on a read path. |
| `omni/gp-ai.yml`, `terraform-plan` job | `terraform plan -lock=false` | `-lock=false`, so it does not write the lock object either. |
| `gp-terraform-dataplatform/on-pull-request.yaml` | `terraform plan -lock-timeout=5m` | No `-lock=false`, so this one **does** take the state lock and needs write on exactly the lock object. |

`tf-apply.yaml` in `gp-terraform-dataplatform` is `workflow_call`-only,
reachable solely from `deploy.yaml` behind a `workflow_dispatch` condition and
pinned to the `production` GitHub environment. A pull request cannot reach it.

### Preview deploys

These apply. Both run PR-authored Pulumi against a PR-authored workflow file.

| Workflow | Trigger | What it does |
| --- | --- | --- |
| `omni/gp-api.yml`, `preview` job | `if: github.event_name == 'pull_request'`, so PR-only | Pushes a SHA-tagged image to ECR, then `pulumi up`: an ECS service, ALB, Route53 record, security groups and a database on the shared preview Aurora cluster. Reads secrets and the state passphrase from SSM. |
| `omni/gp-api-teardown-preview.yml` | `pull_request: types: [closed]` | `pulumi destroy`, `pulumi stack rm`, and an `ecs run-task` on the dev cluster's task definition that drops the preview database. |

There is no read-only role that covers these. That is the substance of this
plan, and the reason it is not simply "copy the ops preview role."

## Why not reuse `github-actions-pulumi-preview`

Considered and rejected. Technically it composes: the state bucket
`goodparty-iac-state` is shared by every project, so
`pulumiBackendReadStatements` takes `omni`'s project names as readily as
`ops`'s, and adding a subject to a trust policy is two lines.

Three reasons not to.

**The blast radius becomes the union, and the passphrase is shared.** The
preview role holds `ssm:GetParameter` on `pulumi-state-config-passphrase`,
which decrypts every project's state in the bucket. The only separation left
is the per-project object ARN scoping, a wart `ci-roles/policies.ts` already
records. One shared role means any `omni` pull request author can read `ops`,
`org` and `workbench` state, and the reverse. Two roles keep that scoping
meaningful.

**The populations differ.** `ops` is a small infrastructure repository whose
every permission-bearing tree -- `deploy/`, `deploy-org/`, `deploy-workbench/`
and `.github/` -- is code-owned and needs a human approval. `omni` is the
product monorepo. Sharing the identity raises the `ops` threat model to
`omni`'s population and buys nothing.

**A write grant would contaminate both.** The `ops` role is defensible
precisely because it is read-only end to end. The moment one statement in a
shared document is a write, that property is gone for every subject on it.

Against this the only argument is duplication, and a sibling role is about
fifteen lines in the same `ci-roles.ts`, built from the same helpers. Reuse
the code, not the identity.

## What step 4 found

Writing step 4 turned up a blocker the plan did not anticipate, and it splits
the step in two.

**`gp-api`'s Pulumi program reads secret values at program time.**
`packages/gp-api/deploy/index.ts` calls
`aws.secretsmanager.getSecretVersion({ secretId })` and parses the result.
That is an invoke, so it runs on preview exactly as it runs on apply. The
value is genuinely used: `secret.DB_PASSWORD` becomes the Aurora cluster's
`masterPassword`. The rest of the blob is used only for its **key names**, to
build the task definition's `secrets` list and a `SECRET_NAMES` variable, so
that part is the same shape `pr-previews.md` step 3 solved here with a
declared key list.

`gp-api-infrastructure-diffs.yml` diffs **both `dev` and `prod`** on every
pull request touching `packages/gp-api/deploy/**`. So the secret read on that
path is `GP_API_PROD`, the full gp-api credential blob. `infra-cli.ts` also
pulls two Grafana tokens from SSM on the same path.

Two consequences.

**For the plan, step 4 cannot cover the gp-api diff workflow.** A role that
can run that preview needs `secretsmanager:GetSecretValue` on the production
secret, which is the one grant the threat model rules out, since the program
and the workflow both come from the pull request. So step 4 now creates the
role for the Terraform planners, which need neither Pulumi state nor secrets,
and gp-api's diff moves behind a new step 4b that changes the program first.

**Independently of the plan, this is a live exposure worth its own decision.**
It is the same class as `verify-vercel-registrar-token.yml` (fixed in
thegoodparty/omni#2138) but reaches production secret material, and unlike
that one it cannot be fixed by deleting a trigger, because the diff is the
point of the workflow.

**Decided (2026-09-28, swain): leave it and fix it properly in 4b.** The cheap
mitigation was to stop diffing `prod` on pull requests, the trade `gp-ai.yml`
already makes for the same reason ("Only dev is planned ... would read
AI_SECRETS_PROD on every infra PR"). Rejected here because gp-api's `prod`
stack diverges from `dev` in ways gp-ai's roots do not (`prod` owns the VPC),
so dropping the prod diff gives up review signal that the dev diff does not
replace, in exchange for shortening an exposure that 4b removes outright.
Recorded so the interim is a choice with a reason rather than an oversight:
until 4b lands, a pull request touching `packages/gp-api/deploy/**` runs
PR-authored Pulumi that reads production secret material.

**A managed resource is read at plan time too, not just a data source.**
Step 4 sized that grant by searching for `data "aws_secretsmanager_secret_version"`,
which finds `AI_SECRETS_DEV` and nothing else, and the first real plan under
the role then failed on two more. `broker-dev` and `broker-service-tokens-dev`
are declared as **resources**, and Terraform refreshes a managed resource
during plan, which calls `GetSecretValue` just the same. When sizing a
plan-time grant, search for the resource type, not only the data source.

A consequence worth stating: adding a secret to a gp-ai dev root now needs a
grant in this repo first, merged and applied, before that root can plan. The
failure without one is a clean `AccessDenied`, which is the intended
fail-closed behaviour, but it is a new cross-repo step for a gp-ai author.

**The same problem exists in gp-ai's Terraform, and step 4 could not avoid
it.** `dev/shared-infra` and the `autopilot-bot` module both carry
`data "aws_secretsmanager_secret_version" "ai_secrets"` against
`AI_SECRETS_${upper(var.environment)}` and `jsondecode` the result. A data
source is read at plan time, so `terraform plan` cannot run without
`GetSecretValue` on `AI_SECRETS_DEV`.

Unlike gp-api's, this one is dev-only, because gp-ai plans only its dev roots
on a pull request. So step 4 ships with one narrowly scoped `GetSecretValue`
allow and denies every other secret by `NotResource`. That grant is the plan
role's entire residual risk and it is tracked as step 4c. Recorded here rather
than left in a policy comment, because it is the one place this role is not
what its name implies.

**Resolved on the way past:** `pulumi stack select --create` does not write to
the backend for a stack that already exists, so it does not force a state
write grant. A genuinely new stack fails closed, which is the right outcome
for a plan role. That closes one of the plan's open questions without a code
change.

## Design: `github-actions-pulumi-plan`

Trust: `aud` = `sts.amazonaws.com`, and `sub` **StringEquals** a two-element
list of `repo:thegoodparty/omni:pull_request` and
`repo:thegoodparty/gp-terraform-dataplatform:pull_request`. Multiple values
for one key under one operator are ORed, so this is a single statement. Not
`:*`; main runs keep the deploy role.

Two subjects on one role is the opposite of the argument made above, so state
why it is right here: both are plan-only, both are read-only, and neither
reads the other's state. The separation that matters is plan versus apply, not
repository.

Starting grant, widened only by observed failures, the discipline
`pr-previews.md` step 4 set and PR #103 exercised:

| Statement | Actions | Resource |
| --- | --- | --- |
| Pulumi state | `pulumiBackendReadStatements` | `omni`'s project prefixes |
| Terraform state | `s3:GetObject`, `s3:ListBucket` | `goodparty-terraform-state-us-west-2/dataplatform/*` |
| Terraform lock | `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` | the `.tflock` object under that same prefix |
| Current image | `ecs:DescribeServices`, `ecs:DescribeTaskDefinition` | `*`, which these do not scope |
| Planned services | describe and list only | per observed plan failures |

Resolved while writing this, so step 4 does not have to find it out:
`gp-terraform-dataplatform` uses **its own** backend bucket,
`goodparty-terraform-state-us-west-2`, at key `dataplatform/terraform.tfstate`,
not the Pulumi bucket. Locking is S3-native (`use_lockfile = true`), so there
is no DynamoDB table and the lock grant is object writes on that one prefix.
Its plan is read-only against resources: `iam:Get*`/`List*` over the roots it
manages, `s3:GetBucket*` on the warehouse and L2 buckets, and
`sts:GetCallerIdentity`. Databricks and Astro go through their own provider
tokens, not IAM, so nothing is needed for them here.

**Also before step 4:** `infra-cli.ts` runs `stack select --create` on the
`diff` path. For stacks that exist this is a read, but the capability is on
the path, and a plan role must not carry `s3:PutObject` on state. Either the
CLI grows a mode that skips `--create`, mirroring `PULUMI_MODE=preview` in
this repo's `deploy.sh`, or the grant is added and the role stops being
read-only. Prefer the first. It is an `omni` change and belongs in step 5.

## What ReadOnlyAccess still allows

Recorded because the plan role's shape makes this a standing property, not a
one-off. `ReadOnlyAccess` grants reads of **data**, not just metadata, so
scoping an Allow in the inline document scopes nothing on its own: the managed
policy allows it anyway. Only a Deny narrows this role.

That was not theoretical. Step 4 shipped with `s3:GetObject` allowed on
`*/dev/terraform.tfstate` and denied only on the Pulumi bucket, and a
`simulate-principal-policy` against the live role returned `allowed` for
`broker/prod/terraform.tfstate`. Terraform state holds resource attributes in
plaintext and gp-ai's prod roots put AI_SECRETS_PROD-derived values into
theirs, so that was a production secret read by another name. Closed by a
`NotResource` deny covering every S3 object outside the three state keys a
plan actually reads.

**Still open by the same mechanism, and accepted for now:** `ReadOnlyAccess`
also permits DynamoDB item reads (`GetItem`, `Query`, `Scan`) and similar
data-level reads in other services. No Terraform plan needs them. They are not
denied yet because each deny should be verified against a real plan before it
lands, and the S3 one was the reachable production secret. Worth a follow-up
that enumerates data-level reads in `ReadOnlyAccess` and denies the set.

**How to check this role, rather than reason about it:**

```bash
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::333022194791:role/github-actions-pulumi-plan \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::goodparty-terraform-state-us-west-2/broker/prod/terraform.tfstate
```

A unit test on the policy document cannot catch this class of gap, because the
gap lives in the interaction between two policies. The simulator can.

**Deny the action, then deny its siblings.** The first version of that deny
covered `s3:GetObject` only. `ReadOnlyAccess` also grants
`s3:GetObjectVersion`, a separate IAM action returning content for a given
`versionId`, and this bucket has versioning `Enabled`, so the same prod state
stayed readable one parameter away. When denying a read, check whether the
service splits it across actions and simulate each one; a deny that names a
single action is a guess until it has been.
## What the preview audit found

Read before designing step 6. Everything here is from the code on `main`, not
inferred.

**The preview stack is much smaller than the deploy role implies.** It creates
ECS (cluster, task definition, service), an ALB with two listeners and a
target group, one security group, a log group, two SQS queues, two S3 buckets
with public-access blocks, two Route53 records and two IAM roles. Explicitly
not created on preview: the VPC (prod only), all RDS resources
(`skipPerPrRds = environment === 'preview'`), the shared preview cluster (dev
owns it), the assets bucket and CloudFront router, and all Grafana resources.
So the `rds:*` scoping problem this plan anticipated does not exist.

**Tag scoping works.** `infra-cli.ts` sets `aws:defaultTags.tags.Environment`
and `.Project`, which on this path resolve to exactly `preview` and `gp-api`.
No resource on the path sets its own `tags:`, so nothing escapes the defaults
today. The provider merges rather than replaces, and a resource-level key of
the same name wins, so a later `tags: { Environment: ... }` would silently
punch a hole in a tag-scoped policy. Worth a test if step 6 relies on it.

**Three grants are unavoidable and are not tag-scopable:**

- `rds:DescribeDBClusters` on `gp-api-preview-shared-db`. `aws.rds.getCluster`
  runs at program time, and only on preview.
- `secretsmanager:GetSecretValue` on `GP_API_DEV`, read at program time, the
  same class as 4b and 4c.
- `s3:PutObject` on `.pulumi/stacks/gp-api/*`. Unlike the diff path,
  `stack select --create` here genuinely creates state: a new PR's stack does
  not exist.

**`iam:PutRolePolicy` is the blocker, and ARN scoping does not fix it.** The
preview stack creates two roles, and their names are prefix-predictable, so
the actions can be scoped to `gp-pr-*`. That is not enough. The policy *body*
is a Pulumi expression evaluated from the pull request's own branch, so a PR
can write any document onto a role it creates and then pass that role to a
task. No resource scoping on `PutRolePolicy` constrains what the document
says.

Worse, no edit is even required. The execution role's inline policy today is:

```
Action: ["ssm:GetParameters", "ssm:GetParameterHistory",
         "ssm:GetParameter", "secretsmanager:GetSecretValue"]
Resource: "*"
```

So the role the preview stack creates can already read every secret and every
SSM parameter in the account, including the Pulumi passphrase, and a preview
task runs with it. That is step 6b, and it is live in dev and prod too, not
just preview.

The fix for step 6 is a **permissions boundary**: condition `iam:CreateRole`
and `iam:PutRolePolicy` on `iam:PermissionsBoundary` matching a managed policy
this repo owns, so every role the preview path creates is capped regardless of
what a pull request writes into it. That is step 6a, and step 6 waits on it.

**Teardown does not fit inside a preview boundary.** `pulumi destroy` needs
delete on everything above, plus `logs:DeleteLogGroup` on the Container
Insights group and state writes for `pulumi cancel` and `stack rm`. Beyond
that it runs `ecs run-task` against the **dev** cluster and the **dev** task
definition family, which needs `iam:PassRole` on the two dev roles. Those are
explicit holes through the preview-tag boundary and they are the grants a
pull request could most plausibly abuse, so step 7 decides them on their own
rather than inheriting them.

## Design: `github-actions-preview-deploy`

The hard one. Trusted by `repo:thegoodparty/omni:pull_request` alone, and by
nothing else ever.

State the threat model honestly rather than implying this role is safe. It is
assumable by anyone with push access to `omni`, running unreviewed code, and
it must be able to create ECS services, load balancers, DNS records and
databases, because that is what a preview environment is. It cannot be made
harmless. It can be made much smaller than administrator, and that is the
whole goal: not a boundary against a determined insider, but a boundary that
keeps a preview deploy from reaching production.

What it must not hold, and these are the ones worth naming:

- No `sso:*`. This is the action that makes the current role admin-equivalent
  regardless of anything else in its document.
- No `iam:PutRolePolicy`, `iam:AttachRolePolicy` or `iam:CreatePolicyVersion`
  on `*`. Self-escalation.
- No `secretsmanager:GetSecretValue` on `*`. Scoped to exactly the preview
  secrets the stack reads, by ARN.
- No write to any resource carrying the production tags.

**Feasibility, settled before step 6 rather than during it: scope by tag, not
by name.** `infra-cli.ts` sets stack-wide default tags on every resource:

```
pulumi config set --path aws:defaultTags.tags.Project     gp-api
pulumi config set --path aws:defaultTags.tags.Environment ${env}
```

So `aws:ResourceTag/Project = gp-api` and `aws:ResourceTag/Environment =
preview` is a clean condition key, and it is the one that works. Name
prefixing very nearly works too, since `stage` is `pr-<n>` and the cluster,
service, ALB, security group and Route53 record all carry it, but the target
group is created with `namePrefix: 'HTTP'` and takes an AWS-generated suffix.
There is no name pattern that reaches it. The tag condition does, without
changing the Pulumi program.

Two things the tag condition does not cover, both needing explicit resource
ARNs alongside it:

- The ALB name is capped at 32 characters, so an ARN pattern for it needs a
  wildcard on the trailing load balancer id even where the prefix is known.
- Teardown's `ecs:RunTask` targets `gp-develop-fargateCluster`, which is a
  **dev** resource tagged `Environment=dev`. It falls outside the preview tag
  condition by construction and has to be granted by ARN. Worth its own look
  in step 7: a preview teardown reaching into the dev cluster with the dev
  task definition, and so dev database credentials, is the least defensible
  part of the current preview lifecycle even after this role exists.

`rds:*` on the shared preview cluster deserves its own decision. The cluster
is shared across previews, so a grant that lets a preview create a database on
it also lets one drop the cluster. Scope to `rds:CreateDBInstance` and the
specific cluster ARN, with no `Delete` on the cluster itself, and let the
teardown path use the existing `ecs run-task` route for dropping the database.

## What step 6 found

Two things changed on omni's `main` between the audit and the role, and the
role follows the code rather than the audit.

**The preview stack no longer creates an ALB.** Every preview now routes
through `gp-api-previews`, a shared ALB the **dev** stack owns, so a preview
creates a target group and one host-header rule on that ALB's HTTPS listener.
The listener is tagged `Environment=dev`, so `CreateRule` is granted on it by
ARN, with the preview tags required in the request. The per-PR ALB, its two
listeners, its security group and its two Route53 records survive only as a
fallback for a missing shared ALB, so their creates are not granted: the
fallback fails closed. Their deletes are, tag- or name-scoped, for stacks
still carrying a per-PR ALB from before. The Route53 grant is held to
`DELETE` of `A` and `AAAA` records under `pr-*.preview.goodparty.org`.

**Step 6c had already landed** (thegoodparty/omni#2173): `infra-cli.ts`
skips the Grafana tokens on preview, so the role holds no grant for them.

Three choices the design left open:

- **State is scoped to the stack, not the project.** The plan's audit names
  `.pulumi/stacks/gp-api/*`, but gp-api's dev and prod stacks share that
  prefix and their state holds the Aurora master passwords under the shared
  passphrase. Every state grant stops at `gp-api-pr-*`.
- **ECS is scoped by name, the rest of the routing by tag.** The tag
  condition is what reaches the target group, as designed. ECS resources all
  carry the `pr-<n>` stage in their names, and the service reference lists no
  tag condition for `DeleteCluster` or `UpdateService`, so the name is the
  bound that holds for every ECS action. Queues, buckets, log groups and IAM
  roles are name-scoped for the same reason.
- **A blanket deny on `aws:ResourceTag/Environment=prod`.** The design's "no
  write to any resource carrying the production tags", as a deny so it holds
  whatever is added later. The shared VPC carries that tag; the role acts on
  nothing in it.

The teardown question is answered under "Open questions".

## What step 5b found

**No new role.** Step 5b names a gp-api plan role, but the diff runs on
`github-actions-preview-deploy` instead (review of #440, 2026-11-03). Both
would be trusted on `repo:thegoodparty/omni:pull_request`, and a pull request
can assume every role trusted on its subject by editing its workflow, so a
second role would separate nothing. One role keeps what an omni pull request
can reach in one document.

**What the diff adds is reads, each named.** Step 4b landed as
thegoodparty/omni#3507, so the diff reads no secret value. Sized from
CloudTrail for the 21 diff runs on 2026-11-02 and 11-03 under the shared
role:

- gp-api's current dev and prod checkpoints, by exact name. `.pulumi/meta.yaml`,
  the bucket listing and the passphrase, previews already hold.
- The two Grafana tokens `infra-cli.ts` configures the Grafana provider with.
- `DescribeSecret` and `GetResourcePolicy` on GP_API_PROD, for the ARN in the
  task definition. GP_API_DEV's, previews already hold.
- `ecs:DescribeServices` on the dev and prod gp-api services, for the image
  the diff compares against. `DescribeTaskDefinition` and the network
  interface lookup, previews already hold.

The rest of what those runs called is a secret value. `GP_API_DEV` and
`GP_API_PROD` values came from branches that predate #3507. `AI_SECRETS_PROD`
is the alert filter's webhook password in `components/grafana.ts`; the role
does not grant it, and the code catches that, warns, and skips the contact
point, which neither stack has created. If one is created later, pull request
diffs will show it as a delete, and the fix belongs in omni.

**The prod tag deny needed an exception.** The prod service and GP_API_PROD
are tagged `Environment=prod`, and AWS checks the tag on all three of those
reads, so `DenyProductionTagged` would have refused them. It now leaves those
two resources out, and `DiffProdReadsOnly` denies everything on them except
the three reads, with no tag condition. Not one deny with `NotAction`: Access
Analyzer flags a `NotAction` deny on a tag key, because actions that do not
support the key slip past it.

**The passphrase decrypts whatever gp-api stores in state.** That is the
standing cost of a pull request running a Pulumi preview. Checked on
2026-11-02 by listing every encrypted value in both checkpoints, by
ciphertext length, without decrypting any:

- Live: the Grafana provider's `auth` and `smAccessToken`, the same two
  tokens the role reads from SSM.
- Empty or null: `masterPassword` on gp-api's three Aurora clusters and the
  election cluster, the SES identity's `domainSigningPrivateKey`, the
  synthetic checks' `bearerToken`, and the prod CloudWatch datasource's
  `secureJsonDataEncoded` and `httpHeaders`.
- Public: the three DKIM CNAME records' names and values.

A component that later stores a real secret in gp-api's state makes it
readable from a pull request, so that is worth catching in review.

**Older copies of state hold the old passwords.** Each stack's `.json.bak`
beside the checkpoint, `backups/`, `history/` and the bucket's object
versions all keep earlier checkpoints, and the ones written before 4b carry
the Aurora master passwords. So the grant is the two checkpoints by exact
name, not `stacks/gp-api/*`, and the role holds no `s3:GetObjectVersion`.
Changing the passwords once would make those copies worthless as well. That
is optional, and a manual change to each cluster and its secret, since
Pulumi no longer manages them.

**A preview writes nothing outside its own stacks.** The DIY backend takes
the state lock for update, import, refresh and destroy, not preview, and
`stack select --create` writes nothing for a stack that exists (settled
under "What step 4 found"). The role's state writes stop at `gp-api-pr-*`.

**The inline policy is close to its quota.** The role's document is now
9,138 of the 10,240 characters a role's inline policies share. Per-PR Web
Answer Gateways use their own managed policy, `GitHubActionsPreviewWebAnswer`,
so the inline document has room for a small widening.

## Per-PR AgentCore Web Answer Gateways

The preview deploy role creates and deletes one `Environment=preview`
`Project=gp-api` Gateway in us-east-1 per gp-api preview. Its managed policy
permits Gateway targets and passes only `gp-pr-*` roles to AgentCore with the
preview tags on the request. `GpApiPreviewRoleBoundary` permits the preview task
role to call `InvokeGateway` on a preview-tagged Gateway, and no other Gateway.
It also allows `InvokeWebAnswer` on the AWS-owned Web Answer tool in us-east-1
so the preview Gateway's own service role can reach the connector. AgentCore
creates a workload identity for each Gateway and tags both that identity and
the default workload identity directory while creating the Gateway's
dependencies, so the role may tag and untag both. Its exact name and tags come
from AgentCore, so the preview role's boundary is the identity's
`gp-api-web-answer-pr-*` name prefix plus the one
`workload-identity-directory/default` ARN, not other directories. Create,
read, tag, untag and delete all name both. No tag condition applies to these
actions because AgentCore owns the tags. A preview
stack deleting its stack removes the Gateway, target and service role with it;
a missing teardown never touches dev or prod.

## AgentCore web search

`EngineerAccess` (`gp-engineer`) and the AWS roles for GitHub Actions defined
in `deploy/components/ci-roles.ts` can call `bedrock-agentcore:InvokeWebSearch`
on the [AWS-managed search tool](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/web-search-api-get-started.html)
in `us-west-2`. The scoped CI roles share one managed policy; the main deploy
role already has access through `AdministratorAccess`. Trust policies and jobs
that run without AWS credentials are unchanged. This is the standalone search
API, not the built-in Responses API tool or a grant to invoke models. PR jobs
can use the account's search quota and incur per-query charges.

The same action is allowed by `GpApiPreviewRoleBoundary` so gp-api's preview
ECS task role can use it after Omni grants it. Merge and apply the ops change
before the Omni grant. The boundary does not grant permission by itself.

`WorkbenchAccess` holds it too, which is the sandbox's path: `gp-pi`'s
`web_search` tool moved onto this API from Brave, and the container's
`WorkbenchAccess` session is the only AWS identity it has. That is the `ops`
half of the migration and shipped first, because the `gp-pi` change needs the
grant applied before its tool can call anything; it landed 2026-12-09, in ops
#667, and the `gp-pi` half followed. The Brave secret and its read grant stayed
in that change as an additive step; **corrected 2026-12-14:** nothing read that
secret. `gp-pi` stopped on 2026-12-09, and the org's other Brave consumers
(`omni`, `gp-seo`) each carry their own `BRAVE_API_KEY` from their own deploy
secret keys rather than reading the workbench account's, so the grant was not
kept by a real consumer. **Retired 2026-12-14:** the `ReadBraveSearchKey`
statement is gone from `workbenchAccess`, which now holds no secret read at all,
so the search grant above is the only thing this set carries for search (step 18
of `docs/workbench-account.md`). All four principals
share the one `agentCoreWebSearch` statement in
`deploy/components/identity-center/policies.ts`, so they cannot drift apart,
and each set's own test pins the shape.

## Design: the workflows that should not hold credentials at all

Three cases, all of them the pattern PR #90 applied to this repo's
`deploy.yml`: a job holds credentials it does not use, or uses far fewer than
it holds. These are the cheapest wins in the plan and they come first, because
every one of them shrinks what steps 4 and 6 have to cover.

**`omni/verify-vercel-registrar-token.yml`.** A secret-reading job that also
triggers on `pull_request`, under a role holding `secretsmanager:*`. A job
that reads secrets has no business running on an event where the job
definition itself comes from the pull request, whatever care the committed
version takes. The `pull_request` trigger exists only to test edits to the
file; the scheduled and dispatch runs are what it is for. Removed ahead of
this plan rather than in step 3, since it needs none of the roles below.

**`omni/gp-ai.yml`, `build` job.** Configures credentials and runs an ECR
login on every pull request, but the push is gated to
`push && ref_name == 'main'`. On a pull request it builds the image to
validate the Dockerfile and discards it, so it needs
`ecr:GetAuthorizationToken` and nothing else. Same shape as PR #90.

**`omni/election-api.yml`.** Declares `id-token: write` and never assumes a
role. Stray permission, no effect, remove it.

## ECR Public login on pull request builds

Docker builds in ops and omni pull their base images from ECR Public and log
in first, because anonymous pulls are limited per IP and shared runners hit
429s, while logged-in pulls are limited per account. Pull request builds get
no deploy role, so each uses the PR-only role its repository already has:
ops `deploy.yml` assumes `github-actions-pulumi-preview`, and omni's
`gp-ai.yml` and `gp-api.yml` assume `github-actions-preview-deploy`. Both
grant `ecr-public:GetAuthorizationToken` and `sts:GetServiceBearerToken`
(`EcrPublicLogin` and `RegistryLogin`), which mint a login token and read or
push nothing. The plan role no longer does. Any pull request in those
repositories can already assume its role by editing the workflow, so the
build job holding it exposes nothing new.
Main builds log in with `github-actions-pulumi-deploy`.

## What step 8 found

**"Narrow to main" is one ref and one environment.** A job that declares a
GitHub environment presents `environment:<name>` as its subject instead of
the ref. gp-terraform-dataplatform's `tf-apply.yaml` runs in `production`,
so its subject is `repo:thegoodparty/gp-terraform-dataplatform:environment:production`,
and a ref-only pin would have refused every apply. That environment admits
`main` and `v*` tags and requires a reviewer. The plan job every apply waits
on declares no environment, so it presents the ref, and a run from anything
but `main` stops there. No omni job on this role declares an environment.

**Checked against CloudTrail, not only the workflows.** The role's
`AssumeRoleWithWebIdentity` events show five subjects, in every event from
2026-10-28 to 2026-11-02 and as far back before that as a 20,000-event
lookup reached: omni's `main` ref and `pull_request`, ops' `main` ref, and
dataplatform's `main` ref and `production` environment. After the 10-29 role
moves, omni's `pull_request` assumes are the gp-api infrastructure diff alone,
which step 5b moves to the preview deploy role.

## Ordering

The rule from `workbench-account.md` applies, with one addition. Cross-repo
steps have a second hazard: the grant is applied by this repo's `deploy.yml`,
and the consumer is a workflow in a repository this stack does not deploy. So
a step is only unblocked once the applying run here is green, not once its
pull request merges.

Per repository the order is always: create the role, apply it, point the
workflow at it, merge that, then narrow the subject. Narrowing first breaks
every open pull request in that repository, and unlike a broken deploy it
breaks them for everyone at once.

Step 2 sits outside this. Removing an archived repository's subject has no
consumer to sequence against.

## Open questions

- ~~How does the gp-api program stop needing `DB_PASSWORD` at program
  time?~~ Settled at step 4b (thegoodparty/omni#3507): neither option. The
  clusters take no `masterPassword` input, as the election cluster already
  did, so each keeps the password it has and tasks read `DB_PASSWORD` from
  the secret. The key names are a declared list in
  `deploy/gp-api-secret-keys.ts`, checked against the live secret on deploy.
- ~~Can teardown drop the preview database without running a task on the dev
  cluster's task definition?~~ Settled at step 6: yes. The preview's own task
  definition already carries everything the drop needs (`GP_API_DEV`'s
  `DB_PASSWORD`, the shared cluster's `DB_USER` and `DB_HOST`), so teardown
  runs `drop-preview-db.ts` on it, in the preview's own cluster, before the
  destroy. The role's `RunTask` is limited to `gp-pr-*` task definitions in
  `gp-pr-*` clusters and holds no `PassRole` on a dev role. The old reason for
  the dev cluster, a drop task outliving its work and blocking the cluster's
  delete, is covered by the script's 15s connect and 60s statement timeouts
  and by teardown stopping a task still running when the wait gives up. The
  scheduled orphan sweep in `gp-api-cleanup-preview.yml` still uses the dev
  task definition, but it runs from `main` under the deploy role, not from a
  pull request. (step 7)
- Does `gpvpn` still deploy anything, or is step 9 a removal rather than a
  narrowing? Last push was June.
