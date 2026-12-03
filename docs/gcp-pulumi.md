# Google Cloud resources under Pulumi in `ops`

> This is the plan for managing Google Cloud resources with Pulumi from this
> repository: a fifth Pulumi project, `deploy-gcp/`, with its own state
> namespace, its own CI identity in Google Cloud, and its own AWS role for the
> state backend. It records the decisions, the reasoning, what it costs and what
> it does not buy. It changes no infrastructure: no `package.json`, no Pulumi, no
> workflow.
>
> It mirrors [`foundry-backup-provider.md`](./foundry-backup-provider.md) §3.4,
> §3.5 and §7.1 deliberately, and it says where that mirror breaks rather than
> implying the two clouds have the same controls.

> Written 2026-12-03. Repository facts were read at `main` (`c20292a`). Google
> Cloud facts were read from the Google Cloud documentation on 2026-12-03 and
> the Pulumi provider's own schema and type definitions, at
> `@pulumi/gcp@10.6.0`, and are cited where they carry weight. Anything that
> needs the Google Cloud console, a billing account or an organization policy to
> settle is marked **console** rather than asserted, and §11 says what that
> costs.

## What this document decides

Three decisions of record, and the reasoning that makes them decisions rather
than defaults:

1. **A fifth Pulumi project, `deploy-gcp/`, one stack
   `organization/gcp/main`.** Not resources added to an existing stack, and not
   a shared stack with another `deploy-*` tree. §3.
2. **No service-account key in CI.** The deploy identity is reached through
   Workload Identity Federation from the GitHub OIDC token, and the provider is
   pointed at the impersonated service account rather than at a credentials
   file. A static key is the fallback only if federation is refused by an
   organization policy, and §5.4 records what that costs.
3. **The GitHub-side trust is pinned to the main ref and not to the workflow
   file.** Google's Workload Identity Federation cannot express the equivalent
   of AWS's `job_workflow_ref` pin, so this is a real narrowing of the control
   the rest of the repository holds itself to. §5.2 states the residual, §12.2
   puts the mitigation to the engineer, and nothing in the plan pretends the two
   are equivalent.

A fourth is a prerequisite rather than a decision about Google Cloud: **the
project and its deploy identity are created out of band, before the stack**
(§4), because the stack cannot create the identity that authorizes it.

## 1. What this is for, and what "enable GCP in Pulumi" is not

Nothing in this repository manages Google Cloud today. The two Google things
that exist are both *Workspace*, not Cloud: `deploy-infrastructure/group-sync/`
reads the Admin SDK Directory API with a service-account key that
`docs/google-group-sync-credentials.md` documents as a manual, read-only
delegation, and there is no Google Cloud project the repository knows the id of.

"Enable Pulumi to manage resources in GCP" therefore is not a provider flag on an
existing stack. It is four things at once:

- a **new Pulumi project and stack**, so the new cloud's resources have their
  own state, their own lock and their own failure domain;
- a **new cloud identity** that CI can assume, and the AWS-side role that lets
  the same job reach Pulumi's state in S3;
- a **new workflow** that presents that identity, with the workflow filename
  baked into the AWS role's trust as a credential value;
- **two dependency and configuration edits** (`package.json`, `tsconfig.json`)
  that are human-owned for reasons §7 gives.

The scope of the first apply is deliberately nothing at all (§9 step 2). What the
stack is eventually *for* is a separate decision, and §12.1 asks for it, because
a stack that exists to hold a placeholder is a credential with no subject.

## 2. Why a separate project, and not a component in an existing one

The reasoning is `foundry-backup-provider.md` §3.4's, and it transfers because it
is about state rather than about Azure:

- **Different state lock.** Every project in `goodparty-iac-state` is a
  separate stack with a separate lock (`deploy/components/ci-roles/policies.ts`,
  the layout comment above `pulumiBackendStatements`). Sharing a stack across
  two clouds means a Google Cloud apply can hold the lock a delegate image
  deploy is waiting on, and the failure reads as an S3 timeout.
- **Different credential lifetime.** The AWS provider's credentials in the
  existing stacks are IAM roles assumed with `sts:AssumeRole` from OIDC
  (`deploy-infrastructure/index.ts:56-80`, `deploy-workbench/index.ts`). A
  Google credential is a **short-lived access token** minted per process, and
  putting it in a stack that also manages ECS means two credential failures
  share one diagnostic.
- **Different blast radius, legibly.** `deploy-infrastructure` is the account
  that holds privileged automation (`docs/infrastructure-account.md`); a Google
  identity mistake should not be reachable from a job that can also rewrite
  Delegate's Lambda roles.

What a separate project does **not** buy, and this is worth stating because the
workbench and infrastructure work was largely about this: Google Cloud has no
equivalent of an AWS account boundary *inside* what this stack will manage. A
GCP **project** is the closest analogue and is an IAM and API-enablement
boundary; **folders** and the **organization** are above it. §3.2 is where that
matters, and it is why this plan asks "which project" rather than "which
account".

### 2.1 Why `deploy-gcp/` and not `deploy-google/`

The name is a credential, both in AWS (`job_workflow_ref` names the workflow
file) and in the workflow itself, and renaming it later is two trust edits and a
token exchange that fails in a way that reads like a trust bug. The same
argument as `foundry-backup-provider.md` §3.5, with one difference: Google's
trust has no workflow-file pin, so the *filename* appears in one place rather
than two. The name is `deploy-gcp/`, the workflow is `deploy-gcp.yml`, and the
GitHub environment, if one is used (§5.2), is `gcp-deploy`. If the answer to
§12.3 is a different name, every occurrence in this document changes together;
that is a textual edit now and a credential rotation after step 2 merges.

## 3. The Google Cloud side: project, folder, organization

### 3.1 The three levels, and which one this stack touches

Google Cloud's resource hierarchy is organization → folder → project. Only the
last is a resource the Pulumi Google provider manages naturally and cheaply;
folders and organization-level resources are project-parent operations with
their own IAM (`roles/resourcemanager.folderAdmin`,
`roles/resourcemanager.organizationAdmin`) and their own blast radius.

