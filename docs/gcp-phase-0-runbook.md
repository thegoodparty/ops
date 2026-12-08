# GCP phase 0: the deploy identity for Pulumi in `ops`

> **Status: runbook, performed.** This is the console half of
> [`gcp-pulumi.md`](./gcp-pulumi.md) §9: the two Google Cloud projects, the
> workload identity pool and provider, the deploy service account and its
> binding, the two GitHub repository variables, and the probe that decided the
> provider's condition. It describes the state that was reached and the order it
> was reached in, so that someone can rebuild it from nothing or check that it
> still matches. Nothing here is in a PR, and nothing in the repository can
> create or undo it.
>
> Read `gcp-pulumi.md` §3.1–§3.4 and §5 before changing anything here. This file
> is the what and the how; the plan is the why, and where they disagree the plan's
> reasoning wins and this file has a bug.

Placeholders are in angle brackets: `<org-id>`, `<billing-account>`,
`<operator-email>`. Everything else is a real value, recorded so that a read-back
can be compared against it rather than against memory.

## Two projects, and which is which

The split is the part that is easiest to get wrong, because both projects are
IAM boundaries and only one of them holds the identity every workflow names.

| | **Pool project** | **Workload project** |
| --- | --- | --- |
| Id | `<pool-project-id>` | `data-engineering-516720` |
| Display name | (the ops project) | Data Engineering |
| Number | **`1035892768767`** | (the workload project's own; no command here needs it) |
| Holds | the workload identity pool `github-ops` and its provider `github` — **nothing else** | every deploy service account, and every resource `deploy-gcp/` manages |
| Used by | `GCP_WIF_PROVIDER` | `GCP_DEPLOY_SA_MAIN`, and the `gcpProject` stack config |

**The pool project's id is the one identifier this file leaves as a placeholder,
and that is deliberate.** The number `1035892768767` is the one every binding and
repository variable carries, and it is the one the probe workflow recorded, so it
is the value that has to be right. The id appears in the commands below because
`gcloud` takes it; substitute the real one rather than trusting a transcription,
and confirm it is the project the number resolves to:

```sh
gcloud projects describe "$PROJECT" --format='value(projectNumber)'
# must print 1035892768767, or every command in this file is aimed at the wrong
# project.
```

**Two identifiers, two sources, and they are not interchangeable.** The pool path
in `GCP_WIF_PROVIDER` carries the **pool** project's *number*. The
service-account address in `GCP_DEPLOY_SA_MAIN` carries the **workload** project's
*id*. Writing the workload id into the pool path produces a path that looks
plausible and resolves to nothing; writing the number into the account address
produces an address nothing can impersonate. Both fail at the token exchange, and
one run can fail both ways at once.

**Why the split.** The plan's §3.2 records the reasoning and the consequence. In
one line: the pool and provider are shared by every future workload project, so
they live in a project that hosts no workload — which makes that project a
**single point of failure for every workload project's bindings**. Deleting
`<pool-project-id>` deletes the pool, and every `principalSet` derived from it stops
working at once. Treat it as a trust anchor, not as a scratch project.

## 1. The projects and their APIs

Both projects existed before this runbook (the workload project was already
"Data Engineering"); what phase 0 did was create the pool project and enable the
APIs each one needs.

```sh
# The pool project. Created for this, per §3.2.
gcloud projects create <pool-project-id> --organization=<org-id>
gcloud billing projects link <pool-project-id> --billing-account=<billing-account>
```

Enable, **in the pool project**:

```sh
gcloud services enable \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  cloudresourcemanager.googleapis.com \
  --project=<pool-project-id>
```

and **in the workload project**:

```sh
gcloud services enable \
  iam.googleapis.com \
  iamcredentials.googleapis.com \
  sts.googleapis.com \
  cloudresourcemanager.googleapis.com \
  storage.googleapis.com \
  drive.googleapis.com \
  --project=data-engineering-516720
```

What each is for, because an enablement that looks redundant usually is not:

- `iam` — the pools, providers, service accounts and bindings themselves.
- `iamcredentials` — `generateAccessToken`, which is the impersonation step. The
  exchange fails without it even when every binding is right.
- `sts` — the token exchange itself, `SecurityTokenService`.
- `cloudresourcemanager` — `gcloud projects describe/get-iam-policy`, which is
  half of the read-back below.
- `storage` and `drive` — the workload project's first resource class, and the
  reason they are in the workload project and not the pool one. Neither is used
  by phase 0; a missing one fails at step 4, not here.

**Why this matters to the split**: the pool project needs the identity APIs and
nothing else. Enabling `storage` there would suggest it holds data; it must not,
because everything that can reach it by binding can reach everything in it.

## 2. The organization policies, before anything else

Five constraints can stop phase 0, and two of them stop **0a itself** rather than
the design. All are read with `--effective` — without it, a constraint enforced at
the organization or a folder reads as "not set", which is the false negative that
would flip a credential decision.

```sh
for constraint in \
  constraints/iam.disableServiceAccountKeyCreation \
  constraints/iam.managed.disableServiceAccountKeyCreation \
  constraints/iam.allowedPolicyMemberDomains \
  constraints/iam.disableServiceAccountCreation \
  constraints/iam.workloadIdentityPoolProviders
do
  echo "== $constraint"
  gcloud resource-manager org-policies describe "$constraint" \
    --project=<pool-project-id> --effective
done
```

The command spelling matters: there is no `gcloud org-policies` command, and
`gcloud org-policies describe` fails with `Invalid choice`. It is
`gcloud resource-manager org-policies describe` for all five, including the
managed variant — an earlier version of the plan used the short form for that one.

What each one would mean here:

| Constraint | If enforced |
| --- | --- |
| `disableServiceAccountKeyCreation`, and its `managed` variant | No static key is possible, so federation is the only path. It was not blocking; §5.4's key fallback remains untested rather than impossible elsewhere |
| `allowedPolicyMemberDomains` | If it refuses a `principalSet`, the `workloadIdentityUser` binding cannot be created and the plan stops at 0a. It did not refuse one |
| `disableServiceAccountCreation` | `gcloud iam service-accounts create` fails with `FAILED_PRECONDITION` and 0a cannot proceed. Not blocking here |
| `workloadIdentityPoolProviders` | `create-oidc` fails with `FAILED_PRECONDITION` if the GitHub issuer is not an allowed provider. Not blocking here |

The two blocking ones are the pair the plan's first draft omitted, because it
asked only what could stop the *credential story* and not what could stop the
*console work*. **Record the five outputs wherever this project's console
decisions are kept**; this file does not quote them, because a document that
reproduces a console answer it did not read is worse than one that says where the
answer lives.

## 3. The pool and the provider

**In the pool project, and `--project` on both commands.** `create-oidc` has no
`--project` of its own and uses whatever `gcloud` has as its current project; with
two projects in play, a `gcloud config set project data-engineering-516720` earlier
in the session is enough to put the provider in the wrong project. Passing the
flag is what makes the command independent of the shell's state.

```sh
gcloud iam workload-identity-pools create github-ops \
  --project=<pool-project-id> \
  --location=global \
  --display-name="GitHub Actions (thegoodparty/ops)"

gcloud iam workload-identity-pools providers create-oidc github \
  --project=<pool-project-id> \
  --location=global \
  --workload-identity-pool=github-ops \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.job_workflow_ref=assertion.job_workflow_ref" \
  --attribute-condition="assertion.repository=='thegoodparty/ops' && assertion.ref=='refs/heads/main' && assertion.job_workflow_ref=='thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main'"
```

The four mapping entries, and why each is there:

| Mapping | Why |
| --- | --- |
| `google.subject=assertion.sub` | **Mandatory.** Google rejects a mapping without it, and it is the identity's unique id. Nothing this runbook binds names it, but a mapping without it is an `INVALID_ARGUMENT` |
| `attribute.repository=assertion.repository` | The binding's `principalSet` names it. **Never `attribute.repository_owner`**: the owner form admits every repository in the organization, which is most of the point of the binding |
| `attribute.ref=assertion.ref` | The condition names it, so it must be mapped: "you must have an attribute mapping for all attribute condition fields" |
| `attribute.job_workflow_ref=assertion.job_workflow_ref` | The condition names it, and it is the pin. This is the clause the probe proved binds (§6) |

**No `--allowed-audiences`.** Omitting it makes the provider accept the default
audience, which is what `google-github-actions/auth` requests when its `audience:`
input is unset. A custom value means setting the matching `audience:` in both the
deploy workflow and any probe, and a mismatch is a token-exchange failure that
reads as a condition rejection.

Read it back before relying on it:

```sh
gcloud iam workload-identity-pools providers describe github \
  --project=<pool-project-id> --location=global --workload-identity-pool=github-ops \
  --format='yaml(attributeMapping,attributeCondition)'
```

The condition must be byte for byte what was written. If it is not, the edit did
not take, and a probe against it would produce false evidence in whichever
direction the stale string implies.

## 4. The service accounts

Two accounts were created and one of them no longer exists. That is the story, not
a mistake.

### 4.1 The probe account, created with no roles and deleted after use

```sh
gcloud iam service-accounts create gcp-trust-probe \
  --project=data-engineering-516720 \
  --display-name="GCP trust probe (delete after step 2)"

gcloud iam service-accounts add-iam-policy-binding \
  gcp-trust-probe@data-engineering-516720.iam.gserviceaccount.com \
  --project=data-engineering-516720 \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/1035892768767/locations/global/workloadIdentityPools/github-ops/attribute.repository/thegoodparty/ops"
```

It held **no project role**, so a successful exchange could do nothing. It existed
so step 2 could present a token to a real account and see the condition accept or
reject it. It was **deleted in 0b**:

```sh
gcloud iam service-accounts delete \
  gcp-trust-probe@data-engineering-516720.iam.gserviceaccount.com \
  --project=data-engineering-516720
```

### 4.2 The deploy account, created with no project role of its own

```sh
gcloud iam service-accounts create gcp-deploy-main \
  --project=data-engineering-516720 \
  --display-name="Pulumi deploy (organization/gcp/main)"

gcloud iam service-accounts add-iam-policy-binding \
  gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com \
  --project=data-engineering-516720 \
  --role=roles/iam.workloadIdentityUser \
  --member="principalSet://iam.googleapis.com/projects/1035892768767/locations/global/workloadIdentityPools/github-ops/attribute.repository/thegoodparty/ops"
```

The `workloadIdentityUser` binding is the **only** binding on the account's own
policy, and the `principalSet` names the **pool project's number** — the pool is
not in the workload project. The binding carries **no condition**: a condition is
a property of the provider, and the account's policy is a principal list.

Then the operator's grant, for local previews:

```sh
gcloud iam service-accounts add-iam-policy-binding \
  gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com \
  --project=data-engineering-516720 \
  --role=roles/iam.serviceAccountTokenCreator \
  --member="user:<operator-email>"
```

That is a **human's** grant, not the pipeline's, and it is what makes

```sh
gcloud auth application-default login \
  --impersonate-service-account=gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com
```

produce ADC that Pulumi can read. It is **not** `workloadIdentityUser`: the pool
binding is what lets GitHub's token impersonate the account, this is what lets a
person's `gcloud` do it.

### 4.3 The role the deploy account holds, and what it costs

```sh
gcloud projects add-iam-policy-binding data-engineering-516720 \
  --role=roles/editor \
  --member="serviceAccount:gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com"
```

**`roles/editor` at project scope, and it is a deliberate reversal** of
`gcp-pulumi.md` §3.3's first recommendation, which ruled out `owner` and `editor`
by name. The plan's §3.3 now records the decision, the reason (one grant instead of
a binding per resource family, which is tedium that invites drift), what `editor`
does **not** carry (no `setIamPolicy`, so it cannot widen its own access — the
self-escalation objection that applies to `owner` does not apply here) and what it
**does** carry (read/write on the project's data: Cloud Storage objects, BigQuery
rows, Secret Manager payloads). **Read §3.3 before changing this binding.** The
residual is accepted, and the narrowing path — a custom role plus per-family
predefined roles — is there with the triggers that would justify it.

