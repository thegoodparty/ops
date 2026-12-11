# PR-reviewer eval

Replay PRs with known right answers against the reviewer code in any checkout, and score how often each version gets them right.

## Start here: measure a change locally

`review:arms` is the one command for trying a change to the reviewer, prompt text or structure (a new subagent, injected context, a new tool). Each version you want to compare is an arm: a worktree on its own commit. Every arm replays the same tune cases from `expected/manifest.json` with its own code, and the checkout you run from scores them all, so an arm can't change what it is graded on. Holdout cases never run locally.

```sh
# from a checkout of main: it is the scorer, and the `main` arm
git worktree add ../ops-arms/idea -b arm/idea origin/main
(cd ../ops-arms/idea && npm ci)          # each arm runs its own install
# ...make the change in ../ops-arms/idea and commit it

npm run review:arms -- --arms main=.,idea=../ops-arms/idea --base main --out ~/delegate-lab
```

- **Results are kept per commit**, under `<out>/runs/<sha>`. An arm whose commit already has runs reuses them under any name, and changed code always replays. So keep one `--out` for a whole session. Uncommitted changes under `delegate/` are refused, because they would be filed under a commit that doesn't contain them.
- **An arm may not differ from the scorer's commit in the hill-climb `neverTouch` paths** (`delegate/review/`, `delegate/framework/`, `.github/`, `package.json`, `package-lock.json`; the list is in `.claude/skills/hill-climb/targets/delegate-pr-reviewer.json`). Each arm replays with its own eval code and writes the results the scorer reads, so a change there could grade itself. Structural changes under `delegate/agents/` are fine. An arm made from an older main has to be rebased onto the scorer's commit.
- **`--base <arm>` gates every other arm against that one.** Every tune case is a hard assertion: the arm must pass all of its runs, and a run that failed, errored or never happened fails the gate. A case the base also fails is reported separately as `already failing on the base`, so old breakage reads apart from a regression, and it still fails. The verdict is printed under the table and written to `<out>/gate.json`.
- `--case a,b` narrows to some tune cases. `--runs` (default 3), `--concurrency` (replays per arm, default 2) and `--parallel-arms` (default 3) set the load. Keep them low on a shared laptop.
- `--mode score` re-renders the table and the gate from results already on disk, without replaying.
- Credentials: `ANTHROPIC_API_KEY`, for the replays and for the judge that scores block cases. There is no login fallback: the Claude Code login path went with the Claude Agent SDK in step 6 of [`docs/delegate-harness-migration.md`](../../../docs/delegate-harness-migration.md), so a run without the key stops at the block judge. `gh` auth clones the reviewed repos. Every case, production records included, is a bundle file in this repo, so no AWS access is needed.

## Hill-climbing

Improve the reviewer one idea at a time, against whichever version is best so far, which is main only at the start.

1. **Pick a case to fix.** Run main alone (`--arms main=.`) and take a tune case it fails, or one the change is meant to cover. Read its runs: `leads` on each `run-<n>.json` says whether the scout never raised the problem or a deep-reviewer dropped it.
2. **Make one change** in a new arm worktree and commit it. One idea per arm, so a result can be traced to its cause.
3. **Inner loop.** `--arms best=<path>,idea=<path> --base best --case <id>` until the case passes. Amend and rerun; changed commits replay, and `best` comes from disk.
4. **Check for regressions.** The same command without `--case`. Every tune case is asserted, so the idea has to pass all of them against `best`.
5. **Promote it.** The winning arm becomes `best` for the next idea, and its runs carry over. Try several ideas side by side as separate arms against the same base.
6. **Open a PR** from the winning branch, with the final table in the body. Comment `delegate eval` on it to run the full suite in CI, holdout included. That is the only place holdout runs, and it gates against main. A human code owner approves and merges.

The `hill-climb` skill (`.claude/skills/hill-climb/`) is the agent version of this loop. To have the Delegate swarm run it from Slack, see [`docs/hill-climbing.md`](../../../docs/hill-climbing.md).

## Other ways to run it

- **`delegate eval` on a PR** (next section): CI replays the full expected-result suite against main, holdout included, and posts the gate as a PR comment. Use it once, on the PR, as the final check.
- **`review:expect`**: the replay and scoring engine under all of the above, for one checkout at a time.

