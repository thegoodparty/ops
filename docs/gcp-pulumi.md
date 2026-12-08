# Google Cloud resources under Pulumi in `ops`

> This is the plan for managing Google Cloud resources with Pulumi from this
> repository: a fifth Pulumi project, `deploy-gcp/`, with its own state
> namespace, its own CI identity in Google Cloud, and its own AWS role for the
> state backend. It records the decisions, the reasoning, what it costs and what
> it does not buy. **It was written as a plan and it has since been executed**:
> phase 0 is done, steps 1 to 3 have merged, and the document now records what
> was actually built where that differs from what it proposed.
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
>
> **Revised 2026-12-08, after phase 0 was performed.** The console half is no
> longer a set of open questions: the two projects exist, the pool and provider
> are created, the probe ran, and the deploy identity is bound. Three things
> changed as a result, and each is recorded where its reasoning lives rather
> than as a changelog entry: the probe settled §5.2's central uncertainty in
> favour of the strong pin; the engineer chose `roles/editor` for the deploy
> identity, which §3.3 had ruled out by name, so that section now records the
> decision, its cost and the residual instead of arguing for a narrower role;
> and the project topology turned out to be two projects, not one (§3.2, §12.1).
> The console work itself is [`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md),
> which is what phase 0 says to write and did not exist before.

## What this document decides

Three decisions of record, and the reasoning that makes them decisions rather
than defaults:

1. **A fifth Pulumi project, `deploy-gcp/`, one stack per Google Cloud
   project (`organization/gcp/<name>`), starting with `main`.** Not resources
   added to an existing stack, and not a shared stack with another `deploy-*`
   tree. The first stack is one project; the shape is the one that grows, and
   §2.2 is the rule for adding the second. **Built in step 3**; `main` is
   `data-engineering-516720`, and how the pool project sits beside it is §3.2.
2. **No service-account key in CI, and no provider-side impersonation.** The
   deploy identity is reached through Workload Identity Federation from the
   GitHub OIDC token; `google-github-actions/auth` performs the exchange and the
   provider consumes the resulting Application Default Credentials. The provider
   is deliberately **not** pointed at `impersonateServiceAccount` — in CI that
   would ask the deploy account to impersonate itself, which needs
   `roles/iam.serviceAccountTokenCreator` on itself and which §3.3 does not
   grant (§5.1, §6.2). A static key is the fallback only if federation is refused
   by an organization policy, and §5.4 records what that costs.
3. **The GitHub-side trust is pinned to the workflow file as well as the ref —
   and step 2's probe proved that Google evaluates the clause and that it
   binds.** The condition was worth attempting because `job_workflow_ref` is an
   ordinary claim in the GitHub token; the uncertainty was whether Google
   evaluates a custom `attribute.*` condition over it. Phase 0a proved Google
   *accepts* the condition; **step 2 proved it binds**, by dispatching the probe
   against a matching and then a non-matching value. The control succeeded and
   the one-character change failed with a condition rejection (§5.2 has both
   runs and the log line), so the fallback was **not** selected and 0b wrote the
   `job_workflow_ref` form. Step 3's merge-triggered run only confirms the real
   workflow satisfies that condition. The fallback — the main ref plus a GitHub
   environment subject, genuinely weaker than the AWS side because any workflow
   on `main` could then assume a write-capable identity — is recorded in §5.2 and
   §12.2 as the alternative that was not taken, not as a live branch.

A fourth is a prerequisite rather than a decision about Google Cloud: **the
project and its deploy identity are created out of band, before the stack**
(§3.1 and §5), because the stack cannot create the identity that authorizes it.

## 1. What this is for, and what "enable GCP in Pulumi" is not

Nothing in this repository manages Google Cloud today. The two Google things
that exist are both *Workspace*, not Cloud: `deploy-infrastructure/group-sync/`
reads the Admin SDK Directory API with a service-account key that
`docs/google-group-sync-credentials.md` documents as a manual, read-only
delegation, and when this was written there was no Google Cloud project the
repository knew the id of. There are two now, both created by phase 0 and both
recorded in §3.2 and [`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md); no
resource in either is managed here yet.

"Enable Pulumi to manage resources in GCP" therefore is not a provider flag on an
existing stack. It is four things at once:

- a **new Pulumi project and stack**, so the new cloud's resources have their
  own state, their own lock and their own failure domain;
- a **new cloud identity** that CI can assume, and the AWS-side role that lets
  the same job reach Pulumi's state in S3;
- a **new workflow** that presents that identity, with the workflow filename
  baked into both sides' trust as a credential value — the AWS role via
  `job_workflow_ref`, and Google via the attribute condition of §5.2, which the
  probe proved binds;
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
| **a stack** (`organization/gcp/sandbox`) | one entry in `deploy-gcp/projects.ts`; one `include` entry plus one repository variable in the workflow; one GCP project, its service account and the binding by hand | No | **Yes — two lines** | No |
| **a Pulumi project** (`deploy-gcp-data/`) | step 1 and step 3, again | Yes | Yes | Yes |

Two "Yes" in the second row against one in the first is the whole reason for
the rule, and the two lines in the first row are the price of doing it
correctly rather than dropping a new service account into a loop.

**The first row is misleading in one respect, and it is the one that cannot be
undone cheaply: adding a stack is also a naming decision.** The repository
variable is `GCP_DEPLOY_SA_<STACK>` — it is named after the stack, because one
stack is one service account and the matrix pairs them — and `projects.ts` keys
the table by the same name. So the stack name is now in three places, only two
of which are in this repository: the table, the matrix entry, and a **GitHub
repository variable** that no `git` operation can rename. Revisiting a stack
name after it has authenticated once is therefore not a refactor; it is an edit
to this repository plus a repository setting plus, if a run is in flight, a
token exchange that fails while the two disagree. Pick the name with the
project, not after the first apply. The same is true of a Pulumi project name,
for the same reason and one more (§2.1): it is a credential value.

**What a first stack costs is not visible in the table either.** The table's
"No" in the *New workflow* column is about a second stack in an existing
workflow; the workflow itself, its AWS role and its two config edits are step 1
and step 3, once. That is the shape being bought here: one pipeline that grows
by two lines, rather than N pipelines.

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
     main: "data-engineering-516720",
     sandbox: "goodparty-sandbox",
   } as const;

   export type GcpStack = keyof typeof PROJECTS;

   export const isGcpStack = (value: string): value is GcpStack =>
     Object.hasOwn(PROJECTS, value);
   ```

   `main` is the workload project, not the pool project: the pool and provider
   live in a different Google Cloud project that hosts no stack (§3.2).

   and `deploy.sh` asks for it through the `tsx` the repository already has
   (`npm run script` is the same tool), so the shell holds no table at all:

   ```sh
   gcp_project_id() {
     "$SCRIPT_DIR/../node_modules/.bin/tsx" -e \
       "const m = require('$SCRIPT_DIR/projects'); if (!m.isGcpStack('$1')) { console.error('unknown GCP stack: $1'); process.exit(1) } console.log(m.PROJECTS['$1'])"
   }
   ```

   **`require`, not the dynamic `import()` this section first showed**, and the
   difference is not style. The repository is `"type": "commonjs"`, and under it
   `import('./projects')` resolves to `{ default: exports }` rather than to the
   exports, so `m.isGcpStack` is `undefined` and the helper fails for every
   stack, a valid one included — a check that fails closed on the happy path is
   a check an operator works around. `SCRIPT_DIR` is resolved at the top of the
   script for the same reason: a relative `require` depends on the caller's
   working directory, and the workflow invokes `./deploy.sh` from `deploy-gcp/`
   while an operator may not.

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
reach: if `main`'s account for `data-engineering-516720` leaks a token, the token
is that project's — and, because the role is `editor`, so is the ability to read
and delete that project's data (§3.3). They do **not** isolate the stacks from
each other inside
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

**Decided and applied: the stack manages resources *in* one existing project,
and creates neither the project nor its folder.** The reasons are the same three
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

**Decided, and it is two projects rather than the one this section originally
recommended.** Phase 0 created them, and the runbook records what is in each:

- **An ops project — the pool project, number `1035892768767`.** It holds the
  workload identity pool and its OIDC provider, and **nothing else**. No
  workload, no stack, no deploy service account's project roles. Its whole
  purpose is to be the thing the trust is expressed against.
- **A workload project, `data-engineering-516720`** ("Data Engineering"). This
  is where every deploy service account lives — starting with
  `gcp-deploy-main@data-engineering-516720` — and where step 4's resources land.

**Why the split, and why it is not the arrangement this section first argued
for.** The original recommendation was one dedicated project per stack, with the
pool in it, on the theory that the project boundary is also the credential
boundary. That works for one stack and fails at the second, because the pool and
provider are shared: one provider means one condition, and the condition names a
workflow file, not a project. Putting the pool in the first workload project
would have made that project special in a way nothing expresses — its deletion
would break every later project's binding while looking like a local change.
The split makes that explicit instead of accidental: the pool project is the
trust anchor, and the workload projects are what the trust reaches.

**The consequence, which is the part that is nowhere else in this document:**
the pool project is now a **single point of failure for every workload project's
bindings**. Deleting the pool project deletes the pool, which deletes every
`principalSet` derived from it; every deploy identity in every workload project
stops authenticating at once, and the failure is a token-exchange error in each
project's own workflow, which reads as N unrelated credential bugs. It must be
named as a trust anchor wherever it is described, guarded from deletion, and
undone only with every workload project's binding in view
([`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md), "Undo").

