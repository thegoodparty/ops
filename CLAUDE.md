# Ops

Operations tooling and AI agent infrastructure for GoodParty's Serve product.

## How to use this file

This is the map, not the manual. It carries repo-wide facts and points at
the detailed docs. **Read the nearest `CLAUDE.md` to what you are changing**
rather than loading everything: `delegate/` and `deploy/` each have their
own.

## Repo Structure

- `delegate/` — PR-review bot on the Vercel AI SDK. Its `delegate/framework/` harness is being replaced by the proposed internal agent framework below; the review logic, dispatch and gating stay.
- `agents/`, `evals/` — **planned, not created**: the proposed internal agent framework (one file per agent, a directory of cases per agent). Design in [`docs/internal-agent-framework.md`](./docs/internal-agent-framework.md). Nothing exists under either path yet.
- `scripts/` — Operational automation scripts, run via `npm run script <name>`
- `utils/` — Shared utilities (Grafana log search, People API client)
- `deploy/` — Pulumi IaC for AWS infrastructure (ECS, Lambda, etc.)
- `deploy-org/` — Pulumi IaC for organization-level resources (OUs, member accounts)
- `deploy-workbench/` — Pulumi IaC for the contents of the `goodparty-workbench` account
- `deploy-infrastructure/` — Pulumi IaC for the contents of the `goodparty-infrastructure` account
- `agent-swarm/` — the self-hosted swarm that runs Delegate in Slack. Scripts, skills, schedules and config go into it through Slack, not a PR here; see `agent-swarm/README.md`
- `.github/workflows/` — CI/CD and scheduled automation

## Repo-wide facts that will bite

**There is no prettier config.** No `.prettierrc`, no `prettier` key, and
`main` is not prettier-clean. Do not run `prettier --write` here: it applies
defaults this repo does not use and reformats files nobody touched.

**Tests are `node --test` via `tsx`**, files named `*.test.ts`. Run the
whole suite with `npm test`. Paid delegate replays use Vitest in separate
`*.eval.ts` suites. See [PR-reviewer eval](delegate/review/eval/README.md).

**Commit with `--no-verify`.** Explain *why* in PR bodies, not what. No
"test plan" section, no Co-Authored-By.

**Nobody holds standing AWS admin.** `AdministratorAccess` comes only from
membership in the `Admins` group, which is granted for 1 to 4 hours by
`/breakglass` in Slack and approved in `#sensitive-access-requests`. A step
that needs an admin session is a human running `/breakglass` first, never a
request for a standing grant. How it works:
[`docs/sheriff.md`](./docs/sheriff.md).

**Plans and step status.** A `docs/` file with a numbered implementation plan
is a spec, frozen when it merged: do not edit its checklist to record progress.
Status is derived from the PRs that name the step, so an implementation PR
carries, each on its own line in the body:

```
Plan: docs/<plan>.md
Step: 3
```

`Plan:` is what the gate reads. `Step:` only advances a step's status, and
omitting it fails silently. ClickUp carries only what git cannot express. See
decision 11 of `docs/plan-gated-merges.md`.

## Review and approval

Who has to approve a PR here depends on the path, and two paths differ now. The
default branch requires one approving review plus code-owner review.
`.github/CODEOWNERS` **owns every path by default**: `*` is its rule, so a human
on `@thegoodparty/gp-contrib` must approve everything except what the opt-out
list leaves unowned. A path with no owner satisfies the code-owner half
vacuously, and the opt-out list is deliberately as short as it is.

Four Pulumi trees are de-owned under step 6 of `docs/plan-gated-merges.md`,
so a `delegate-reviewer[bot]` approval can merge a PR that touches only them,
when it names a plan merged to `main` and the change is consistent with it:
`deploy-workbench/` (de-owned 2026-10-29, ahead of the evidence bar the plan
set), and `deploy/`, `deploy-org/` and `deploy-infrastructure/` (de-owned
together on 2026-10-30). The plan records what the evidence does and does not
show, that the bar was not met for any of the four, and the tripwire.

