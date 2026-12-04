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
> implying the two clouds have the same controls. Revised once after review:
> the first draft's central trust claim ("Google has no `job_workflow_ref`
> equivalent") was wrong, and §5.2 keeps the correction in the open rather than
> rewriting it away.

> Written 2026-12-03. Repository facts were read at `main` (`c20292`). Google
> Cloud facts were read from the Google Cloud documentation on 2026-12-03 and
> the Pulumi provider's own schema and type definitions, at
> `@pulumi/gcp@10.6.0`, and are cited where they carry weight. Anything that
> needs the Google Cloud console, a billing account or an organization policy to
> settle is marked **console** rather than asserted, and §11 says what that
> costs.

## What this document decides

Three decisions of record, and the reasoning that makes them decisions rather
than defaults:

1. **A fifth Pulumi project, `deploy-gcp/`, one stack per Google Cloud
   project (`organization/gcp/<name>`), starting with `main`.** Not resources
   added to an existing stack, and not a shared stack with another `deploy-*`
   tree. The first stack is one project; the shape is the one that grows, and
   §2.2 is the rule for adding the second.
2. **No service-account key in CI, and no provider-side impersonation.** The
   deploy identity is reached through Workload Identity Federation from the
   GitHub OIDC token; `google-github-actions/auth` performs the exchange and the
   provider consumes the resulting Application Default Credentials. The provider
   is deliberately **not** pointed at `impersonateServiceAccount` — in CI that
   would ask the deploy account to impersonate itself, which needs
   `roles/iam.serviceAccountTokenCreator` on itself and which §3.3 does not
   grant (§5.1, §6.2). A static key is the fallback only if federation is refused
   by an organization policy, and §5.4 records what that costs.
3. **The GitHub-side trust is pinned to the workflow file as well as the ref, if
   Google will evaluate that condition — and step 2's probe settles it.** The
   condition is worth attempting because `job_workflow_ref` is an ordinary claim
   in the GitHub token; the uncertainty is whether Google evaluates a custom
   `attribute.*` condition over it, and §5.2 makes that a thing to prove rather
   than assert. Phase 0a proves Google *accepts* the condition; **step 2 proves
   it binds**, by dispatching a probe twice against a matching and then a
   non-matching value. Step 3's merge-triggered run only confirms the real
   workflow satisfies what 0b wrote. If the clause is inert — §5.2's third case,
   the only one that triggers this — the fallback is the main ref plus a GitHub
   environment subject, which is genuinely weaker than the AWS side (any workflow
   on `main` can then assume a write-capable identity). §5.2 and §12.2 record
   both, and say which is which.

A fourth is a prerequisite rather than a decision about Google Cloud: **the
project and its deploy identity are created out of band, before the stack**
(§3.1 and §5), because the stack cannot create the identity that authorizes it.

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
  baked into both sides' trust as a credential value — the AWS role via
  `job_workflow_ref`, and Google via the attribute condition of §5.2 if phase 0
  proves it;
- **two dependency and configuration edits** (`package.json`, `tsconfig.json`)
  that are human-owned for reasons §7 gives.

The scope of the first apply is deliberately nothing at all (§9 step 3). What the
stack is eventually *for* is a separate decision, and §12.1a asks for it, because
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

The name is a credential — the AWS role's trust names the workflow file, and an
attribute condition (§5.2) would name it too — and renaming later is two trust
edits and a token exchange that fails in a way that reads like a trust bug. The
same argument as `foundry-backup-provider.md` §3.5. The name is `deploy-gcp/`,
the workflow is `deploy-gcp.yml`, and the GitHub environment is **`gcp-deploy`**
whether or not the §5.2 fallback is the one step 2 ends up selecting: the
environment is worth declaring either way, because it is where an approval gate can sit and
because adding one later is a subject change rather than a workflow change. If
the answer to §12.3 is a different name, every occurrence in this document
changes together; that is a textual edit now and a credential rotation once
step 3 merges.

### 2.2 Growth: a second Google Cloud project is a second stack

The first stack manages one Google Cloud project. The shape is chosen so that
the second costs almost nothing, because the expensive resource here is not the
Google Cloud project — it is the **credential and its grants**, and those are
deliberately cut along a different seam.

**The rule, stated once:** a new Google Cloud project is a new **stack** in the
`gcp` Pulumi project (`organization/gcp/<name>`). A new **Pulumi project**
(`deploy-gcp-<something>/`) is reserved for a genuine blast-radius boundary —
different operators, different review requirements, different lifetime — and is
the same two human-owned PRs as steps 1 and 3 all over again.

**Why the seam is there.** Every AWS-side grant this plan creates is scoped by
Pulumi *project name*, not by stack:
`pulumiBackendStatements("gcp")` grants the four state prefixes
(`.pulumi/stacks/gcp/*`, `.pulumi/locks/organization/gcp/*`, and the `backups` and
`history` equivalents — `ci-roles/policies.ts:726-729`), none of them naming a
stack, and the preview role's read statements are the same shape (`:1093`). So:

| Adding | Touches | New AWS role? | New workflow? | Backend grant? |
|---|---|---|---|---|
| **a stack** (`organization/gcp/sandbox`) | one entry in `deploy-gcp/projects.ts`; one `include` entry plus one repository variable in the workflow; one GCP project and service account by hand | No | **Yes — two lines** | No |
| **a Pulumi project** (`deploy-gcp-data/`) | step 1 and step 3, again | Yes | Yes | Yes |

Two "Yes" in the second row against one in the first is the whole reason for
the rule, and the two lines in the first row are the price of doing it
correctly rather than dropping a new service account into a loop.

**What a second stack looks like, concretely.** Three edits and one console
step — and the third edit is the one the first draft got wrong:

1. **`deploy-gcp/deploy.sh` takes one stack per invocation.** The stack comes
   from `GCP_STACK`, and the list of stacks lives in the workflow's matrix
   (item 3), so one script run is one stack and one credential:

   ```sh
   # The stack this run deploys. The workflow passes it from its matrix; a local
   # run defaults to `main`. One invocation is one stack, because one job
   # authenticates as one service account (item 3). In CI there is no default: a
   # job whose matrix entry lost its GCP_STACK would otherwise apply `main` while
   # authenticated as another project's account, which is the misdirected run the
   # matrix exists to prevent.
   if [ "$CI" = "true" ] && [ -z "$GCP_STACK" ]; then
     echo "Error: GCP_STACK is unset in CI" >&2
     exit 1
   fi
   GCP_STACK=${GCP_STACK:-main}

   # Validate the stack name BEFORE touching the backend. A mistyped matrix
   # entry must fail here, not after `stack select --create` has written a
   # new stack into the shared state bucket.
   GCP_PROJECT=$(gcp_project_id "$GCP_STACK") || exit 1

   if [ "$CI" = "true" ] && [ "$PREVIEW" != "true" ]; then
     pulumi stack select "organization/gcp/$GCP_STACK" --create
   else
     pulumi stack select "organization/gcp/$GCP_STACK"
   fi
   pulumi config set gcpProject "$GCP_PROJECT"
   ```

   **The two lines above the guard are load-bearing, and the first draft got
   both wrong.** `stack select --create` must not run before the name is
   validated, or a typo writes a stray stack into `goodparty-iac-state`; and
   `pulumi config set gcpProject "$(gcp_project_id ...)"` does **not** stop
   the script when the helper fails, because the `exit 1` inside `$(...)`
   exits only the subshell and `set -e` looks at `pulumi config set`, which
   succeeds with an empty value. Assigning first and testing it is what makes
   the failure loud.

   `gcp_project_id` reads the **TypeScript** map, not a duplicate of it. The map
   lives in `deploy-gcp/projects.ts`, because `index.ts` needs the same table for
   §6.2's program-level assertion — two copies would be two places to be wrong:

   ```ts
   // deploy-gcp/projects.ts — the one list of Google Cloud projects this
   // repository manages, keyed by Pulumi stack name.
   export const PROJECTS = {
     main: "goodparty-ops",
     sandbox: "goodparty-sandbox",
   } as const;

   export type GcpStack = keyof typeof PROJECTS;

   export const isGcpStack = (value: string): value is GcpStack =>
     Object.hasOwn(PROJECTS, value);
   ```

   and `deploy.sh` asks for it through the `tsx` the repository already has
   (`npm run script` is the same tool), so the shell holds no table at all:

   ```sh
   gcp_project_id() {
     ../node_modules/.bin/tsx -e \
       "import('./projects').then(m => { if (!m.isGcpStack('$1')) { console.error('unknown GCP stack: $1'); process.exit(1) } console.log(m.PROJECTS['$1']) })"
   }
   ```

   An unknown stack fails loudly before anything is selected, rather than
   deploying into whatever project happens to be in the config. The `--create`
   guard keeps its single-stack meaning: a local preview still never writes a
   stack into the shared bucket.

2. **The project id per stack.** `gcpProject` is **stack config**, so it is set
   per stack and the program needs no change at all — `config.require("gcpProject")`
   (§6.2) resolves to the right project because the stack it is running in says
   which one. `gcp_project_id` above and §6.2's assertion read the **same**
   `deploy-gcp/projects.ts` table, so a stack cannot be added to one without the
   other, and the assertion guards every stack rather than one. **Do not** replace this with
   one provider and a per-resource `project:` argument: that silently disables
   the assertion and the disabled-default-provider guard together, and it is the
   Google Cloud analogue of dropping `allowedAccountIds`.

3. **The workflow gains a stack dimension, and it has to from step 3.** This
   is where the "a stack is free" claim was wrong in the first draft, and the
   correction is worth stating plainly.

   `google-github-actions/auth` takes **one** service account and runs as a
   workflow step, so **one job authenticates as one identity**. A single auth
   step followed by a shell loop over stacks would run every stack as `main`'s
   deploy account — precisely the shared-account design the rule below forbids,
   and it would silently need `main`'s account to hold roles in every project.

   So a stack is a **matrix entry**, one job per stack, each with its own auth
   step:

   ```yaml
   jobs:
     deploy:
       strategy:
         fail-fast: false
         matrix:
           # One entry per Google Cloud project: one `include` entry, which
           # carries the stack name AND its service-account variable, so a
           # stack cannot be added without both. Plus one entry in
           # deploy-gcp/projects.ts. The project id is NOT duplicated here.
           include:
             - stack: main
               # A repository variable, not a secret: a service-account address
               # is not sensitive, and a secret would hide it from review.
               service_account: ${{ vars.GCP_DEPLOY_SA_MAIN }}
       environment: gcp-deploy
       steps:
         - uses: google-github-actions/auth@<sha>
           with:
             workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}
             service_account: ${{ matrix.service_account }}
             # Forces the STS exchange now, instead of lazily when something
             # reads a Google API. See below: without it step 3's green run
             # proves nothing about the condition.
             token_format: access_token
         - run: ./deploy.sh    # one stack per job
           working-directory: deploy-gcp
           env:
             GCP_STACK: ${{ matrix.stack }}
   ```

   `deploy.sh` therefore takes **one** stack per invocation
   (`GCP_STACK=${GCP_STACK:-main}`) rather than looping, and the loop moves into
   the matrix. That is a smaller script, and a workflow that grows by two lines
   per project (the `include` entry and its repository variable) plus one
   `projects.ts` entry. A loop inside one job is not expressible without one of:
   a shared account (banned below), re-running `auth` mid-script (the action is a
   step, not a CLI), or `externalCredentials` per stack (`provider.d.ts:345`,
   the fallback §5.1 records), which would make the program depend on a token
   exchange it currently does not perform.

   Keep one `concurrency` group per ref with `cancel-in-progress: false`: the
   lock is per stack, so two stacks would not conflict on state, but two applies
   against one account's IAM still should not interleave. `fail-fast: false` so
   one broken project does not hide the others' results.