## 5. The two repository variables

Both are **repository variables, not secrets**: neither value is sensitive, and a
secret would hide it from review. They are set on `thegoodparty/ops`, and nothing
in the repository creates them.

```sh
gh variable set GCP_WIF_PROVIDER \
  --repo thegoodparty/ops \
  --body "projects/1035892768767/locations/global/workloadIdentityPools/github-ops/providers/github"

gh variable set GCP_DEPLOY_SA_MAIN \
  --repo thegoodparty/ops \
  --body "gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com"
```

Read them back, because an unset variable is an **empty string** rather than an
error, and the failure it produces is a token exchange that looks like a
condition rejection:

```sh
gh variable list --repo thegoodparty/ops | grep -E 'GCP_WIF_PROVIDER|GCP_DEPLOY_SA_MAIN'
```

| Variable | Value's shape | The identifier in it comes from |
| --- | --- | --- |
| `GCP_WIF_PROVIDER` | `projects/<number>/locations/global/workloadIdentityPools/github-ops/providers/github` | the **pool** project's **number**, `1035892768767` |
| `GCP_DEPLOY_SA_MAIN` | `<account>@<project-id>.iam.gserviceaccount.com` | the **workload** project's **id**, `data-engineering-516720` |

A third entry is named after the stack: adding `sandbox` means a
`GCP_DEPLOY_SA_SANDBOX`, and that is why a stack name is not cheap to revisit
(`gcp-pulumi.md` §2.2).

