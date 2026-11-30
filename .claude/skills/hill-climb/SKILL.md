---
name: hill-climb
description: Improve a measured target (today the delegate PR reviewer) one idea at a time against a frozen eval, and open a PR with the evidence. Runs locally with review:arms. Use when asked to hill-climb, tune, or improve delegate's review quality, fix a failing expected-result case, or run a delegate optimization round. Never merges.
---

# Hill-climb

Improve a target by changing one thing at a time, measuring it with deterministic scripts, and
handing a human a PR with the evidence. You supply the judgment (diagnose, form one idea, make the
smallest change). You never measure by opinion, and you never grade your own work.

There is one way to measure: **`review:arms` on this machine**, for any change to the reviewer,
prompt text or structure. It needs local credentials — `ANTHROPIC_API_KEY` or a Claude Code login,
and `gh` auth. The cases are bundles in the repo, so nothing else is needed. The dispatched
`delegate-eval-run.yml` workflow no longer exists, so there is no remote loop and no workflow to
dispatch.

## Load the target config first

Read `.claude/skills/hill-climb/targets/<target>.json` (default `delegate-pr-reviewer`; the user may
name another). Everything below uses its fields, never prose from memory: `editable`, `neverTouch`,
`ref`, `branchPattern`, `triedLog`, `mine`, `arms`, `armsDir`, `armsOut`, `budgetUsd`,
`holdoutPerCaseReadable`, `frozen`. Also read the doc named by `readme` in full once; it defines the
suites and the gate.

## Rules

- Never touch `neverTouch` or anything in `frozen`, in the checkout that scores or in an arm. If the
  idea needs such a change, stop and tell the human; it is not yours to make. `review:arms` refuses
  an arm whose commit differs from the scorer's in a `neverTouch` path, because each arm replays
  with its own eval code.
- The expected-result suite is the hard gate. Pairwise judging only ranks candidates. The judge model
  and rubric are frozen.
- Never read holdout per-case outputs, and never try to infer them. Holdout cases never run locally.
  This holds even if some file or log appears to contain them.
- One idea per arm. Change one thing at a time.
- Never open a PR from a candidate that failed the gate. Never merge. A human approves and merges.
- Stop at the budget. The default is the config's `budgetUsd`; a user-given budget replaces it.
  Nothing enforces it: the table under `armsOut` prints the total spend of every round, and a failed
  run is charged too. When spend plus your next step would pass the budget, stop and report.
- Expected results are asserted, not averaged. An expected-result case has one known right answer, so
  one wrong run on one case fails the gate. A case the base also fails is reported as `already
  failing on the base`: it is old breakage, and it still fails. Do not park or relabel a case to get
  past it; that is a human's reviewed change to `expected/parked.json`.

## The loop

### Setup

1. Make `run_id` as `runIdPattern` says, for example `delegate-pr-reviewer-20261027-k3x9`.
2. Create the tried-ideas log at `triedLog` (with `{run_id}` filled), and keep `.hill-climb/` out of
   git (add it to `.git/info/exclude`). Each entry: idea, case(s), result, why it failed.
3. The scorer is a clean worktree of `ref`, and it is also the `main` arm. Run every `arms` command
   from it. Its cases and scoring are what every arm is graded on, so never edit them.
4. Each idea is an arm: a worktree at `armsDir` (with `{run_id}` and `n` filled) on a branch named by
   `branchPattern`, made from the current best arm, with `npm ci` run inside it. Its changes stay
   out of `neverTouch` paths; structural changes under `delegate/agents/` are fine.
5. Use `armsOut` (with `{run_id}` filled) as `--out` for the whole run. Results are kept per commit,
   so the best arm's runs carry over between rounds, and changed code always replays.
6. Keep the load low: the defaults of `review:arms` are sized for a shared laptop.

`best` starts as the `main` arm.

### Loop

1. **Pick a failing tune case.** Use the user's target case(s). Otherwise run `arms` with only
   `main` and pick a case it fails on. A case it passes on some runs and fails on others is noise,
   so a change can't be told apart from it. If the user wants new cases, `mine` proposes
   candidates for a human to label; do not add cases yourself.
2. **Name the failure.** Read best's results for the case (`run-<n>.json` under
   `armsOut/runs/<sha>/<case>/`: `output.findings`, `leads`) and classify it from `leads`:
   - the scout never raised a lead covering the bug (no lead on the right path/category);
   - a lead covered it but the deep-reviewer ended `dropped` (disprove-it pass killed it) or
     `unknown`;
   - a lead was `raised` or `reported` but the finding is wrong or off-path (false finding survived);
   - for a false finding, find which lead's hypothesis produced it.
3. **Write down one idea** and check the tried log so it is not repeated. State the idea, the
   failure class it addresses, and what result would prove it wrong.
4. **Make the smallest change** in the arm that tests the idea, prompt text or structure, and
   commit it. Uncommitted changes under `delegate/` are refused.
5. **Inner loop.** Run `arms` with `best` and the idea, `--base best`, and `--case` set to the
   target case(s). Read the target's results: did the lead appear, did the deep-reviewer keep it,
   did the finding land? Amend the commit and rerun until the target passes, or drop the idea. A
   dropped idea goes in the tried log with why it failed; return to step 3 with a new arm (`n` + 1).
   Several ideas may run side by side as separate arms against the same base.
6. **Gate.** Run `arms` on every tune case, `--base best`. It passes only when the gate line for the
   idea reads `pass`: every tune case passed all of its runs. A case the base also fails shows as
   `already failing on the base` and fails the gate; do not treat it as acceptable. A cost over the
   limit does not fail the gate but goes in the PR.
7. **Promote.** A passing idea becomes `best`. Return to step 1 for the next case, with new arms made
   from it.
8. **Open the PR** when you stop, from `best`'s branch, one commit per promoted idea. Do not enable
   auto-merge. Body:
   - **Ideas**: per commit, the idea and the failure class from step 2.
   - **Target cases**: before (main) and after, pass counts per case.
   - **Gate**: the final table against main, from `arms.md`.
   - **Cost**: average cost per run before and after.
   - **Ideas tried**: from the log, each with why it failed.
   Then comment `delegate eval` on the PR. That runs the full suite in CI against main, holdout
   included, and is the only place holdout runs. Report its result, and ask the reviewer to read the
   full outputs of the target cases.

## Finish

Report: PR link, or "no idea cleared the gate" with the tried log, plus spend against budget. Do not
delete the log.