4. **The console step, by hand.** The new Google Cloud project, its own
   **deploy service account**, its `workloadIdentityUser` binding, and §3.3's
   role on it. Phase 0's 0b is the template; the cheap version is to copy the
   runbook block and change the project id and the account name.

**One service account per Google Cloud project, and never one shared.** The seam
that makes a new stack cheap is not the seam that makes the credential cheap: a
single deploy account with roles in three projects re-creates the blast radius
§3.2 exists to prevent, and it makes the project boundary decorative. Each stack
gets its own account, and its `workloadIdentityUser` binding carries the same
**repository-scoped** `principalSet` and the same provider-level condition —
both are about the token, not about the target project, so they are written
once and copied verbatim.

**What that does and does not isolate, stated plainly because the first draft
overclaimed it.** Per-project accounts bound what a *compromised* identity can
reach: if `main`'s account for `goodparty-ops` leaks a token, the token is
`goodparty-ops`'s. They do **not** isolate the stacks from each other inside
this pipeline. Every stack's binding is the same principal, the same condition
and the same attribute mapping, none of which names a stack, so **any
`deploy-gcp.yml` job on `main` can impersonate any stack's account simply by
choosing a different `matrix.service_account`**. That is a workflow convention,
held by review, not by IAM.

That is acceptable while the same workflow and the same people own every stack —
it is the same property `deploy.yml` has in the management account, where one
role can touch everything the stack manages. If it ever needs to be an
enforced boundary rather than a convention, the mechanism is a per-stack claim:
give each stack its own GitHub environment (`gcp-deploy-<stack>`), map
`attribute.environment`, and bind each account to a `principalSet` that
includes it. That is a deliberate follow-up and it changes the workflow's
`environment:` line per matrix entry, which is why it is recorded here rather
than done now.

**What does not scale, and what to do instead.**

- **Shared VPC.** A service project's resources use the host project's network,
  so the stack needs the host's network id. The repository's position is
  constants for immutable ids rather than `StackReference`
  (`utils/accounts.ts:10-17`, repeated in `deploy-org/index.ts:86-90`), and a
  network id is immutable enough that a constant is defensible. If it genuinely
  flows between applies, `StackReference` is the tool and the plan should say
  why the earlier decision does not cover it — not quietly hardcode a value that
  will change.
- **Billing and quota attribution.** If resources land in one project while
  billing or quota is meant to follow another, the provider has the two inputs
  for it: `billingProject` and `userProjectOverride` (both in the provider
  schema at `@pulumi/gcp@10.6.0`). Neither is in this plan because the first
  project is self-contained; a requester-pays bucket is what usually makes them
  necessary.
- **Apply time.** N stacks is N matrix jobs, which is already parallel, so this
  scales better than a loop would. What does not scale is *running every stack
  on every push*: that is N image-free applies for a one-line change to a
  single project. The escape hatch is a per-stack path filter, mapping changed
  paths to a matrix subset the way the preview workflow's matrix builder does —
  a change to the workflow's `paths` and its matrix builder, not to the
  credential story, which is why it can wait until N is real.

**A preview per stack is free up to the role's read grant.** `pulumi-preview.yml`
needs one matrix entry per stack — the matrix gains a `stack` dimension, and the
preview `deploy.sh` selects `organization/gcp/$GCP_STACK` the same way the deploy
one does — and `"gcp"` must be in `pulumiBackendReadStatements` before any of them
runs (§9 step 5). Again: stack, not Pulumi project.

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

**Recommendation: a dedicated project for what this stack manages, and one
per stack if there is more than one (§2.2).** Not for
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
| A predefined role for the resource family the stack manages, or a custom role | the dedicated project | The Google analogue of `Cognitive Services Contributor` rather than `Contributor` (`foundry-backup-provider.md` §3.3). The role is chosen when §12.1a names the resource class |
| `roles/iam.serviceAccountUser` (or nothing) | only if the stack creates service accounts for runtime use | `iam.serviceAccountUser` is a **privilege-escalation grant**: it lets the holder act as the service account. Do not grant it in step 4 |
| ~~`roles/owner`~~, ~~`roles/editor`~~, ~~`roles/resourcemanager.projectIamAdmin`~~ | — | Deliberately absent. `owner` includes binding changes on the project, which lets the identity grant itself anything; `editor` is the same minus IAM. Both are the "`Contributor` at subscription scope" mistake in Google's vocabulary |
| `roles/viewer` on the project | preview identity only (§9 step 5) | `pulumi preview` reads what exists; it must never hold a write role |

**What this table is not**: a complete role list. Google's role taxonomy is
per-service and the resource class is not chosen yet. §9 step 4's acceptance test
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
checked in **phase 0a**, before any credential exists:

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

Check all three in 0a:

```bash
# --effective is load-bearing. Without it this reads only a policy set directly
# on the project, and a constraint enforced by the organization or a folder reads
# as "not set" -- the false negative that would flip a credential decision.
gcloud resource-manager org-policies describe \
  constraints/iam.disableServiceAccountKeyCreation --project=<project> --effective
gcloud resource-manager org-policies describe \
  constraints/iam.allowedPolicyMemberDomains --project=<project> --effective
# The managed variant is a different constraint with its own command, and an org
# can enforce either. docs/google-group-sync-credentials.md uses this form.
gcloud org-policies describe \
  constraints/iam.managed.disableServiceAccountKeyCreation --project=<project> --effective
```

**console**: whether any of the three is enforced, and whether the second admits
workload identity principals, cannot be determined from this repository. §12.5
asks.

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
| **Labels** (`defaultLabels` on the provider) | No, but | Cost attribution and inventory, the Google analogue of tags. The provider supports it as a first-class input (`@pulumi/gcp@10.6.0` `provider.d.ts:327`), so lowercase `project` and `environment` keys (§6.2: capitals are rejected) are a one-line decision at step 4 rather than a later sweep |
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
3. Google's IAM allows that federated principal to impersonate the deploy
   service account through `roles/iam.workloadIdentityUser`. The principal is
   **repository-scoped, always**:

   ```
   principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/attribute.repository/thegoodparty/ops
   ```

   Not `attribute.repository_owner/thegoodparty`. The owner form admits **every
   repository in the organization**, and it is the form Google's own GitHub
   example leads with because the example has one repository in view. The
   difference matters most where this plan deliberately drops the
   `job_workflow_ref` clause — the ref-plus-environment fallback, and the
   moment inside 2 where the clause names an unrelated file — because there
   the repository-scoped principal is the only thing left keeping a sibling
   repository's workflow out of the deploy account.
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

**Recommendation: the provider sets neither field.** `google-github-actions/auth`
performs the exchange in the workflow and leaves the deploy service account's own
token in Application Default Credentials; the provider reads ADC and nothing
else. Four reasons:

- **`impersonateServiceAccount` would be self-impersonation in CI.** The
  account whose token is already in ADC is the one the field names, and Google
  requires `roles/iam.serviceAccountTokenCreator` on the target account for that
  call. §3.3 does not grant it, so the provider would fail on the first real API
  call — step 4, not step 3 — with a 403 from `generateAccessToken`. §6.2
  records this where the provider is declared.
- `externalCredentials` is the more explicit form and it does work, but the
  program would have to read the OIDC token and the STS audience from the
  environment itself and hand them to the provider, which duplicates what the
  action already did and puts a token into a Pulumi input.
- The credential never becomes a provider input, so it cannot appear in the
  state's diff surface or in a preview.
- A **local** preview reaches the same identity a different way:
  `gcloud auth application-default login --impersonate-service-account=<sa>`,
  which needs the operator to hold `serviceAccountTokenCreator` on the deploy
  account. Same provider configuration, different credential path — and the
  operator's grant is recorded in phase 0 rather than assumed (§6.3, §9 phase
  0b). `gcloud config set auth/impersonate_service_account` is **not** an
  alternative: it changes gcloud's own calls, not the ADC file Pulumi reads.

`externalCredentials` is recorded above because it is the fallback if the
action's environment is not visible to `pulumi` for any reason, and because it is
the only form that shows precisely what is exchanged.

### 5.2 The GitHub-side trust: the pin this *can* have, with one untested link

The repository's own standard is stated in `deploy/components/ci-roles/policies.ts`
(`opsWorkflowTrust`, `:474`, and its comment at `:451-458`):

> `sub` is `ref:refs/heads/main` … `job_workflow_ref` pins *which workflow
> file* the job came from. Without it the trust policy is per-ref only: `sub` is
> identical for every workflow running on main, so any workflow in the repo
> could assume the role. … Raised in review on the PR that added deploy-org.yml.

The plan's first draft said Workload Identity Federation "has no equivalent",
and that is wrong in a way worth recording rather than quietly deleting. What
Google documents is:

- an **attribute condition** is "a CEL expression that can check assertion
  attributes and target attributes" (Google Cloud, "Workload Identity
  Federation", read 2026-12-03);