`deploy/` is de-owned **except for a named carve-out**, so that the bot cannot
approve a change to its own logic or authority. These stay human-owned:
`deploy/components/worker.ts` (image binding, gating mode, record bucket),
`deploy/components/webhooks.ts` (the dispatcher, and `iam:PassRole`),
`deploy/index.ts` (the wiring), `deploy/deploy.sh` (the only place the worker
image is set), `deploy/delegate-secret.ts` (the secret key list), and
`deploy/components/ci-roles.ts` with `ci-roles/policies.ts` (delegate-path
IAM). In `deploy-infrastructure/`, `delegate-bedrock.ts` and its test stay
human-owned too: they define who may invoke delegate's Bedrock profiles. The
rest of `deploy/` -- `Pulumi.yaml`, the identity center, the bifrost
readers, the other components -- is infrastructure, and bot approval of it is
accepted on purpose. The carve-out lines sit after the owner-less `/deploy/`
line in `.github/CODEOWNERS` because the last match wins, and
`delegate/review/codeowners.test.ts` pins both the paths and that order.

`deploy-workbench/` has a **second carve-out of the same kind**, added
2026-12-10 by step 5 of `docs/foundry-backup-provider.md`. The Azure provider
is configured on the gateway and deliberately unreachable by a managed key,
and the thing that has to survive a merge is the small set of files that
decides which `provider_configs` a managed key is given: the `bifrost/`
directory (the validator, `UNMANAGED_PROVIDERS`, the template and overrides
documents, the mint and janitor cores), `deploy-workbench/governance-parameters.ts`
and the `scripts/preflight-governance.ts` preflight (the two callers), the two
Lambda modules, `deploy-workbench/index.ts` (the only call site), and the tests
that pin what those publish. The directory itself is still de-owned; the rest
of the tree is unchanged. Without it, two bot-approved PRs -- delete the
refusal, then add `azure` to `governance-overrides.json` -- would give every
managed key Azure with no human in either.

Every other path -- this file, `docs/`, `delegate/`, `.github/`, `utils/`,
`scripts/`, anything else -- still needs a human on `@thegoodparty/gp-contrib`,
and a PR that touches one of them puts the whole PR back under human review.

The opt-out list in `.github/CODEOWNERS` is also the only mechanism that grants
the bot authority to approve, and adding an entry to it is a security change
that needs a human.

**A human on `@thegoodparty/gp-contrib` must approve** every other path, `docs/`
included. The owned entries worth naming, because the file being edited does
not obviously reach a credential:

- `.github/`, `delegate/` — the trees that define CI and the reviewer itself
- `utils/`, `scripts/`, `run-script.ts` — these look like library and tooling
  code but are reached by IaC and by a credentialled workflow. See below.
- `package.json`, `package-lock.json`, `tsconfig.json`, `.dockerignore`

Keep changes that need a human in their own PR: one file under an owned path
pulls the whole PR into human review.

**The non-obvious part.** Some owned paths are owned because something
outside their directory reaches in, and you cannot see it from the file:
`deploy/components/identity-center/policies.ts` imports its permission-set
resource ARNs from `utils/bedrock-models.ts` and its account ids from
`utils/accounts.ts`; `deploy-workbench.yml` runs
`scripts/enable-bedrock-models.ts` under a deploy role; and `run-script.ts`
dynamically imports anything in `scripts/`. Before you assume a file is
harmless, check what executes it, or what reads it.

The same applies to CI. `deploy.yml` runs everything that executes repository
code — `npm test`, which is `tsx --test` over every `*.test.ts` file — in its
own `test` job, which holds no credentials and no `id-token: write`. The
`deploy` job installs and builds (neither executes repository code) and only
then assumes a role carrying `AdministratorAccess`. Do not move a step that
runs repository code into the credentialed job: the role's OIDC trust keys on
the workflow file, so a test running inside `deploy.yml` can mint a token that
workflow is believed for.

All of this is explained at length in `.github/CODEOWNERS`. Read it before
adding a path to the opt-out list; scope by directory, not by file.

## Scripts

Scripts are standalone TypeScript modules in `scripts/`, each exporting a default async function. Run with:

```bash
npm run script <script-name>
```

Environment variables for scripts live in `scripts/.env` (see `scripts/.env.example`).