**The three reasons a dedicated project is still the right shape**, carried
forward from the first draft because they are why a workload project is not a
shared one:

- **The deploy identity's bindings are project-scoped.** If the project holds
  anything else, then "the deploy identity can administer this project" is a
  sentence with other people's infrastructure in it, which is precisely the
  finding that made the workbench account a separate AWS account.
- **A service account's own authority is visible in one place.** Google's IAM
  lets the deploy identity *manage IAM on the project* if it holds
  `roles/resourcemanager.projectIamAdmin`; §3.3's decision is that it does not,
  and a shared project would mean it can still read every binding.
- **Deletion is project-scoped.** `google_project` deletion is not in this
  stack, but Google allows a project owner to delete the project, which deletes
  everything in it. A dedicated project makes "what would this identity take
  with it" answerable by listing one project.

**What the split does not buy**: it is not a boundary between workload projects.
Every stack's `workloadIdentityUser` binding names the same repository-scoped
`principalSet` on the same pool, so a workflow that chooses a different
`matrix.service_account` reaches a different project's account. That is §2.2's
"any `deploy-gcp.yml` job on main can impersonate any stack's account", and the
split does not change it.

**The counter-argument, retained because it is the cost that was accepted**: a
second project means new networking and new log sinks before anything useful
lands. Phase 0 paid it twice — once for the pool project, once for the workload
project. What it is not is a reason to put the stack against a project that
already holds production services: the deploy identity's bindings would then
cover them.

### 3.3 What the deploy identity may do

**Decided, and it reverses what this section first recommended.** The engineer
chose **`roles/editor` at project scope on `data-engineering-516720`** for
`gcp-deploy-main`. The first draft ruled out `editor` by name; this section now
records the decision, what it costs and what would reverse it, because a plan a
reader can find code contradicting is worse than one that states its trade-off.

| Grant | Scope | Why |
| --- | --- | --- |
| **`roles/editor`** | `data-engineering-516720` | The deploy identity for this project. Creating and managing the project's resources, one grant for every resource family. See below for what it carries and what it does not |
| `roles/iam.serviceAccountUser` (or nothing) | only if the stack creates service accounts for runtime use | `iam.serviceAccountUser` is a **privilege-escalation grant**: it lets the holder act as the service account. Do not grant it in step 4 |
| ~~`roles/owner`~~, ~~`roles/resourcemanager.projectIamAdmin`~~ | — | Deliberately absent. `owner` includes binding changes on the project, which lets the identity grant itself anything. `resourcemanager.projectIamAdmin` is the same authority under a narrower name |
| `roles/viewer` on the project | preview identity only (§9 step 5) | `pulumi preview` reads what exists; it must never hold a write role |

**Why `editor`, in the engineer's words.** Adjusting a predefined per-family
role on every new resource family is tedium that invites drift: each new family
is a console or IaC change to a binding, and a binding nobody remembers to widen
fails an apply at the worst moment. The first draft's discipline — fail closed,
then widen by one role per family after a real failure names the missing
permission — is the right shape for an identity whose authority is meant to stay
narrow, and it costs a binding per family. The engineer judged that cost higher
than the difference it buys for this project.

**What `editor` does not carry, and why that distinction is now load-bearing.**
`editor` is **not** `owner`. It does not include `setIamPolicy` on the project
or on its resources, so the self-escalation objection that applies to `owner` —
an identity that can grant itself any role is not bounded by its role list —
**does not apply to `editor`**. The identity cannot make itself an `owner`, cannot
add a binding for another principal, and cannot widen its own trust. That is the
reason the reversal is defensible rather than a straight weakening, and it is the
distinction §4's `roles/editor` row makes explicit rather than leaving to the
reader's memory of what `editor` means.

**What it does carry, stated plainly.** `editor` is read/write on the project's
resources and their **data**, not just their configuration:

- Cloud Storage objects — read, overwrite and delete what the project's buckets
  hold;
- BigQuery datasets and tables, including their rows;
- Secret Manager payload reads on the project's secrets (a read is enough to
  exfiltrate a credential stored there);
- and the project's other services' data, per family.

It also **excludes** the IAM surfaces above, which is why "minimal-privilege"
arguments about `editor` usually conflate two different questions: *can this
identity change who else has access* (no) and *can it destroy what the project
holds* (yes).

**The residual, accepted rather than overlooked.** The deploy identity for this
project can read and delete the data the project holds. That is a wider blast
radius than "can create resources", and it is the cost of the decision: a
compromised CI job, or a malicious change to `deploy-gcp/`, reaches the data,
not only the infrastructure. The compensations are the ones this plan already
has and they are not new: the identity is reachable only through the
`job_workflow_ref` condition §5.2's probe proved binds, from `main`, in this
repository; its `principalSet` is repository-scoped, not owner-scoped; the pool
project holds nothing else; and `.github/workflows/` plus `deploy-gcp/` are
code-owned, so a change that would misuse it needs a human. What the
decision gives up is the claim this section's first draft made — that the
deploy identity's role stops at "can create resources" — and §4 now carries the
row that says so instead. It can reach the data.

**`editor` is vendor-revised**, so it can grow without a change here. That is
the same residual `foundry-backup-provider.md` §3.3 names for Azure Policy — a
control you own is auditable, a vendor role is not — and it is now the residual
for a role that already carries data access, which makes the review of Google's
role revisions the thing to watch rather than a formality.

**The narrowing path, if the residual ever bites.** The first draft's answer is
still the right one, and it is now a fallback rather than the plan: a **custom
role** pinned to the permission list step 4's applies actually need, plus a
per-family predefined role only where a custom role's launch-stage permission
limit makes that awkward. It is the Google analogue of
`foundry-backup-provider.md` §3.3's `Cognitive Services Contributor` rather than
`Contributor`. The triggers worth naming, so this is a decision a future reader
can revisit rather than a mood:

- the project starts holding **data whose exposure is a reportable incident**
  rather than an inconvenience — voter files, L2 data, anything under the data
  rules in `CLAUDE.md`;
- a second workload project appears and the deploy identities' authority stops
  being one project's problem (§3.2);
- Google revises `editor` in a way that adds an IAM or data surface this table
  did not name;
- or an audit asks the question "what exactly can this identity do" and the
  honest answer is a vendor's role description rather than a list this
  repository owns.

**What this table is not**: a complete role list for step 4. `editor` makes one
unnecessary, which is the point of the decision; the table records the shape the
authority has, not every permission in it. `google_project_service` in step 4
still needs its own API enabled, because API enablement is project state rather
than a role grant, and a disabled API fails with a message about the service.

### 3.4 Organization policy: the wall that decides the credential story

**Four constraints govern whether this plan can proceed at all, and one of them
is a `FAILED_PRECONDITION` on 0a itself rather than on step 4.** All are checked
in **phase 0a**, before any credential exists:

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
- **`constraints/iam.disableServiceAccountCreation`** — blocks creating the
  probe and deploy service accounts themselves, so 0a fails at
  `gcloud iam service-accounts create` with `FAILED_PRECONDITION`. There is no
  account to bind and no way to make one; the project owner has to add an
  override or the plan stops. It is checked in 0a rather than discovered there.