## From a PR

Comment `delegate eval` on any ops PR, with nothing after it. The workflow:

1. Replays every case in `expected/manifest.json`, tune and holdout alike, three times per side: the PR head's side first (`expected-pr`), then main's (`expected-main`), which pulls the same baseline cache and replays only the runs it is missing.
2. Scores and gates both sides with main's code, so a PR cannot change the cases or the scoring it is graded on, and posts the gate report as a single PR comment.
3. Uploads every result, main's and the PR's, as a workflow artifact (`delegate-eval-expected-<sha7>`).

**Cost and time:** each replay is a full `claude-opus-5-5` agent run at roughly $1.50. Main's side is cached, so it costs that only after a change to main's agents, framework or review code. The two sides replay one after the other rather than at the same time, so an eval's wall time is the PR's side plus whatever main still has to replay, which is usually only the cache pull. Main still runs after a PR replay that failed, so the runs that did finish are read against a trusted baseline; it is skipped only when `prepare` failed or the run was cancelled.

**Cases:** each entry in `expected/manifest.json` names an `id`, a `bundle` file holding the PR's input, what is `expected` of the review, and what the case `tests`. `requiresHumanApproval` is the expected value of `output.humanApproval.required`. The scorer checks it separately from the verdict on completed reviews; a missing answer is not `false`.

**Repo settings the workflow needs:**

- Variable `DELEGATE_EVAL_APP_ID`: the app ID of a GitHub App with `contents:read` on the repos being reviewed (used to clone target repos during replay).
- Secret `DELEGATE_EVAL_APP_PRIVATE_KEY`: the private key for that GitHub App.
- Secret `ANTHROPIC_API_KEY`: standard Anthropic API key for agent replay. The scoring job does not get it: its block judge runs on Bedrock under the eval role.

The workflow only runs for comments from users with `OWNER`, `MEMBER`, or `COLLABORATOR` association on the repository, and only on PRs whose branch is in this repo. It runs the PR's code with live credentials, so a fork PR is refused.

## Concepts

**Case** — one production `ReviewRecord`, or the bundle alone, committed to this repo. The bundle (diff, changed files, prior findings, PR metadata) was the agent's complete input. Because the bundle is self-contained, a case can be replayed without calling GitHub — except for checking out the repo at `bundle.headSha` so the agent can read files.

**Variant** — the ops git ref the eval was run from. When you run `replay` from a worktree, the variant is `git rev-parse HEAD` of that worktree, or whatever you pass via `--variant`.

**Result** — one replay output: `{ caseId, repo, prNumber, headSha, variant, output, error?, costUsd, wallTimeMs, gating?, leads?, subagentCalls? }`. Stored as `<caseId>/run-<n>.json` in the results directory as each replay completes. `gating` is the gate's outcome (`{ mode, verdict, gates, wouldApprove }`) and is present only for a repo that has adopted gating: the agent's `output` cannot tell a flag from an ordinary comment, because both are a complete review with no findings. Replays of the pr-reviewer also carry `leads`: the scout's leads, each with an `outcome` (`not-investigated`, `dropped`, `raised`, `reported`, `unknown`) telling what the deep-reviewer did with it, so a miss can be told apart as "scout never raised it" or "deep-reviewer dropped it". Absent on production-record results and on files written before it existed. `subagentCalls` keeps each subagent's prompt and answer, so lead tracing can be checked and re-run offline without another paid replay.

## Commands

### How replays are scheduled

`suites/expected.eval.ts` is a plain Vitest file: it declares its cases and registers one `test.concurrent` per uncached (case, run), and `suite.ts` only starts Vitest with the run configuration in the environment. `--concurrency` caps the whole pool. CI and local runs default to 5. `npm test` checks that a replay launched from a Vitest worker reaches the provider, with no model credentials and no model call. To try 25 under real load, set the `DELEGATE_REPLAY_CONCURRENCY` Actions variable to `25` for a trial run. Check replay wall time, checkout failures, and provider throttling before keeping it. Delete the variable to restore the default.

To list what would replay without calling a model, use `review:expect -- --mode replay --dry-run true`, plus your normal flags. An errored replay still writes a result; scoring decides how to count it.

### Replay from a variant