## Delegate

The delegate system runs `pr-reviewer`, the agent behind the required
`pr-reviewer` check, triggered by GitHub webhooks. The Delegate persona in Slack
is `agent-swarm/`, not this. Architecture:

```
GitHub webhook → Lambda (webhook handler) → ECS Fargate task → review/run.ts + AI SDK → review and status on GitHub
```

### Key directories

- `delegate/framework/` — Agent execution engine (being replaced by the proposed internal agent framework; see [`docs/internal-agent-framework.md`](./docs/internal-agent-framework.md))
- `delegate/agents/` — Agent definitions (`pr-reviewer` and its subagents)
- `delegate/lambdas/` — Lambda webhook handler with GitHub signature verification, ECS dispatch
- `delegate/worker/` — Fargate container entrypoint, GitHub App auth, Dockerfile. The entrypoint enforces a hard wall-clock deadline (`AGENT_DEADLINE_MS`, default 45m) that aborts the agent and exits the task — ECS has no native per-task timeout, and the SDK's `maxTurns`/`maxBudgetUsd` caps only fire between turns, so a hung tool call would otherwise run forever. The entrypoint runs only `pr-reviewer` and rejects any other job. It checks out the PR's repo at the exact reviewed head SHA at `/app/review` before the agent starts, so the agent never clones mid-run — repo-agnostic, and the head SHA is resolved from the live PR on the re-review path where dispatch omits it.
- `delegate/review/eval/` — expected-result eval for the pr-reviewer: every case is a bundle in the repo, replayed from any checkout and scored against a known right answer, with `delegate eval` on a PR posting the gate as a comment via `.github/workflows/delegate-eval.yml`. See `delegate/review/eval/README.md`.
- Improving the reviewer: change one prompt at a time and measure it through the gate, never by feel. Run it locally with `npm run -s review:arms`; there is no dispatched workflow any more. The loop is in [`.claude/skills/hill-climb/SKILL.md`](./.claude/skills/hill-climb/SKILL.md) and the how-to is [`docs/hill-climbing.md`](./docs/hill-climbing.md).
- `delegate/review/` — the deterministic half of `pr-reviewer`. The agent only reads code and emits a structured review (`schema.ts`: findings + summary + a required `humanApproval` answer, or `failed`); everything that touches GitHub or AWS lives here. `run.ts` is the sequence: S3 lock per `(pr, sha)` → build the agent's input bundle (`bundle.ts`: PR metadata, locally computed diff, the bot's own prior findings from S3) → run the agent with an allowlisted environment (no credentials), only Read/Grep/Glob plus a read-only git MCP tool (`git-tool.ts`), and a PreToolUse hook that denies any file path outside the checkout (so `/proc/<pid>/environ` of the worker is unreachable) → validate the output → derive the verdict (`gates.ts`: approve iff zero findings; who may merge is GitHub's job via classic branch protection on `main`) → anchor every finding to a diff line (`anchors.ts`: snap or clamp into the nearest hunk; a path outside the diff is dropped but still blocks approval; the body carries the verdict and the reasoning, never a finding) → post one review pinned to the reviewed sha, set the `pr-reviewer` status on that sha, dismiss the approval if the tip moved during the run → write the `ReviewRecord` to `s3://delegate-reviews/reviews/<repo>/<pr>/<sha>/<runId>.json`. A finding is a blocker by definition. The human approval answer is stored for evals and does not affect the verdict; when it asks for a human, `body.ts` adds one experimental note above the run footer with the reason quoted as inert text (a code span, so nothing in it renders), and `false` or an absent answer adds nothing. When the bundle includes a plan, the model schema also requires a `planConsistency` answer. Thread state on GitHub is never an input: a prior finding stays open until the agent stops finding it, and the poster un-resolves a human-resolved thread whose finding is still present. A schema failure or subagent failure is a run failure (`error` status, failure comment, `review_failed` event), never a partial review.
- Agents run in the SDK's isolation mode (no `settingSources`), so CLAUDE.md is NOT auto-loaded. `pr-reviewer` deliberately stays isolated: it reads a repo's CLAUDE.md via the Read tool as reference to review *against*, rather than injecting it as system instructions — otherwise a PR could edit CLAUDE.md to steer the verdict (prompt injection). For the same reason the PR title and body reach it wrapped in `<untrusted>`, and author comments and replies do not reach it at all; author pushback on a finding goes to a human reviewer, who approves instead of the bot.

### Environment

Delegate secrets are stored in AWS Secrets Manager under the key `DELEGATES`. See `delegate/.env.example` for the required keys.

## Deploy

Infrastructure is managed with Pulumi (TypeScript) and deployed via GitHub Actions.

- **Stack:** `organization/ops/ops-dev` (single environment; the name is a
  holdover — resources are tagged `Environment: infra`, not `dev`, because
  `EngineerAccess` grants blanket mutate on `dev`-tagged resources. Renaming
  the stack needs a state migration and is out of scope for now.)
- **Backend:** `s3://goodparty-iac-state`
- **Region:** us-west-2
- **Second account, in progress:** a `goodparty-workbench` child account for
  developer inner-loop tooling (coding agents against Bedrock). Adds two Pulumi
  projects to this repo, each with its own scoped CI role: `deploy-org/`
  (stack `organization/org/main`, role `github-actions-org-deploy`, deployed by
  `.github/workflows/deploy-org.yml`) for organization-level resources, and
  `deploy-workbench/` (stack `organization/workbench/main`, account
  024901689212, role `github-actions-workbench-deploy`, deployed by
  `.github/workflows/deploy-workbench.yml`) for the new account's contents.
  `deploy-workbench/` is the one project whose provider points at a different
  account than its credentials, so every resource there must name the
  provider explicitly; the default provider is disabled to enforce it.
  Design, rationale, staged plan and progress checklist:
  [`docs/workbench-account.md`](./docs/workbench-account.md). Read that before
  touching `components/identity-center.ts`, the deploy role, or anything
  account-related.

### What gets deployed

- ECS Fargate cluster + task definition (1 vCPU, 4GB RAM) for running agents
- Lambda Function URL as the webhook endpoint (no auth, GitHub signature verification in-handler)
- CloudWatch log group for agent execution logs
- IAM roles for ECS execution, task, and Lambda
- IAM Identity Center permission sets and account assignments
- `ama.goodparty.org` HTTPS redirect for all-hands. Change the Mentimeter destination in `deploy/components/ama-redirect.ts`; the Ops deploy manages the CloudFront distribution, certificate, and DNS records.

### CI/CD

On push to `main`, the GitHub Actions workflow:

1. Type-checks with `tsc --noEmit`
2. Bundles the Lambda handler with esbuild
3. Compiles the worker TypeScript
4. Builds and pushes a Docker image to ECR
5. Runs `pulumi up` via `deploy/deploy.sh`

PRs run type-checking and builds but skip the deploy step, and run
`pulumi preview` for `ops`, `org` and `workbench` under the scoped read-only
`github-actions-pulumi-preview` role, posting one comment per project per run.
Read [`docs/pr-previews.md`](./docs/pr-previews.md) before touching
`deploy/components/ci-roles*`, the `deploy.sh` scripts, or PR-triggered
workflows; it records the role, its threat model, and how to run a preview
locally under `gp-readonly`.

Narrowing the shared deploy role's trust for the other repositories that
assume it, and sizing roles for their PR-triggered workflows, is a separate
plan:
[`docs/deploy-role-trust.md`](./docs/deploy-role-trust.md). Read it alongside
the above before editing `githubActionsPulumiDeployTrust`.

**Do not add a CI role per workflow** (decided by swain, 2026-11-12). There is
one pull-request role, `github-actions-preview-deploy` (omni `pull_request`
runs), and one deploy role, `github-actions-pulumi-deploy` (`main` and
production-environment runs). A new workflow assumes one of them. If it needs
more access, widen that role's policy, moving to a managed policy when the
inline one is near the size limit. The other roles in
`deploy/components/ci-roles.ts` predate the rule; "One deploy role, one
pull-request role" in `docs/deploy-role-trust.md` lists them.

## Build Commands

```bash
npm run build          # Bundle Lambda handler and compile delegate TypeScript
```