**Recommendation: the stack manages resources *in* one existing project, and
creates neither the project nor its folder.** The reasons are the same three
`foundry-backup-provider.md` §3.2 gives for a subscription, and they are worth
restating because they are the argument the reviewer will test:

- **The identity that authorizes the stack cannot be created by the stack.**
  The deploy service account's IAM bindings live on the project, and the project
  exists before the bindings do. A stack that creates its own project would still
  need an identity authorized on the *parent* to create it, which is a
  folder-scoped grant the pipeline should not hold.
- **A project is an API-enablement boundary, and enabling APIs is not free.**
  `google_project_service` with `disableOnDestroy: false` is the correct resource
  (the default `true` disables the API when the resource is removed, which takes
  the project's other consumers down with it if they share it). That is a
  decision about a shared resource, not a leaf in a greenfield apply.
- **Billing.** Linking a project to a billing account is a billing-role
  operation (`roles/billing.user`), the Google equivalent of the subscription
  creation argument in `foundry-backup-provider.md` §3.2, and it belongs to the
  human bootstrap identity for the same reason.

So the project is a **precondition of the stack**, recorded in the runbook with
its id and number, and the stack's provider names it explicitly (§6). Creating a
project later is a separate plan and a separate credential.

### 3.2 Which project, and is a dedicated one required?

**Recommendation: a dedicated project for what this stack manages.** Not for
quota — Google Cloud quota is per project *and* per API, which is close enough
to Azure's per-subscription quota that the same argument holds — but for three
more concrete reasons:

- **The deploy identity's bindings are project-scoped.** If the project holds
  anything else, then "the deploy identity can administer this project" is a
  sentence with other people's infrastructure in it, which is precisely the
  finding that made the workbench account a separate AWS account.
- **A service account's own authority is visible in one place.** Google's IAM
  lets the deploy identity *manage IAM on the project* if it holds
  `roles/resourcemanager.projectIamAdmin`; whether it does is §3.3's decision,
  and if it does not, a shared project means it can still read every binding.
- **Deletion is project-scoped.** `google_project` deletion is not in this
  stack, but Google allows a project owner to delete the project, which deletes
  everything in it. A dedicated project makes "what would this identity take
  with it" answerable by listing one project.

**The counter-argument, stated because it is the cheaper answer**: if the
engineer's organisation already has a Google Cloud project with an established
VPC, logging and billing setup, a *second* project means new networking and new
log sinks before anything useful lands. That is a real cost and it is the
engineer's call (§12.1). What it is not is a reason to put the stack against a
project that already holds production services: the deploy identity's bindings
would then cover them.

### 3.3 What the deploy identity may do

RECOMMENDATION TO CONFIRM WITH ENGINEER, §12.4. The narrowest set that can create
and manage the class of resource the stack is for, at project scope, plus nothing
at folder or organization scope. In Google Cloud terms:

| Grant | Scope | Why |
| --- | --- | --- |
| A predefined role for the resource family the stack manages, or a custom role | the dedicated project | The Google analogue of `Cognitive Services Contributor` rather than `Contributor` (`foundry-backup-provider.md` §3.3). The role is chosen when §12.1 names the resource class |
| `roles/iam.serviceAccountUser` (or nothing) | only if the stack creates service accounts for runtime use | `iam.serviceAccountUser` is a **privilege-escalation grant**: it lets the holder act as the service account. Do not grant it in step 3 |
| ~~`roles/owner`~~, ~~`roles/editor`~~, ~~`roles/resourcemanager.projectIamAdmin`~~ | — | Deliberately absent. `owner` includes binding changes on the project, which lets the identity grant itself anything; `editor` is the same minus IAM. Both are the "`Contributor` at subscription scope" mistake in Google's vocabulary |
| `roles/viewer` on the project | preview identity only (§9 step 4) | `pulumi preview` reads what exists; it must never hold a write role |

**What this table is not**: a complete role list. Google's role taxonomy is
per-service and the resource class is not chosen yet. §9 step 3's acceptance test
is what turns it into a list, by failing closed on the first missing permission
— the discipline `deploy-infrastructure/preview-role.ts:16-27` records ("each
widening was added after a real preview failed closed and named an action").

Two structural facts worth knowing before that list is written:

- **Custom roles have a launch-stage limit on permissions** and a project-level
  attachment, so a long permission list is a maintenance item.
- **Predefined roles are revised by Google**, so a role that is narrow today may
  grow. That is the residual `foundry-backup-provider.md` §3.3 names for Azure
  Policy — a control you own is auditable, a vendor role is not — and it argues
  for the custom role if the resource class is stable enough.

### 3.4 Organization policy: the wall that decides the credential story

Two constraints can take this plan's preferred credential path away, and both are
checked **before** step 3 rather than after:

- `constraints/iam.disableServiceAccountKeyCreation` (and the managed variant
  `constraints/iam.managed.disableServiceAccountKeyCreation`) — the wall
  `docs/google-group-sync-credentials.md` "The org policy wall" already
  documents, because the group sync hit it. If it is enforced, the static-key
  fallback (§5.4) is not available either, and federation is the only path.
- `constraints/iam.allowedPolicyMemberDomains` — if the organization restricts
  which identities may be granted IAM roles, the Workload Identity principal
  (`principalSet://…`) may be refused a binding on the service account. Domain
  restricted sharing is usually configured to block `allUsers`/`allAuthenticatedUsers`
  rather than workload identity principals, but it is **console** whether the
  policy in force admits a `principalSet` from a pool, and a failure reads as a
  missing role rather than a policy refusal.

Check both before step 3:

```bash
gcloud resource-manager org-policies describe \
  constraints/iam.disableServiceAccountKeyCreation --project=<project>
gcloud resource-manager org-policies describe \
  constraints/iam.allowedPolicyMemberDomains --project=<project>
```

**console**: whether either is enforced, and whether the second admits workload
identity principals, cannot be determined from this repository. §12.5 asks.

## 4. The trust boundary, and what it is made of

Ordered by how much each actually enforces, because the strongest-sounding ones
are not the ones that bind. The Azure table in `foundry-backup-provider.md` §3.3
is the model, and the honest differences are the point.

| Control | Enforceable | What it actually does |
| --- | --- | --- |
| **IAM bindings on the project**, no folder or org grant | Yes | The deploy identity cannot reach a sibling project, which is the boundary `foundry-backup-provider.md` §3.2 gets from a subscription |
| **A dedicated deploy service account**, impersonated only through federation | Yes | No key material exists, so there is nothing to leak or rotate. Revocation is deleting the `workloadIdentityUser` binding |
| **Organization policy: key creation disabled** | Yes, if enforced | Makes the static-key path impossible rather than merely discouraged — the one control stronger than its Azure analogue |
| **API enablement per project** | Yes | A resource whose API is not enabled fails the apply with a message about the service, not the resource. `disableOnDestroy: false` keeps an apply from disabling a shared API |
| **VPC Service Controls** | Yes, but not in this plan | Would restrict data egress from the project. It is a perimeter around APIs, not an IAM control, and it needs its own design. Deferred |
| **Labels** (`defaultLabels` on the provider) | No, but | Cost attribution and inventory, the Google analogue of tags. The provider supports it as a first-class input (`@pulumi/gcp@10.6.0` `provider.d.ts:327`), so `Project` and `Environment` labels are a one-line decision at step 3 rather than a later sweep |
| **Console-created resources in the project** | No | Convention only, same as Azure's portal-created row. The mitigation is the same: the deploy identity is the only writer |

Two differences from the Azure table that a reviewer should not have to find:

- **There is no SCP, and no Azure Policy either.** Google's organization policy
  is the nearest thing, it is inherited from organization → folder → project,
  and it is enforced by the API rather than by an assignment someone can edit.
  That makes it **stronger** than an Azure Policy assignment for the constraints
  it covers, and narrower in reach: there is no organization policy that says
  "this identity may not call `SetIamPolicy`".
- **`roles/iam.serviceAccountUser` is a privilege escalation, not a
  convenience.** It lets any holder obtain tokens for the service account it
  names. Nothing in this plan grants it, and a future step that does (a runtime
  service account for a workload) should say so explicitly in its own diff,
  because it is the Google equivalent of `iam:PassRole`.

## 5. The credential story

### 5.1 The shape: GitHub OIDC → Workload Identity Federation → deploy service account

The job holds no long-lived Google credential. Per run:

1. GitHub mints an OIDC token for the job (`permissions: id-token: write`).
2. The job exchanges it at Google's Security Token Service for a **federated
   access token**, scoped to the workload identity pool.
3. Google's IAM allows that federated principal
   (`principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/attribute.repository/thegoodparty/ops`,
   or a `subject/` form) to impersonate the deploy service account through
   `roles/iam.workloadIdentityUser`.
4. The impersonation returns a **short-lived access token**, and the Pulumi
   Google provider uses it.

The provider supports exactly this without a credentials file, in two forms, and
both are in the shipped type definitions at `@pulumi/gcp@10.6.0`:

- `externalCredentials: { audience, identityToken, serviceAccountEmail }`
  (`provider.d.ts:345`, `types/input.d.ts:7-11`) — the explicit form, where the
  program supplies the STS audience, the GitHub OIDC token, and the service
  account to impersonate, and the provider does the exchange itself.
- `impersonateServiceAccount` (`provider.d.ts:376`) — the ambient form, used
  with Application Default Credentials that are **already** federated. This is
  what `google-github-actions/auth` leaves in the environment; it is the
  simpler configuration and the one a local preview can share.

**Recommendation: `impersonateServiceAccount` in the provider, with the token
exchange done by `google-github-actions/auth` in the workflow.** Three reasons:
the workflow step is the documented path and its failure messages are its own;
the credential never becomes a provider input in the Pulumi state's diff
surface; and a local preview run by an engineer with
`gcloud auth application-default login` and
`gcloud config set auth/impersonate_service_account` exercises the same provider
code path (§9 step 4). The `externalCredentials` form is recorded here because it is
the fallback if the action's environment is not visible to `pulumi` for any
reason, and because it is the only form that shows precisely what is exchanged.

### 5.2 The GitHub-side trust, and the pin this cannot have

The repository's own standard is stated in `deploy/components/ci-roles/policies.ts`
(`opsWorkflowTrust`, `:474`, and its comment at `:451-463`):

> `sub` is `ref:refs/heads/main` … `job_workflow_ref` pins *which workflow
> file* the job came from. Without it the trust policy is per-ref only: `sub` is
> identical for every workflow running on main, so any workflow in the repo
> could assume the role.

Google's Workload Identity Federation has **no equivalent of
`job_workflow_ref`**. An attribute condition is a CEL expression over the
asserted attributes, and the documented GitHub patterns are
`assertion.repository_owner == '<org>'` and `assertion.ref == 'refs/heads/main'`
(Google Cloud, "Configure Workload Identity Federation with deployment
pipelines", read 2026-12-03). `job_workflow_ref` is not among them, and
`attribute.*` names are whatever the attribute mapping defines — so whether a
condition on it would work depends on whether Google accepts an arbitrary claim
in the mapping at all, which is **not asserted here** and is §12.2's question to
test.

There is a second, unrelated trap that decides how the trust must be written:
`google.subject` **must be 127 characters or fewer** (same page). Measured, not
estimated: the ref-form subject is **41**
(`repo:thegoodparty/ops:ref:refs/heads/main`), the environment-form subject is
**44** (`repo:thegoodparty/ops:environment:gcp-deploy`), and the two
subject-customization templates GitHub documents are **124** and **120** — so
none of them is near the limit. The number is stated because it decides which
of §12.2's options is even expressible: a customized subject is legal up to
127, and the reason to keep `job_workflow_ref` in a **custom attribute** rather
than in the subject is that an organization-level subject template applies to
every repository in the organization, not just this one.

**Recommendation: `sub` = `repo:thegoodparty/ops:ref:refs/heads/main`**, and
say plainly what that costs: any workflow file on `main` in this repository can
assume the deploy identity, which is exactly the gap `job_workflow_ref` closes
on the AWS side. This is the same trade `foundry-backup-provider.md` §7.1 makes
for Entra, and it makes it for the same reason (Entra has no
`job_workflow_ref`); what differs is that the Azure plan compensates with a
GitHub environment and an approval gate. **§12.2 is whether to do the same
here**, and the honest reading is: the environment subject is not a
workflow-file pin either, so it narrows the class of run that can assume the
identity to "a job that declares this environment", which is a visible, reviewed
line — weaker than AWS's pin, stronger than the bare main ref.

The compensating controls, whatever §12.2 decides, are:

- The deploy identity's IAM is project-scoped to a dedicated project (§3.2) and
  holds no `resourcemanager.projectIamAdmin` (§3.3), so a workflow that ran
  arbitrary code under it could not grant itself more.
- `.github/workflows/` is code-owned, so a new workflow file needs a human
  (`CLAUDE.md`, "Review and approval").
- The resource class is small (§9), so the worst case is bounded by what the
  stack manages rather than by what the identity could reach.

### 5.3 What is deliberately not in the trust

- **No `repo:thegoodparty/ops:pull_request` subject.** A `pull_request` run
  executes PR-authored code and the workflow file comes from the PR, which is
  why `github-actions-pulumi-preview` is read-only and `docs/pr-previews.md`
  exists. A Google identity with write rights must not be reachable from a PR
  ref. Preview, if wanted, is a second, read-only identity (§9 step 4).
- **No `*` and no `:*` wildcard** on the ref, for the same reason
  `deploy/ci-roles-trust.test.ts` pins exact subjects rather than inclusion.
- **No long-lived key**, per decision 2.

### 5.4 The fallback, if federation is refused

If §3.4's policies block the pool or the binding, the only remaining path is a
service-account **key** in a GitHub secret. Say what that costs, because the
repository already has a page on it (`docs/google-group-sync-credentials.md`,
"Rotation"): the key is long-lived, Google never expires it, rotation is a manual
90-day discipline with two keys overlapping, and the secret is readable by
anything that can read the repository's secrets. It is the exact control the
AWS side removed by adopting OIDC roles, and reversing it for one cloud is a
decision rather than a fallback. **§12.5 asks whether the answer is "stop" rather
than "key".**

## 6. The project's shape

`deploy-gcp/`, modelled on `deploy-workbench/` and `deploy-infrastructure/`,
with the parts that do not transfer called out.

### 6.1 `Pulumi.yaml`

```yaml
name: gcp
runtime: nodejs
description: Contents of the GoodParty Google Cloud project managed by Pulumi
```

Named for the cloud, so a second Google service is a component module under the
same tree and stack rather than a rename (§2.1). `name: gcp` also sets the state
path (`.pulumi/stacks/gcp/…`) which is what the backend role grants (§7.2).

### 6.2 `index.ts`: an explicit provider, and the two guards

`deploy-workbench/` and `deploy-infrastructure/` both point their provider at an
account their job's own credentials do not belong to, and both disable the
default provider so a resource that omits `{ provider }` fails the apply rather
than landing in the wrong place (`deploy-infrastructure/deploy.sh:44-58`).

For Google the wrong-place failure is different, and worse: a resource without an
explicit project lands in **whatever project the ambient credentials resolve
to**, which for a federated token is the pool's project or the impersonated
account's quota project. So the same pattern is mandatory:

```ts
const config = new pulumi.Config();
const project = config.require("gcpProject");

export const provider = new gcp.Provider("gcp", {
  project,
  region: config.get("gcpRegion") ?? "us-central1",
  // The deploy service account the federated token impersonates. Set in
  // `deploy.sh` from the workflow's environment, not in a local Pulumi.*.yaml.
  // Absent locally, where the operator's own ADC session is the identity, so it
  // is read rather than required.
  impersonateServiceAccount: config.get("gcpDeployServiceAccount"),
  defaultLabels: { environment: "gcp", project: "gcp", managed_by: "pulumi" },
});
```

and in `deploy-gcp/deploy.sh`, for the same reason and with the same failure
text:

```sh
pulumi config set --path 'pulumi:disable-default-providers[0]' gcp
```

Two guards, mirroring the AWS projects:

- **`pulumi:disable-default-providers`** on `gcp`, so an omitted provider is an
  error at preview.
- **A program-level project assertion, in place of `allowedAccountIds`.** The
  AWS projects get a second wrong-place guard from the provider
  (`allowedAccountIds`, `deploy-infrastructure/index.ts:88`) and it fails
  *before* a resource is touched. The Google provider at `@pulumi/gcp@10.6.0`
  has **no equivalent input**: `allowedProjects` does not exist in its schema
  (checked against the provider's `schema.json` and `provider.d.ts` on
  2026-12-03). So the guard is an assertion in the program that throws if the
  configured project id differs from a committed constant — the role
  `utils/accounts.ts` plays for the AWS account ids — and the test asserts on
  it. **This is a real gap against the AWS pattern**: the check runs in the
  program, so it protects against a mis-set config value, not against a
  provider that resolves somewhere else.

`region` and `zone` are provider-level defaults for resources that take them.
`defaultLabels` are the tag analogue (§4's table), and the keys and values must
match `[a-z0-9_-]` with a lowercase first character — a key with a dash is
rejected by the API with a message naming the label, not the resource, which is
the kind of error worth knowing before it happens.

### 6.3 `deploy.sh`

Copy `deploy-infrastructure/deploy.sh` and change four lines and one comment
block. Each change is load-bearing:

- **Stack**: `organization/gcp/main`, `--create` only when `CI=true` **and**
  not preview. The guard is not ceremony: `deploy-infrastructure/deploy.sh:40-52`
  records a local "just preview" that wrote a new stack into the shared bucket,
  and `deploy-workbench/deploy.sh` records the same near-miss.
- **Passphrase**: the same SSM parameter
  (`pulumi-state-config-passphrase`), read in the same way, exported as
  `PULUMI_CONFIG_PASSPHRASE`. It is shared by every stack in the bucket; §7.2
  records what that means.
- **`providerRoleName`**: **not** applicable, because there is no in-account AWS
  role to assume — the job's AWS credentials only touch S3 and SSM. This is a
  simplification over the other three trees and the one line to *not* copy.
- **The two GCP config keys** (`gcpProject`, `gcpDeployServiceAccount`), set
  from the workflow's environment rather than left in a local
  `Pulumi.*.yaml`, for the reason `deploy-infrastructure/deploy.sh:77-89` gives:
  `Pulumi.*.yaml` is local and gitignored, so a value that must survive into the
  apply is declared in the script, where it is also in the reviewed diff.
- **Preview mode**: `PULUMI_MODE=preview` → `stack select` without `--create`,
  two-pass `preview --json` + `preview --diff`, never `up`, exactly
  `docs/pr-previews.md` step 5.

### 6.4 CODEOWNERS: one line is deliberately *not* added

`*` owns every path (`.github/CODEOWNERS`), so `deploy-gcp/` lands under a human
on `@thegoodparty/gp-contrib` with no new line, and
`delegate/review/codeowners.test.ts` already pins that shape with a hypothetical
path — `deploy-foo/index.ts` in its owned list (`:90-103`). Do not add it to the
opt-out list: a tree holding a new cloud's credential should not merge on a bot
approval, and the four de-opted trees were de-opted on evidence this one has
none of (`docs/plan-gated-merges.md`, step 6, records that the bar was not met
for those four either).

The **AWS-role PR is a different matter**: `deploy/components/ci-roles.ts` and
`deploy/components/ci-roles/policies.ts` are in the carve-out, so step 1 needs a
human regardless. That is the correct state for a file that grants a credential,
and §8.2's two-PR split is also what keeps it from dragging step 2's diff into
the same review.

### 6.5 What does not mirror: no image, no cross-account hop

`deploy/` resolves a container image and `deploy-workbench/` runs preflight
checks that need AWS reads because its task definition has secrets. `deploy-gcp/`
has neither, and adding either "for symmetry" would be a gate that proves
nothing. Its `deploy.sh` should be the shortest in the repository, and step 3's
diff should look short.

## 7. The AWS side, and the two repository edits

### 7.1 A new scoped AWS role: `github-actions-gcp-deploy`

The GCP workflow needs **two** credentials, and the second is easy to forget:
Pulumi's state lives in `s3://goodparty-iac-state` and its passphrase in SSM, so
the job needs an AWS identity for state and the passphrase only.

**Recommendation: a scoped role, `github-actions-gcp-deploy`, registered
exactly like `github-actions-azure-deploy`** (`deploy/components/ci-roles.ts:206-220`,
`policies.ts:578-592`):

- Trust: `opsWorkflowTrust("deploy-gcp.yml")`, and nothing else. No environment
  subject in this plan's step 2; if §12.2 chooses the environment, it is the
  same `environmentSubjects` option `githubActionsAzureDeployTrust` already uses,
  and the widening is visible in the diff because it is an argument.
- Policy: `pulumiBackendStatements("gcp")` and nothing else. **Not**
  `github-actions-workbench-deploy` (wrong state paths, and it carries an assume
  into the workbench account) and **not** `github-actions-pulumi-deploy` (admin).
- No `sts:AssumeRole` statement: there is no second AWS account to reach.

This is a **second instance** of the exception `foundry-backup-provider.md` §7.1
already records against "one deploy role, one pull-request role"
(`docs/deploy-role-trust.md`, "One deploy role, one pull-request role"). The rule
says a new workflow assumes one of the two existing roles or widens one of them;
here the existing scoped roles are unusable for the same mechanical reason the
Azure one was — a workflow's `job_workflow_ref` pin names one file, and the state
paths are per project — and widening the admin deploy role for a second cloud is
worse than a third scoped role. **§12.6 puts it to the engineer rather than
assuming it**, because it is their rule.

### 7.2 What the backend grants, and the wart it inherits

`pulumiBackendStatements("gcp")` grants
`.pulumi/{stacks,locks,backups,history}/gcp/*` and the single `meta.yaml` plus
the passphrase parameter (`policies.ts:709-748`). The layout comment there is
exact and the trailing slashes matter.

**The wart, which this stack inherits rather than creates**: every project in the
bucket shares one passphrase, so the object ARN scoping is the only thing
keeping this role from decrypting another project's state (`policies.ts:701-708`,
"Known wart, not fixed here"). No Google credential is stored in Pulumi state —
the provider gets a token from the environment — but the **project id and
service-account email** are, and those are not secrets. Say it in the PR body
anyway; a reviewer who sees a new cloud in the state bucket will ask.

### 7.3 `package.json`: the dependency, and what it installs into

`@pulumi/gcp` (current: `10.6.0`, checked against the npm registry on
2026-12-03) is a `devDependency`, beside `@pulumi/aws` and `@pulumi/pulumi`.

The consequence `foundry-backup-provider.md` §7.1 states for
`@pulumi/azure-native` applies here and is sharper, because the repository has
already made this decision once for a different reason: **one `package.json`
builds every image**, and `delegate/worker/Dockerfile:7` runs `npm ci --omit=dev`.
A `devDependency` is therefore *not* installed in the worker image, which is
the mitigation — and the reason it must be a `devDependency` rather than a
dependency "because Pulumi needs it" is that Pulumi programs here are compiled
from a checkout, not from the worker image. `deploy-workbench/bifrost` is the
exception in this repository that proves the rule: it has its own
`package.json`, and `package-lock.json`, and its dependency story is separate.

There is a **precedent in this repository for avoiding a Google SDK
altogether**, and it should be read before anyone adds one to the delegate
worker: `deploy-infrastructure/group-sync/google.ts:18-27` does the Admin SDK
Directory call with `fetch` and `node:crypto` rather than the `googleapis`
client, and gives the one-`package.json`/worker-image reason explicitly. That
precedent does not apply to a Pulumi provider — a Pulumi program needs the
provider package — but it is the argument a reviewer will make, so the PR should
answer it rather than be surprised by it.

### 7.4 `tsconfig.json` and `package.json`'s test glob

Two edits that are easy to forget and fail silently:

- **`tsconfig.json` has an explicit `include` list, not a repo-wide glob.** A
  new `deploy-gcp/**/*.ts` that is not added there is not compiled by
  `npm run build` (`tsc && esbuild`, the only type-check the deploy workflow
  runs) and not type-checked by `npm test`'s `tsx`, which strips types without
  checking them. The miss is silent: the new files simply do not exist as far as
  the build is concerned. `package.json` is pinned as an owned path by
  `delegate/review/codeowners.test.ts:90-103`; `tsconfig.json` is owned by the
  `*` default like every other path.
- **`package.json`'s `test` script is a list of globs**, and a new project's
  tests are not run unless `'deploy-gcp/*.test.ts'` is added. Compare the
  existing list: it names `deploy/*.test.ts`, `deploy-workbench/*.test.ts`,
  `deploy-workbench/bifrost/*.test.ts` and `deploy-infrastructure/*.test.ts`,
  i.e. every project but `deploy-org/`, and it is explicit about each one. A test
  file that never runs is worse than no test, because it reads as coverage.

Both are human-owned paths, and `CLAUDE.md` says to keep human-owned changes in
their own PR — which is why step 2 carries them and step 1, whose diff is
entirely under the de-owned `/deploy/` tree apart from the carve-out files, does
not.

## 8. CI: the workflow, and the ordering it has to obey

### 8.1 `deploy-gcp.yml`

The shape is `deploy-infrastructure.yml`'s, with the GCP steps inserted:

- `on: push: branches: ["main"]: paths: ["deploy-gcp/**",
  ".github/workflows/deploy-gcp.yml", "utils/accounts.ts"]` — plus whatever
  shared Google config module step 3 adds, if any. The last entry is there for
  the same reason `deploy-infrastructure.yml:20-24` lists it.
- **No `pull_request` trigger, and there cannot be one.** Both trusts are `main`
  subjects; a `pull_request` run presents `refs/pull/N/merge` and the exchange
  fails with a Google STS error that reads like a pool misconfiguration. Every
  deploy workflow in the repository says this in its header
  (`deploy-workbench.yml:12-16`), and the reason survives the move to a
  different cloud because the subject format is GitHub's, not Google's.
- `permissions: { contents: read, id-token: write }`.
- Its own `concurrency` group with `cancel-in-progress: false`, for the reason
  `deploy-infrastructure.yml:38-42` gives (a cancelled apply orphans the state
  lock).
- `timeout-minutes` well under the six-hour default.
- Steps, in order: checkout → `setup-node` → **`npm ci`** → `google-github-actions/auth`
  (workload identity provider + service account, `token_format: access_token`
  or the default credential file) → `configure-aws-credentials` for
  `github-actions-gcp-deploy` → `pulumi/actions` → `./deploy.sh`.

**Install before either credential is assumed**, which is the ordering
`deploy-infrastructure.yml:64-70` records as load-bearing: `npm ci` runs
dependency install scripts, and everything after that point can reach
credentials.

**Pin `google-github-actions/auth` by commit SHA.** The repository already does
this in `pulumi-preview.yml` and gives the reason there: a job holding cloud
credentials must not run a third-party action by moving tag. The deploy
workflows in this repository use plain tags (`actions/checkout@v6`), which is a
separate inconsistency; this workflow should pin, because it is a new file and a
new credential.

### 8.2 The ordering, which is two PRs and not one

`deploy-gcp.yml` cannot assume a role that does not exist, and `deploy.yml`
applies the role. Nothing sequences two workflows that fire on the same merge,
so:

1. **PR 1, `deploy/` only**: the role, its policy, `opsWorkflowTrust`
   registration, and `deploy/gcp-ci-roles.test.ts`. Merged and applied by
   `deploy.yml` while nothing can assume it — the convention
   `githubActionsWorkbenchDeployTrust`'s comment records (`policies.ts:510-515`: "Pinned ahead of the
   workflow existing, deliberately … the correct state for a role nothing uses
   yet"). This PR touches `deploy/components/ci-roles.ts` and
   `ci-roles/policies.ts`, which are **human-owned carve-out paths**, so it needs
   a human on `@thegoodparty/gp-contrib` regardless of anything else.
2. **PR 2, `deploy-gcp/` + `package.json`/`tsconfig.json` + the workflow**,
   after the role has applied. Its first run is the acceptance test.

A single PR would race them, and the failure is an S3 `AccessDenied` at
`pulumi login` that reads like a code bug — the exact failure
`foundry-backup-provider.md` §7.1's "trap one" describes.

## 9. Implementation plan

One step per pull request. A PR names this plan and its step in its body, each on
its own line:

```
Plan: docs/gcp-pulumi.md
Step: 3
```

Status is derived from those PRs and is never written back into this document
(decision 11 of [`plan-gated-merges.md`](./plan-gated-merges.md)). Any PR
touching `docs/` cannot be bot-approved, which is correct for a plan.

**Phase 0 — the Google side, which is not a PR.**

0. Project, billing link, API enablement, deploy service account, workload
   identity pool and provider, the `workloadIdentityUser` binding, and the
   organization-policy checks in §3.4. Done by hand and recorded in a runbook in
   the style of `docs/google-group-sync-credentials.md` — a credential setup that
   lives in a console is a document, not a PR, and the group-sync page exists
   because every step's output is the next step's input. **Acceptance**: a token
   exchange from the workflow file's subject returns an access token that
   `gcloud auth print-access-token --impersonate-service-account` can produce
   locally (the same identity, a different path), and
   `gcloud projects get-iam-policy <project>` shows exactly the bindings in
   §3.3 and nothing else.

**Phase 1 — the identity, and an empty stack.**

1. **The scoped AWS role, and nothing that uses it.**
   `opsWorkflowTrust("deploy-gcp.yml")`, `pulumiBackendStatements("gcp")`,
   `githubActionsGcpDeploy` registration, `deploy/gcp-ci-roles.test.ts` pinning
   the trust's exact subjects and the policy's exact statements — the shape of
   `deploy/ci-roles-azure.test.ts`, which is the closest existing test.
   **Acceptance**: merged, `deploy.yml` applied,
   `aws iam get-role --role-name github-actions-gcp-deploy` shows the trust and
   the inline policy with exactly the `gcp` state paths. Note: the role is
   assumable only by `deploy-gcp.yml`, which does not exist yet, so nothing can
   use it.
   **Rollback**: delete the role. Nothing uses it.
   **Human-owned**: yes — `ci-roles.ts` and `ci-roles/policies.ts` are in the
   carve-out.

2. **`deploy-gcp/` with no resources, its workflow, and the two config edits.**
   `Pulumi.yaml`, `index.ts` with the provider and the program-level project
   assertion (§6.2), `deploy.sh` (§6.3), `deploy-gcp/provider.test.ts`,
   `deploy-gcp.yml`, `@pulumi/gcp` in `package.json`, `deploy-gcp/**/*.ts` in
   `tsconfig.json`, `'deploy-gcp/*.test.ts'` in the test script. The stack
   contains one export (the resolved project id) and no resources.
   **Acceptance**: the workflow runs on `main`, exchanges the GitHub token,
   logs in to the S3 backend, and `pulumi up` succeeds having created nothing. A
   second run is a no-op. Deliberately changing one character of the ref in the
   pool's attribute condition produces a **token exchange failure**, which proves
   the credential is real rather than tolerated. `npm test` green, including the
   new test.
   **Rollback**: delete the workflow and the pool/provider. No Google resource
   exists.
   **Human-owned**: yes — `package.json` and `tsconfig.json`.

**Phase 2 — the resource class, which waits on a decision.**

3. **The first real resource.** Blocked on §12.1: the plan cannot name a
   resource class it has not been told. Whatever it is, the step is: enable its
   API (`google_project_service`, `disableOnDestroy: false`), add the narrowest
   role to §3.3's table, create the resource, and add its test.
   **Acceptance**: `pulumi up` green; the resource readable with `gcloud`; a
   second apply is a no-op; `pulumi preview` under the read-only path (§9 step 4, if
   built) shows no change. **Negative test**: a resource with no `{ provider }`
   fails the preview with the disabled-default-provider message, and a resource
   naming a different project fails the program-level assertion. Those two
   assertions are the whole value of step 2's guards, so they are worth running
   once by hand and recording.

**Phase 3 — deferrable.**

4. **Previews.** `deploy-gcp/**` in `pulumi-preview.yml`'s path filter and matrix,
   a read-only Google identity, and **`"gcp"` added to
   `pulumiBackendReadStatements([...])`** at `ci-roles/policies.ts:1093`. That
   grant must be merged **and applied** before the matrix entry lands, or every
   preview dies at `pulumi login` with S3 `AccessDenied` — `foundry-backup-provider.md`
   §7.1 item 9 records the same trap for Azure. The read-only identity is
   `roles/viewer` on the project plus a preview service account; the
   `pull_request` subject is only acceptable for it because it holds no write
   role (`docs/pr-previews.md`, "The threat model that shapes the role").

## 10. What the engineer must supply

Tiered the way `foundry-backup-provider.md` §10 tiers its checklist.

### Tier 1 — the stack is not valid without these

| # | Item | Blocks |
| --- | --- | --- |
| 1 | **The project decision** (§3.2): dedicated project or an existing one, and its id and number | Steps 2–3 entirely; the provider input and every binding's scope |
| 2 | **The resource class** (§12.1): what the stack is for | Step 3; the role in §3.3; the whole shape of the diff |
| 3 | **The organization-policy answers** (§3.4): key creation and allowed policy member domains | Step 0's exit path — if federation is refused, this plan stops |
| 4 | **The deploy service account**, the workload identity pool and provider, the `workloadIdentityUser` binding | Step 2's first apply |
| 5 | **`@pulumi/gcp` is human-owned**, so somebody on `@thegoodparty/gp-contrib` reviews the `package.json`/`tsconfig.json` change | Step 2 |
| 6 | **The one-new-role ruling** (§12.6) | Step 1 |

### Tier 2 — needed before it is useful

| # | Item | Blocks |
| --- | --- | --- |
| 7 | Labels/tags convention confirmed (key names, no dashes) | Step 3 |
| 8 | Billing budget and alerting for the project | Nothing in the plan; the `foundry-backup-provider.md` §11 cost argument without a subscription boundary |
| 9 | The runbook for the console half (§9 step 0) written and reviewed | Step 2's first apply, so that the setup is reproducible |

### Tier 3 — genuinely deferrable

| # | Item | Blocks |
| --- | --- | --- |
| 10 | PR previews and a read-only Google identity (§9 step 4) | Nothing; but the backend read must apply before the matrix entry |
| 11 | VPC Service Controls | Nothing; a different project of work |
| 12 | A second Google service | Nothing; a component module under the same tree and stack |

## 11. Risks, and what is not verified

**Almost every Google-side fact here is read, not run.** The token exchange, the
pool's attribute condition, the impersonation binding, the exact predefined role
names and the two organization policies are all **console** until step 0 runs.
That is the same honesty `foundry-backup-provider.md` §11 asks for, and it is
sharper here because step 0 is not a PR and cannot be reviewed.

**The missing `job_workflow_ref` pin is the plan's central residual.** §5.2 says
what it means, and §12.2 puts the mitigation to the engineer. The plan does not
claim the GitHub environment is equivalent, because it is not.

**`@pulumi/gcp`'s lockfile delta is unmeasured here, and the two numbers that
exist say it is worth measuring.** The published package is 73.7 MB unpacked
across 8,811 files, against `@pulumi/azure-native@3.32.0`'s 98.6 MB at 16,744
files — so this is not a new class of cost for the repository, and the worker
image runs `npm ci --omit=dev` (`delegate/worker/Dockerfile:7`), so a
`devDependency` never reaches it. What nobody has measured is the lockfile diff
and the change to `npm ci` time. If it matters, the fallback is a
`deploy-gcp/package.json` — a different project shape and a bigger decision,
exactly as `foundry-backup-provider.md` §7.1 says for `@pulumi/azure-native`.

**A fifth Pulumi project means a fifth stack in `goodparty-iac-state`.** The
backend role for it is narrow, but the passphrase is shared. If the repository
ever moves to per-project passphrases, this stack is one of the five to migrate,
not the reason to.

**The plan does not decide what the stack is for.** A stack whose only resource
is a credential probe is a credential with no subject, and it will drift out of
use silently. §12.1 gates step 3 for that reason, and if the answer arrives after
step 2, step 2's stack can sit empty indefinitely without harm — which is the
point of an empty-stack step.

## 12. Open questions for review

Each is somebody else's decision. The plan does not proceed past the named step
without an answer.

1. **What resources, in which project, for what purpose?** The plan is a
   framework and the resource class is the content. It decides the role in §3.3,
   the API in step 3, and whether a dedicated project is worth its cost (§3.2).
   **Blocks step 3**, and step 2 only waits on it for the `defaultLabels`
   convention. If the answer is "nothing yet", the right move is to stop after
   step 2 and record that the credential is inert on purpose.
2. **Is the loss of the `job_workflow_ref` pin acceptable, and if not, is a
   GitHub environment the answer?** §5.2 recommends the main-ref subject with a
   named residual; the environment subject narrows the class of run at the cost
   of the branch-policy being the only thing holding it to `main`. The third
   option is that Google's attribute condition *can* carry an arbitrary claim
   such as `job_workflow_ref` — that is **untested**, would need a custom
   attribute mapping, and the 127-character `google.subject` limit is why it
   cannot live in the subject itself. **Blocks step 1**, because the AWS role's
   trust and the workflow's environment are both named by the answer.
3. **The names**: `deploy-gcp/`, `deploy-gcp.yml`, `github-actions-gcp-deploy`,
   `gcp-deploy`, `organization/gcp/main`, `name: gcp` in `Pulumi.yaml`. They are
   credential values, so renaming after step 2 is a rotation. §2.1 argues for
   `-gcp` over `-google`. **Blocks step 1.**
4. **The role in §3.3, and whether the deploy identity may hold
   `roles/iam.serviceAccountUser` for a runtime account the stack creates.**
   It is the Google analogue of `iam:PassRole`, and the answer decides whether a
   runtime service account is a resource in this stack or a console object like
   the project itself. **Blocks step 3.**
5. **If an organization policy blocks federation, is the answer a static key or
   nothing?** §5.4 recommends "nothing" and says why: the key is the control the
   AWS side removed deliberately. **Blocks step 0's exit**, and it is worth
   asking before step 0 is attempted rather than after.
6. **Is a third scoped AWS role acceptable?** §7.1 recommends one and gives the
   three alternatives it rejects. `docs/deploy-role-trust.md`'s rule says a new
   workflow assumes one of two roles; the Azure plan already recorded one
   exception and this is a second instance of it. **Blocks step 1.**
7. **Does anything need Google Cloud at all?** The question
   `foundry-backup-provider.md` §12.2 asks in its own form: a credential with no
   consumer is a maintenance item and a silent failure mode. If the honest answer
   is "we wanted to know what it would take", this document is the answer and the
   steps need not land. **Gates everything; answer it before step 1.**

## Grounding: the files this touches

For a reviewer checking the plan against the repository:

- `deploy-workbench/` and `deploy-infrastructure/` — the two project shapes this
  one is copied from, including the explicit provider, the disabled default
  provider and the `deploy.sh` skeleton.
- `deploy-infrastructure/index.ts:86` — `allowedAccountIds`, the provider-level
  wrong-place guard the Google provider does not have (§6.2).
- `deploy-infrastructure/index.ts:176` — how a component is wired and what an
  export is for; this stack's `index.ts` is the shorter half of it.
- `deploy/components/ci-roles/policies.ts` — `opsWorkflowTrust` (`:474`), the
  `job_workflow_ref` comment (`:451-463`), `pulumiBackendStatements` (`:709`),
  `pulumiBackendReadStatements` (`:763`), `githubActionsAzureDeployTrust`
  (`:578`) and `AZURE_DEPLOY_ROLE_NAME` (`:588`), which are the exact analogues
  step 1 writes.
- `deploy/ci-roles-azure.test.ts` — the test shape for a scoped role, including
  the "exactly these statements" assertion.
- `deploy/components/ci-roles.ts:206-220` — where a scoped role is registered,
  beside the Azure one.
- `.github/workflows/deploy-infrastructure.yml` — the workflow skeleton: the
  no-`pull_request` header (`:14-18`), the load-bearing install-before-credentials
  ordering (`:61-66`) and the concurrency group (`:33-37`).
- `.github/workflows/pulumi-preview.yml` — the path filter, the matrix builder
  and the step §9 step 4 extends.
- `docs/foundry-backup-provider.md` §3.2–§3.5, §7.1 — the subscription,
  naming and credentials arguments this document mirrors, and the three traps in
  that section that apply here verbatim (state paths are project-scoped, a
  borrowed role carries more than it says, the two subjects are incompatible).
- `docs/google-group-sync-credentials.md` — the repository's existing Google
  credential runbook, including the org-policy wall and why a static key is the
  thing to avoid.
- `docs/deploy-role-trust.md` — "One deploy role, one pull-request role", the
  rule §12.6 asks the engineer to extend.
- `deploy-infrastructure/group-sync/google.ts:18-27` — the no-`googleapis`
  argument, which is the precedent a reviewer will apply to `@pulumi/gcp`.
