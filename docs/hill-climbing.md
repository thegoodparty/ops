# Hill-climbing the delegate reviewer

How to make the delegate PR reviewer better, one measured prompt change at a time. A person always reviews and merges the result.

The mechanics live elsewhere: the eval and gate in [`delegate/review/eval/README.md`](../delegate/review/eval/README.md), the loop in [`.claude/skills/hill-climb/SKILL.md`](../.claude/skills/hill-climb/SKILL.md). A copy for non-GitHub readers is in ClickUp under [Eng Docs, Agent Eval Strategy](https://app.clickup.com/90132012119/docs/2ky4jq2q-20493/2ky4jq2q-206513); edit here first. This page is the how-to.

## It runs locally now

The climb is `npm run -s review:arms` against worktrees, on a machine with credentials. There is no remote way to run it any more: `delegate-eval-run.yml`, the dispatched workflow with a per-run budget, has been removed, and so has its ledger. A climb needs `ANTHROPIC_API_KEY` (or a Claude Code login) and `gh` auth; every case is a bundle in this repo, so nothing else.

What that means in practice:

- **The Delegate swarm cannot climb.** It has no local credentials and no way to run replays itself, and the workflow it used to dispatch is gone. A Slack request for a climb is answered by a person running it in a checkout, or not at all. Adding credentials to the swarm to change that is a separate decision, not something this repo does quietly.
- **The swarm's installed `hill-climb` skill is stale.** Its copy lives in the swarm's own database, not in this repo, so this change cannot update it and cannot remove the dispatch commands it names. If the swarm is asked to climb, it will try to dispatch a workflow that no longer exists. Treat any dispatch instruction from the installed skill as dead: the workflow to dispatch is gone. Updating or removing that installed copy is a Slack-side action on the swarm, recorded in [`agent-swarm/README.md`](../agent-swarm/README.md).
- **The budget is a person's judgment.** Nothing enforces a cap now. `review:arms` prints the total spend of every round under its `--out`, so watch that and stop.

## When to climb

- The reviewer blocked a correct PR, or missed a real bug, and the case is in the expected-result suite.
- The last gate's `gate.json` shows a tune case main fails.
- A reviewer change of your own needs evidence before it merges.

If the PR isn't a case yet, add it first: `npm run -s review:mine` finds candidates, and a human labels them. Nobody adds or edits cases as part of a climb.

## What it can and can't fix

It can change prompt text and structure under `delegate/agents/`: the scout, the lenses, the deep-reviewer and the orchestrator. `review:arms` refuses an arm whose commit differs from the scorer's in its `neverTouch` paths (`delegate/review/`, `delegate/framework/`, `.github/`, `package.json`, `package-lock.json`), because each arm replays with its own eval code and could grade itself.

It can't fix:

- A bug only visible by running the code (gp-pi-57 is the example). Park the case instead.
- Holdout cases. Nobody tuning sees which ones fail, by design, and they never run locally. A person decides whether a failing holdout case is mislabeled, belongs in tune, or is a real gap.
- Anything structural in the eval harness: cases, scoring, the gate. Those are a human-authored PR.

## The loop

1. **Pick a case to fix.** Run main alone (`--arms main=.`) and take a tune case it fails, or one the change is meant to cover. Read its runs: `leads` on each `run-<n>.json` says whether the scout never raised the problem or a deep-reviewer dropped it.
2. **Make one change** in a new arm worktree and commit it. One idea per arm, so a result can be traced to its cause.
3. **Inner loop.** `--arms best=<path>,idea=<path> --base best --case <id>` until the case passes. Amend and rerun; changed commits replay, and `best` comes from disk.
4. **Gate.** The same command without `--case`. Every tune case is a hard assertion: the idea must pass all of its runs on all of them. A case `best` also fails is reported as `already failing on the base`, which is old breakage rather than a regression, and it still fails.
5. **Promote it.** The winning arm becomes `best` for the next idea, and its runs carry over.
6. **Open a PR** from the winning branch, with the final table in the body. Comment `delegate eval` on it to run the full suite in CI, holdout included. That is the only place holdout runs, and it gates against main.

The `hill-climb` skill (`.claude/skills/hill-climb/`) is the agent version of this loop, with `review:arms` as its `arms` command.

## Review the PR

The PR needs a human code owner; the bots cannot approve it. Check:

- **The target cases.** Read their full outputs from the PR's `delegate eval` comment: did the review block for the right reason, or just get lucky?
- **Misses.** Expected results are asserted, not averaged: the PR's `delegate eval` is red on a single wrong case. Look at which ones and why before deciding the change is close.
- **The diff.** Prompt text, and small. A rule written for one case ("if the file is vk-mint-handler.ts...") is overfitting; push back.

Comment `delegate eval` on the PR to run the full suite in CI if it hasn't run.

## After a merge

- A merge that changes the eval code (`delegate/review/`) invalidates main's cached results, so the next CI gate replays main too and costs more.
- If the merge changed `.claude/skills/hill-climb/`, the swarm's installed copy is a separate thing in its own database. Ask Delegate in Slack to update it if you want the swarm's copy current, but nothing in this repo does that.