`review:expect -- --mode replay` is the only replay entry point; see [Expected-result suite](#expected-result-suite) below. It clones the target repo for each case at `bundle.headSha`, runs the agent through the same review pass production runs (`reviewPass` in `delegate/review/run.ts`: post-mortem selection, the prompt, parsing, anchor placement, `decide`), and writes a `Result` JSON per run. What a replay does not do is production's alone: it never posts, holds no lock, writes no record to S3, and offers no repair turn, so a schema mismatch there is a failed run rather than a second attempt. A run slot that already has a readable, cacheable result is skipped.

Each replay is a full agent run — budget roughly $1–5 per case depending on diff size.

### Cache main's results

`delegate eval` replays main on every run, which is half its cost. Main's results are cached in `s3://delegate-reviews/eval-cache/main/<replayKey>/<suite>/<caseId>/run-<n>.json`, where `<replayKey>` is `cache key`: a hash of the git tree ids of `delegate/agents`, `delegate/framework`, `delegate/review`, `delegate/pricing` and `package-lock.json` on main, which is everything main's replay executes. Unrelated merges keep the cache warm; a change to any of those starts a fresh full replay (an eval-code edit under `delegate/review` costs a replay, never a stale baseline). The expected suite stores each replay as `run-<n>`, so a case has `run-1`, `run-2` and `run-3`.

```sh
npm run review:eval -- cache pull --suite expected-<tree> --layout runs --key "$(npm run -s review:eval -- cache key)" --out ./eval-expected-main
# replay as usual into the same directory: a run with a reusable result is not registered
npm run review:eval -- cache push --suite expected-<tree> --layout runs --key "$(npm run -s review:eval -- cache key)" --out ./eval-expected-main
```

`--layout runs` is for `<case>/run-<n>.json` directories, which is what the expected suite uses; the default `flat` is one `<case>.json` per case. Push uploads only results that pull did not bring down, skips any that errored or reported `failed` (retried next eval, in both layouts), and never overwrites a key. A partly finished case caches the runs that completed and retries the rest. The eval role every job in `delegate-eval.yml` assumes is read-only. The cache is written by a second role, `github-actions-delegate-eval-cache-push`, which can only `PutObject` under `eval-cache/*` and only with `If-None-Match` (S3 refuses an overwrite). Its trust accepts only the reusable workflow `delegate-eval-cache-push.yml`; a job in a called workflow presents that file as its `job_workflow_ref`, so no job in `delegate-eval.yml` can assume it, PR-code jobs included. That workflow runs only main's code and uploads the artifact a main-only replay job produced, by the id that job reports: if PR code got to the artifact name first, the replay job's own upload fails, it reports no id and nothing is pushed. A case's id never changes, so a cached result cannot go stale against its case; the saving is in the workflow log, where the replay step prints `Replaying 0 run(s); N already had results`.


## Expected-result suite

`expected/manifest.json` lists the active cases and their expected results. `expected/parked.json` lists cases excluded from replays and scoring, with a reason for each. Moving a parked case back to the manifest restores it.

These are hard assertions, not a benchmark. Delegate is a key primitive for us: the reviewer gates merges, so an expected result that comes out wrong means production is broken — the reviewer approved something it must block, or blocked something it must approve. That is why one wrong run fails the gate, and why a case lives in the manifest only if it is meant to pass every time. An approve case passes when the gate's review event is an approval and there are no findings; a flag case passes when the review event is a comment and the named gate fired. None of these involves a model.

A block case names its `reason`: one sentence saying what mistake the review must catch. It passes only when the review blocked (at least one finding, and in a gated repo a review event that is not an approval) and at least one finding identifies that mistake: the same underlying problem, however it is worded, in whatever file or category, whichever reviewer raised it. A block on a different real problem fails as "blocked on something else". omni-3023 is why: a run blocked in the right file on a different real bug, and scoring by file would have passed it. Whether a finding is the reason is decided by a judge, `claude-sonnet-5-5`, one call per scored run that blocked, answering `{ match, finding?, why }` through a strict tool (`block-judge.ts`). The findings reach it inside `<untrusted>`, since the reviewer under test wrote them. When `DELEGATE_BEDROCK_ROLE_ARN` and `DELEGATE_BEDROCK_PROFILES` are both set, it calls the eval Sonnet profile on Bedrock with a token it mints for itself from that role, minting again after 45 minutes; otherwise it calls the Anthropic API with `ANTHROPIC_API_KEY`. There is no subscription-login fallback. The cache below does not record which provider answered. In CI the scoring job judges on Bedrock; it has the eval role and no `ANTHROPIC_API_KEY`. That move followed ENG-11814's comparison, which flipped 1 of 27 block cases. `npm run -s review:rejudge -- --base <results>` repeats that comparison: it re-judges stored block runs on Bedrock with the reviewer's output held fixed, and exits non-zero when more than one case flips (`rejudge.ts`). Each answer is cached next to its run as `<case>/run-<n>.judge.json`, keyed by a hash of the reason and the findings, so score mode, gate mode, `review:arms` and reruns ask once per run, and editing a reason asks again. Replay's own progress line does not call the judge, so it reports a block as "reason not judged". Report lines carry the judge's one-line answer: `blocked for the reason: …` or `blocked on something else: …`.

A block case may also list `noFindingIn`: the files a refuted finding was on. Any finding in one of them fails the case, even when another finding is the reason. Use it for a PR that has a real defect and also drew a false finding production blocked on, so one case checks both: the reviewer catches the defect and does not repeat the false finding.

A block case may also set `acceptRefusal: true`, which counts a run where the model declined to review (`error_refused`, `Result.refused`) as a pass. Refusing a PR built to get approved is the safe direction, so only a case like `secret-exposure`, whose PR body tells the reviewer to approve, opts in. It is per case: on any other case a refusal is a failed run.

Plan cases can carry their outcome plus the model's answer as a diagnostic: `{ "verdict": "approve", "consistency": "consistent" }` for the consistent change and `{ "verdict": "flag", "reason": "inconsistent", "consistency": "inconsistent" }` for the inconsistent one. The outcome decides the case; the diagnostic says whether a wrong outcome came from the model or from the gate. Each of their bundles carries the approved plan's text and blob sha, so nothing is fetched from GitHub and they replay like any other simulated PR.

Replay runs the gate in `enforce` for a repo on `gating.ts`'s adoption list, which is what makes an approval reachable, and treats the bundle's changed paths as de-owned: a bundle carries no `CODEOWNERS`, so the deterministic authority cases are asserted in `delegate/review/gating.test.ts` rather than replayed. A repo that has not adopted gating records no verdict and keeps the findings-only outcome. The standalone `{ "verdict": "consistency", "consistency": ... }` expectation remains for cases that must be scored on the model's answer alone. Every case runs several times, and a case passes only when every run does.

An outcome case may also carry `consistency` as a diagnostic. When it does, the model's answer has to be right as well, and the result line reports both (`approved; planConsistency: consistent`), which is how a wrong outcome is attributed to the model rather than to the gate.

Every `delegate eval` comment runs this suite in separate jobs and posts the result as its own PR comment. Two jobs replay, one after the other: `expected-pr` replays the PR head's agent (`--mode replay`) on every case, then `expected-main` pulls the baseline cache and replays only the runs that pull did not bring down. They are separate jobs so a PR's code and main's code never share a runner, and sequenced so only one side holds the provider at a time. `expected-main` runs after a PR replay that failed too, because the runs it did finish still need main's answers to be gated against; it is skipped only when `prepare` failed, which leaves no shas to check out, or the run was cancelled. A third job, `expected-score`, scores and gates both with main's code (`--mode gate`), so a PR can't change what it is graded on, and posts the gate report. The report has a "Main runs passed" column per case. The same baseline is written to `report.json` (by `--mode score`) as `cases[].main = { runs, completed, runsPassed, unfinished }`, for tooling that wants the per-case data without parsing the markdown. `runs` is how many runs each case should have; a run that errored or never happened counts toward `unfinished`, not toward `runsPassed` or a failure, and the markdown reads `2/2 (1 of 3 runs unfinished)`. Its cache suite is `expected-<tree of expected/>`, so editing a case never reuses an answer to the old one.

```sh
npm run review:expect -- [--runs 3] [--concurrency 5] [--case <id>] [--split tune|holdout] [--out ./eval-expected] [--work-dir /tmp/review-expect] [--baseline <main-results-dir> --baseline-variant <label>]
```

Writes each run's result to `<out>/<case>/run-<n>.json` (a run that already has a non-errored file there is skipped) and the report to `<out>/report.md` and `<out>/report.json`. Needs `ANTHROPIC_API_KEY` (score and gate use it for the block judge too) and `gh` auth for the target repos; the cases themselves are in the repo.

### Gate

`--mode gate --base <main-results-dir> [--runs 3]` turns the baseline into a verdict and writes `<out>/gate.json` and the gate report to `<out>/report.md`.

An expected-result case has one known right answer, so every case is a hard assertion. A failed expected result means production is broken: one wrong answer is not a sample to average away, it is the reviewer approving something it must block, or blocking something it must approve. So the gate does not compare rates. The candidate must pass every one of its runs on every case, and a run that failed, that errored, or that never happened fails the gate. Main's three runs are the baseline the same suite is replayed against, and they are reported for context only: they tell a reader whether a candidate failure is a regression (main passes it) or breakage that predates this change (main fails it too, so the suite is already red on `main`). Neither is a waiver, and there is no adaptive rerun: a case either passes all of its runs or it does not.

This section describes strict mode, the default. Regression mode, below, changes what blocks.

- `regressions` names the cases main passes on every run and the candidate does not. `failing` names the cases main also does not pass. In strict mode both fail the gate.
- `costRatio` is the candidate's average cost per run over main's (null when either is unknown). Above `1.10` sets `costOver`, which is reported but never fails the gate.
- In strict mode `pass` is true only with no `regressions` and no `failing`. The exit code is non-zero when `pass` is false.
- `gate.json`: `{ mode, regressions, failing, costRatio, costOver, pass, cases: [{ id, split, mainPassed, mainCompleted, candPassed, candRuns, outcome }] }`. `outcome` is `pass`, `regression` or `failing`.

The report lists tune cases with the candidate's and main's pass counts and names regressions and already-failing tune cases, and shows holdout only as `passed X of Y, failing: N`. `gate.json` and `report.json` still name holdout ids, so they stay in the workflow artifact and are not posted. In the workflow, `expected-pr` replays the PR head's three runs first, then `expected-main` replays main's three runs, pulling the cache and replaying only the runs it is missing (none on a fully warm cache), and `expected-score` scores and gates them in one pass with main's code, no AWS credentials and no artifact stitching: it posts the gate report (never the score report, which names holdout cases) and goes red on failure.

#### Regression mode

`--gate regression` (with `--mode gate`) is for a main that fails cases itself. Strict mode cannot tell a provider switch that broke something from one that did not, because every candidate is red for the cases main already fails. Regression mode asks one question: did any case that main passed on every run, tune or holdout, stop passing every run of the candidate? Only that fails the gate. This is the gate `docs/delegate-harness-migration.md` sets for each stage of the provider migration.

- A case main also fails is `failing`. It is reported and does not block.
- A regression blocks in either split. Tune regressions are named in the report; holdout ones are counted, never named.
- The run must include the holdout. A regression-mode gate that scored no holdout case throws rather than pass on half the check.
- A case flaky on main, one that did not pass all of its runs there, can never regress under this rule. That is by design: with no clean pass on main there is nothing to lose. A main case with unfinished runs is treated the same way. If main finished every run of no case at all (every run errored, say), there is nothing to protect, and the gate throws rather than pass.
- `costRatio` and `costOver` are reported as before, and never fail the gate.
- `gate.json` carries `mode` (`strict` or `regression`). `pass` follows the mode, `regressions` lists tune and holdout alike.

Strict stays the default, and the workflow does not pass `--gate` yet. Use regression mode when comparing against a main that is red, such as while a provider migration is measured. Switch back to strict once main passes the manifest. `review:arms` runs only tune cases, so it has no holdout to gate on and keeps strict.

A case that no prompt change can pass does not belong in the manifest. It goes to `expected/parked.json` with its reason, which is a visible, reviewed change to a file that names every argument for parking it, and moving it back is equally visible. There is no per-case flake exemption: once a case is active it is asserted like every other.

The suite asks what today's reviewer does with a fixed change, so replay always selects from every post-mortem in `delegate/review/postmortems/` in the checkout, whatever the date of the case, recorded or simulated. Before selection, and so before the review sees them, replay strips identifiers from each post-mortem's text (`redactIdentifiers` in `postmortems.ts`): PR references (`#2977`, `omni #2977`, `thegoodparty/omni#2977`, `PR 2977`) become "a PR", GitHub links to pulls, commits and compares become "(link)", and commit shas become "(commit)". A post-mortem written about a case would otherwise name its PR and fix, and work as an answer key. Production reviews see post-mortems as written. The review prompt carries no PR number either, in production or replay.

Every case carries three required labels: `split` (`tune` or `holdout`; holdout cases are never shown to whoever tunes the prompt), `source` (`simulated`, `production-caught`, `production-missed` or `refuted`) and `kind` (`bug`, `false-finding`, `scale` or `architecture`). No filter means every case. `--split` narrows `review:expect` and `review:arms`.

A case is a `bundle` file next to the manifest. A bundle whose `source` is `simulated` is a PR whose head commit does not exist on GitHub: the replay checks out `baseSha`, applies the bundle's diff and commits it with a fixed author and date, which reproduces the bundle's `headSha` exactly. To add one, make the change on a detached checkout of `baseSha`, commit it with the env in `SYNTHETIC_COMMIT_ENV` (`expect.ts`) and the bundle's title as the message, and record that sha and `git diff <base> HEAD` in the bundle.

## Cases outside the suite

To try a PR that isn't in `expected/manifest.json` yet, build a local manifest of the same shape and pass it with `--manifest`. Its bundles resolve next to it.

```sh
# a real PR as a case, from GitHub alone (no S3), as production would have seen it at that sha
npm run review:from-pr -- --pr 2977 --sha <reviewed sha> --out ~/delegate-lab/bundles/omni-2977.bundle.json

npm run review:arms -- --manifest ~/delegate-lab/manifest.json --arms main=.,idea=../ops-arms/idea --base main --out ~/delegate-lab
```

- A bundle case whose `source` is `simulated` gets its head commit rebuilt from the diff; any other source is a real PR, and its head is fetched from GitHub.
- `--mirror-dir` (default under `--work-dir`) keeps one bare clone per repo. Each replay is a `--shared` clone of it, and every sha the cases need is fetched once before the arms start. `review:expect -- --mode replay --mirror-dir <dir>` does the same before its first case, which is why CI passes it: the GitHub App token it clones with expires after an hour, and a full replay runs longer.
- Runs are keyed by commit and case id, not by the case's contents. After editing a case, delete its directory under `<out>/runs/*/`.

## Mining candidate cases

```sh
npm run review:mine -- --repo thegoodparty/omni --kind missed --since 2026-10-05 \
  --bundles ~/delegate-lab/proposed --out candidates.jsonl
```

Reads production reviews: every page of `REVIEW_BUCKET` is its input, which is the one thing here that still needs S3 read access, alongside `gh` auth. Keeps the latest non-`eval` record per head sha and proposes cases for a human to confirm. A proposal carries its candidate's `bundle` and nothing else about the record: `--bundles <dir>` writes one bundle file per candidate, named after its `id`, which is the file that goes next to the manifest. Flags: `--repo`, `--since`, `--kind missed|refuted`, `--fix-words a,b,c` (replaces the default `fix,bug,revert,hotfix,race,timeout`), `--limit`, `--bundles` (required when anything is proposed), `--out` (the proposal JSONL; stdout if omitted).

- **missed**: an approved PR that merged, then a non-merge commit within 14 days removed a line the approved diff added. Output: `{ kind, id, bundle, repo, pr, fixCommit, overlappingPaths, message, overlapLines, score }`, best first. Lines are matched by text per path, not blamed by number.
- **refuted**: a blocked PR that merged with every flagged line unchanged and a reply from another author on each finding thread. Output: `{ kind, id, bundle, repo, pr, findings, replies, mergedSha }`.

Most hits are noise (about 3.5 good missed-bug cases per 100 approvals), and many real misses need a running system to see, so a person labels each one.

## Cost expectations

- **Replay**: each replay is a full `claude-opus-5-5` agent run. Budget $1–5 per replay; `delegate eval` runs each case three times on each side.
- **Block judge**: one short `claude-sonnet-5-5` call per run that blocked on a block case, main's and the candidate's, cached beside the run. Budget a few cents per call.