- the documented GitHub pattern is
  `assertion.repository_owner=='ORGANIZATION' && assertion.ref=='refs/heads/main'`
  (Google Cloud, "Configure Workload Identity Federation with deployment
  pipelines", read 2026-12-03);
- but the same page's GitLab example conditions on `assertion.environment`, and
  its HCP Terraform example on `assertion.terraform_workspace_id`, so the
  condition is not limited to the claims Google's GitHub snippet happens to name;
- the constraint is mapping, not vocabulary: "You must have an attribute mapping
  for all attribute condition fields."

So the honest state is: the claim exists, and whether Google will evaluate a
custom attribute condition over it is **the one thing this document does not
settle**. Two facts in its favour, both checked rather than recalled:

- `job_workflow_ref` is in the issuer's own metadata — it appears in
  `claims_supported` at
  `https://token.actions.githubusercontent.com/.well-known/openid-configuration`
  (fetched 2026-12-03), alongside `workflow_ref`, `workflow_sha`,
  `job_workflow_sha`, `environment`, `ref` and `repository_owner`.
- GitHub documents `job_workflow_ref` as the reusable-workflow path and
  `workflow_ref` as "the ref path to the workflow" for any run. For a plain
  workflow file like `deploy-gcp.yml` the two carry the same
  `<repo>/<path>@<ref>` string; AWS's own pin uses `job_workflow_ref` for a
  non-reusable `deploy.yml` and works, which is the empirical proof that the
  claim is present outside reusable workflows.

The plan therefore makes the condition the target rather than the fallback,
because the alternative is knowingly weaker than the AWS side:

> **Recommendation:** set the provider's attribute **mapping** to
>
> ```
> google.subject=assertion.sub,
> attribute.repository=assertion.repository,
> attribute.ref=assertion.ref,
> attribute.job_workflow_ref=assertion.job_workflow_ref
> ```
>
> and its attribute **condition** to
>
> ```
> assertion.repository=='thegoodparty/ops'
>   && assertion.ref=='refs/heads/main'
>   && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main'
> ```
>
> If **step 2's probe** shows the clause is inert, the fallback below is the
> answer. If it shows the clause binds, "Google has no `job_workflow_ref`
> equivalent" is false and should not be repeated in a later plan.

**"Google refuses it" has three distinct meanings, and only the last is the
fallback trigger** — the other two are 0a stopping to be fixed, not 0a
stopping to be designed around:

1. **`create-oidc` rejects the command** — an unmapped claim, a malformed CEL
   string, or an unsupported `attribute.*` name. That is 0a failing to be
   *written*, and the fix is the mapping or the expression. If the refusal names
   the mapping or the claim and cannot be resolved, the fallback condition needs
   `attribute.environment` to exist as a custom attribute, which is itself
   unproven; if custom attributes are refused outright, the plan stops and
   §12.2 becomes moot.
2. **The provider is created but step 2's control run fails** — the probe's own
   file does not pass. That is a mapping, audience, binding or propagation
   problem (§9 step 2's two guards), not a verdict on the clause.
3. **The control succeeds and the negative run succeeds too** — the clause is
   evaluated but does not bind. **This is the only case that selects the
   fallback.**

**Every claim the condition names is also mapped, and that is belt and
braces rather than a guess.** Google's page on attribute conditions says
"You must have an attribute mapping for all attribute condition fields", and
its own GitHub example conditions on `assertion.repository_owner` and
`assertion.ref` while recommending only `google.subject=assertion.sub` — so
whether that requirement covers raw `assertion.*` references or only the
`attribute.*` targets is genuinely ambiguous in the documentation. Mapping
each claim the condition uses costs one line and cannot fail, while guessing
that the narrower reading is right costs an `INVALID_ARGUMENT` at 0a and every
step after it. Mappings are additive: an extra one is a derived attribute
nobody reads, not a widening.

**`google.subject=assertion.sub` is not optional.** Google requires
`google.subject` whenever an attribute mapping is supplied at all — it is the
identity's unique id, and the mapping is rejected without it, which is an
`INVALID_ARGUMENT` at 0a and blocks everything after it. It is also the
attribute a `principal://` (subject-form) binding would name, which this plan
does not use but a future reader may wonder about.

**`assertion.repository` is not optional in any form**, and it is the clause that
survives everything else. Google's documented example uses
`repository_owner`, which admits every repository in `thegoodparty`; the
`job_workflow_ref` clause happens to imply the repository through its path
prefix, so the first draft did not need the explicit clause and got away with it
in exactly one of the forms. Both survive here: the repository clause is in the
recommendation, in 2's grow-back-to-normal run, and in the fallback. With
`attribute.repository` mapped and the principal set
`attribute.repository/thegoodparty/ops` (§5.1), the pool cannot be reached from
a sibling repository at all — two independent controls.

**What the probe can and cannot distinguish, stated because it is the plan's
last real residual.** The two runs compare "a matching value succeeds" against
"a non-matching value fails". That distinguishes *this clause binds* from *this
clause does not bind*. It does **not** distinguish either of those from
**attribute conditions are not enforced at all**, in which case run 1 succeeds
and run 2 also succeeds, and the plan reads that as "the clause is inert" and
writes the environment form — which would be equally unenforced. Two
consequences follow, and both are recorded rather than solved:

- If conditions are not enforced, the **fallback is not weaker than the
  preferred form; it is equally absent**, and what actually limits the identity
  is the repository-scoped `principalSet` on the binding plus the project-scoped
  IAM. That is still a real boundary (a sibling repository cannot reach the
  account) and a much weaker one than the plan intends (any branch of this
  repository could, since no `ref` clause would be enforced either).
- The probe cannot be extended to tell the difference without a third run from
  a ref that should be refused — `refs/heads/<some-other-branch>` — and a
  `pull_request` run is the cheap version of that. Step 2 does include it as an
  **optional third run**, and records its result even though nothing in the plan
  branches on it: a run that *succeeds* here is the one observation that would
  invalidate the whole trust story, so it is worth two minutes to look for.

**What the probe does and does not prove about the repository clause**, because
an earlier draft got this wrong in the other direction: 2 proves the
`job_workflow_ref` clause binds, on a token whose repository and ref are the
expected ones throughout. It does **not** exercise the repository clause in
isolation — no run presents a token from a different repository, and arranging
one would mean a second workflow in another repository, which is a wider change
than this plan should make to prove a clause Google's own documentation
demonstrates for every provider. The repository clause's evidence is therefore
**the condition string itself**, read back with `describe` in 0a and 0b, plus
the fact that it is the same mechanism as the clause 2 does prove. State that
plainly rather than claiming a test that does not run.

**What phase 0 can and cannot test, and where the pin is actually proved.**
Phase 0a can test that Google *accepts* the mapping and the condition — the
provider can be created with a condition naming a workflow file that does not
exist yet, which is inert until something presents the claim. It cannot test
that a real token satisfies it, and **step 3's first run is not the test
either**: a first-run success there is consistent with the clause being
evaluated correctly *and* with it being ignored entirely.

The proof is **step 2's probe, run twice**, with the clause pointed
at files the probe can actually be:

1. the clause names `gcp-trust-probe.yml@refs/heads/main`, which **is** this
   workflow, and the exchange must **succeed** — a positive control, so a later
   failure cannot be a typo, a wrong audience or a missing binding;
2. the clause names any *other* file, and the exchange must **fail** with a
   condition rejection in the log.

Success-then-failure with one variable changed is what shows the clause binds.
Step 3's merge-triggered run then only has to confirm that the real
`deploy-gcp.yml` satisfies the condition 0b wrote. If it does not, the cause is in
that step (a wrong variable, a custom audience, a missing binding, or a wrong
expected string), and §9 step 3's triage separates those cases — **none of which
re-selects the fallback**, because 0b already wrote whatever step 2 chose.

**One consequence that changes step 1, and it is the second thing the first draft
got wrong.** Because the AWS role's trust and the Google-side condition are
independent artifacts, the AWS role can register **both** subjects — the main ref
and `repo:thegoodparty/ops:environment:gcp-deploy` — in step 1, whichever form
Google ends up accepting. It must: §8.1's workflow declares the environment
unconditionally, and an environment job presents the environment subject
*instead of* the ref. So step 1 is not gated on this question at all, and no step
ever needs to widen the AWS trust afterwards.

**If Google refuses that condition**, the fallback is the same **AND** form
with the workflow-file clause replaced by an environment clause:

```
assertion.repository=='thegoodparty/ops'
  && assertion.ref=='refs/heads/main'
  && assertion.environment=='gcp-deploy'
```

**The `attribute.environment` mapping goes in with the fallback condition**,
because the condition names `assertion.environment` and the rule above applies
to every claim a condition references.

**Every `update-oidc` in this plan passes both `--attribute-mapping` and
`--attribute-condition`, whole.** The reason is a property of the flag that is
not worth depending on either way: `update-oidc` is a field-replacement update
for a set of fields, and the documentation does not spell out whether an
omitted `--attribute-condition` clears the existing one or preserves it. A
command that always passes both is correct under both readings, and a command
that passes one is a coin flip. That is why 0a's create, step 2's two probe
edits and 0b's fallback update all carry the full mapping — and it is also why
none of them is written as "just the condition".

**Not** an OR of two subject strings, and the difference is not pedantry.
`opsWorkflowTrust` ORs two `sub` values because AWS `StringEquals` compares
the subject string, and a job in an environment presents one form *instead of*
the other. A CEL attribute condition is not string matching: an environment
job's token still carries its real `ref` claim, so `ref=='refs/heads/main'`
keeps applying and the conjunction is both expressible and narrower. The first
draft copied AWS's shape into a system that does not need it and thereby
overstated the fallback's cost.
Say plainly what it costs. With the AND form above, the fallback is **closer to
the pin than the first draft claimed**, and the residual is narrower:

- **The workflow-file pin is gone.** Any workflow file in `thegoodparty/ops`
  that runs on `main` and declares `environment: gcp-deploy` can assume the
  identity. That is the gap `job_workflow_ref` closes on the AWS side, and it
  is real, but it is bounded to this repository by the `assertion.repository`
  clause and to `main` by the `assertion.ref` clause.
- **`assertion.ref` keeps other branches out on its own**, because an
  environment job's token still carries its real ref claim (§5.2). A
  deployment branch policy on the `gcp-deploy` environment is therefore
  **defence in depth, not the control**: GitHub creates an environment with no
  protection rules the first time a workflow references it
  (`policies.ts:434-437` makes the same point for the Azure environment), and a
  branch that never merges is not covered by CODEOWNERS on
  `.github/workflows/`, so it is still worth setting. §9 phase 0b sets and
  verifies it (`gh api repos/thegoodparty/ops/environments/gcp-deploy`); §12.2
  no longer makes it a precondition for *accepting* the fallback, because the
  condition does that job.

The AWS side separates the two concerns because it has to: `opsWorkflowTrust`
pins `job_workflow_ref` to `@refs/heads/main` (`:491-497`) *and* pins the
subject because `sub` is all AWS can compare. Google has one mechanism for
both, and the AND condition is it.

Two mechanics worth writing down before phase 0, because each is a silent
failure rather than an error:

- **The environment claim is only issued to a job that declares one.**
  GitHub's description is "the name of the environment used by the job. If the
  environment claim is included (also via `include_claim_keys`), an environment
  is required and must be provided" (GitHub's OIDC reference, read 2026-12-03),
  and `environment` is in the issuer's `claims_supported`. So the fallback has
  a prerequisite the preferred form does not: the workflow must declare
  `environment: gcp-deploy`, which is also the line that makes the GitHub-side
  approval gate possible.
- **127 characters is the `google.subject` limit, not an attribute limit.**
  Measured: the ref-form subject is **41**
  (`repo:thegoodparty/ops:ref:refs/heads/main`), the environment-form subject is
  **44** (`repo:thegoodparty/ops:environment:gcp-deploy`), and the two
  subject-customization templates GitHub documents are **124** and **120**, and
  the `job_workflow_ref` value this plan pins is **65**
  (`thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main`). So
  length is *not* the reason it belongs in an `attribute.*`: 41 and 65 composed
  fit under 127. The reason is that customizing the subject is a
  **repository- or organization-wide** OIDC setting which changes the `sub`
  format for every workflow in scope, not a per-workflow choice. An attribute
  condition avoids touching that setting at all.

The compensating controls, whichever form 2 proves, are:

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
  ref.

  **Preview, if it is ever built, needs its own workload identity pool**, not a
  second provider in the deploy pool. The reason is a property of how the two
  controls interact, and it is worth stating because the cheap version is
  unsafe in a way that looks fine:

  - every Google trust control on this pool lives in **two** places — the
    provider's condition, and the `principalSet` on each service account's
    `workloadIdentityUser` binding;
  - the deploy binding is a pool-wide `principalSet` on
    `attribute.repository/thegoodparty/ops` with **no condition of its own**, so
    it admits *any* identity the pool issues;
  - therefore a second provider in the same pool, admitting
    `refs/pull/*/merge`, would let PR-authored code reach the write-capable
    deploy account — because the deploy binding never looks at `ref` or
    `job_workflow_ref`, only at the pool identity.

  A separate pool makes the deploy binding unreachable from a PR by
  construction, rather than by a condition someone could edit. Whatever
  preview's shape, **the deploy provider's condition and the deploy binding are
  never edited to admit a PR ref** — that is the rule this bullet exists to
  record, and §9 step 5 says the same. It is also why preview is deferrable:
  getting it wrong is a write-capable identity reachable from unreviewed code,
  which is the one failure this plan must not have.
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
same tree rather than a rename (§2.1). `name: gcp` also sets the state path
(`.pulumi/stacks/gcp/…`) which is what the backend role grants (§7.2) — and
**that path is a directory, so every stack in this project is already covered by
the same grant**. That is the reason §2.2 uses stacks rather than new Pulumi
projects to add Google Cloud projects.

A stack per Google Cloud project, and never the reverse. `name: gcp` is the
*Pulumi* project; `main`, `sandbox`, `data` are Google Cloud projects. They are
different nouns and naming a Pulumi project after a Google Cloud one is how the
two become confused in a diff.

### 6.2 `index.ts`: an explicit provider, and the two guards

`deploy-workbench/` and `deploy-infrastructure/` both point their provider at an
account their job's own credentials do not belong to, and both disable the
default provider so a resource that omits `{ provider }` fails the apply rather
than landing in the wrong place (`deploy-infrastructure/deploy.sh:40-58`).

For Google the wrong-place failure is different, and worse: a resource without an
explicit project lands in **whatever project the ambient credentials resolve
to**, which for a federated token is the pool's project or the impersonated
account's quota project. So the same pattern is mandatory:

```ts
import * as pulumi from "@pulumi/pulumi";
import * as gcp from "@pulumi/gcp";
import { PROJECTS, isGcpStack } from "./projects";

const config = new pulumi.Config();
const stack = pulumi.getStack();
if (!isGcpStack(stack)) throw new Error(`unknown GCP stack: ${stack}`);
const project = config.require("gcpProject");
if (project !== PROJECTS[stack]) {
  throw new Error(
    `stack ${stack} is configured for ${project}, but projects.ts says ${PROJECTS[stack]}`,
  );
}

export const provider = new gcp.Provider("gcp", {
  project,
  region: config.get("gcpRegion") ?? "us-central1",
  // Deliberately NOT impersonateServiceAccount. In CI, `google-github-actions/auth`
  // has already put the deploy service account's own token in ADC, so asking the
  // provider to impersonate that same account would require
  // roles/iam.serviceAccountTokenCreator on itself — a grant neither §3.3 nor the
  // workloadIdentityUser binding makes, and one that would fail the first real
  // API call in step 4 with a 403 from generateAccessToken rather than at step 3.
  // Locally, the operator gets the same identity by running
  // `gcloud auth application-default login --impersonate-service-account=<sa>`.
  // NOT `gcloud config set auth/impersonate_service_account`, which changes
  // gcloud's own calls and not the ADC file this provider reads. The program
  // reads ambient ADC either way (§6.3).
  // Lowercase keys only (capitals are rejected), and the project label is the
  // GOOGLE CLOUD project, not the Pulumi one -- `gcp` here would label every
  // stack's resources identically and attribute no cost to any of them.
  defaultLabels: {
    environment: "gcp",
    project: project,
    managed_by: "pulumi",
  },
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
  (`allowedAccountIds`, `deploy-infrastructure/index.ts:86`) and it fails
  *before* a resource is touched. The Google provider at `@pulumi/gcp@10.6.0`
  has **no equivalent input**: `allowedProjects` does not exist in its schema
  (checked against the provider's `schema.json` and `provider.d.ts` on
  2026-12-03). So the guard is an assertion in the program that throws if the
  configured project id differs from the committed table — the role
  `utils/accounts.ts` plays for the AWS account ids — and the test asserts on
  it. **The table is `deploy-gcp/projects.ts`** (§2.2), the same module
  `deploy.sh` reads, so there is one list rather than two, and the assertion is
  the block above.

  **This is a real gap against the AWS pattern**, and its edges are worth
  stating because step 4 asks for a negative test against it:

  - It protects against a **mis-set `gcpProject`**, which in practice is a
    hand-edited config or a stale local `Pulumi.*.yaml` — not a CI run.
    `deploy.sh` sets `gcpProject` from the same `PROJECTS` table on every
    invocation, so **in CI this assertion cannot fire**: the two values are the
    same by construction.
  - It does **not** catch a resource that names a different project itself.
    `new gcp.StorageBucket(..., { project: "other" })` never reads the config,
    so it passes. The disabled-default-provider guard (§6.2's first) does not
    catch it either, because the resource is naming a provider.

  If wrong-project resources must be caught rather than reviewed, the mechanism
  is a **stack transform** on the provider that throws for any resource whose
  `project` input differs from `PROJECTS[stack]`. That is a real guard, it runs
  on every preview and apply, and it is a few lines in `index.ts`; it is
  **not** in this plan's step 3 because step 3 has one resource and no resource
  with its own `project` to refuse. **Step 4 adds it**, and its acceptance checks
  it.

`region` and `zone` are provider-level defaults for resources that take them.
`defaultLabels` are the tag analogue (§4's table). Keys and values may contain
only lowercase letters, numbers, underscores and dashes (Google Cloud, "Organize
resources using labels", read 2026-12-03), so a key like `managed_by` is legal
and a key with a capital letter or a colon is not — the API rejects it with a
message naming the label rather than the resource.

### 6.3 `deploy.sh`

Copy `deploy-infrastructure/deploy.sh` and change four lines and one comment
block. Each change is load-bearing:

- **Stack**: one stack per invocation, from `GCP_STACK` (default `main`),
  `organization/gcp/<name>`, `--create` only when `CI=true` **and** not preview.
  §2.2 gives the `gcp_project_id` helper and the matrix that selects the stack;
  the first release ships one matrix entry, and the script never loops, because
  one job authenticates as one identity. The `--create` guard is not ceremony:
  `deploy-infrastructure/deploy.sh:40-52` records a local "just preview" that
  wrote a new stack into the shared bucket, and `deploy-workbench/deploy.sh`
  records the same near-miss.
- **Passphrase**: the same SSM parameter
  (`pulumi-state-config-passphrase`), read in the same way, exported as
  `PULUMI_CONFIG_PASSPHRASE`. It is shared by every stack in the bucket; §7.2
  records what that means.
- **`providerRoleName`**: **not** applicable, because there is no in-account AWS
  role to assume — the job's AWS credentials only touch S3 and SSM. This is a
  simplification over the other three trees and the one line to *not* copy.
- **The one GCP config key the program requires, `gcpProject`, set from
  `deploy-gcp/projects.ts` via `gcp_project_id`** — not as a literal, and not
  from a GitHub variable. The reason it is set in the script at all is the one
  `deploy-infrastructure/deploy.sh:89` gives for `googleImpersonationEmail`:
  `Pulumi.*.yaml` is local and gitignored (`docs/pr-previews.md`), so a value
  that must survive into the apply is declared in the script rather than in
  unreviewed local state. The reason it comes from `projects.ts` rather than a
  literal is that §6.2's assertion compares against that same table, and two
  copies of the id is exactly the drift the assertion exists to catch.
  `gcpRegion` is the same kind of literal, with a default.
  **`gcpDeployServiceAccount` is not set by the script at all**: §6.2 explains
  why the provider must not impersonate, and the identity in CI comes from ADC.
  A local preview reaches the same identity with
  `gcloud auth application-default login --impersonate-service-account=<sa>`,
  which needs the operator to hold `roles/iam.serviceAccountTokenCreator` on the
  deploy service account. **That is the only command that produces
  impersonated ADC**: `gcloud config set auth/impersonate_service_account`
  affects gcloud's own calls, not the credentials file Pulumi reads, so an
  operator who uses it runs `pulumi preview` as themselves while believing they
  are the deploy account.
  That grant is **the human's, not the stack's**, and it is recorded in phase
  0's runbook (§9 phase 0b).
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
and §8.2's two-PR split is also what keeps it from dragging step 3's diff into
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
exactly like `github-actions-azure-deploy`** (`deploy/components/ci-roles.ts:206-218`,
`policies.ts:578-590`):

- Trust: `opsWorkflowTrust("deploy-gcp.yml", { environmentSubjects:
  [opsEnvironmentSubject("gcp-deploy")] })` — **both subjects, in step 1.**
  Not conditionally, and not in a later PR. §8.1's workflow declares
  `environment: gcp-deploy` unconditionally, and a job in an environment
  presents `repo:thegoodparty/ops:environment:gcp-deploy` **instead of** the ref
  (`policies.ts:451-465`), so a ref-only trust refuses the workflow's very
  first `AssumeRoleWithWebIdentity` with an `AccessDenied` that reads like a
  code bug. `githubActionsAzureDeployTrust` does exactly this for the same
  reason (`policies.ts:578-581`), and `environmentSubjects` is the option for it
  (`:474-501`). Registering both is also what removes the circularity §12.2 used
  to have: whichever Google-side form step 3 proves, **the AWS role needs no
  further change**.
- Policy: `pulumiBackendStatements("gcp")` and nothing else. **Not**
  `github-actions-workbench-deploy` (wrong state paths, and it carries an assume
  into the workbench account) and **not** `github-actions-pulumi-deploy` (admin).
- No `sts:AssumeRole` statement: there is no second AWS account to reach.

This is a **second instance in a few weeks** of the exception
`foundry-backup-provider.md` §7.1 already records against "one deploy role, one
pull-request role" (`docs/deploy-role-trust.md`, "One deploy role, one
pull-request role"). The rule says a new workflow assumes one of the two existing
roles or widens one of them; here neither existing role works, for the same two
mechanical reasons the Azure one hit and one more:

- Every scoped role's trust pins `job_workflow_ref` to one workflow file, and
  `deploy-gcp.yml` is a new file.
- The two account-shaped roles carry what this job must not have:
  `github-actions-workbench-deploy` holds an assume into the workbench account
  `pulumi-deploy`, and `github-actions-infrastructure-deploy` an assume into the
  infrastructure account's.
- The one general role, `github-actions-pulumi-deploy`, carries
  `AdministratorAccess`, and a cloud that is not AWS should never be reachable
  from it.

The alternative the rule would prefer is widening `github-actions-pulumi-deploy`;
that widens an admin credential for a second cloud, which is the trade the Azure
plan already declined. **§12.6 puts it to the engineer rather than assuming it**,
because the rule is theirs and two exceptions is the point at which a rule is
either clarified or retired.

### 7.2 What the backend grants, and the wart it inherits

`pulumiBackendStatements("gcp")` grants
`.pulumi/{stacks,locks/organization,backups,history}/gcp/*` and the single `meta.yaml` plus
the passphrase parameter (`policies.ts:709-750`). The layout comment there is
exact and the trailing slashes matter.

**The wart, which this stack inherits rather than creates**: every project in the
bucket shares one passphrase, so the object ARN scoping is the only thing
keeping this role from decrypting another project's state (`policies.ts:703-705`,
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
from a checkout, not from the worker image — Pulumi compiles `index.ts` itself
(`.github/workflows/deploy-infrastructure.yml:61-66` says so). **No project in
this repository has its own `package.json` today**: the only manifests are the
root pair (`package.json`, `package-lock.json`), and every tree including
`deploy-workbench/bifrost` builds from them. So `deploy-gcp/package.json`
(§11's fallback) would be the first, and that is a decision rather than a
precedent — which is exactly why this plan does not take it.

There is a **precedent in this repository for avoiding a Google SDK
altogether**, and it should be read before anyone adds one to the delegate
worker: `deploy-infrastructure/group-sync/google.ts:20-27` does the Admin SDK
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

**`package.json` and `tsconfig.json` are both owned by `*`**, so step 3 needs a
human on `@thegoodparty/gp-contrib` for those two files alone, and
`CLAUDE.md`'s "keep changes that need a human in their own PR" is why they land
in step 3 rather than being folded into step 1. Step 1 needs a human too, for a
different reason: `deploy/components/ci-roles.ts` and
`deploy/components/ci-roles/policies.ts` are the carve-out, so a `/deploy/` PR
that touches them is not bot-approvable however narrow the diff is.

## 8. CI: the workflow, and the ordering it has to obey

### 8.1 `deploy-gcp.yml`

The shape is `deploy-infrastructure.yml`'s, with the GCP steps inserted:

- The trigger, mirroring `deploy-infrastructure.yml:20-29`:

  ```yaml
  on:
    push:
      branches: ["main"]
      paths:
        - "deploy-gcp/**"
        - ".github/workflows/deploy-gcp.yml"
        - "utils/accounts.ts"
    workflow_dispatch:
  ```

  **`workflow_dispatch` is load-bearing, not a convenience.** Step 3's first run
  comes from the merge itself (its own paths match the filter), so every run
  *after* that — the no-op proof, and any re-run after a 0b condition edit — has
  to be dispatched, because an empty commit matches no path and the `push`
  filter would skip it. Without `workflow_dispatch` the operator's only way to
  re-run is another commit that touches `deploy-gcp/`, which is a change to the
  thing under test. The same for 2's probe: **its trigger must be dispatch-only**
  (`on: workflow_dispatch` and no `push`), because a `push` trigger with no
  `paths` filter fires on every push to `main` until the probe is deleted.

  The last entry is there for the same reason `deploy-infrastructure.yml:23-27`
  lists it: the AWS role's `job_workflow_ref` pin names the workflow file, so a
  shared module the stack imports must still re-apply it when edited.
- **No `pull_request` trigger, and there cannot be one.** Both trusts are `main`
  subjects; a `pull_request` run presents `refs/pull/N/merge` and the exchange
  fails with a Google STS error that reads like a pool misconfiguration. Every
  deploy workflow in the repository says this in its header
  (`deploy-workbench.yml:13-16`), and the reason survives the move to a
  different cloud because the subject format is GitHub's, not Google's.
- `environment: gcp-deploy`, which is where the GitHub-side approval gate sits
  and, if §5.2's fallback is in use, the claim the subject is built from. It also
  means the *AWS* role's trust can admit
  `repo:thegoodparty/ops:environment:gcp-deploy` alongside the main ref, exactly
  as `githubActionsAzureDeployTrust` does with `opsEnvironmentSubject`
  (`policies.ts:578-581`), and step 1 registers it for that reason. Whether the job declares an environment does not change
  the `job_workflow_ref` condition: that claim is issued to environment jobs too
  (`policies.ts:464-465`).
- `permissions: { contents: read, id-token: write }`.
- Its own `concurrency` group with `cancel-in-progress: false`, for the reason
  `deploy-infrastructure.yml:33-37` gives (a cancelled apply orphans the state
  lock).
- `timeout-minutes` well under the six-hour default.
- **One job per stack, from a matrix** (§2.2 item 3), each presenting its own
  `google-github-actions/auth` step with that stack's service account. The first
  release is a one-entry `include` matrix; a second project is one more `include`
  entry plus its `GCP_DEPLOY_SA_<X>` repository variable, and one entry in
  `projects.ts` — not a new workflow.
- Steps within each job, in order: checkout → `setup-node` → **`npm ci`** →
  `pulumi/actions` (**pinned by commit SHA**) → `google-github-actions/auth`
  (the workload identity provider from a repository variable, `service_account`
  from the matrix, **and `token_format: access_token`**) →
  `configure-aws-credentials` for `github-actions-gcp-deploy` → `./deploy.sh`
  with `GCP_STACK` set from the matrix.

  **The Pulumi action runs before either credential is assumed**, for the
  reason the install-before-credentials ordering exists at all
  (`deploy-infrastructure.yml:61-66`): a third-party action referenced by a
  moving tag must not execute while a Google access token and an AWS role are
  both live. That is also why it is SHA-pinned, as `pulumi-preview.yml` already
  pins it — the deploy workflows here use `pulumi/actions@v6`, and this one
  should not copy them.

  **`token_format: access_token` is load-bearing here for the same reason it is
  in step 2's probe, and the earlier draft missed it in exactly this place.**
  Without it the action writes an external-account credentials file and the STS
  exchange happens lazily, when something reads a Google API. Step 3's stack has
  no resources, so nothing does — which means step 3's first run can go
  green with the `job_workflow_ref` condition never evaluated, and the mismatch
  would not surface until step 4, mixed in with the first real resource. Forcing
  the exchange with `token_format` makes the token exchange part of every run,
  which is what makes step 3's green mean what §9 step 3 claims it means.
  A `gcloud auth print-access-token` step after it would do as well; the
  `token_format` input is fewer moving parts and produces the token the provider
  would otherwise have fetched itself.

**Install before either credential is assumed**, which is the ordering
`deploy-infrastructure.yml:61-66` records as load-bearing: `npm ci` runs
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
   `githubActionsWorkbenchDeployTrust`'s comment records (`policies.ts:509-515`:
   "Pinned ahead of the workflow existing, deliberately … the correct state for a
   role nothing uses yet"). This PR touches `deploy/components/ci-roles.ts` and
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

Done by hand and recorded in a runbook in the style of
`docs/google-group-sync-credentials.md` — a credential setup that lives in a
console is a document, not a PR, and the group-sync page exists because every
step's output is the next step's input.

It is **two blocks, 0a and 0b, with step 2 between them**, and the split is not
cosmetic: 2 has to present a token to a pool that exists, and it must do so
*before* anything can be done with that token, which is the whole difficulty the
earlier single block had.

**0a — everything that carries no authority.**

- The project, its billing link, and the APIs it needs enabled (§3.2, §3.4).
- The organization-policy checks of §3.4, **with `--effective`** (without it an
  organization- or folder-level constraint reads as "not set"), and all three:
  `constraints/iam.disableServiceAccountKeyCreation`,
  `constraints/iam.managed.disableServiceAccountKeyCreation`, and
  `constraints/iam.allowedPolicyMemberDomains`. If a key-creation constraint is
  enforced, federation is the only path and §5.4's fallback is gone; if the last
  refuses a `principalSet`, the plan stops here. Read the results into the runbook
  verbatim — this is the check whose false negative costs a credential decision.
- The workload identity pool and the OIDC provider. **The attribute mapping and
  the attribute condition are properties of the provider**, not of any service
  account or IAM binding — this is the distinction the first draft of 0b got
  wrong, so it is stated once here and every step below refers to it:

  **No `--allowed-audiences`.** Omitting it makes the provider accept the
  default audience, which is what `google-github-actions/auth` requests when
  its `audience:` input is unset. Setting a custom value means setting the
  matching `audience:` in **both** the deploy workflow and the probe, and a
  mismatch is a token-exchange failure the triage below would misread as the
  `job_workflow_ref` claim being absent.

  ```sh
  gcloud iam workload-identity-pools providers create-oidc github \
    --location=global \
    --workload-identity-pool=<pool> \
    --issuer-uri=https://token.actions.githubusercontent.com \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.job_workflow_ref=assertion.job_workflow_ref" \
    --attribute-condition="assertion.repository=='thegoodparty/ops' && assertion.ref=='refs/heads/main' && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main'"
  ```

  A `#` comment cannot sit inside that continuation: a line that is only a
  comment after a trailing backslash ends the command, and the remaining arguments
  run as a separate command. The note is above the block for that reason.

  The same mapping and condition can be replaced later without touching any IAM
  binding, with `gcloud iam workload-identity-pools providers update-oidc` and
  `--attribute-condition` — which is what step 2 and 0b use, and why 0b
  never rewrites a binding's condition: **a binding has no condition**, only a
  principal.
- **A probe-only service account with no role bindings at all**, and the
  `roles/iam.workloadIdentityUser` binding that lets the pool impersonate *it*.
  This is the identity step 2 presents a token to, so a successful probe
  exchange can do nothing. It is deleted by 0b, after step 2.
- **Acceptance**, all of it read-back rather than assumed:
  - `gcloud iam service-accounts get-iam-policy <probe-sa>` shows exactly one
    `roles/iam.workloadIdentityUser` binding, its `members` is the
    `principalSet` ending `/attribute.repository/thegoodparty/ops` — **not**
    `attribute.repository_owner`, which would admit every repository in the
    organization — and it is on the service account's own policy, not the
    project's. **This is the check that actually tests the binding**;
  - `gcloud iam workload-identity-pools providers describe github \
    --location=global --workload-identity-pool=<pool>` shows, on the
    **provider**: `google.subject=assertion.sub` in the mapping (absent it,
    nothing would have been created), and a mapping for **every** claim the
    condition names — `attribute.repository`, `attribute.ref`,
    `attribute.job_workflow_ref` — and a condition
    carrying **both** `assertion.repository=='thegoodparty/ops'` and the
    `job_workflow_ref` clause. A condition without the repository clause is a
    failed 0a even if probe run 1 would pass, because probe run 2 and the
    fallback both rely on it;
  - `gcloud projects get-iam-policy <project>` shows **no deploy or probe
    service-account role at all** — §3.3's role cannot be bound until §12.1a
    names the resource class, and a role on the wrong scope here is the mistake
    this check exists to catch.

**Step 2 runs here, between 0a and 0b.** It is required by step 3, not
optional. Its PR order is free — it does not depend on step 1 — and what waits
on it is **0b**, which writes the condition it selects, and then step 3.

**0b — the authority, after step 2 has told us which condition to write.**

- **First, if step 2 selected the fallback, write it — and this is the only
  place that does.** Step 2's row 4 records the selection and leaves the provider
  alone; this command writes both halves (mapping and condition), because a
  condition whose claims are unmapped is the state §5.2 forbids:

  ```sh
  gcloud iam workload-identity-pools providers update-oidc github \
    --location=global --workload-identity-pool=<pool> \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.environment=assertion.environment" \
    --attribute-condition="assertion.repository=='thegoodparty/ops' && assertion.ref=='refs/heads/main' && assertion.environment=='gcp-deploy'"
  ```

  Then re-read it with `describe` and confirm the string byte for byte
  before going on. If 2 proved the `job_workflow_ref` form, this bullet is a
  no-op **only in the sense that step 2's edit row 4 has already restored that
  condition**
  — read it back rather than assuming, because the provider has been rewritten
  twice by then and 0a's original value is not what survives unless row 4 put it
  back.
- **Then the deploy service account and its binding.** The binding is a
  principal and nothing else — `roles/iam.workloadIdentityUser` granted to the
  repository-scoped `principalSet` on the *service account's* policy. It
  inherits the provider's condition; it does not carry one.
- If the fallback is in use: the `gcp-deploy` **GitHub environment with a
  deployment branch policy admitting `main` only**, verified with
  `gh api repos/thegoodparty/ops/environments/gcp-deploy` (`deployment_branch_policy`
  restricted to `main`). Without it the environment subject admits any branch,
  which §5.2 records as the fallback's real cost.
- The operator's `roles/iam.serviceAccountTokenCreator` on the **deploy**
  account, for local previews (§6.3). It is a human grant and it is the one
  thing here that is not the pipeline's.
- **The two repository variables**, which nothing else creates and which step 3
  needs on its very first run: `GCP_WIF_PROVIDER` (the provider's full resource
  name) and `GCP_DEPLOY_SA_MAIN` (the deploy account's address). §9 step 3 gives
  the commands and why they are variables rather than secrets.
- The probe-only service account from 0a, and its binding, deleted.
- §3.3's role for the deploy account, once §12.1a names it. A stack with no
  resource in it needs no role, so nothing is blocked on this before step 4.
- **Acceptance**, in two halves because they are two different objects — and
  these are rows 5 and 6 of 2's edit table, in that order:
  - **the binding**: `gcloud iam service-accounts get-iam-policy <deploy-sa>`
    shows exactly one `roles/iam.workloadIdentityUser` binding whose `members`
    is the same repository-scoped `principalSet` as 0a's. There is no condition
    to read here; the previous draft's "the condition is the one step 2 selected"
    was wrong, and this is the correction;
  - **the condition**: `gcloud iam workload-identity-pools providers describe
    github --location=global --workload-identity-pool=<pool>` shows whichever
    condition 0a wrote or 0b updated, and it carries
    `assertion.repository=='thegoodparty/ops'` in every form.
  Then `gcloud auth print-access-token --impersonate-service-account=<deploy-sa>`
  succeeds **as the operator** (it proves the operator's grant, not the
  binding — the binding is the check above); `gh variable list` shows both
  variables with non-empty values; and the probe account is gone from
  `gcloud iam service-accounts list`.

**If steps 2 or 3 have to be abandoned**, the console work is undone by hand and in this
order: remove both `workloadIdentityUser` bindings, delete the provider and then
the pool, delete the deploy service account, delete the `gcp-deploy` environment
if it was created, and finally the project if it existed only for this. Nothing
in the repository can do it, which is the cost of keeping the credential setup
out of a PR and is why §10's runbook item is "written and reviewed" rather than
"noted".

**Phase 1 — identity, a probe, and an empty stack.**

1. **The scoped AWS role, and nothing that uses it.**
   `opsWorkflowTrust("deploy-gcp.yml", { environmentSubjects:
   [opsEnvironmentSubject("gcp-deploy")] })` (§7.1), `pulumiBackendStatements("gcp")`,
   `githubActionsGcpDeploy` registration, `deploy/gcp-ci-roles.test.ts` pinning
   **both** subjects and the policy's exact statements — the shape of
   `deploy/ci-roles-azure.test.ts`, which is the closest existing test and
   already asserts the environment subject.
   **Acceptance**: merged, `deploy.yml` applied,
   `aws iam get-role --role-name github-actions-gcp-deploy` shows the trust with
   `repo:thegoodparty/ops:ref:refs/heads/main` **and**
   `repo:thegoodparty/ops:environment:gcp-deploy` plus the `job_workflow_ref` pin,
   and the inline policy with exactly the `gcp` state paths. Note: the role is
   assumable only by `deploy-gcp.yml`, which does not exist yet, so nothing can
   use it.
   **Rollback**: delete the role. Nothing uses it.
   **Human-owned**: yes — `ci-roles.ts` and `ci-roles/policies.ts` are in the
   carve-out.

2. **The trust probe: a PR that must land after 0a and run before 0b.** Its
   position in the numbering is about dependency, not PR order — it can merge
   before or after step 1, and nothing but 0b waits on it. A
   minimal `.github/workflows/gcp-trust-probe.yml`:

   - `on: workflow_dispatch` **only**. No `push` trigger: without a `paths`
     filter it would fire on every push to `main` for as long as it exists, and
     with one it would be untriggerable without a dummy commit.
   - `permissions: { contents: read, id-token: write }`, **no** `environment` —
     the point is to present the *ref* subject and this file's own
     `job_workflow_ref`.
   - The pool path and the **probe** account's address come from 0a, and are
     written into the probe workflow as literals rather than variables: the
     probe exists for two dispatches and is deleted, so a repository variable
     for it would outlive its subject. `GCP_WIF_PROVIDER` is 0b's, for the
     deploy workflow, and is not the probe's source.
   - One step that runs `google-github-actions/auth` against the same pool,
     targeting **0a's probe-only service account** (no roles), **with
     `token_format: access_token`** so the exchange actually happens, then one
     `gcloud auth print-access-token` (or `gcloud storage ls` against any
     bucket the probe account can read — it can read nothing, so use the
     token print) that consumes the credential.

     **Why `token_format` is not optional here.** Without it the action writes
     an external-account credentials *file* and stops; the STS exchange and
     `generateAccessToken` happen later, when something uses those credentials.
     A probe whose only step is the action would then "succeed" without the
     condition ever being evaluated, run 2's required failure would never come,
     and the plan would read that as "the clause is inert" and drop to the
     weaker fallback on false evidence. The whole proof in §5.2 rests on the
     exchange being forced, so the probe forces it.

   **Two runs, one variable, and the control has to pass.** A failure alone
   proves nothing — a wrong audience, a typo in the pool id or a missing
   `workloadIdentityUser` binding all fail the exchange too. The first draft's
   control (drop the clause, expect success) is not a control for the clause at
   all, because it never asks whether a *matching* `job_workflow_ref` is
   accepted. Run 1 therefore **succeeds against the probe's own file**, which is
   the only file it can legitimately name:

   a. **Control — must succeed.** Condition:
      `assertion.repository=='thegoodparty/ops' && assertion.ref=='refs/heads/main' && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/gcp-trust-probe.yml@refs/heads/main'`.
      Dispatch the probe from `main`. A **success** proves the pool, the
      provider, both mappings, the repository-scoped principal and the
      `job_workflow_ref` evaluation all work, and that a *matching* value is
      accepted.
   b. **The test — must fail.** Change **only** the `job_workflow_ref` clause, by
      one character of the workflow path (`gcp-trust-probX.yml`), and dispatch
      again. It must **fail**, and the log must show Google rejecting the
      condition — not a 404, not a typo in the pool id.

      A one-character edit rather than pointing it at `deploy-gcp.yml` is
      deliberate: `deploy-gcp.yml` does not exist yet, so a failure there could
      be "no such workflow" just as easily as "condition rejected", and the two
      mean opposite things. Keep the edit inside a string the plan already knows
      is well formed.

   **c. Optional third run, and the only one that tests enforcement at all.**
   Put the `job_workflow_ref` clause back to the probe's own file and dispatch
   the probe from a **non-`main` branch** of this repository — `workflow_dispatch`
   offers the workflow on any branch that has it. The condition names
   `refs/heads/main`, so this must **fail**. If it succeeds, attribute conditions
   are not enforced for this provider, the clause's inertness is not the
   finding, and §5.2's residual is live rather than theoretical.

   Nothing in the plan branches on this run, and it is optional because it costs
   a push to a scratch branch. It is recorded with the other two either way,
   because it is the only observation in the plan that could invalidate the
   whole trust story rather than refine it.

   Success-then-failure with exactly one variable changed is what proves the
   clause binds. If run 1 fails, the condition is not being evaluated as
   intended and nothing downstream should proceed. If run 2 **succeeds**, the
   clause is inert, §5.2's preferred form is false, and the ref-plus-environment
   fallback (with its `assertion.repository` clause intact) is what 0b writes
   instead.

   **After every `update-oidc`, read the condition back before dispatching, and
   do not trust a single run-2 success.** These are the two ways the probe can
   produce false evidence, and both are cheap to close:

   - **A stale condition.** `update-oidc` returns before the change is
     necessarily serving, so run 2 dispatched immediately after row 3 may still
     be evaluated against run 1's condition — and then it *succeeds* for a
     reason that says nothing about the clause. Confirm with `describe` that the
     string matches the edit **before** each dispatch, and give the change a
     minute; a provider is unresponsive or serving the old document is exactly
     what a surprising result should be blamed on first.
   - **A single success.** If run 2 succeeds after that read-back, re-dispatch
     once more. Only two successes against a condition that `describe` says is
     the edited one mean the clause is inert. §5.2's conclusion and 0b's
     condition both rest on this verdict, and it is the one result in this plan
     that could silently downgrade the trust, so it gets two observations
     rather than one.

   **The condition edits, in order, because every one of them is a live
   console mutation and 0b reads what they leave behind.** This is the sequence
   the earlier draft left implicit, and an operator following it out of order
   leaves the provider in a state that the next step misreads:

   | # | Step | Object | Edit | Expected |
   | --- | --- | --- | --- | --- |
   | 1 | 0a | provider | create with the `job_workflow_ref` condition and a mapping for every claim it names | succeeds |
   | 2 | step 2, run 1 | provider | `update-oidc`, `job_workflow_ref` → `gcp-trust-probe.yml`, **then `describe`** | probe **succeeds** |
   | 3 | step 2, run 2 | provider | `update-oidc`, one character of the workflow path changed (`gcp-trust-probX.yml`), **then `describe`** | probe **fails**; a success is re-dispatched once |
   | 4 | step 2, end | provider | `update-oidc` back to the **deploy** condition — `job_workflow_ref` → `deploy-gcp.yml@refs/heads/main`, which is 0a's original value, mapping included — **or**, if run 2 says the clause is inert, record "fallback selected" and leave the provider for row 5. **Row 4 does not write the fallback** | verify with `describe` |
   | 5 | 0b | provider | only if row 4 selected the fallback: run 0b's full `update-oidc` — mapping **with** `attribute.environment` and the `environment` condition, together. Otherwise just re-read with `describe` | verify byte for byte |
   | 6 | 0b | deploy SA | grant `roles/iam.workloadIdentityUser` to the repository-scoped `principalSet`; **no condition on this object** | read back the policy |

   **Row 4 restores the deploy value, not run 1's probe value**, and the earlier
   draft had that wrong: run 1 points the clause at `gcp-trust-probe.yml`,
   which is correct for the probe and wrong for everything after it. After run 2
   the provider must end up naming `deploy-gcp.yml@refs/heads/main` — the value
   0a originally wrote — because that is the file step 3 runs. Leaving the
   probe's value live means step 3 fails with an error that reads as "the pin
   does not work", which is the opposite of what happened. Record the restored
   value with `describe` — **and the two dispatch logs — as a comment on this
   step's own PR, after the dispatches**.

   **If run 2 says the clause is inert, row 4 selects the fallback; it does not
   write it.** Writing it is one command, 0b's first bullet, because that is the
   only place with the mapping (`attribute.environment`) the fallback condition
   needs. Two owners for one edit is how a provider ends up carrying a condition
   whose claims are not mapped, which §5.2 says must not exist. The timing is the reason it is a
   comment rather than part of the PR body: `workflow_dispatch` only offers a
   workflow that is on the default branch, so the probe cannot run until this PR
   merges. The PR is therefore merged with its acceptance *pending*, the two
   dispatches are recorded as a comment on it, and step 3's PR links that
   comment. An operator who expects to tick the box before merging has misread
   the ordering.

   **Rollback**: revert the probe's PR and delete 0a's probe account (0b does
   that anyway). A probe on `main` is a `main`-ref credential path for as long
   as it lives, so it exists for two dispatches and the revert is part of the
   step, not a follow-up.
   **Human-owned**: yes — `.github/workflows/` is owned by `*`.

**Phase 2 — the stack, then the resource class.**

3. **`deploy-gcp/` with no resources, its workflow, and the two config edits.**
   `Pulumi.yaml`, `index.ts` with the provider and the program-level project
   assertion (§6.2), `deploy.sh` (§6.3), `deploy-gcp/provider.test.ts`,
   `deploy-gcp.yml` (a one-entry `include` matrix, so a second stack is two
   lines of YAML rather than a workflow rewrite), `@pulumi/gcp` in
   `package.json`, `deploy-gcp/**/*.ts` in
   `tsconfig.json`, `'deploy-gcp/*.test.ts'` in the test script. `deploy.sh` takes
   its stack from `GCP_STACK` (default `main`) and the workflow passes it from the
   matrix (§2.2), so the first release ships the shape that grows rather than a
   hardcoded `stack select`.
   **Two repository variables must exist before the merge-triggered run, and
   no earlier step creates them.** They are 0b's output and belong to it:

   ```sh
   gh variable set GCP_WIF_PROVIDER   --body "projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/github"
   gh variable set GCP_DEPLOY_SA_MAIN --body "<deploy-sa>@<project>.iam.gserviceaccount.com"
   gh variable list        # read both back; an unset one is an empty string
   ```

   Variables rather than secrets, deliberately: neither value is sensitive (a
   pool path and a service-account address are both enumerable from the
   project), and a secret would hide them from review. **The failure mode is
   worth naming**: an unset variable is not a condition rejection, so step 3's
   triage below does not cover it, and the natural misreading is "the claim is
   missing" — which would send 0b to the weaker fallback for the wrong reason.
   Phase 0b's acceptance therefore reads both back with `gh variable list`.

   The tree also has `deploy-gcp/projects.ts` — the stack-to-project table §2.2
   and §6.2 both read — which exists from step 3 precisely so the second stack is
   two lines of YAML plus one table entry rather than a refactor. The stack
   contains **one resource** — the explicit
   `gcp.Provider` — and one export, the provider itself. It creates nothing in
   Google Cloud, which is the point; the provider resource is unavoidable and is
   what makes the second run, not the first, the no-op.
   **Prerequisite**, all four, because the merge starts the run with nothing to
   hold it back: **step 1 has merged and `deploy.yml` has applied
   `github-actions-gcp-deploy`** (§8.2 gives the ordering and says why a missing
   role is an S3 `AccessDenied` at `pulumi login` that reads like a code bug);
   **step 2 has run and its probe has been reverted**; 0b has written the
   condition it selected; and both repository variables above exist.
   **Run 1 is the merge, not a dispatch**: step 3's PR changes `deploy-gcp/**`
   and `.github/workflows/deploy-gcp.yml`, both of which §8.1's `push` filter
   matches, so merging starts the workflow by itself. That run is the real first
   token exchange and the first `pulumi up`, and it is the one an operator must
   read. The run counts, recorded in the PR body (two items, so the list is
   lettered rather than numbered — this document's steps are the only numbered
   list in §9, because `delegate/review/gating.ts` reads numbered items as step
   text):

   a. **the merge-triggered `push` run** — the first real exchange and first
      apply: the token exchange succeeds against the condition 0b wrote (the
      `job_workflow_ref` form naming `deploy-gcp.yml`, unless step 2 proved
      otherwise), and `pulumi up` creates only the stack and the explicit
      `gcp.Provider` — nothing in Google Cloud. The exchange happening at all
      depends on `token_format: access_token` in the workflow (§8.1); without it
      this run is green whether or not the condition is evaluated. **This run is
      also what proves the environment subject in the AWS trust** (a missing one
      is an `AccessDenied` at the first assume, not a Pulumi error);
   b. **a `workflow_dispatch` after it** — no changes, which is the
      provider-idempotence half and the only run that is genuinely a no-op.

   **What the pin itself was proved by is step 2, not this step.** The probe is
   where a success and a failure are compared against a known-good control; by
   the time step 3 runs, the condition has already been selected on evidence, and
   this step only has to show that the real workflow satisfies it. Repeating the
   negative case here would be re-running 2 with more moving parts.

   **If the merge run fails the token exchange**, the log decides which of four
   things happened, and **only one of them leads to the fallback**. The probe
   already succeeded on the same pool, provider, mappings and default audience,
   so a failure here is about something *only this workflow* has — and the
   fallback fixes none of those. Getting this wrong downgrades the trust on
   false evidence, which is the failure this whole step exists to prevent.

   - **A condition rejection** — Google says the condition did not match. The
     clause binds and the expected string is wrong: correct 0b's condition and
     re-dispatch. The condition stays the `job_workflow_ref` form.
   - **A mapping or audience error, an empty-variable error, or a
     `workloadIdentityUser` denial from `generateAccessToken`** — the cause is
     in this step, not in the condition: a wrong `GCP_WIF_PROVIDER` or
     `GCP_DEPLOY_SA_MAIN`, a custom `audience:` set in `deploy-gcp.yml` that the
     provider does not allow, or a missing binding on the deploy account. Fix
     that thing and re-dispatch. **Do not touch the condition**, and do not
     conclude the claim is absent: GitHub issues `job_workflow_ref` to every
     Actions token, and step 2's control run proved the pool accepts it.
   - **No log, no exchange, or an error in the workflow YAML itself** — fix the
     workflow and re-dispatch; if the workflow cannot run at all, revert this
     step's PR and return to 0b.
   - **A condition rejection that survives correcting the string** — stop and
     read step 2's probe result again before changing the condition's *shape*.
     **This step never selects the fallback**, and that is not an omission: 0b
     ran before this step and already wrote whichever condition step 2's probe
     chose. If the `job_workflow_ref` condition were wrong in a way the
     environment form would fix, the probe would have shown it, because the
     probe and this run differ only in which file's `job_workflow_ref` they
     present. A rejection here is therefore a wrong expected string (fix it), a
     state 0b got wrong (fix 0b and re-dispatch), or something in this step
     (fix that). Switching conditions at this point would be answering a
     question that was already answered, with worse evidence.

   **Every re-dispatch is recorded as a comment on this PR**, with the run URL
   and the log line that decided the case — including the ones that needed no
   condition change, because the next reader's question is "was this ever a
   condition problem", and the answer is only visible if the negative cases
   are written down too.
   **Rollback**: revert step 3's PR (the stack directory, the workflow and the
   two config edits); **no Google resource is removed by that**, because step 3
   creates none. Undoing the pool, provider, service account and binding is a
   phase 0 runbook action (§9 phase 0's "undo"), not a revert.
   **Human-owned**: yes — `package.json` and `tsconfig.json`.

   Two assertions in `deploy-gcp/provider.test.ts` are not about this project at
   all. One is §2.2's: that `pulumiBackendStatements("gcp")` still grants the
   `gcp/*` prefix rather than a single stack. The other is that
   `PROJECTS`/`isGcpStack` reject an unknown stack and map each known one to a
   distinct id, because §2.2's "fails loudly before anything is selected" is a
   claim about that module rather than about `deploy.sh`. It is the test that keeps "a second project is a second stack" true, and §11
   records why a later tightening would otherwise break it silently.

4. **The first real resource.** Blocked on §12.1a: the plan cannot name a
   resource class it has not been told. Whatever it is, the step is: enable its
   API (`google_project_service`, `disableOnDestroy: false`), add the narrowest
   role to §3.3's table, create the resource, and add its test.
   **Acceptance**: `pulumi up` green; the resource readable with `gcloud`; a
   second apply is a no-op; `pulumi preview` under the read-only path (§9 step 5,
   if built) shows no change.

   **Negative tests, one per guard, each against the thing that guard can
   actually catch** — an earlier draft asked for a result two of them cannot
   produce:

   a. a resource with no `{ provider }` fails the preview with the
      disabled-default-provider message (this is §6.2 guard one, and it works);
   b. a **locally** hand-edited `gcpProject` — set it to something not in
      `PROJECTS` and run `pulumi preview` without `deploy.sh` — fails the
      program-level assertion. Not a CI run: `deploy.sh` writes the config from
      the same table, so the assertion is a no-op there (§6.2);
   c. the **stack transform** this step adds: a resource naming
      `project: "other"` is refused at preview. This is the case the config
      assertion cannot see, and it is the one worth a test, because it is the
      only guard that survives a `project:` argument written by hand.

**Phase 3 — deferrable.**

5. **Previews.** `deploy-gcp/**` in `pulumi-preview.yml`'s path filter and matrix,
   a read-only Google identity, and **`"gcp"` added to
   `pulumiBackendReadStatements([...])`** at `ci-roles/policies.ts:1093`. That
   grant must be merged **and applied** before the matrix entry lands, or every
   preview dies at `pulumi login` with S3 `AccessDenied` — `foundry-backup-provider.md`
   §7.1 item 9 records the same trap for Azure.

   **The Google half is a separate pool, not a second provider in the deploy
   pool** (§5.3 explains why the cheap version is unsafe). Concretely:

   - a second workload identity pool and OIDC provider whose mapping is **the
     deploy mapping plus every claim *its own* condition names** — the rule
     §5.2 states, applied to this provider rather than copied
     (`google.subject`, `attribute.repository`, `attribute.ref`,
     `attribute.job_workflow_ref`, and `attribute.event_name`), and a condition
     of

     ```
     assertion.repository=='thegoodparty/ops' && assertion.event_name=='pull_request'
     ```

     The repository clause is not decoration. GitHub's OIDC issuer is shared by
     every repository on GitHub, so a preview provider conditioned only on
     `event_name` would be reachable from any repository's `pull_request`
     workflow — the AWS preview role pins `repo:thegoodparty/ops:pull_request`
     (`githubActionsPulumiPreviewTrust`) and the Google side must match it.
     The deploy provider refuses PR refs by construction and keeps doing so;
   - a preview service account holding `roles/viewer` on the project and nothing
     else, with its `workloadIdentityUser` binding on the **preview** pool's
     repository-scoped principalSet,
     (`.../workloadIdentityPools/<preview-pool>/attribute.repository/thegoodparty/ops`).
     The deploy account's binding names the *deploy* pool, so a PR token cannot
     reach it even if someone widens the preview condition;
   - a second `google-github-actions/auth` step in `pulumi-preview.yml`, named
     for that pool, and `pulumi-preview.yml` gains `pull_request` OIDC
     permission (`id-token: write`, which it already has).

   The `pull_request` subject is only acceptable for this identity because it
   holds no write role (`docs/pr-previews.md`, "The threat model that shapes the
   role"). **No step in this plan ever widens the deploy provider's condition or
   the deploy binding to admit a PR ref** — if a later change looks like it
   needs to, the answer is a third pool, not a wider condition.

## 10. What the engineer must supply

Tiered the way `foundry-backup-provider.md` §10 tiers its checklist.

### Tier 1 — the stack is not valid without these

| # | Item | Blocks |
| --- | --- | --- |
| 1 | **Which project** (§12.1, §3.2): dedicated or existing, its id and number | **Phase 0**, and therefore step 3; the provider input and every binding's scope |
| 2 | **The resource class** (§12.1a): what the stack is for | Step 4; the role in §3.3; the whole shape of the diff |
| 3 | **The organization-policy answers** (§3.4), read with `--effective` against the project: both key-creation constraints and allowed policy member domains | Phase 0a's exit path — if federation is refused, this plan stops |
| 4 | **The deploy service account**, the workload identity pool and provider, the `workloadIdentityUser` binding, the `gcp-deploy` environment with a `main`-only branch policy, and the operator's `serviceAccountTokenCreator` grant for local previews | **Phase 0** (§9 0a and 0b); step 3 only consumes it |
| 5 | **`@pulumi/gcp` is human-owned**, so somebody on `@thegoodparty/gp-contrib` reviews the `package.json`/`tsconfig.json` change | Step 3 |
| 6 | **The one-new-role ruling** (§12.6) | Step 1 |

### Tier 2 — needed before it is useful

| # | Item | Blocks |
| --- | --- | --- |
| 7 | Labels convention confirmed (key names; lowercase, digits, `_` and `-` only) | Step 4 |
| 8 | Billing budget and alerting for the project | Nothing in the plan; the `foundry-backup-provider.md` §11 cost argument without a subscription boundary |
| 9 | The runbook for the console half (§9 phase 0, in its 0a/0b split) written and reviewed | Phase 0a, so that the setup is reproducible |

### Tier 3 — genuinely deferrable

| # | Item | Blocks |
| --- | --- | --- |
| 10 | PR previews and a read-only Google identity (§9 step 5) | Nothing; but the backend read must apply before the matrix entry |
| 11 | VPC Service Controls | Nothing; a different project of work |
| 12 | A second Google service | Nothing; a component module under the same tree and stack |
| 13 | A per-stack environment claim (`gcp-deploy-<stack>`) if the stacks ever need to be isolated from each other by IAM rather than by review (§2.2) | Nothing; the workflow's `environment:` line and one mapping |

## 11. Risks, and what is not verified

**Almost every Google-side fact here is read, not run.** The token exchange, the
pool's attribute condition, the impersonation binding, the exact predefined role
names and the two organization policies are all **console** until phase 0 runs.
That is the same honesty `foundry-backup-provider.md` §11 asks for, and it is
sharper here because phase 0 is not a PR and cannot be reviewed.

**The `job_workflow_ref` pin is the plan's central uncertainty, not a known
residual.** §5.2 targets it and says why the claim should be available.
**Step 2 settles whether it binds**, by comparing a success against a failure
with one variable changed; step 3's merge-triggered run only confirms the real
workflow satisfies the chosen condition. If the probe finds the clause inert,
the fallback is the ref-plus-environment form and the residual is real — but smaller than the
first draft said, because the repository-scoped principal and the
`assertion.repository` clause keep a sibling repository out either way (§5.1,
§5.2). What the fallback actually costs is a workflow in *this* repository, on
*another branch*, that declares `environment: gcp-deploy`, which is what the
0b branch policy closes. The plan does not claim the environment subject is
equivalent to the pin, because it is not.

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

**§2.2's promise is only as good as the grant's shape.** "A second Google Cloud
project is a second stack, free" rests on `pulumiBackendStatements` and
`pulumiBackendReadStatements` being scoped by Pulumi project name. A future edit
that narrows either to a single stack name — a reasonable-looking tightening —
would silently make the second stack an `AccessDenied` at `pulumi login`. The
test step 1 adds should assert the wildcard is there, in the same style as the
"exactly these state paths" assertion `deploy/ci-roles-azure.test.ts` makes.

**The plan does not decide what the stack is for.** A stack whose only resource
is a credential probe is a credential with no subject, and it will drift out of
use silently. §12.1a gates step 4 for that reason, and if the answer arrives after
step 3, step 3's stack can sit empty indefinitely without harm — which is the
point of an empty-stack step.

## 12. Open questions for review

Each is somebody else's decision. The plan does not proceed past the named step
without an answer.

1. **Which project** — dedicated or an existing one, and its id and number
   (§3.2). Needed for the provider's `gcpProject`, for the program-level
   assertion (§6.2) and for every binding's scope, so it is needed by **phase 0**,
   and therefore by step 3. It is separate from §12.1a because one is a
   prerequisite of the console half and the other is a decision about what the
   stack contains, and the first draft conflated them. **Blocks phase 0.**
1a. **What resources, for what purpose?** The plan is a framework and the
   resource class is the content. It decides the role in §3.3, the API in step 4,
   and whether the dedicated project is worth its cost (§3.2). **Blocks step 4
   only.** If the answer is "nothing yet", the right move is to stop after step 3
   and record that the credential is inert on purpose.
2. **If step 2's probe finds the `job_workflow_ref` clause inert, is the
   fallback acceptable?** §5.2 makes the custom-attribute condition the target and
   the ref-plus-environment form the fallback, and distinguishes this case from a
   provider-creation refusal. What is genuinely the engineer's call
   is whether the fallback is good enough — and the answer depends on a control
   the plan does not otherwise need:

   - The fallback is an **AND** condition on `repository`, `ref` and
     `environment` (§5.2), so it keeps every workflow outside `main` and every
     repository outside `thegoodparty/ops` out by itself.
   - What it gives up is narrower than the first draft said: any workflow file
     in this repository that runs on `main` and declares
     `environment: gcp-deploy` can assume the identity. The `gcp-deploy`
     environment's
     deployment branch policy is **defence in depth** on top of that, not the
     thing holding the line.

   **Does not block step 1** — the AWS role's trust registers both subjects
   either way (§7.1) — and **does not block step 2**, since the probe answers it.
   It blocks **0b** (which condition to write, and whether the environment policy
   is needed at all) and therefore **step 3**, whose merge-triggered first run
   exercises whatever 0b wrote. The answer can legitimately be "run step 2 and
   tell me what the probe did".
3. **The names**: `deploy-gcp/`, `deploy-gcp.yml`, `github-actions-gcp-deploy`,
   `gcp-deploy`, `organization/gcp/main`, `name: gcp` in `Pulumi.yaml`. They are
   credential values, so renaming after step 3 is a rotation. §2.1 argues for
   `-gcp` over `-google`. **Blocks phase 0**, which creates the pool, provider
   and service account that carry these names by hand — not step 1, which the
   first draft got wrong.
4. **The role in §3.3, and whether the deploy identity may hold
   `roles/iam.serviceAccountUser` for a runtime account the stack creates.**
   It is the Google analogue of `iam:PassRole`, and the answer decides whether a
   runtime service account is a resource in this stack or a console object like
   the project itself. **Blocks step 4.**
5. **If an organization policy blocks federation, is the answer a static key or
   nothing?** §5.4 recommends "nothing" and says why: the key is the control the
   AWS side removed deliberately. **Blocks phase 0a's exit**, and it is worth
   asking before 0a is attempted rather than after.
6. **Is a third scoped AWS role acceptable, or is the rule due a clarification?**
   §7.1 recommends one and gives the three alternatives it rejects, all for
   mechanical reasons rather than taste. `docs/deploy-role-trust.md`'s rule says a
   new workflow assumes one of two roles; the Azure plan recorded one exception
   and this would be the second in two weeks. The honest question is whether the
   rule should be restated as "one deploy role, one pull-request role, plus one
   scoped role per sensitive-tree workflow" rather than accumulating exceptions.
   **Blocks step 1.**
7. **Does anything need Google Cloud at all?** The question
   `foundry-backup-provider.md` §12.2 asks in its own form: a credential with no
   consumer is a maintenance item and a silent failure mode. If the honest answer
   is "we wanted to know what it would take", this document is the answer and the
   steps need not land. **Gates everything; answer it before phase 0**, which is
   the first irreversible step.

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
  `job_workflow_ref` comment (`:451-458`), `pulumiBackendStatements` (`:709`),
  `pulumiBackendReadStatements` (`:763`), `githubActionsAzureDeployTrust`
  (`:578`) and `AZURE_DEPLOY_ROLE_NAME` (`:588`), which are the exact analogues
  step 1 writes.
- `deploy/ci-roles-azure.test.ts` — the test shape for a scoped role, including
  the "exactly these statements" assertion.
- `deploy/components/ci-roles.ts:206-218` — where a scoped role is registered,
  beside the Azure one.
- `.github/workflows/deploy-infrastructure.yml` — the workflow skeleton: the
  no-`pull_request` header (`:14-17`), the load-bearing install-before-credentials
  ordering (`:61-66`) and the concurrency group (`:33-37`).
- `.github/workflows/pulumi-preview.yml` — the path filter, the matrix builder
  and the step §9 step 5 extends.
- `docs/foundry-backup-provider.md` §3.2–§3.5, §7.1 — the subscription,
  naming and credentials arguments this document mirrors, and the three traps in
  that section that apply here verbatim (state paths are project-scoped, a
  borrowed role carries more than it says, the two subjects are incompatible).
- `docs/google-group-sync-credentials.md` — the repository's existing Google
  credential runbook, including the org-policy wall and why a static key is the
  thing to avoid.
- `docs/deploy-role-trust.md` — "One deploy role, one pull-request role", the
  rule §12.6 asks the engineer to extend.
- `deploy/components/ci-roles/policies.ts:726-729` and `:1093` — the grants §2.2
  relies on being project-scoped rather than stack-scoped; if either ever gains
  a stack name, adding a stack stops being free.
- `deploy-infrastructure/group-sync/google.ts:20-27` — the no-`googleapis`
  argument, which is the precedent a reviewer will apply to `@pulumi/gcp`.
- `docs/pr-previews.md` — "The threat model that shapes the role", which is why
  §5.3 excludes the `pull_request` subject and why a preview identity, if built,
  holds `roles/viewer` and nothing else.