- **`constraints/iam.workloadIdentityPoolProviders`** — restricts which
  identity providers may back a pool. If it is enforced and
  `token.actions.githubusercontent.com` is not permitted, creating the OIDC
  provider in 0a fails with `FAILED_PRECONDITION`, before any token can be
  presented. Also checked in 0a.

Check all five in 0a — the key-creation pair counts as two commands because the
managed variant is a different constraint with its own command:

```bash
# --effective is load-bearing. Without it this reads only a policy set directly
# on the project, and a constraint enforced by the organization or a folder reads
# as "not set" -- the false negative that would flip a credential decision.
#
# All five use `resource-manager org-policies describe`. There is no bare
# `org-policies` command; an earlier draft of this block used it for the managed
# variant and produced `ERROR: (gcloud.org-policies) Invalid choice`.
gcloud resource-manager org-policies describe \
  constraints/iam.disableServiceAccountKeyCreation --project=<project> --effective
gcloud resource-manager org-policies describe \
  constraints/iam.managed.disableServiceAccountKeyCreation --project=<project> --effective
gcloud resource-manager org-policies describe \
  constraints/iam.allowedPolicyMemberDomains --project=<project> --effective
gcloud resource-manager org-policies describe \
  constraints/iam.disableServiceAccountCreation --project=<project> --effective
gcloud resource-manager org-policies describe \
  constraints/iam.workloadIdentityPoolProviders --project=<project> --effective
```

**Two of these are about 0a rather than about the design**, which is why they
were missing: the first draft asked what could stop the *credential story* and
found two answers, and did not ask what could stop the *console work*. The
service-account and pool-provider constraints both do, and both fail at the step
that needs them with a message naming the constraint rather than the action.

**console**: whether any of the five is enforced, and whether
`allowedPolicyMemberDomains` admits workload identity principals, cannot be
determined from this repository. §12.5 asks. Phase 0a's result narrowed it:
the accounts and the provider were created, so
`iam.disableServiceAccountCreation` and `iam.workloadIdentityPoolProviders`
were not blocking in this organization, and the runbook records the outputs that
were read.

## 4. The trust boundary, and what it is made of

Ordered by how much each actually enforces, because the strongest-sounding ones
are not the ones that bind. The Azure table in `foundry-backup-provider.md` §3.3
is the model, and the honest differences are the point.

| Control | Enforceable | What it actually does |
| --- | --- | --- |
| **IAM bindings on the project**, no folder or org grant | Yes | The deploy identity cannot reach a sibling project, which is the boundary `foundry-backup-provider.md` §3.2 gets from a subscription |
| **A dedicated deploy service account**, impersonated only through federation | Yes | No key material exists, so there is nothing to leak or rotate. Revocation is deleting the `workloadIdentityUser` binding |
| **The role's scope: `roles/editor` on one project** | Yes, and it is narrower than it sounds in one direction and wider in another | **No IAM authority**: `editor` cannot call `setIamPolicy`, so the identity cannot grant itself or anyone else a role — the self-escalation objection to `owner` does not apply. **And no data boundary**: it *can* read, overwrite and delete the project's Cloud Storage objects, BigQuery rows and Secret Manager payloads. That is §3.3's accepted residual, not an oversight, and it is the row to read when asking what a compromised run could take |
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

**And one difference inside the Google side, which the first draft got wrong by
omission.** `editor` separates *control-plane* authority from *data* authority,
and only the first is narrow. The identity cannot change IAM but it can delete
the bucket. A reader who takes "no IAM changes" as "cannot do damage" has read
half the role; §3.3 records the decision and the residual in full.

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

**Recommendation, and it was followed:** the provider sets neither field. `google-github-actions/auth`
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

### 5.2 The GitHub-side trust: the pin Google evaluates, proved by the probe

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

Two facts supported the attempt, both checked rather than recalled:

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

**The question is now settled by observation rather than argument: Google
evaluates the clause, and it binds.** Step 2's probe presented a token twice,
changing only the workflow path inside the `job_workflow_ref` clause. The table
is in the order the runs happened:

| When | Run | Condition under test | Result |
| --- | --- | --- | --- |
| 22:36:11Z | [47935813494](https://github.com/thegoodparty/ops/actions/runs/47935813494) | `…/gcp-trust-probX.yml@refs/heads/main` — one character changed from the probe's own file, nothing else | **failure**, `{"error":"unauthorized_client","error_description":"The given credential is rejected by the attribute condition."}` |
| 22:44:41Z | [47937274092](https://github.com/thegoodparty/ops/actions/runs/47937274092) | `…/gcp-trust-probe.yml@refs/heads/main` — the probe's own file, restored from the one-character edit | **success** |

Both were dispatched from `main` on the same commit, `11e2737`, against the same
pool, provider, mapping, audience, binding and service account. A success and a
failure with one character changed is what proves the clause is evaluated and
is not inert; a runaway `update-oidc` or a stale provider would have shown the
same result twice (§9 step 2's two false-evidence guards).

**The failure is what §9 step 2 calls the test and the success is the control,
and they ran in the opposite order to the way they are described there.** That is
a design description, not a run log: the one-character change was dispatched
first and the provider restored to the probe's own file for the success. The
verdict is the same either way — a success and a failure one character apart is
the observation — but the two documents should not look as though a run is
missing.

**The success does not show the provider was restored to the deploy value, and
an earlier draft of this table said it did.** A probe run can only pass while the
provider's condition names the probe's *own* file, so the passing run is evidence
that the provider held `gcp-trust-probe.yml@refs/heads/main` — the **probe's**
value. Putting it back to `deploy-gcp.yml@refs/heads/main` is §9 step 2's row 4,
a separate `update-oidc`, and the verification is a `providers describe`, which
is not recorded in this repository. **`docs/gcp-phase-0-runbook.md` §7.2 is where
to check it**, and it needs checking before the deploy path is trusted: a
provider left on the probe's value rejects every `deploy-gcp.yml` exchange with an
error that reads as a broken pin.

So: **the `job_workflow_ref` clause binds, the fallback was not selected, and 0b
wrote the `job_workflow_ref` condition.** "Google has no `job_workflow_ref`
equivalent" is false and should not be repeated in a later plan. The fallback
below is recorded because it is the alternative that was not taken and because a
future reader will ask what would have happened — not because any step is still
waiting on it.

The plan therefore made the condition the target rather than the fallback,
because the alternative is knowingly weaker than the AWS side:

> **Decided and applied:** the provider's attribute **mapping** is
>
> ```
> google.subject=assertion.sub,
> attribute.repository=assertion.repository,
> attribute.ref=assertion.ref,
> attribute.job_workflow_ref=assertion.job_workflow_ref
> ```
>
> and its attribute **condition** is
>
> ```
> assertion.repository=='thegoodparty/ops'
>   && assertion.ref=='refs/heads/main'
>   && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main'
> ```
>
> The exact commands, with which project each object lives in, are
> [`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md).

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

**What the probe can and cannot distinguish, and which of the three it ruled
out.** The two runs compare "a matching value succeeds" against "a non-matching
value fails". That distinguishes *this clause binds* from *this clause does not
bind*. It does **not** distinguish either of those from **attribute conditions
are not enforced at all**, which would present as run 1 succeeding and run 2
also succeeding. **Run 2 failed with a condition rejection, so conditions are
enforced for this provider** and that third case is closed rather than assumed.
The residual it would have left — that the fallback would be equally absent
because nothing enforces any condition — does not apply here, which is worth
stating because that residual was the plan's last real one.

What remains open is smaller and inherent: a condition that is enforced today
could stop being enforced by a Google-side change, and nothing here would
notice until an exchange that should fail succeeds. That is not something the
probe can be extended to cover — the observation that would catch it is a
negative run *after* the change. What limits the identity if that ever happens
is the repository-scoped `principalSet` on the binding plus the project-scoped
IAM, plus the workflow-file pin in the AWS role's trust, which is an independent
control on the same job.

The **optional third run** (dispatch from a non-`main` branch, which a correct
`assertion.ref` must refuse) was not needed to reach the verdict, because run 2
already showed a non-matching value is refused. It remains worth doing once if
the `ref` clause's enforcement is ever in doubt, and it is recorded here rather
than deleted because it is the only observation that would test that clause
specifically — `job_workflow_ref` and `ref` are different claims.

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

A failure and a success one character apart is what shows the clause binds, and
that is what happened (§5.2 records the order they ran in, which is the reverse of
the a/b labels here: the design says which must pass and which must fail, not
which came first). Step 3's merge-triggered run then only has to
confirm that the real `deploy-gcp.yml` satisfies the condition 0b wrote. If it
does not, the cause is in that step (a wrong variable, a custom audience, a
missing binding, or a wrong expected string), and §9 step 3's triage separates
those cases — **none of which re-selects the fallback**, because 0b already
wrote the condition the probe selected.

**One consequence that changes step 1, and it is the second thing the first draft
got wrong.** Because the AWS role's trust and the Google-side condition are
independent artifacts, the AWS role can register **both** subjects — the main ref
and `repo:thegoodparty/ops:environment:gcp-deploy` — in step 1, whichever form
Google ends up accepting. It must: §8.1's workflow declares the environment
unconditionally, and an environment job presents the environment subject
*instead of* the ref. So step 1 is not gated on this question at all, and no step
ever needs to widen the AWS trust afterwards.

**The fallback, recorded as the alternative that was not taken.** It is the same
**AND** form with the workflow-file clause replaced by an environment clause:

```
assertion.repository=='thegoodparty/ops'
  && assertion.ref=='refs/heads/main'
  && assertion.environment=='gcp-deploy'
```

**The `attribute.environment` mapping goes in with the fallback condition**,
because the condition names `assertion.environment` and the rule above applies
to every claim a condition references. That was never written, because the probe
selected the stronger form.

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
Say plainly what it would have cost, because §12.2 records the question and the
answer is "not selected" rather than "not analysed". With the AND form above,
the fallback is **closer to the pin than the first draft claimed**, and the
residual is narrower:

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

The compensating controls, now that the strong form is the one in use, are:

- The deploy identity holds no IAM authority. `roles/editor` cannot call
  `setIamPolicy` (§3.3), so a workflow that ran arbitrary code under it could
  not grant itself more, and could not widen its own binding. Note what this
  does *not* say: the same role can read and delete the project's data, which
  §3.3 records as the accepted residual. "Cannot escalate" and "cannot damage"
  are different claims.
- The identity is reachable only through the provider's condition, which the
  probe proved is evaluated and binds (§5.2): this repository, `main`, and
  `deploy-gcp.yml` — not any workflow on `main`.
- `.github/workflows/` and `deploy-gcp/` are code-owned, so a workflow or program
  change that would misuse it needs a human (`CLAUDE.md`, "Review and
  approval").
- The resource class is small (§9), so the worst case is bounded by what the
  project holds rather than by what a vendor role could reach in principle.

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

### 5.4 The fallback that was not needed, and the one that would not help

**Federation worked, so there is no key.** This section records what the two
forms of fallback would have cost, because a later reader will ask and because
§3.4's constraints are the reason either could have been forced.

If §3.4's policies had blocked the pool or the binding, the only remaining path
would have been a service-account **key** in a GitHub secret. What that would
have cost is on record already, in the repository's own page on it
(`docs/google-group-sync-credentials.md`, "Rotation"): the key is long-lived,
Google never expires it, rotation is a manual 90-day discipline with two keys
overlapping, and the secret is readable by anything that can read the
repository's secrets. It is the exact control the AWS side removed by adopting
OIDC roles, and reversing it for one cloud is a decision rather than a fallback.
**§12.5 asked whether the answer would be "stop" rather than "key", and phase
0a answered it by not forcing the question**: the key-creation constraints were
not blocking, and no key exists.

The second fallback — a per-family predefined role instead of `editor` — was
not a credential fallback and is now §3.3's narrowing path rather than an
alternative.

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
account's quota project. So the same pattern is mandatory, and it is what
`deploy-gcp/index.ts` ships:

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
  **not** in step 3 because step 3 has one resource and no resource
  with its own `project` to refuse. **Step 4 adds it**, and its acceptance checks
  it. Until then `deploy-gcp/deploy-gcp.test.ts` pins the shape from the outside:
  the only `new gcp.*` in the program is the provider, so there is no resource to
  name a wrong project.

`region` and `zone` are provider-level defaults for resources that take them.
`defaultLabels` are the tag analogue (§4's table). Keys and values may contain
only lowercase letters, numbers, underscores and dashes (Google Cloud, "Organize
resources using labels", read 2026-12-03), so a key like `managed_by` is legal
and a key with a capital letter or a colon is not — the API rejects it with a
message naming the label rather than the resource.

### 6.3 `deploy.sh`

`deploy-gcp/deploy.sh` is `deploy-infrastructure/deploy.sh` with four changes and
one deletion. Each is load-bearing, and the shipped script has one more than this
section first listed:

- **Stack**: one stack per invocation, from `GCP_STACK` (default `main`),
  `organization/gcp/<name>`, `--create` only when `CI=true` **and** not preview.
  §2.2 gives the `gcp_project_id` helper and the matrix that selects the stack;
  the first release ships one matrix entry, and the script never loops, because
  one job authenticates as one identity. The `--create` guard is not ceremony:
  `deploy-infrastructure/deploy.sh:40-52` records a local "just preview" that
  wrote a new stack into the shared bucket, and `deploy-workbench/deploy.sh`
  records the same near-miss.
- **`SCRIPT_DIR`, resolved at the top**: because the stack-name check imports
  `projects.ts` through the repository's `tsx`, a relative path would work only
  when the caller happens to be in `deploy-gcp/`. The workflow does set
  `working-directory`, and an operator may not.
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

**Decided and built: a scoped role, `github-actions-gcp-deploy`, registered
exactly like `github-actions-azure-deploy`** (`deploy/components/ci-roles.ts:206-218`,
`policies.ts:578-590`), merged in #637:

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
2026-12-03 and again when step 3 installed it) is a `devDependency`, beside
`@pulumi/aws` and `@pulumi/pulumi`. **Installed in step 3**, and
`deploy-gcp/deploy-gcp.test.ts` asserts it stays a `devDependency`: moving it to
`dependencies` would put the Google provider in every worker image.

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

Two edits that are easy to forget and fail silently. **Both are in step 3**, and
`deploy-gcp/deploy-gcp.test.ts` asserts both, because a test file nothing runs is
worse than none:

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
    workflow_dispatch:
  ```

  **`workflow_dispatch` is load-bearing, not a convenience.** Step 3's first run
  comes from the merge itself (its own paths match the filter), so every run
  *after* that — the no-op proof, and any re-run after a console edit to the
  provider's condition — has to be dispatched, because an empty commit matches
  no path and the `push` filter would skip it. Without `workflow_dispatch` the
  operator's only way to re-run is another commit that touches `deploy-gcp/`,
  which is a change to the thing under test. The same for 2's probe: **its
  trigger must be dispatch-only** (`on: workflow_dispatch` and no `push`),
  because a `push` trigger with no `paths` filter fires on every push to `main`
  until the probe is deleted.

  **`utils/accounts.ts` is not in the filter, and the first draft listed it.**
  It was copied from `deploy-infrastructure.yml:27` and `deploy-workbench.yml:38`,
  where it is there for a real reason: those stacks import the AWS account ids
  from it, so an edit has to re-apply them. Nothing under `deploy-gcp/` imports
  it — the only repository-level import the program needs is its own
  `projects.ts` — so a trigger on it would be a run that changes nothing, and a
  reader would take it as evidence of a dependency that does not exist. If a
  later step imports an account id, the entry comes back with the import in the
  same diff.
- **No `pull_request` trigger, and there cannot be one.** Both trusts are `main`
  subjects; a `pull_request` run presents `refs/pull/N/merge` and the exchange
  fails with a Google STS error that reads like a pool misconfiguration. Every
  deploy workflow in the repository says this in its header
  (`deploy-workbench.yml:13-16`), and the reason survives the move to a
  different cloud because the subject format is GitHub's, not Google's.
- `environment: gcp-deploy`, which is a credential value rather than an
  approval convenience. It also
  means the *AWS* role's trust admits
  `repo:thegoodparty/ops:environment:gcp-deploy` alongside the main ref, exactly
  as `githubActionsAzureDeployTrust` does with `opsEnvironmentSubject`
  (`policies.ts:578-581`), and step 1 registers it for that reason. Whether the job declares an environment does not change
  the `job_workflow_ref` condition: that claim is issued to environment jobs too
  (`policies.ts:464-465`). It is not, now, the claim the Google-side subject
  is built from — the probe selected the `job_workflow_ref` condition, which
  does not name the environment — so the environment's `main`-only deployment
  branch policy is defence in depth on top of `assertion.ref`, not the control.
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

  **What a green step 3 run proves, exactly, now that it exists**
  (`.github/workflows/deploy-gcp.yml`, merged with step 3): the token exchange
  succeeded against the condition 0b wrote, which names
  `deploy-gcp.yml@refs/heads/main`; the AWS role's environment subject was
  accepted by `configure-aws-credentials`; the stack was selected and created at
  `organization/gcp/main`; the program's project assertion passed; and
  `pulumi up` created the one provider and nothing in Google Cloud. It does not
  prove any resource can be created — step 4 is that — and it does not re-prove
  the clause, which step 2 already did against a negative control.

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
   registration, and `deploy/ci-roles-gcp.test.ts`. Merged and applied by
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
step's output is the next step's input. That document now exists:
**[`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md)** describes the state
that was reached, in the order it was reached, and is what to follow to
reconstruct it. **Phase 0 is complete.** This section keeps the reasoning for
the shape, records what actually happened where it differed from the plan, and
points at the runbook for the commands.

**It is two projects, not one, and that is the largest difference from what this
section first said.** 0a creates a **pool project** (number
`1035892768767`) that holds the workload identity pool and provider and nothing
else. The **workload project** (`data-engineering-516720`) is where the service
accounts live and where step 4's resources land. §3.2 records why the split, and
the consequence that follows: deleting the pool project breaks every workload
project's binding at once.

It is **two blocks, 0a and 0b, with step 2 between them**, and the split is not
cosmetic: 2 has to present a token to a pool that exists, and it must do so
*before* anything can be done with that token, which is the whole difficulty the
earlier single block had.

**0a — everything that carries no authority.**

- The **pool project**: created, linked to billing, and the APIs it needs
  enabled — `iam`, `iamcredentials`, `sts`, `cloudresourcemanager`. No workload
  API, because nothing runs there.
- The **workload project**: `data-engineering-516720`, which existed before
  phase 0 (0a creates a service account inside it, which a project that did not
  exist could not accept), with
  `iam`, `iamcredentials`, `sts`, `cloudresourcemanager`, `storage` and `drive`
  enabled. The split matters here: the pool's project needs the identity APIs
  and the workload project needs the APIs its resources use, and enabling one
  set in the wrong project fails at the first API call rather than at the
  enablement.
- The organization-policy checks of §3.4, **with `--effective`** (without it an
  organization- or folder-level constraint reads as "not set"), and **all
  five**: the two key-creation constraints,
  `constraints/iam.allowedPolicyMemberDomains`, and the two that can stop 0a
  itself — `constraints/iam.disableServiceAccountCreation` and
  `constraints/iam.workloadIdentityPoolProviders`. If a key-creation constraint
  is enforced, federation is the only path and §5.4's fallback is gone; if
  `allowedPolicyMemberDomains` refuses a `principalSet`, the plan stops here; if
  either of the last two is enforced, the next two bullets fail with
  `FAILED_PRECONDITION`. Read the results into the runbook verbatim — this is
  the check whose false negative costs a credential decision.
- The workload identity pool and the OIDC provider, **in the pool project, and
the command must say so.** `create-oidc` has no `--project` of its own, so it
uses whatever `gcloud` has as its current project — which, with two projects in
play, is a live trap: run it after `gcloud config set project data-engineering-516720`
and the pool lands in the workload project, where it then anchors every later
workload project's binding to that one project instead of the ops project. Both
commands take `--project`, and pass it explicitly rather than relying on
`gcloud config` for exactly that reason. **The attribute mapping and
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
  # The pool, in the POOL project -- the project whose number appears in every
  # binding and in GCP_WIF_PROVIDER.
  gcloud iam workload-identity-pools create github-ops \
    --project=<pool-project> \
    --location=global \
    --display-name="GitHub Actions (thegoodparty/ops)"

  # The provider, in the same project, and `--project` is not optional here:
  # without it the provider is created in whatever project is current, which
  # with two projects is the workload one and is wrong.
  gcloud iam workload-identity-pools providers create-oidc github \
    --project=<pool-project> \
    --location=global \
    --workload-identity-pool=github-ops \
    --issuer-uri=https://token.actions.githubusercontent.com \
    --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.job_workflow_ref=assertion.job_workflow_ref" \
    --attribute-condition="assertion.repository=='thegoodparty/ops' && assertion.ref=='refs/heads/main' && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main'"
  ```

  A `#` comment cannot sit inside that continuation: a line that is only a
  comment after a trailing backslash ends the command, and the remaining arguments
  run as a separate command. The notes are above the blocks for that reason.

  The same mapping and condition can be replaced later without touching any IAM
  binding, with `gcloud iam workload-identity-pools providers update-oidc` and
  `--attribute-condition` — which is what step 2 and 0b use, and why 0b
  never rewrites a binding's condition: **a binding has no condition**, only a
  principal.
- **A probe-only service account with no role bindings at all**, and the
  `roles/iam.workloadIdentityUser` binding that lets the pool impersonate *it*.
  This is the identity step 2 presents a token to, so a successful probe
  exchange can do nothing. It is deleted by 0b, after step 2. The account lives
  in the **workload** project (`gcp-trust-probe@data-engineering-516720`), and
  the binding's `principalSet` names the **pool** project's number — that
  asymmetry is the whole reason the runbook lists both identifiers.
- **Acceptance**, all of it read-back rather than assumed:
  - `gcloud iam service-accounts get-iam-policy <probe-sa>` shows exactly one
    `roles/iam.workloadIdentityUser` binding, its `members` is the
    `principalSet` ending `/attribute.repository/thegoodparty/ops` — **not**
    `attribute.repository_owner`, which would admit every repository in the
    organization — and it is on the service account's own policy, not the
    project's. **This is the check that actually tests the binding**;
  - `gcloud iam workload-identity-pools providers describe github \
    --project=<pool-project> --location=global --workload-identity-pool=github-ops`
    shows, on the
    **provider**: `google.subject=assertion.sub` in the mapping (absent it,
    nothing would have been created), and a mapping for **every** claim the
    condition names — `attribute.repository`, `attribute.ref`,
    `attribute.job_workflow_ref` — and a condition
    carrying **both** `assertion.repository=='thegoodparty/ops'` and the
    `job_workflow_ref` clause. A condition without the repository clause is a
    failed 0a even if probe run 1 would pass, because probe run 2 and the
    fallback both rely on it;
  - `gcloud projects get-iam-policy <pool-project>` shows **no deploy or probe
    service-account role at all**, and so does the workload project until 0b
    grants `roles/editor`. A role on the wrong scope here is the mistake this
    check exists to catch.

  **0a's objects exist and are the ones the probe authenticated against**: the
  pool, the provider, the condition and the binding are the state the runbook
  records, and the runbook's read-backs are the commands to re-derive them. The
  organization-policy outputs are console state whose text this document cannot
  carry — the runbook records where they are kept rather than asserting a
  result, because a plan that quotes a console answer it did not read is the
  failure mode this whole section exists to avoid.

**Step 2 runs here, between 0a and 0b.** It is required by step 3, not
optional. Its PR order is free — it does not depend on step 1 — and what waits
on it is **0b**, which writes the condition it selects, and then step 3.

**0b — the authority, after step 2 has told us which condition to write.**

**Step 2 selected the `job_workflow_ref` form**, so the first bullet below did
not run: the provider already carried the condition 0b wanted, restored by step
2's row 4 and read back with `describe`. The fallback command is kept because
it is the only place that would ever write that form, not because it is pending.

- **First, if step 2 had selected the fallback, write it — and this is the only
  place that would.** Step 2's row 4 records the selection and leaves the provider
  alone; this command writes both halves (mapping and condition), because a
  condition whose claims are unmapped is the state §5.2 forbids:

  ```sh
  gcloud iam workload-identity-pools providers update-oidc github \
    --project=<pool-project> \
    --location=global --workload-identity-pool=github-ops \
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
  inherits the provider's condition; it does not carry one. The account is
  `gcp-deploy-main@data-engineering-516720`, created with **no project role at
  all**: the binding gives the repository the right to impersonate it, and
  nothing more.
- The `gcp-deploy` **GitHub environment with a deployment branch policy
  admitting `main` only**, verified with
  `gh api repos/thegoodparty/ops/environments/gcp-deploy` (`deployment_branch_policy`
  restricted to `main`). It was created even though the fallback was not
  selected, for two reasons: it is a credential-adjacent value that is cheaper
  to declare before a workflow needs it, and a job's `sub` changes when it
  declares an environment, which the AWS role's trust already registers. With
  the `job_workflow_ref` condition in force the branch policy is **defence in
  depth on top of `assertion.ref`**, not the control.
- The operator's `roles/iam.serviceAccountTokenCreator` on the **deploy**
  account, for local previews (§6.3). It is a human grant and it is the one
  thing here that is not the pipeline's. It is *not* `workloadIdentityUser`:
  that lets the pool impersonate the account, this lets a person do it from
  `gcloud`.
- **§3.3's role for the deploy account: `roles/editor` at project scope on
  `data-engineering-516720`.** This is the reversal §3.3 records — the first
  draft left the role unbound until step 4 named a resource class, and the
  engineer chose one grant now over a binding per family later. It is bound in
  0b rather than in step 4 so that step 4's first apply is about the resource
  and not about a missing permission. Its residual is §3.3's, and it is accepted
  rather than closed.
- **The two repository variables**, which nothing else creates and which step 3
  needs on its very first run: `GCP_WIF_PROVIDER` (the provider's full resource
  name) and `GCP_DEPLOY_SA_MAIN` (the deploy account's address). §9 step 3 gives
  the commands and why they are variables rather than secrets. **The two values
  take their project identifiers from different projects**, which is the easiest
  thing to get wrong now: the pool path carries the **pool** project's number
  (`1035892768767`), and the service-account address carries the **workload**
  project's id (`data-engineering-516720`).
- The probe-only service account from 0a, and its binding, deleted.
- **Acceptance**, in two halves because they are two different objects — and
  these are rows 5 and 6 of 2's edit table, in that order:
  - **the binding**: `gcloud iam service-accounts get-iam-policy <deploy-sa>`
    shows exactly one `roles/iam.workloadIdentityUser` binding whose `members`
    is the same repository-scoped `principalSet` as 0a's. There is no condition
    to read here; the previous draft's "the condition is the one step 2 selected"
    was wrong, and this is the correction;
  - **the condition**: `gcloud iam workload-identity-pools providers describe
    github --project=<pool-project> --location=global
    --workload-identity-pool=github-ops` shows the `job_workflow_ref` form step
    2 restored, and it carries
    `assertion.repository=='thegoodparty/ops'` as well.
  Then `gcloud auth print-access-token --impersonate-service-account=<deploy-sa>`
  succeeds **as the operator** (it proves the operator's grant, not the
  binding — the binding is the check above); `gh variable list` shows both
  variables with non-empty values; `gcloud projects get-iam-policy
  data-engineering-516720` shows `roles/editor` for the deploy account and
  nothing else; and the probe account is gone from
  `gcloud iam service-accounts list`.

**If steps 2 or 3 have to be abandoned**, the console work is undone by hand and in this
order: remove both `workloadIdentityUser` bindings, remove the deploy account's
`roles/editor` binding, delete the provider and then the pool, delete the deploy
service account, delete the `gcp-deploy` environment if it was created, and
finally the projects if they existed only for this. **The pool project is last
and is a separate decision**, because deleting it breaks every future workload
project's binding at once (§3.2); the runbook's "Undo" has the ordered commands
and that warning. Nothing in the repository can do it, which is the cost of
keeping the credential setup out of a PR and is why §10's runbook item is now
"written" rather than "written and reviewed".

**Phase 1 — identity, a probe, and an empty stack.**

1. **The scoped AWS role, and nothing that uses it.**
   `opsWorkflowTrust("deploy-gcp.yml", { environmentSubjects:
   [opsEnvironmentSubject("gcp-deploy")] })` (§7.1), `pulumiBackendStatements("gcp")`,
   `githubActionsGcpDeploy` registration, `deploy/ci-roles-gcp.test.ts` pinning
   **both** subjects and the policy's exact statements — the shape of
   `deploy/ci-roles-azure.test.ts`, which is the closest existing test and
   already asserts the environment subject.
   **Acceptance**: merged, `deploy.yml` applied (**done**: #637, applied
   2026-12-07T17:03Z), and
   `aws iam get-role --role-name github-actions-gcp-deploy` shows the trust with
   `repo:thegoodparty/ops:ref:refs/heads/main` **and**
   `repo:thegoodparty/ops:environment:gcp-deploy` plus the `job_workflow_ref` pin,
   and the inline policy with exactly the `gcp` state paths. The role was
   assumable only by `deploy-gcp.yml`, which did not exist at merge time, so
   nothing could use it — which is why it could land before the workflow.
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

   **c. Optional third run, and it was not needed.** Put the `job_workflow_ref`
   clause back to the probe's own file and dispatch the probe from a
   **non-`main` branch** of this repository — `workflow_dispatch` offers the
   workflow on any branch that has it. The condition names `refs/heads/main`, so
   this must **fail**. If it succeeded, attribute conditions would not be
   enforced for this provider, the clause's inertness would not be the finding,
   and §5.2's residual would be live rather than theoretical. Run 2 already
   showed a non-matching value is refused, so this is the check for the `ref`
   clause specifically and it is recorded rather than deleted.

   **What was actually run, and what it settled.** Two dispatches on `11e2737`,
   both from `main`, in this order: the one-character change
   (`gcp-trust-probX.yml`) **failed** at 22:36 with
   `{"error":"unauthorized_client","error_description":"The given credential is rejected by the attribute condition."}`
   (a failure at the auth step, not the token-print step, so the condition was
   the thing that refused it), and the probe's own file **succeeded** at 22:44.
   That is a failure and a success one character apart, which is what proves the
   clause binds; §5.2 has the run links in the order they ran, and the third run
   was not needed.

   **That order is the reverse of the a/b labels above, and the labels describe
the design rather than the log.** "Control" is the run that must pass and "the
test" is the run that must fail; the operator dispatched the test first. Neither
reading changes the verdict, and a reader matching this step to §5.2 should not
treat the difference as a missing run.

   **The probe's own identity assertion proved less than its comment claims, and
   that belongs in this list rather than being fixed silently.** The successful
   run's final step printed `"email": null` from `tokeninfo`: an access token
   minted for a service account does not carry an email claim there, so the step
   confirmed *a valid token* and not *whose* token. The verdict still stands,
   because the exchange is unambiguous — the action's `service_account:` input
   names the probe account and the failure in run 2 is Google rejecting the
   condition, not refusing the account — but a green step that says "the token
   belongs to the probe account" is a claim the run did not test. It is the same
   class as a stale condition or a single success: a green run that proves less
   than it appears to. The fix for a future probe is a step that names the
   account explicitly (an impersonation read, or `gcloud auth list` after
   `google-github-actions/auth`), not a comment asserting it.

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

   **Rows 2 and 3 are the order the edits have to be *designed* in, and the
   dispatches happened in the other order.** The one-character change was
   dispatched first (22:36) and the probe's own file second (22:44), and §5.2
   records them that way. The verdict does not depend on which came first —
   what matters is that the two runs differ by one character and one passed
   while the other was refused by the condition — but a reader matching this
   table against the run IDs should not conclude a dispatch is unaccounted for.

   **Row 4 restores the deploy value, not run 1's probe value**, and the earlier
   draft had that wrong: run 1 points the clause at `gcp-trust-probe.yml`,
   which is correct for the probe and wrong for everything after it. After run 2
   the provider must end up naming `deploy-gcp.yml@refs/heads/main` — the value
   0a originally wrote — because that is the file step 3 runs. Leaving the
   probe's value live means step 3 fails with an error that reads as "the pin
   does not work", which is the opposite of what happened. Record the restored
   value with `describe` — **and the two dispatch logs — as a comment on this
   step's own PR, after the dispatches**. **The probe's success is not that
   read-back**: it ran against the probe's own file, so it is evidence the
   provider held the probe's value at that moment, not the deploy one (§5.2).
   The restore needs its own `describe`, and that output is not recorded in this
   repository — `docs/gcp-phase-0-runbook.md` §7.2 is the check.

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
   step, not a follow-up. **That revert landed with step 3**, in this same PR,
   because the probe had served its purpose and the file was a stale credential
   path on `main` the whole time it waited. Its `service_account:` also names an
   account 0b deleted, so as written it would fail at the exchange — an
   incidental consequence of the account being gone, not the reason to remove
   it, which is that a temporary probe outlives its purpose precisely once.
   **Human-owned**: yes — `.github/workflows/` is owned by `*`.

**Phase 2 — the stack, then the resource class.**

3. **`deploy-gcp/` with no resources, its workflow, and the two config edits.**
   `Pulumi.yaml`, `index.ts` with the provider and the program-level project
   assertion (§6.2), `deploy.sh` (§6.3), `deploy-gcp/deploy-gcp.test.ts`,
   `deploy-gcp.yml` (a one-entry `include` matrix, so a second stack is two
   lines of YAML rather than a workflow rewrite), `@pulumi/gcp` in
   `package.json`, `deploy-gcp/**/*.ts` in
   `tsconfig.json`, `'deploy-gcp/*.test.ts'` in the test script. `deploy.sh` takes
   its stack from `GCP_STACK` (default `main`) and the workflow passes it from the
   matrix (§2.2), so the first release ships the shape that grows rather than a
   hardcoded `stack select`.

   **Shipped, and two things in it differ from what this step first specified**,
   both found while writing it and both recorded rather than quietly fixed:

   - `deploy.sh` resolves the project through `require` rather than the dynamic
     `import()` §2.2 sketched, because under `"type": "commonjs"` the dynamic
     form resolves to `{ default: exports }` and the guard fails for a valid
     stack. §2.2 carries the reasoning.
   - `deploy.sh` resolves `SCRIPT_DIR` at the top and uses it in the helper, so
     the check works from any working directory. The plan's sketch used a
     relative `./projects`, which happens to work only because the workflow sets
     `working-directory: deploy-gcp`.

   Everything the non-negotiables in this section require is in the shipped
   files: the stack name is validated before `stack select --create`, the
   project id is assigned and tested rather than substituted into
   `pulumi config set`, `GCP_STACK` is required in CI and defaults only
   locally, the workflow authenticates once per job with
   `token_format: access_token`, the environment is declared unconditionally,
   third-party actions are SHA-pinned, and the program creates no Google Cloud
   resource — the test asserts each of those, including that the only
   `new gcp.*` in `index.ts` is the provider.

   **Two repository variables must exist before the merge-triggered run, and
   no earlier step creates them.** They are 0b's output and belong to it. Both
   are set now:

   ```sh
   gh variable set GCP_WIF_PROVIDER   --body "projects/1035892768767/locations/global/workloadIdentityPools/github-ops/providers/github"
   gh variable set GCP_DEPLOY_SA_MAIN --body "gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com"
   gh variable list        # read both back; an unset one is an empty string
   ```

   **The two values take their project from different projects**, and that is
   the one thing about them to check every time: the pool path carries the
   **pool** project's number (`1035892768767`), and the service-account address
   carries the **workload** project's id (`data-engineering-516720`). Swapping
   them produces a valid-looking pool path in the wrong project and an account
   address that does not exist, which fails as two unrelated errors in one run.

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
   read. **It has not run yet at the time step 3 is merged, because it is a
   `push` trigger on `main`**: the acceptance is the run the merge starts, and
   until it is green the step is merged-but-unverified rather than done. The run counts, recorded in the PR body (two items, so the list is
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

   Two assertions in `deploy-gcp/deploy-gcp.test.ts` are not about this project
   at all. One is §2.2's: that the deployed role's `gcp/*` state grant is still a
   prefix rather than a single stack — it reads `githubActionsGcpDeploy` from
   `deploy/components/ci-roles/policies.ts` rather than a copy, so the assertion
   is about the role the workflow actually assumes. The other is that
   `PROJECTS`/`isGcpStack` reject an unknown stack and map each known one to a
   distinct id, because §2.2's "fails loudly before anything is selected" is a
   claim about that module rather than about `deploy.sh`. It is the test that keeps "a second project is a second stack" true, and §11
   records why a later tightening would otherwise break it silently.
4. **The first real resource.** Blocked on §12.1a: the plan cannot name a
   resource class it has not been told. Whatever it is, the step is: enable its
   API (`google_project_service`, `disableOnDestroy: false`), add the role to
   §3.3's table if `editor` is not enough for the family, create the resource, and
   add its test.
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

**All six were supplied, and phase 0 is complete.** The table is kept as the
record of what the stack needed and who answered, because "Tier 1 is empty" is
not a fact a reader can verify from the document — the values are in the
runbook, and the entries below say where each was decided.

| # | Item | Blocks | State |
| --- | --- | --- | --- |
| 1 | **Which project** (§12.1, §3.2): dedicated or existing, its id and number | **Phase 0**, and therefore step 3; the provider input and every binding's scope | **Answered**: two projects, the pool project (`1035892768767`) for the pool and provider, `data-engineering-516720` as the workload project |
| 2 | **The resource class** (§12.1a): what the stack is for | Step 4; the role in §3.3; the whole shape of the diff | **Still open** — the only Tier 1 item that is, and step 4 is the only step it blocks |
| 3 | **The organization-policy answers** (§3.4), read with `--effective` against the project: both key-creation constraints, allowed policy member domains, and the two that block 0a itself | Phase 0a's exit path — if federation is refused, this plan stops | **Answered in 0a**: the pool, provider and accounts were created, so neither blocking constraint was enforced; §3.4 lists all five and the runbook records them |
| 4 | **The deploy service account**, the workload identity pool and provider, the `workloadIdentityUser` binding, the `gcp-deploy` environment with a `main`-only branch policy, and the operator's `serviceAccountTokenCreator` grant for local previews | **Phase 0** (§9 0a and 0b); step 3 only consumes it | **Done in 0b**: `gcp-deploy-main@data-engineering-516720`, bound, environment created, both variables set. Plus the `roles/editor` grant, which is §3.3's reversal and was not in this row when it was written |
| 5 | **`@pulumi/gcp` is human-owned**, so somebody on `@thegoodparty/gp-contrib` reviews the `package.json`/`tsconfig.json` change | Step 3 | **Supplied by review** — and it is the same reason this document's PR needs a human |
| 6 | **The one-new-role ruling** (§12.6) | Step 1 | **Answered**: the scoped role was accepted and merged (#637), so §12.6 is closed rather than pending |

### Tier 2 — needed before it is useful

| # | Item | Blocks |
| --- | --- | --- |
| 7 | Labels convention confirmed (key names; lowercase, digits, `_` and `-` only) | Step 4 |
| 8 | Billing budget and alerting for the project | Nothing in the plan; the `foundry-backup-provider.md` §11 cost argument without a subscription boundary |
| 9 | ~~The runbook for the console half written and reviewed~~ | **Done**: [`gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md), written after phase 0 rather than before it, which is the one ordering in this plan that did not follow its own advice — see §11 |

### Tier 3 — genuinely deferrable

| # | Item | Blocks |
| --- | --- | --- |
| 10 | PR previews and a read-only Google identity (§9 step 5) | Nothing; but the backend read must apply before the matrix entry |
| 11 | VPC Service Controls | Nothing; a different project of work |
| 12 | A second Google service | Nothing; a component module under the same tree and stack |
| 13 | A per-stack environment claim (`gcp-deploy-<stack>`) if the stacks ever need to be isolated from each other by IAM rather than by review (§2.2) | Nothing; the workflow's `environment:` line and one mapping |

## 11. Risks, and what is not verified

**The Google-side facts that were read are now observed, and the ones that are
not are named.** The token exchange, the pool's attribute condition and the
impersonation binding were all **console** when this document was written; phase
0 ran them, and §5.2 and §9 record the result. What is still read rather than run
is the list below — mostly things step 4 will discover, and the one ordering
mistake this plan made about its own runbook.

**The `job_workflow_ref` pin is no longer an uncertainty.** §5.2 records the two
runs: a success against a matching value and a failure against a one-character
change, which is what distinguishes "the clause binds" from "the clause is
inert". The fallback is recorded because it is the alternative that was not
taken, not because anything is waiting on it. The residual is the one this kind
of observation always has: it describes Google's behaviour on 2026-12-07, and a
Google-side change could stop enforcing conditions without anything here
noticing until a run that should fail succeeds.

**The runbook was written after phase 0, not before it, and that is the one
ordering in this plan that did not follow its own advice.** §10's item 9 asked
for it "written and reviewed" before 0a so the setup was reproducible; what
happened is that 0a and 0b were performed from an issue comment and the runbook
was reconstructed afterwards. The state is reproducible now — the runbook has the
commands, the identifiers and the read-backs — but the person performing 0a had
no document to follow, and the two discrepancies that survived into this revision
(the missing `--project`, and the `gcp-ci-roles.test.ts` filename) are the kind a
runbook written first would have caught. The lesson is not "write the runbook";
it is that a plan step that says "record this in a runbook" has to name the file
before the work starts, or the recording happens afterwards from memory.

**`@pulumi/gcp`'s lockfile delta is measured now, and it is larger than "one
more provider" suggests.** Adding it moved `package-lock.json` by ~2,600 lines,
and the part that is worth reviewing is not the Google provider: `@pulumi/gcp@10.6.0`
declares `@pulumi/pulumi: ^3.269.0`, so installing it took `@pulumi/pulumi` from
`3.227.0` to **`3.279.0` for every Pulumi project in the repository**, not just
this one. That is what the 147 removed packages are — 3.279.0 dropped its
`@npmcli/arborist` dependency tree — and the 30 version bumps are the
OpenTelemetry modules it now pins differently. So step 3 is not purely additive to
the lockfile: it upgrades the SDK under `deploy/`, `deploy-org/`,
`deploy-workbench/` and `deploy-infrastructure/` too. `npm test` and
`tsc --noEmit` are green on the result, and none of those trees uses a feature
that moved, but a reviewer should read that hunk as an SDK upgrade rather than as
a new dependency.

The narrower option exists and was not taken: `@pulumi/gcp@10.2.0` declares
`^3.142.0` and would have installed without moving the SDK. It was not taken
because the plan pins the provider at current, and pinning an older provider to
avoid an SDK upgrade is a debt that comes due at the next one. **If the SDK bump
is the thing a reviewer objects to, that is the alternative to offer** — it is a
one-line change to `package.json` and a `npm install`.

The package itself is 73.7 MB unpacked across 8,811 files, against
`@pulumi/azure-native@3.32.0`'s 98.6 MB at 16,744 files, so it is not a new class
of cost, and the worker image runs `npm ci --omit=dev`
(`delegate/worker/Dockerfile:7`), so a `devDependency` never reaches it. The
`deploy-gcp/package.json` fallback would isolate this, at the cost of the first
per-project manifest in the repository — a bigger decision, exactly as
`foundry-backup-provider.md` §7.1 says for `@pulumi/azure-native`.

**A fifth Pulumi project means a fifth stack in `goodparty-iac-state`.** The
backend role for it is narrow, but the passphrase is shared. If the repository
ever moves to per-project passphrases, this stack is one of the five to migrate,
not the reason to.

**§2.2's promise is only as good as the grant's shape.** "A second Google Cloud
project is a second stack, free" rests on `pulumiBackendStatements` and
`pulumiBackendReadStatements` being scoped by Pulumi project name. A future edit
that narrows either to a single stack name — a reasonable-looking tightening —
would silently make the second stack an `AccessDenied` at `pulumi login`. Step
1's test asserts the wildcard is there, in the same style as the "exactly these
state paths" assertion `deploy/ci-roles-azure.test.ts` makes, and step 3's test
asserts that the `gcp/*` grant is still a prefix rather than a stack.

**The pool project is a single point of failure, and that is new.** It
holds the pool and provider for every workload project, so its deletion breaks
every future project's binding at once (§3.2). It holds nothing else, which
makes it look disposable; it is the opposite. The runbook's "Undo" is written in
the order that keeps this true for as long as possible, and any edit to the pool
project should be reviewed as a change to every workload project's credential.

**The deploy identity can reach the project's data, and that is the accepted
residual of §3.3's decision rather than a risk this section can mitigate.** It
cannot change IAM; it can read and delete what the project holds. The narrowing
path and its triggers are §3.3's, and the review question that would surface it
is an audit asking what the identity can do.

**The plan still does not decide what the stack is for.** A stack whose only
resource is a credential probe is a credential with no subject, and it will
drift out of use silently. §12.1a gates step 4 for that reason, and step 3's
stack can sit empty indefinitely without harm — which is the point of an
empty-stack step.

## 12. Open questions for review

Each is somebody else's decision. The plan does not proceed past the named step
without an answer. **Most are now answered**, and the ones that are marked so
record the answer rather than deleting the question, because a reader matching an
early section to this one needs to know which decisions are still open and which
were made — and by whom, where that matters.

1. **Which project** — dedicated or an existing one, and its id and number
   (§3.2). **Answered, and it is two projects**: the pool project (number
   `1035892768767`) holds the workload identity pool and provider and nothing
   else; `data-engineering-516720` is the workload project, where every deploy
   service account lives and where step 4's resources land. §3.2 records why the
   split, and the consequence that follows it: the pool project is now a single
   point of failure for every workload project's binding.
1a. **What resources, for what purpose?** **Still open, and it is the only
   question that blocks a step.** The plan is a framework and the resource class
   is the content. It decides the API in step 4 and the shape of that diff, and
   it no longer decides a role — `roles/editor` covers every family (§3.3).
   **Blocks step 4 only.** If the answer is "nothing yet", the right move is to
   stop after step 3 and record that the credential is inert on purpose.
2. ~~**If step 2's probe finds the `job_workflow_ref` clause inert, is the
   fallback acceptable?**~~ **Answered by the probe: the clause binds, so the
   question did not arise.** §5.2 has both runs. The fallback's cost is still
   recorded there and in §5.2's compensating-controls list, as the alternative
   that was not taken. Nothing blocks on this.
3. **The names**: `deploy-gcp/`, `deploy-gcp.yml`, `github-actions-gcp-deploy`,
   `gcp-deploy`, `organization/gcp/main`, `name: gcp` in `Pulumi.yaml`. **Fixed,
   and in use**: phase 0 created the pool, provider and service accounts under
   these names, and step 3 ships the workflow and project with them. Renaming
   now is a credential rotation in three systems, so it is closed by use rather
   than by decision.
4. **The role in §3.3, and whether the deploy identity may hold
   `roles/iam.serviceAccountUser` for a runtime account the stack creates.**
   **Partially answered, and deliberately so.** The role itself is decided:
   `roles/editor` at project scope (§3.3), which was this document's first
   draft's second-worst option and is now the record. Whether a **runtime**
   service account is a resource in this stack or a console object like the
   project itself is still open, and it is a step 4 question: `editor` does not
   include `iam.serviceAccountUser`, so a stack that creates a runtime account
   would still need that grant as a separate, explicit diff. **Blocks step 4.**
5. ~~**If an organization policy blocks federation, is the answer a static key or
   nothing?**~~ **Not forced**: 0a created the pool, provider and accounts, so
   neither key-creation constraint was blocking, and federation is the path in
   use. §5.4 keeps the cost of the alternative, in case a future project hits the
   wall where this one did not.
6. ~~**Is a third scoped AWS role acceptable, or is the rule due a
   clarification?**~~ **Answered and merged**: the scoped role was accepted as
   `github-actions-gcp-deploy` (#637), registered like the Azure one, holding
   `pulumiBackendStatements("gcp")` and nothing else. `docs/deploy-role-trust.md`
   still states "one deploy role, one pull-request role", so it now has two
   recorded exceptions rather than one; whether the rule text catches up is a
   documentation question for that plan, not for this one.
7. ~~**Does anything need Google Cloud at all?**~~ **Answered by doing it**: the
   resource class is step 4's, the credential is live, and three of the four
   steps have landed. The question is kept because it is the one that should be
   re-asked if step 4 stalls — a stack whose only resource is a provider is the
   "credential with no subject" this question was about, and an empty stack that
   nobody fills is exactly the drift it predicted.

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
- [`docs/gcp-phase-0-runbook.md`](./gcp-phase-0-runbook.md) — this plan's own
  console half, as it was actually performed: the two projects, the pool and
  provider, the service accounts, the two repository variables, the probe's
  result and the undo sequence.
- `deploy-gcp/` — the project step 3 ships: `index.ts` (the provider and the two
  guards), `projects.ts` (the stack-to-project table), `deploy.sh` (the
  stack-name validation and the config), and `deploy-gcp.test.ts` (the
  assertions that tie all of it to the workflow and the AWS trust).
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