## 6. The probe result

The probe was `.github/workflows/gcp-trust-probe.yml`, dispatched by hand from
`main` at commit `11e2737`, twice. It is deleted — see §7 for why, and the plan's
§9 step 2 for the step it belonged to. **Order matters, so this table is in the
order the runs happened, which is the reverse of their numbering later in this
section** (see the note below it):

| When | Run | Condition under test | Result |
| --- | --- | --- | --- |
| 22:36:11Z | [47935813494](https://github.com/thegoodparty/ops/actions/runs/47935813494) | `…/gcp-trust-probX.yml@refs/heads/main` — one character changed from the probe's own file, nothing else | **failure** |
| 22:44:41Z | [47937274092](https://github.com/thegoodparty/ops/actions/runs/47937274092) | `…/gcp-trust-probe.yml@refs/heads/main` — the probe's own file, restored from the one-character edit | **success** |

The deciding line from the failing run:

```
google-github-actions/auth failed with: failed to generate Google Cloud federated token
for //iam.googleapis.com/projects/1035892768767/locations/global/workloadIdentityPools/github-ops/providers/github:
{"error":"unauthorized_client","error_description":"The given credential is rejected by the attribute condition."}
```

**What it settles.** The `job_workflow_ref` clause is evaluated and it binds. A
success and a failure with one character changed, against the same pool, provider,
mapping, audience, binding and account, is what distinguishes "the clause binds"
from "the clause is inert" — and the failure being a **condition** rejection rather
than a 404 or a permission error is what distinguishes it from a typo. So the
strong pin is the one in force, the fallback (an environment-claim condition) was
not selected, and `gcp-pulumi.md` §5.2 records the result rather than the
uncertainty.

**The failure is the control and the success is the test here, and that is the
reverse of how the plan describes the pair.** `gcp-pulumi.md` §9 step 2 calls the
matching-file run "the control" and the one-character run "the test", which is the
right way to *design* the experiment but not the order it was run in: the
one-character change was dispatched first (22:36), and the provider was restored
to the probe's own file for the success (22:44). Neither reading changes the
verdict — a success and a failure one character apart is the observation either
way — but a reader matching the two documents should not think one is missing.

**The success is not a read-back that the provider was restored to the deploy
value, and an earlier draft of this table said it was.** A probe run can only pass
while the provider's condition names the probe's *own* file, so the passing run is
positive evidence that the provider held `gcp-trust-probe.yml@refs/heads/main` at
22:44 — which is the probe's value, not `deploy-gcp.yml@refs/heads/main`. The
restore to the deploy value is a **separate** `update-oidc` (§9 step 2's row 4) and
the `providers describe` in §7.2 is what verifies it. **That read-back is not
recorded anywhere in this repository**, and this runbook says so rather than
implying the probe's success covered it: run §7.2 before trusting the deploy
path, because if the restore never happened every `deploy-gcp.yml` exchange fails
with a condition rejection that reads as a broken pin.

**What it did not prove, and the probe file overstated.** The successful run's
final step printed `"email": null` from `tokeninfo`. An access token issued for
a service account does not carry an email claim there, so the step named "Confirm
the token belongs to the probe account" confirmed *a valid token* and not *whose*
token. The verdict stands because the exchange is unambiguous — the action's
`service_account:` input names the account, and the failing run was refused by the
condition rather than by the account — but a future probe should assert the
identity with something that names it (`gcloud auth list` after the action, or an
impersonated read) rather than printing fields that can be null.

**The two ways that probe could have produced false evidence**, recorded because
they are cheap guards and they worked: `update-oidc` returns before the change is
serving, so the condition was read back with `describe` before **each** dispatch;
and a single success would have been re-dispatched once. Neither was needed — one
run failed and one succeeded, one character apart — but a probe that skips them
can read a stale condition as a verdict.

## 7. The three read-backs before trusting it

Run all three after any change here, and treat a wrong one as a stop rather than a
puzzle to work around.

### 7.1 The binding names the repository, not the organization

```sh
gcloud iam service-accounts get-iam-policy \
  gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com \
  --project=data-engineering-516720
```

Expect **exactly one** `roles/iam.workloadIdentityUser` binding, whose `members` is
`principalSet://iam.googleapis.com/projects/1035892768767/locations/global/workloadIdentityPools/github-ops/attribute.repository/thegoodparty/ops`.

**A wrong one** means one of three things, and they are different:

- `attribute.repository_owner/thegoodparty` — every repository in the organization
  can impersonate the deploy account. That is a widening, not a typo; fix it before
  anything else.
- A `principalSet` with the **workload** project's number — the binding names a pool
  that does not exist in that project, and the exchange fails for every run.
- More than one binding, or any `roles/editor` on the *account's own* policy —
  something added a grant this runbook does not describe, and the diff is the
  question.

### 7.2 The provider carries the deploy condition

```sh
gcloud iam workload-identity-pools providers describe github \
  --project=<pool-project-id> --location=global --workload-identity-pool=github-ops \
  --format='yaml(attributeMapping,attributeCondition)'
```

Expect the mapping with all four entries — `google.subject`, `attribute.repository`,
`attribute.ref`, `attribute.job_workflow_ref` — and the condition naming
`deploy-gcp.yml@refs/heads/main`.

**A wrong one**: a condition naming `gcp-trust-probe.yml` is the probe's value left
behind, and it makes every `deploy-gcp.yml` run fail at the exchange while looking
like a broken pin. A condition naming `gcp-trust-probX.yml` is a test dispatch that
was never undone. A condition missing `assertion.repository` is the fallback form
without its strongest clause. A mapping missing a claim the condition names is an
`INVALID_ARGUMENT` on the next read, and the API may not have refused it at write
time.

**This read-back is the only evidence that the provider was put back after the
probe, and it is not recorded anywhere.** The probe's passing run is not that
evidence (§6): it ran against the probe's own file, so it proves the probe's value
was live at that moment. The restore is §9 step 2's row 4 — one `update-oidc` — and
this command is what confirms it. Run it before the first `deploy-gcp` run, or the
merge-triggered run is the check and its failure reads as a broken pin rather than
as a skipped step.

### 7.3 The project's IAM has the one grant, and both variables are set

```sh
gcloud projects get-iam-policy data-engineering-516720 \
  --flatten='bindings[].members' \
  --filter='bindings.members:gcp-deploy-main' \
  --format='table(bindings.role)'

gh variable list --repo thegoodparty/ops | grep -E 'GCP_WIF_PROVIDER|GCP_DEPLOY_SA_MAIN'
```

Expect `roles/editor` and nothing else for the deploy account, and two non-empty
variables.

**A wrong one**: a second role on the account is a widening nobody recorded; an
empty variable is a run that fails at the exchange with an error that reads like a
condition rejection, and it is the one failure the plan's triage does not cover
(`gcp-pulumi.md` §9 step 3).

Two more that are cheap and worth doing once after a rebuild: the deleted probe
account should be **absent** from
`gcloud iam service-accounts list --project=data-engineering-516720`, and
`gcloud auth print-access-token --impersonate-service-account=gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com`
should succeed **as the operator** — which proves the `serviceAccountTokenCreator`
grant, not the binding.

## 8. Undo

Nothing in the repository can undo this, so the order is here. **Read the whole
list before running any of it**, because two of these are not reversible and one
affects more than this project.

1. **Revert step 3 first.** Merge a revert of `deploy-gcp/` and
   `.github/workflows/deploy-gcp.yml`; that removes no Google resource, but it
   stops the workflow that would otherwise run against a half-deleted identity.
2. **Delete the two repository variables**, so no workflow can pick them up:
   `gh variable delete GCP_DEPLOY_SA_MAIN --repo thegoodparty/ops` and the same for
   `GCP_WIF_PROVIDER`.
3. **Remove the deploy account's role binding**, which is the authority:
   ```sh
   gcloud projects remove-iam-policy-binding data-engineering-516720 \
     --role=roles/editor \
     --member="serviceAccount:gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com"
   ```
4. **Remove the two `workloadIdentityUser` bindings** — the deploy account's, and
   the probe account's if it somehow still exists — from each account's own policy.
5. **Delete the deploy service account.** The next command needs it gone before the
   project IAM is clean:
   ```sh
   gcloud iam service-accounts delete \
     gcp-deploy-main@data-engineering-516720.iam.gserviceaccount.com \
     --project=data-engineering-516720
   ```
6. **Delete the provider, then the pool.** Order matters: the provider is a child of
   the pool.
   ```sh
   gcloud iam workload-identity-pools providers delete github \
     --project=<pool-project-id> --location=global --workload-identity-pool=github-ops
   gcloud iam workload-identity-pools delete github-ops \
     --project=<pool-project-id> --location=global
   ```
7. **Delete the `gcp-deploy` GitHub environment**, so a future workflow cannot
   silently present a subject nothing trusts:
   `gh api -X DELETE repos/thegoodparty/ops/environments/gcp-deploy`.
8. **Only then, and as a separate decision, the pool project.**

> **Deleting `<pool-project-id>` breaks every workload project's bindings at once.** The
> pool and provider are shared: every workload project's deploy account is bound to
> a `principalSet` derived from that pool, so removing it stops all of them
> authenticating simultaneously, and each failure appears in a different
> repository's workflow as an unrelated token-exchange error. If a workload project
> exists that this runbook did not create, its credential dies with this command.
> Delete the project only when that list is empty or its outage is intended.

```sh
gcloud projects delete <pool-project-id>
```

Deleting a project is soft for 30 days and can be restored with
`gcloud projects undelete`; after that it is gone and the pool's name is reusable,
which is its own hazard, because a recreated pool with the same name is not the
same trust anchor.

**What to do instead if the goal is to stop the pipeline but keep the credential:**
steps 2 to 3 are enough. Removing the variable and the `editor` binding makes every
workflow run fail closed without touching the trust chain, and restoring is two
commands. The rest of the list is for removing the identity, not for pausing it.

## 9. What this runbook does not settle

- **The resource class.** `gcp-pulumi.md` §12.1a is still open, and step 4 is
  blocked on it. Phase 0's `storage` and `drive` enablement is a guess recorded as
  an enablement, not as a decision.
- **The organization-policy outputs.** They were read and are console state. They
  are not quoted here, deliberately; see §2.
- **The probe workflow's fate if it is ever needed again.** It was a temporary
  file and it was reverted. Re-creating it means restoring the provider condition
  to name `gcp-trust-probe.yml`, re-creating an account with no roles, and putting
  the condition back afterwards — the plan's §9 step 2 has the ordered edit table,
  and this runbook's §6 records what it produced the first time.
