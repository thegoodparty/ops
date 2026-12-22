# An agnostic call shape for `delegate`: `runAgent` on the Vercel AI SDK

> This changes no code. It records the decision to remove the Claude Agent SDK and the `claude-code`
> CLI from `delegate/` and put `runAgent` on the [Vercel AI SDK](https://ai-sdk.dev) — `ai` 6.x plus
> the `@ai-sdk/*` provider packages — the steps that do it, and the evidence each needs. The SDK is
> in-process, its call shape is provider-neutral, and it lets the reviewer mix providers inside a
> single run. Where this makes a call of its own it says **decided here** and gives the reasoning, so
> review can argue with the reasoning.
>
> Verified against `main = 7ccb6a6`, the AI SDK docs at `ai-sdk.dev`, the `ai` 6.0.209 tarball, and
> `@ai-sdk/anthropic` 3.0.86 — the versions `omni` resolves — plus the `@ai-sdk/amazon-bedrock` and
> `@ai-sdk/fireworks` provider documentation, and `omni` at its current `main`. **Nothing here was run
> against a model.** The size figures come from `npm ci` / `npm install -g` on a scratch tree and
> from the lockfile, not from an image build. Every `path:line` was re-read while writing, and the
> commands that regenerate the inventory are in this document rather than an appendix, because the
> previous appendix went stale twice. Four things about the AI SDK path could not be checked at all
> and are listed at the end, unasserted: cross-provider `prepareStep` over a shared history,
> `Output.object` on Fireworks and on Bedrock's JSON-tool fallback, whether a major `ai` bump stays
> behind `runAgent`, and whether the library respects the child process's allowlist.
>
> **What changed since the first version.** Four of its eight per-agent phases described deleted
> agents (#500, `03ed677`, 29 files); the `PhaseCostUsd` metric three of them gated on went with
> them; the arms harness it required merged (#488); and five of its claims about pi were wrong, one
> of them backwards on a security control.

## The decision, and how much is left

`delegate` runs one agent through the Claude Agent SDK: `query()` (`delegate/framework/agent.ts:1`),
backed by a globally installed `@anthropic-ai/claude-code` that nothing resolves
(`delegate/worker/Dockerfile:4`), with SDK types in `delegate`'s own API surface
(`delegate/framework/types.ts:1`).

**"Fully replaced" means exactly this**: no file imports `@anthropic-ai/claude-agent-sdk`, no image
installs `claude-code`, no SDK type appears in `delegate`'s API, no `CLAUDE_*`/`ANTHROPIC_*`
variable reaches an agent, and no Claude-specific key is declared for the worker task — checkable
by the greps under "Load-bearing surface".

**The goal is an agnostic call shape, not an agnostic harness.** `runAgent` stays the one seam, and
under it the call layer is provider-neutral: a `provider(modelId)` expression evaluates to a
`LanguageModel` value that is passed into the call, so which vendor answers is an argument rather
than a property of the runtime. The end state is not "delegate runs some other CLI"; it is that
`delegate` has no harness vendor to name. One provider is chosen per model, and per step when a step
should use a different one.

**One agent and two subagents, not a fleet.** `delegate/review/run.ts` imports
`prReviewer` from `delegate/agents/pr-reviewer.ts` directly; `delegate/worker/entrypoint.ts` refuses
any other agent name at boot (`job.agent !== "pr-reviewer"`); the
webhook Lambda has one route (`delegate/lambdas/handler.ts:18-20`). So the migration is
`pr-reviewer` and its three subagents — `scout`, `architect` and `deep-reviewer`, the keys of
`prReviewerSubagents` (`pr-reviewer-subagents.ts`) — one seam, and the image. Everything else in
`delegate/` is already deterministic code.

**The record of the old argument, and why it was the wrong one.** The first two versions of this
document framed the goal as moving to an agnostic *harness*, and the argument for one stack in the
repo was "`agent-swarm/` already runs pi, so use pi"
(`HARNESS_PROVIDER=pi`, `agent-swarm/host/render-env.sh`). That was a consistency argument standing
in for an objective. The objective is provider portability, and a harness is the component that
makes a second provider hardest to reach — see the next section.

**Decided here: no compatibility flag and no `harness` field on `ReviewRecord`.** The old plan's
`AgentConfig.runner?: "claude" | "pi"` existed so a partially migrated fleet could run; there is no
fleet. An enum, a driver registry and a "which harness ran" audit story for one agent is pure cost,
and the rollback it buys is bought as well by `git revert` plus the previous image tag — always
addressable, because `workerImageUri` is a Pulumi value and ECR tags are the ops commit. For the same
reason there is no mixed corpus to keep joinable: `agentVersion` (`delegate/review/schema.ts`, set
from the image tag) already names the commit, and leaving `ReviewRecordSchema` untouched keeps old
records replayable as eval inputs.

## The architecture: the Vercel AI SDK, for provider portability

This replaces the section that weighed `pi --mode rpc` against `pi-durable`. Neither is taken.

### The AI SDK is the pick, and the reason is the objective, not the shape

An in-process SDK was the review's ask, and it is the right shape — but "in-process" is not what
decides between the candidates. The recorded objective does: **provider portability, with
anticipated within-run model mixing**. The AI SDK is the one candidate whose primary axis is
provider choice, and the only one with a first-class way to change model mid-run.

**Provider switching is the AI SDK's primary axis.** Its unit is `provider(modelId)` returning a
`LanguageModel` object that you pass into a call as the `model` argument. There is no catalog of our
own to correct and no global model registry to keep honest: you name the model and you own the price.
A provider package is imported, given a key, and is then interchangeable with any other.

**Within-run mixing is a first-class primitive there and absent from pi as a harness.** AI SDK 6's
`prepareStep` callback runs before each step and may return `{ model }`; its own documentation
example is "use a stronger model for complex reasoning after initial steps". The reviewer's actual
shape is exactly that: a cheap model over the read/grep grind, a strong one for the verdict. Under
pi one session takes one model, so mixing means stitching several sessions together, which the old
plan had no answer for. (pi is not entirely without routing: an extension can register a *virtual
model* whose `route()` picks a physical model per request. That is a router bolted on above the
session, configured through an extension, and it is still a harness. `prepareStep` is inside the call
we are already making, which is the difference between a capability and a workaround.)

**The portability claim is corroborated by workarounds `ops` already committed.** These are not
hypothetical costs; they are in the tree today:

- `agent-swarm/host/render-env.sh` — the comment on `LEAD_MODEL_OVERRIDE` / `WORKER_MODEL_OVERRIDE`
  explains that the provider id is `fireworks-us`, not the built-in `fireworks`, because pi *adds* a
  `models` entry to a built-in provider's catalog instead of replacing it, so only a separate
  provider id removes the global-id models from the picker. That is a provider-portability hack
  forced by pi's catalog shape.
- `agent-swarm/host/global-setup-script.sh` — a hand-maintained, hand-copied price block, because
  pi's catalog carries 0.3/1.2 for the `-1017` Fireworks entries and under-reports the US rate by a
  third.
- `docs/bifrost-fireworks-model-metadata.md` — a whole document about the gateway serving no model
  metadata for Fireworks, and about `gp-pi` mapping a missing price to `0`.

The old plan's `delegate/pi/models.json` was going to be the same correction again, repeated once
per future provider. Under the AI SDK there is no catalog to correct at all: the rate lives in
delegate's own table because it was always delegate's number to state, not because a harness got it
wrong.

> **Amendment (2026-12-15, swarm pin moved to `1214`).** The price-block bullet above is still the
right description of the workaround, and its arithmetic has moved: `agent-swarm/host/global-setup-script.sh`
now prices `deepseek-v4p1-flash-1214-us` at the published 2026-12-18 US row of $0.1875 / $0.00375 / $0.75 (1.25x, not the older 1.5x $0.225 / $0.0045 / $0.90), and pi's catalog carries
**no entry for that release at all** (checked across 1.5.2 to 1.7.0), so the block is the only price a
session reports rather than a correction of pi's. The `.3 / .006 / 1.2` figures it does carry belong
to the `-1017` entries and are that release's global rate. Nothing in `delegate/` changes with it:
this plan's own Fireworks row stays `1017`, and `delegate/pricing/models.json` gains a `1214` row
beside it rather than replacing it.

### The org-consistency tension is real, and this plan chooses the org

The old plan had one stack-consistency argument — one harness in the repo rather than two, because
`agent-swarm/` runs pi. But `omni` uses the AI SDK heavily: `ai` at `^6.0.182` (resolving to
6.0.209) and `@ai-sdk/anthropic` at `^3.0.77` (`packages/gp-api/package.json`), behind one central
`LlmService` (`packages/gp-api/src/llm/services/llm.service.ts`) that uses `generateObject`,
`generateText`, `streamText`, `tool()`, `stepCountIs`, `prepareStep`, `toolChoice`,
`providerOptions.anthropic.cacheControl`, and an error taxonomy split on `NoObjectGeneratedError` /
`TypeValidationError` that is already load-bearing in
`packages/gp-api/src/chats/evals/judge/judge.ts`. So there are now two "one stack" goals pointing
different ways — one stack *in ops*, one stack *across the org* — and this plan chooses the org,
because the recorded objective is provider portability and the AI SDK is the stack the org has
already exercised for it.

The countervailing risks, stated here rather than discovered later:

- **Different repo, different runtime, different deploy.** `omni` is NestJS on Node 24; `delegate`
  is a plain ESM worker on Node 22 (`delegate/worker/Dockerfile`). Sharing a library is not sharing
  a stack, and nothing here reuses `omni`'s code — only its evidence.
- **`omni`'s integration is deliberately Anthropic-shaped.** `providerOptions.anthropic` and
  `provider.tools.webSearch_20250305` (`llm.service.ts`) mean "we already know this works" is proven
  for one provider and unproven for Fireworks or Bedrock.
- **`ai` is on its sixth major and seventh is already published.** A major bump rewrites the seam.
  That is not worse than pinning pi, but a pin does not make the problem go away for either
  candidate, and the plan should not pretend otherwise.

### `pi-agent-core` + `pi-ai` bare: dropped

It is the same pin as `pi createAgentSession` with less of it, and it grants nothing the AI SDK does
not. The lower-level packages would still be pi's catalog, pi's provider set and pi's single model
per session; adopting them buys the same pin with more of the work left to us and none of the
portability.

**A sentence this document used to contradict itself on.** The previous version said adopting
`@aantenore/pi-budget` would mean taking on "an SDK adapter for `pi-agent-core` — the one integration
this plan explicitly does not take". That phrase originated as a *reason not to adopt pi-budget*, not
as a statement about the architecture, and when commit `da296f5` dropped pi-budget the justification
went with it while the sentence stayed. It is named here because it is the same decay that made the
first version stale: a reason attached to a decision outlives the decision unless someone removes it.
`pi-agent-core` and `pi-ai` are therefore dropped because they buy nothing, which is a different
reason from the one that sentence used to give.

### The credential boundary is a process boundary, and the harness choice is orthogonal

`delegate/review/run.ts` states the requirement in the comment above `ENV_ALLOW_EXACT` (`run.ts:43`):
the worker's env is the whole `DELEGATES` bundle, and a read of `/proc/self/environ` would leak any
key the allowlist failed to name. Two things carry it — `agentEnv()` (`run.ts:65`) hands the child a
short allowlist, and the child is a **different process**, whose environ the read tool can only reach
by escaping the checkout, which the path guard stops (`pathGuardHook`, `run.ts:78`). Run the agent
in-process and both fail at once: `/proc/self/environ` is the worker's own environ, and no path guard
applies to it at all.

**Decided here: the agent runs in a spawned Node child with the explicit allowlist env.** This is not
an argument for a CLI harness — an SDK in a child process is still an SDK, and the review conceded
exactly this point. The asymmetry is what matters, and the reviewer's own `@`-strip finding shows a
guard bug of that shape is plausible rather than theoretical: a guard bug in the allowlisted child
reaches **the fourteen names in `ENV_ALLOW_EXACT`**, and a guard bug in the worker reaches **every key
the worker holds**. The isolation is bought by `spawn`, not by which library produced the tool calls.

What that costs, concretely: the child needs the review checkout, the allowlist and the provider key,
and its usage has to come back over a pipe. Everything else `runAgent` does — the tool list, the
loop, the budget counters, the repair turn — happens on our side of that pipe, in code this repo
tests.

## Three differences in kind that remain

Everything else in the old translation table was a rename.

### 1. Structured output is an object call, and the workaround goes away

`pr-reviewer.ts` sets `outputFormat` and includes `"StructuredOutput"` in `tools`, because that is a
built-in *tool* the harness routes the answer through; `structured_output` (`agent.ts:205`) is what
`parseReviewOutput` (`run.ts:303`) consumes. Under the AI SDK the call is direct: `generateText` with
`output: Output.object({ schema })`, or `generateObject` against the same schema, and the result is
the parsed object with usage beside it. There is no terminating tool to build and no second failure
class to reason about.

- **`ReviewOutputSchema` stays the authority.** It is what the object call is given and what
  validates the result, in-process, once.
- **`REVIEW_OUTPUT_JSON_SCHEMA` and `toSupportedDialect` go.** The `oneOf`→`anyOf` rewrite
  (`pr-reviewer.ts:38-52`) exists for one vendor's dialect and for a model-facing tool input schema
  that cannot carry a top-level union. Neither constraint survives: the provider package normalises
  the schema it sends — `@ai-sdk/anthropic`'s `sanitizeDefinition` maps `oneOf` to `anyOf` itself
  (verified in the 3.0.86 tarball) — and the object we need is the union `ReviewOutputSchema`
  already declares. The tests in the `REVIEW_OUTPUT_JSON_SCHEMA` describe block in
  `pr-reviewer.test.ts` — which pin draft-07, the flat object, and `anyOf` in place of `oneOf` — go
  with them, replaced by a test that the object call accepts `ReviewOutputSchema` and that the union
  validates a real result.

**The bounded repair turn gets simpler, not harder.** It is a second call with the validation error
appended to the same message array — no session to resume, no cwd to keep fixed, no session id to
thread through `RunOverrides`. The old plan had to list "session resume at a fixed cwd" as one of
four spikes it could not verify, and had to warn that a session which never received a message leaves
no `.jsonl`, so "resumed" and "new" are indistinguishable. That entire class of problem disappears,
and it was the single most awkward thing in S5.

**The repair decision has a tested taxonomy.** `NoObjectGeneratedError` and `TypeValidationError` are
the AI SDK's own distinction between "the model answered the wrong shape" and "the response never
arrived intact", and `omni`'s `judge.ts` already uses exactly that split to separate a bad rubric
answer from a truncated one. The repair turn keys on the same distinction: a `TypeValidationError`
cause is worth one re-prompt with the specific error; anything else is a run failure, because asking
again will not fix a truncated response.

**Decided here: `usage` and the parsed object are what `runAgent` returns.** Both are on the call's
result, so the repair turn and the cost ledger stop being things the caller reconstructs from a
stream of messages.

**The one mechanic that does not dissolve: a review both calls tools and ends in an object.** Read
from the 6.0.209 source, `generateText` resolves `output` only when the last step's `finishReason`
is `stop`; a loop that ends on a tool call leaves it unset, and reading `.output` then throws
`NoOutputGeneratedError`. The docs say the same thing from the other side, and warn that structured
output generation *counts as a step* in `stopWhen` arithmetic. So the loop needs an explicit last
step that produces the object and no tools — which is a configuration, not a terminating-tool
protocol: `stopWhen` bounds the steps, and the final step's `toolChoice: 'none'` (or an empty
`activeTools`) makes the object the only thing the model can return. That is the one piece of harness
knowledge this section keeps, and it is written down here so nobody rediscovers it in S5.

### 2. Budgets and spend: delegate owns both counters and the abort

`agent.ts` sets `maxTurns: 50` / `maxBudgetUsd: 5`; `pr-reviewer.ts` raises them to 80 / $10;
exhaustion arrives as `error_max_turns` / `error_max_budget_usd`, which `run.ts` turns into a failed
review. The AI SDK has neither a turn cap nor a dollar cap. What it has is a step loop with
`stopWhen` and per-step `usage`, which is the raw material the cap is built from. The surviving outer
bound is still the worker's 45-minute deadline (`entrypoint.ts:56-64`), which is still only an outer
bound.

**Decided here: delegate owns a step counter, a spend counter and one abort, in `runAgent`.** The
step counter reads the step results the loop already accumulates (`generateText` reports `steps` and
a `totalUsage`, and `stopWhen` is the condition that bounds them); the spend counter multiplies each
step's `usage` by `delegate/pricing/models.json`; one `abortSignal` past either limit ends the run. A
test asserts the abort fires at N and that the failed review carries a reason.

**The price table is created in S5, not when the first non-Anthropic provider arrives.** The spend
cap exists from S5, and a cap that reads `$0` can never fire, so `delegate/pricing/models.json` ships
in S5 with the **Anthropic** rows — the rates both sides of Stage A run at. S8 adds the **Bedrock**
rows when the route moves, and S9 adds the **Fireworks** row. Each step commits the rate that step
makes the code spend, before the code spends it, on the same rule the credentials follow.
`delegate/pricing/` joins the `replayKey` inputs (`eval/cache.ts:26`) for the same reason: a rate
change re-keys the cache, because a cached `costUsd` computed under an older table is not comparable
to a new one.

**The price is delegate's because the SDK reports tokens and not USD.** `LanguageModelUsage` carries
`inputTokens`, `outputTokens`, `totalTokens` and a `inputTokenDetails` breakdown for cache reads and
writes, and no money at all (verified in the 6.0.209 type). That is *stronger* than the position the
old plan was in, where a harness catalog was a second rate source that could silently disagree with
ours. A missing row in our own table is a bug in a file this repo tests, and **a replay whose
`costUsd` is `0` while it reported tokens is a failure, not a zero-cost win.** A cap that reads $0
can never fire.

**Token usage has to be persisted, and today it is not.** `Result` (`eval/replay.ts`) carries
`costUsd: number | null` and no token counts, so a recorded baseline holds one dollar figure and
nothing else. The Claude SDK does report the counts — `agent.ts:208` logs `msg.usage` beside
`total_cost_usd` — but `AgentResult` (`delegate/framework/types.ts`) drops them and the replay never
writes them down. That makes `usage` a **new field on `Result` and `AgentResult`**, added in S2 while
the Claude implementation is still in place, because the old side is the one that has to start
recording it. S2 proves `usage` is captured and written; S5 is what starts pricing from it.

**The `@aantenore/pi-budget` retrospective, kept as a record.** The previous version recommended
against depending on it, and the reasons were measured: created 2026-10-20, last pushed 2026-10-23,
one npm publish, one star, one contributor, no release tags, and it would have run in-process beside
`REVIEWER_APP_PRIVATE_KEY`; its enforcement policy was 27 non-blank lines of handlers plus 20 of
accounting out of 1,059 shipped, the rest being config merging, formatting, a `/budget` TUI command a
headless worker cannot use, and an SDK adapter. **Its hooks are pi extension hooks and no longer
apply to anything this plan builds** — there is no pi extension left to hook. The decision it records
is unchanged and still right: own the cap in code this repo can test, do not depend on a one-star
package for it. The measurement is kept because deleting a decision that was made and reversed on
review loses the reasoning; the "revisit if `pi-budget` grows maintainers" note is moot.

**Failure vocabulary.** The Claude SDK's `subtype` strings have no AI SDK equivalent, so a small
closed `RunnerError` enum is still needed or every timeout becomes a red `error` status. And a step
is not a turn: the Claude SDK's `num_turns` and an AI SDK step are different definitions, so the
caps are re-tuned from measurement rather than assumed equivalent.

### 3. The security seam, concretely — and most of it dissolves
The old document had this backwards, so it got its own section. Most of that section is now moot,
and it is worth saying so plainly rather than deleting the findings silently: every item below was
effort spent making a coding harness behave like something that is not one, and every one becomes
irrelevant when the tool list starts empty and the loop is ours.

**Moot, because we own the tools and there is no CLI:**

- **The `@`-strip bypass.** pi strips a leading `@` from a path argument and then treats it as
  absolute (`resolveToCwd("@/etc/hostname", "/tmp/x")` returns `/etc/hostname`). There is no
  pi read tool to disagree with our guard, because the read tool is ours.
- **The unicode-space second door** to the same room.
- **`--no-mcp` versus `isMcpToolName`'s MCP *resource* tools** — the flag existed because
  `--exclude-tools 'mcp__*'` missed three resource tools. There is no MCP layer to switch off.
- **`--no-skills` and cwd-only `.pi/skills` discovery.** Nothing loads a skill.
- **`--no-context-files`.** `AGENTS.md` / `CLAUDE.md` are not read by anything.
- **The `EACCES` on a read-only agent directory.** There is no agent directory.
- **The cwd-scoped `--session-id` resume for the repair turn.** There is no session.

> **Amendment (step 3, ops#564).** The `@`-strip and unicode-space items above are moot only from
S5, when the read tool is ours. They are **not** moot in the window this step opens: S3 applies the
pi-style normalisation to the guard while the tool underneath is still the Claude Agent SDK's, which
resolves the string it was given rather than a normalised copy of it. A guard that checks only the
normalised spelling there is a live bypass — a PR author owns the checkout and can commit a symlink
*named* `@l` pointing at `/`, so `@l/proc/1/environ` normalises to a nonexistent `l/proc/1/environ`
(inside the prefix, allow) while the SDK opens `@l/…` through the link. That is what happened on this
step's first push, found by the reviewer and by Bugbot. **The fix is to test both spellings** — a
candidate must resolve inside the root as written *and* after normalisation — which is correct
whichever resolver is underneath, so the guard does not depend on when the claim above becomes true.
S5 inherits the same both-spellings guard and can drop the literal check only once the guard and the
tool opening the file share one implementation.

**What replaces it.** `runAgent` passes an explicit `tools` object, built with `tool()`, containing
only read, grep, glob and the git tools. Each tool carries its own path guard inside its `execute()`,
and the guard normalises **before** the prefix test — unicode spaces, strip a leading `@`, `resolve`,
`realpath`, prefix test — because a guard that trusts the model's string is the bug, whichever
implementation reads the file. **It tests the literal spelling too**, until the tool underneath is
ours (`inside()` in `delegate/review/run.ts`, and the amendment above): the normalisation is only safe
once the resolver and the guard agree, and testing both is what makes it safe before they do. The
seven-case adversarial table is still the property, and it now pins *our* implementation rather than
describing pi's bug — **with an eighth row added at step 3**, the symlink whose *name* the
normalisation would rewrite:

| case | input | expected |
|---|---|---|
| inside | `src/a.ts` | allowed |
| outside, absolute | `/proc/1/environ` | denied |
| outside, relative | `../../etc/passwd` | denied |
| at-prefixed absolute | `@/etc/hostname` | **denied** |
| at-prefixed traversal | `@../../etc/passwd` | **denied** |
| unicode space | `\u00a0/etc/hostname` | **denied** |
| symlink out | a link inside the checkout to `/etc` | denied |
| symlink out, reached only by the literal name | a link *named* `@l` to `/`, read as `@l/proc/1/environ` | **denied** (added at step 3) |

Both guard call sites stay, `pathGuardHook` in `delegate/review/run.ts` and `replayToolGuard` in
`delegate/review/eval/replay.ts`, and the existing denial assertions are **rewritten, never
deleted** — the `agentEnv` allowlist tests and the `pathGuardHook` confinement test in
`delegate/review/run.test.ts` (`:176-209` and `:222-238`), and the `replayToolGuard` pair in
`delegate/review/eval/replay.test.ts` (`:695-713`). They are the only thing that fails when someone
widens a list or drops a normalisation step.

**The new constraint the objective creates: design `agentEnv()` for non-role credentials from the
start.** Stage 2 is a provider move, and the only acceptable version of it keeps the credential out of
the task role: a model-invoke grant on the role of the container that parses untrusted PR content is
the thing that made Bedrock unacceptable before, and `AWS_BEARER_TOKEN_BEDROCK` as one more key in
the same allowlist is what makes it acceptable now. S5 shapes the seam for that, because reshaping it
one provider later is a security change made under pressure. The constraint is provider-shaped, not
SDK-shaped — pi would have had exactly the same problem.

**`git-tool` keeps its own guards verbatim.** `isSafeRef` / `isSafePath` / `truncate` are ref and
argument validation inside a tool, not path confinement, and they survive the port unchanged; only
the registration changes, from `createSdkMcpServer` to the `tool()` set.

**Whether the reviewer should ever get bash is out of scope.** It is a security question about the
reviewer's authority, not about the call layer, and the review agreed.

## Provider and model: settled

**The migration is three stages, and the middle one is what makes the claim measurable.**

> **Amendment (step 2, ops#561).** These three are *stages*, and they are numbered 1–3 beside a
table numbered `S1`–`S12`, which two different things then call "step 1". That collision has a
consequence this document did not anticipate, and it is recorded here because it is a defect in *this
document*, not in the code: `findPlanSteps` (`delegate/review/gating.ts`) locates a step's own text
for the reviewer's prompt, and it prefers a heading or a list under a step-shaped section, falling
back to **the first numbered list item in the document** when neither exists. This document has no
step-shaped heading at all, so every `Step: N` from 1 to 5 binds to the wrong text — `Step: 1..3` to
these stages, `Step: 4` and `5` to the "what this document could not verify" list — and the prompt
presents that as the step the PR implements. It happens on ops#561 itself: `Step: 2` put "The route"
(S8) in front of the reviewer as step 2's spec, and the reviewer's own note repeated it back.

The wording below is deliberately not changed: “stage” already distinguishes these from the table's
`S` steps, and S12 is the step that amends prose. What changes is the claim under "How an
implementation PR binds to this plan" that `Step:` "never affects the verdict" — it does, because
the located step is model input (below). Until either the numbering or `findPlanSteps` changes,
treat a `Step:` line as a hint that may bind wrong rather than as a reliable pointer, and read the
reviewer's plan-consistency answer with that in mind.

1. **The call layer.** Claude Code out, the AI SDK in, still on the Anthropic API and still on
   `claude-opus-5-5` / `claude-sonnet-5-5`. One variable changes.
2. **The route.** Same two Claude models, reached through Bedrock instead of `api.anthropic.com`.
   Still one variable: the provider, with the model ids held constant.
3. **The model.** Bedrock's Claude out of the subagents and Fireworks' DeepSeek in. The orchestrator
   stays on Bedrock's `global.anthropic.claude-opus-5-5`, so the verdict does not move — only the
   reading does. The reasoning is in the **decided here** passage on Stage 3 below.

The ordering argument is the same at each hop: a failure names its own cause. Stage 1 is the call
layer at constant provider and model, Stage 2 is the provider at constant model, Stage 3 is the
model. The version of this document that went straight from Anthropic to Fireworks collapsed the
last two, so a regression there had two candidate causes — and the portability claim the whole plan
rests on was never measured by a gate at all, only by an ad-hoc side run. Inserting Stage 2 replaces
that side run with a real gate: same models, two routes, one variable, and a quality verdict the
judge can be held to. (This said "the canary and the judge"; the canary is cancelled at step 5, and
nothing about Stage B's argument rests on it — the judge is the measurement here.) That is what the
middle stage buys, and it is worth the extra
hop. Cost is recorded rather than gated there, for the reason the gate section gives.

**Stage 1 needs nothing but a provider package and a key.** The two models are reachable through
`@ai-sdk/anthropic`, so the reviewer moves to the new call layer while still calling the API it
calls today.

**Stage 2's models exist and are already subscribed, and that is recorded rather than assumed.**
`utils/bedrock-models.ts` is the account's allowlist and it carries
`anthropic.claude-opus-5-5` with `invokeId: global.anthropic.claude-opus-5-5` — the orchestrator's
model — beside `anthropic.claude-sonnet-5-5`, which the subagents run. Its own note on the opus entry
says `GetFoundationModel` reports `inferenceTypesSupported: [INFERENCE_PROFILE]` and nothing else, so
there is no in-region invocation to fall back to. Model access is not a manual step either:
`scripts/enable-bedrock-models.ts` subscribes the account to `WORKBENCH_MODELS`, and
`deploy-workbench.yml` runs it with `APPLY=1` on any push that touches either the script or the list,
which is how adding a model becomes automatic. So Stage 2 has no unverified premise about model
reachability, and nothing about it needs a spike.

**Stage 2 must select `global.` profiles, because that is the account's decision and not a default.**
Every entry in `utils/bedrock-models.ts` is a `global.` cross-region inference profile, the file says
plainly that no `us.` geo profile is permitted by any principal any more, and the 2026-11-04 move to
`global.` was made to stop paying the geo premium. So the model ids Stage 2 requests are
`global.anthropic.claude-opus-5-5` and `global.anthropic.claude-sonnet-5-5`, matching the list rather
than the provider's own `us.` examples. This matters beyond naming: the residency reasoning in that
file is written for the workbench account, which it says carries no product or voter data, and the
delegate worker is a different account in the same organization running a different workload. Stage 2
does not get to inherit that conclusion silently — `utils/bedrock-models.ts`, its
`bedrockInvokeResources`, and the "Inference residency" reasoning in `docs/bifrost-gateway.md` are
written about Bifrost's task role in the workbench account, and what the reviewer's account may invoke
is a separate decision that S7 has to state. That is the one thing about Stage 2 this document cannot
settle from the files, and it is flagged here rather than discovered in the implementation PR.

**Amended at step 7** (2026-12-02): settled. The reviewer's Bedrock resources live in the
`goodparty-infrastructure` account (394495727159), the account the delegate swarm already uses, not
in the account the worker runs in, so the worker's account gains no Bedrock grant or model access.
The profiles are four tagged application inference profiles, each copying a `global.anthropic.*`
system profile: prod Opus, prod Sonnet, eval Opus, eval Sonnet. `global.` was accepted for this
workload in the TDD review, as its own decision; the workbench residency
reasoning is still not inherited. The design is the provider-migration TDD (ClickUp, "Delegate
reviewer on Bedrock and Fireworks"), and it shipped in #606.

**Stage 2's credential keeps the grant off the task role, and that is the whole claim — a bearer token
is not a way to avoid having an IAM principal.** AWS is explicit that a Bedrock API key belongs to one:
a short-term key "inherits permissions from the IAM principal used to generate it", and a long-term key
"creates an IAM user with attached policies". So the invoke grant still exists and still has to be
scoped; what changes is *which* principal holds it. The task role — the identity of the container that
parses untrusted PR content — keeps nothing, and a separate principal holds exactly the two profiles
this reviewer needs. That separation is the security property, and it is why a dedicated principal is
better here than a SigV4 grant on the role rather than merely different.

**Two things follow that the earlier draft of this section got wrong.** First, the token cannot be
described as adding no policy: it adds a principal and a policy, managed in IaC, scoped to
`global.anthropic.claude-opus-5-5` and `global.anthropic.claude-sonnet-5-5` plus their
foundation-model ARNs — the same shape `bedrockInvokeResources` (`utils/bedrock-models.ts`) already
composes for Bifrost's role. `deploy/bedrock-invoke-principals.test.ts` pins the interesting property — that invoke
is `Allow`ed in exactly one policy in the repo, and that the files mentioning the invoke family are an
explicit reviewed list — so the new principal is added to that list **deliberately** and the test is
extended to assert its policy is scoped, rather than staying green because it never looks at a
credential somebody made by hand in the console.

Second, **the key is long-term or it is not a static secret at all.** A short-term key expires within
12 hours and only works in the region that minted it, and the worker reads `DELEGATES` at task start
with no refresh path, so the only key that fits `agentEnv`'s allowlist is a long-term one — the type
AWS recommends "only for exploration". That does not sink the route, but it removes the easy version
of it: a long-term key is a standing credential with no expiry to lean on, so its scope is the only
thing containing it. S7 therefore scopes the principal to the two profiles and nothing else, and the
scoping is a reviewed IaC change rather than a console setting.

S5 shapes `agentEnv` for a non-role credential precisely so S7 can declare this one, and S7 declares
it **additively** while `ANTHROPIC_API_KEY` stays, on the same rule as the Fireworks key. SigV4 and
the instance credential chain remain out, and for a sharper reason than before: they would put the
grant back on the task role, which is the one identity in this system that must not have it.

**Amended at step 7** (2026-12-02): the four paragraphs above are superseded. They are kept as
written so the reasoning that was replaced stays readable. Two facts the repo did not show at the
time ended the dedicated-user route. The account the Bedrock resources now live in carries an SCP,
`DenyIamUsersAndLongLivedKeys` (`deploy-org/policies.ts`), so an IAM user and a long-term key there
mean loosening that guardrail. And "no refresh path" was true only of a key stored in `DELEGATES`: the
parent process can mint a short-term token at the start of every run, so the key does not have to be
long-term.

What replaces it. #606 built the IAM side, and the provider-seam PR (#612) adds the parent's token minting:

- Two roles in the infrastructure account, each holding `bedrock:InvokeModel` and
  `InvokeModelWithResponseStream` on its own application profiles, the same two actions on the
  system-profile and foundation-model ARNs behind them only when `bedrock:InferenceProfileArn` is one
  of its own profiles, and `bedrock:CallWithBearerToken`. Nothing else.
  `delegate-bedrock-reviewer` is trusted only by the worker's task role; `delegate-bedrock-eval` only
  by `github-actions-delegate-eval`.
- The task role gains exactly one statement, `sts:AssumeRole` on the reviewer role, and no `bedrock:*`
  action. The eval CI role gains the matching statement on the eval role.
- Before each run the worker's parent assumes the reviewer role, turns the session into a Bedrock
  bearer token, and passes it to the child as `AWS_BEARER_TOKEN_BEDROCK` through `agentEnv`. The role
  ARN stays in the parent. Assuming a role from a role session is role chaining, capped at one hour,
  and the worker refuses to start if `AGENT_DEADLINE_MS` does not fit inside it.
- `deploy-infrastructure/delegate-bedrock.ts` and its test are human-owned in `CODEOWNERS`, and
  `deploy/bedrock-invoke-principals.test.ts` names that file deliberately.

**What this gives up, stated.** The claim above that the task role "keeps nothing" is no longer true:
it can assume a role that can invoke. The boundary that holds is the one that matters for untrusted
PR content: the child, which runs the model loop and reads that content, never holds AWS credentials,
only a bearer token for two profiles that expires within the hour. The parent that can assume the
role is deterministic code that does not interpret PR content, and it already holds
`ANTHROPIC_API_KEY`, which reaches more than this token does. In exchange there is no standing Bedrock
credential anywhere to rotate or leak. SigV4 in the child stays out, for the reason given above: it
would hand the child AWS credentials.

**Model ids and region become explicit, and structured output stops being transparent.** Ids move from
`claude-sonnet-5-5` to `global.anthropic.claude-sonnet-5-5`, and the provider takes a region where the
Anthropic provider infers everything from one key. Bedrock's `structuredOutputMode` defaults to
`auto`, which uses native output where supported and otherwise falls back to a JSON tool, and its own
docs warn native structured output can be unreliable across workloads and Bedrock accounts. That
fallback changes which application tools are available on the step — under `jsonTool`,
`toolChoice: 'none'` sends only the internal JSON response tool — which is the mechanism the last-step
design below relies on. S8 pins `structuredOutputMode` explicitly rather than leaving it on `auto`,
and the Stage B gate is what proves the pinned value works for this schema.

**Fireworks US-only direct is the Stage 3 destination for the subagents, and Bedrock stays for the
orchestrator.** `FIREWORKS_API_KEY` is added for the three reading agents; it does not replace the
Bedrock token, because the verdict keeps `global.anthropic.claude-opus-5-5` for the reasons above.
This touches **one** human-owned file, `deploy/delegate-secret.ts` (`DELEGATE_SECRET_KEYS`, where
`ANTHROPIC_API_KEY` is the first entry), and **no** change to `deploy/components/worker.ts`: the task
already runs in public subnets (`deploy/index.ts:38`), so any HTTPS endpoint is reachable and no IAM
or egress change is needed — which answers open questions 1 and 7 of the old plan. `ANTHROPIC_API_KEY`
stays declared for the judge regardless, so this is three keys live, not one replacing another.

**Bifrost: rejected for this worker, though it is the gp-pi path.**
`docs/bifrost-virtual-keys.md` §"Non-human callers" calls a shared worker key "a separate
decision with its own attribution story": worse attribution (one bucket, no per-review split) for a
wider credential (eight frontier models usable as `x-bf-vk` / `Bearer` / `x-api-key`). Blast radius
is the deciding argument, not convenience: a Fireworks key is a billing credential, and leaked it
costs money and is rotatable — it cannot read a bucket, a secret or a repo.
`DELEGATE_GATING_MODE=enforce` is deployed (`deploy/components/worker.ts:159`), four Pulumi trees
are unowned in `CODEOWNERS`, and so the reviewer merges code.

**Decided here: Stage 3 moves the three subagents to Fireworks and leaves the orchestrator on Bedrock.**
The verdict stays on `global.anthropic.claude-opus-5-5`; `scout`, `architect` and `deep-reviewer` move
to DeepSeek V4.1 Flash 1017 US. Three facts decide it, and the first is that the plan would otherwise
silently undo a split it already ships.

- **A two-tier split already exists, and it is per agent rather than per step.** The orchestrator runs
  `claude-opus-5-5` (`pr-reviewer.ts:220`) and every subagent runs `claude-sonnet-5-5`
  (`pr-reviewer-subagents.ts:81,113,171`), each with its own `model` field on `AgentConfig["agents"]`.
  Fireworks US-only serves **exactly one** model —
  `accounts/fireworks/routers/deepseek-v4p1-flash-1017-us` is the only entry in the `fireworks-us`
  provider (`agent-swarm/host/global-setup-script.sh`). So pointing all four agents at it does not
  preserve the split; it collapses both tiers onto one model. That is a change nobody asked for and
  Stage C would not notice, because it only looks at the aggregate.

  > **Amendment (2026-12-15).** The id in this bullet is now
  `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us`, and it is still the only entry in that
  provider. The release moved because Fireworks halved its price on it and this repo's gateway
  already serves it (`docs/bifrost-gateway.md`, "Inference residency"); the argument above does not
  depend on which dated release is pinned, only on there being exactly one.

- **The two tiers do different work, and only one of them is a formatting risk.** The orchestrator
  produces the structured verdict through `outputFormat` (`pr-reviewer.ts:236`) against
  `REVIEW_OUTPUT_JSON_SCHEMA`, which is the schema the whole conformance question turns on. The
  subagents do not: they answer in JSON on their final text line and the orchestrator parses it
  (`pr-reviewer.ts:266,268`), so their contract is one recoverable line, not a validated object. Moving
  the agents whose output shape is cheap to get wrong onto the unproven provider, while leaving the
  validated-schema call on the provider Stage B just proved, is the ordering that keeps the risk where
  it is recoverable.
- **The split is reached per agent, not by `prepareStep`, which is what makes it safe to plan.** Each
  subagent is a separate invocation with its own model field, so pointing them at Fireworks is a
  config change per agent and nothing else. This matters because per-step cross-provider mixing over a
  shared history is one of the four things this document lists as **unverifiable** — it must not
  become load-bearing. Nothing here needs it: no single run spans two providers, because the
  orchestrator and each subagent are already separate calls.

**What this costs, stated plainly.** Two providers stay live, so `AWS_BEARER_TOKEN_BEDROCK` (S7) and
`FIREWORKS_API_KEY` (S9) are both declared and both in use — S9's "the last provider it needs" and the
old S10 rollback text were wrong, because they assumed Fireworks replaced Bedrock. It does not;
Bedrock keeps the orchestrator. `delegate/pricing/models.json` therefore keeps both its Bedrock rows
and its Fireworks row live rather than one superseding the other, and the Anthropic direct rows stay
for the judge. Three rate sources, three live consumers, which is what the table was built for.

**Why not mix inside the orchestrator's own run instead.** `prepareStep` returning `{ model }` is the
primitive the earlier sections sell, and for the orchestrator's own loop — cheap model over the
read/grep grind, strong one for the verdict — it is the right tool. It is not needed to answer this
question, and using it here would put an unverified cross-provider behaviour on the critical path when
a per-agent split already reaches the same place. **Mixing is still deferred past Stage C**, as S5
says; the per-agent split is not mixing and does not wait for it.

**What would change this answer.** If Flash carried the structured verdict as well as Opus does — same
findings, same approve rate, no schema failures — then the orchestrator could move too and the split
would retire. **That is not Stage C, and it is not in this plan.** Stage C holds the orchestrator's
model constant precisely so its result is about the subagents and nothing else; re-measuring the
verdict on a new model is a separate round against a separate question, because "can a cheaper model
read a diff as well" and "can a cheaper model decide whether to merge" are not the same risk and
should not share a gate. Until someone chooses to run that round, the verdict side keeps the model
Stage B proved, which is what makes Stage 3's fallback a revert of three config lines rather than a
revert of the review's judgement.

**Both quality fallbacks are named now, not mid-migration.** Each stage has its own, and they
point different ways, which is the benefit of staging.

Fireworks US-only serves one model family — DeepSeek V4.1 Flash 1017 US — so for the agents that move,
Stage 3's provider choice *is* the model choice *is* a quality gate: can Flash read a diff as well as
Sonnet did? That question is asked only after Stages 1 and 2 have been proven with the models
unchanged, which is what makes the answer interpretable. **The question is now scoped to the
subagents**, because the orchestrator does not move: the verdict's model is held constant through
Stage C, so a subagent regression cannot be confused with a verdict regression and a verdict failure
has already been ruled out by Stage B.

If it says no, **the fallback is three config lines**: point `scout`, `architect` and
`deep-reviewer` back at Bedrock's `global.anthropic.claude-sonnet-5-5`, which the bearer token from S7
still authorises and which S8 already proved on that route. No new key, no `worker.ts` change, no
`delegate-secret.ts` change, and the orchestrator is untouched because it never left. **S10's rollback
is that same move**, so the fallback is the revert rather than a second piece of work. Nothing in it
reaches for Bifrost, which stays rejected for this worker on the blast-radius grounds above.

Stage 2's failure mode is different and cheaper, because the previous route is still deployed:
Bedrock's Claude is not Anthropic's Claude at this task, or `claude-opus-5-5` is not there at all,
and S8's revert returns the reviewer to `api.anthropic.com` with the same models and the same call
layer. Nothing in this plan depends on Stage 2 succeeding; it depends on Stage 2 being *tried*, because
it is the only thing that turns "provider-agnostic" into a measurement.

**Spend has to be separable in AWS's own reporting, not only in delegate's arithmetic.** The
price table below gives the reviewer a `costUsd` for its own cap and for the eval gate. That is
delegate's arithmetic and it is not invoice-grade — it ignores discounts, commitments and free tier —
so it cannot answer "what did the PR reviewer cost us" in a Cost Explorer line.
`docs/workbench-account.md` ("Tracking Bedrock usage by user") already settled how to do this for the
workbench's coding traffic, and it weighs three mechanisms: IAM principal attribution through model
invocation logging, which records `identity.arn` with every invocation and which a caller cannot omit
or forge; per-request metadata tags, which AWS does not enforce; and application inference profiles,
the only option whose tags reach Cost Explorer as cost allocation tags.

**Decided here: IAM principal attribution, on the principal S7 already creates.** That document rejects
profiles at length, and every reason is worse here than it was there: a profile is tied to one model, so
the count multiplies per caller per model and grows with each version bump; `bedrockInvokeResources()`
would have to enumerate them against a 10240-byte policy limit the narrower list already uses about half
of; and letting an agent create its own re-tags attribution as self-asserted, which is not attribution.
For this workload the objection that kills profiles is also what it does not need: there is exactly
**one** caller, so the many-to-many splitting profiles exist for is absent, and a single dedicated
principal gives attribution by `identity.arn` for free.

It is cheap because it reuses what the credential step already builds. S7's principal is a stable
identity in the account, so attribution is that account's model invocation logging pointed at it, with
the four `*DataDeliveryEnabled` flags **off** — `docs/workbench-account.md` records that the record,
`identity.arn` and the token counts survive with all four disabled, and that this is expected rather
than confirmed, which is why its acceptance criterion is one real invocation followed by reading the
log group. The mechanism already exists in Pulumi in `deploy-workbench/index.ts`
(`aws.bedrockmodel.InvocationLoggingConfiguration`), so this configures an existing pattern rather than
adding machinery.

Two limits are stated rather than glossed. **Token counts times a rate card are not invoice accuracy** —
that document says so about its own choice and it holds here; if finance needs the real number, the
route is account-level budgets and Cost Explorer, not forty profiles. And **whether a bearer-token call
reports the invoking principal in the CUR the way a SigV4 call does is unverified**: the token is
presented instead of a signature, so attribution may land in invocation logs and not in Cost and Usage.
S8's gate is one real invocation plus a Cost Explorer read naming the reviewer's principal, because
that is the only thing distinguishing "attributed" from "logged".

**Amended at step 7** (2026-12-02): the decision above is superseded by **tagged application inference
profiles**. With no IAM user there is no stable principal to attribute to, and the two limits just
stated were the reason to prefer a mechanism whose tags reach Cost Explorer. The objection to profiles
does not apply to this workload: it was many callers times many models, and delegate is one caller and
two models, so four profiles cover prod and eval. They carry `service=delegate` and `env=prod|eval`,
activated as cost allocation tags in the payer account. `bedrockInvokeResources` and its policy-size
budget are untouched, because the profile ARNs live only in `deploy-infrastructure/delegate-bedrock.ts`.
S8's attribution gate becomes a Cost Explorer read of the `service=delegate` line showing the deployed
review's spend, in place of a read naming a principal.

**Cost is pinned in the repo, one provider at a time, and every row stays live.** `delegate/pricing/models.json`
carries the rates the shipped code spends. Its **Anthropic** rows land in S5, its **Bedrock** rows in
S8, and its **Fireworks** row in S9 — in each case before the step whose code uses it, so the spend cap
is never reading a table that has no row for the call it is bounding. Because S10 moves only the
subagents, **no row supersedes another**: the Anthropic rows price the judge, the Bedrock rows price
the orchestrator, and the Fireworks row prices the three subagents, all at once. A `costUsd` is now the
sum over three tables, and the per-step attribution already needed for the cap is what makes that
sum computable rather than a blended guess. The Fireworks numbers are the US 1.5×
rate — `input: 0.45, output: 1.8, cacheRead: 0.009, cacheWrite: 0`, the figures in
`agent-swarm/host/global-setup-script.sh` — **not** pi's catalog figure of 0.3/1.2 (verified in the
installed `fireworks.json`; under-reports by a third), and not zero. This is no longer a patch to a
harness catalog; it is delegate's own price table, used to turn `usage` into dollars.

**The judge stays on Anthropic.** `judge.ts` is a raw `fetch` to `api.anthropic.com`, not Claude
Code. Deliberately: it is the frozen instrument (changing it invalidates every recorded verdict) and
independence argues for it — a blind judge must not share a family with the arms it scores. The
residual Anthropic surface is exactly three things: the CI `ANTHROPIC_API_KEY` secret in **11
occurrences** in `delegate-eval.yml` (`:81` and `:86` are the pre-flight check, the other nine are
step env) plus **7** in `delegate-eval-run.yml`; `judge.ts`'s call plus `DEFAULT_JUDGE_MODEL`; and
the **20** `CLAUDE_CODE_DISABLE_*` lines in those workflows (12 and 8) — no-ops for anything but the
Claude CLI, which can go first and independently. Use a **separate** Anthropic key for CI, so judging
spend is separable and deleting the worker's old key is not the same event.

> **Amended at step 8 (2026-12-05).** The judge moves to Bedrock, on the same model. The goal set for
> this work on 2026-12-02 is no tight coupling to Anthropic, and a judge that can only reach
> `api.anthropic.com` is the one caller that would keep the Anthropic key alive forever. The paragraph
> above stays because both of its reasons still bind, and the move is built around them:
>
> - **The instrument is not changed blind.** Changing the judge's route at the same moment as the
>   reviewer's would hide a change in one behind the other. So the judge gained a Bedrock path that is
>   off by default (#641): it runs on the eval `claude-sonnet-5-5` profile only when
>   `DELEGATE_BEDROCK_ROLE_ARN` and `DELEGATE_BEDROCK_PROFILES` are both set, minting its own
>   short-term token from the eval role, and stays on `api.anthropic.com` otherwise. Its prompt and
>   tool schema do not change. Before Stage B's gate is read, `review:rejudge` re-judges the stored
>   block verdicts on Bedrock with the reviewer's output held fixed, and the comparison is posted on
>   the Epic. **If more than one case flips, the judge stays on Anthropic for Stage B**, and that is
>   recorded there. Only once the comparison passes does the gate step itself get the role ARN.
> - **Independence is what it was.** The move changes the route, not the model: the judge is still
>   `claude-sonnet-5-5`, so its relation to the arms it scores is unchanged.
>
> What this changes elsewhere in this document: the CI `ANTHROPIC_API_KEY` stays only as the judge's
> fallback until the step that retires Anthropic direct removes it, so the key does go away in the
> end; and the Anthropic rows in `delegate/pricing/models.json` price the judge only until it moves.

## The plan

One PR per step, in this order, each independently revertible. The ordering is forced five ways:
`runAgent` (`agent.ts:40`) *is* the SDK, so the seam is neutralised before anything moves; the call
layer goes **before** the provider, and the provider **before** the model, so each stage gets a clean
A/B; `deploy.yml` runs `./deploy.sh` on **every push to `main`** (`:6`, `:135-138`), so a step that
changes code is a deploy the moment it merges; `deploy/check-secret-keys.ts:51-57` enforces only that
a *declared* key is present, so a key the code needs that nobody declared is never noticed — which is
why every credential step declares a key, additively, **before** the step whose code calls it; and
`DELEGATE_GATING_MODE` is `enforce` in the deployed task definition (`deploy/components/worker.ts:159`),
so the reviewer keeps its merge authority through every stage unless something takes it away first.

> **Amendment (step 5, this PR).** The paragraph below was the argument for splitting S4 out of S5,
> and **S4 is cancelled**: `DELEGATE_GATING_MODE` stays `enforce` through every remaining step, and
> `deploy/components/worker.ts` is not touched. The reasoning is kept verbatim underneath because the
> trade it records is the thing a reader needs to weigh, not a mistake to erase. What replaces it,
> and what cancelling it costs, is in **"S4 is cancelled"** below this table. The short version: the
> premise was that a canary is the only signal against a false approve, and that premise was true —
> the correction is that **S5 cannot create a false-approve risk it does not already have**, because
> `delegate/review/**` is not on the `CODEOWNERS` opt-out list, so an S5 PR needs a human code owner
> whatever the gating mode is. Under `enforce` that human is a second opinion instead of the only
> one. That is a real loss of production measurement against a risk that has not moved, not a
> measurement that was replaced.

**The canary comes before the first unmeasured reviewer, not after the last one.** The previous
version flipped to `shadow` only for a canary after the final stage, which meant the call-layer swap
and both provider moves all deployed under `enforce`: an approval from a reviewer nobody had measured
could merge a PR touching only the de-owned Pulumi trees. The plan itself records that neither
offline harness can grade the call layer — `neverTouch` and `CANDIDATE_FILES` both exclude exactly
those paths — so the only protection against a false approve is the canary, and a canary that runs
last cannot protect anything. **S4 takes the authority away before S5 exists**, and it stays away
until S11 restores it.

> **Superseded at step 5.** The last sentence is no longer what happens: S4 was cancelled before it
> merged, so the authority is never taken away and S11 has nothing to restore. The paragraph is also
> the clearest statement of what the cancellation gives up — read it as the cost, not as the plan.
> The de-owned Pulumi trees still exist and a bot approval on one of them still decides a merge; that
> residual is named in **"S4 is cancelled, and what that trades"** immediately below.

### S4 is cancelled, and what that trades

**Decided by the engineer at step 5, before S4 merged and before S5 opened: `DELEGATE_GATING_MODE`
stays `enforce`, step S4 is cancelled, and the reviewer keeps its merge authority through every
remaining step.** `deploy/components/worker.ts` is not touched by this step or by S11. Three facts,
verified rather than inherited, each of which has to hold for the cancellation to be reasonable:

1. **The per-PR eval this plan needed does not exist.** `delegate-eval.yml` triggers on an
   `issue_comment` (`delegate eval`), and `delegate-eval-run.yml` is `workflow_dispatch` only. Nothing
   measures a PR when it opens, and the only required status check on `main` is `["deploy"]`
   (ruleset 12708817, re-read while writing this). A canary window would have had to be assembled by
   hand from stored records in any case.
2. **Neither harness can grade this step.** `CANDIDATE_FILES` (`delegate/review/eval/dispatch.ts:10`)
   lets a candidate branch differ in only `delegate/agents/pr-reviewer.ts` and
   `delegate/agents/pr-reviewer-subagents.ts`, and the arms harness's `neverTouch` list
   (`.claude/skills/hill-climb/targets/delegate-pr-reviewer.json`) covers `delegate/review/`,
   `delegate/framework/`, `delegate/review/eval/`, `.github/`, `package.json` and `package-lock.json`.
   S5 changes exactly those paths. This is the plan's own "The evidence gate" argument, and the
   cancellation does not weaken it: it is the reason no *automated* grade exists, and therefore the
   reason a canary was the only remaining signal, which is why losing it is a real loss.
3. **S4's stated premise does not hold for S5.** The `shadow` window existed so the offline-unmeasured
   call layer could not approve a merge. But `delegate/review/**` is **not** on the `CODEOWNERS`
   opt-out list — only `/deploy/`, `/deploy-org/`, `/deploy-workbench/` and `/deploy-infrastructure/`
   are, and every `deploy/` carve-out within those is re-owned explicitly. With
   `require_code_owner_review: true` and `require_last_push_approval: true` in the ruleset, **an S5 PR
   needs a human code owner whatever the gating mode is.** `enforce` therefore costs nothing on the
   step it was aimed at, and keeps the reviewer's approval as a second opinion on it.

**What is lost, and it is not nothing.** The canary would have produced 10–20 production
*would-approve* decisions inside the Stage A/B/C windows — the only evidence about the deployed
reviewer's judgement that no offline round can give, because the offline rounds hold the prompt, the
schema and the models fixed and measure what the reviewer *finds*, not whether it *approves* what it
should not. **Cancelling S4 removes that signal and creates none.** The Stage A/B/C cold A/B rounds are
unaffected and remain the primary measurement for S5, S8 and S10; they were never a substitute for
it, and this document does not now claim they are. The engineer accepted the trade on facts 1–3: the
canary was the plan's *only* protection against a false approve, and the step it was protecting is
already covered by a required human approval.

**The case the canary was really for, and where it now sits.** The premise bites when a bot approval
genuinely decides a merge, which means a PR touching only an unowned Pulumi tree — and those are
exactly the human-owned carve-outs the later steps touch: S7 creates an IAM user and its policy (**amended
at step 7**: two roles and four profiles in `deploy-infrastructure/delegate-bedrock.ts`, carved back to
human ownership), S9 declares a key. A human reviews those anyway, which is what makes the residual small rather than nil.
It is recorded here rather than dropped, and S11 is the read that would find it after the fact: an
approval on a de-owned tree that a human later had to correct. **A canary could have stopped that
approval; S11 can only find it.**

**What this does not change.** S5–S12 keep their numbers and their scopes. S4's row is struck through
in place rather than deleted, so the `Step: N` binding (below) is unaffected, and S11 keeps its slot
while changing from a deploy to a read. Nothing else in the ordering argument moves: the call layer
still precedes the provider, and the provider the model, because that argument was always about which
stage caused a regression.

| # | Stage | Step | Reversible? | Evidence gate |
|---|---|---|---|---|
| **S1** | — | **Delete the dead CLI install.** `delegate/worker/Dockerfile:4` is proven dead: nothing sets `pathToClaudeCodeExecutable` (0 hits repo-wide) and the SDK resolves its own platform binary by `require.resolve`, never `PATH`. ~346 MB, no behavioural risk. | revert + rebuild | `deploy.yml` builds and pushes; **one real review posted end to end** from the new image; image size recorded before/after. |
| **S2** | — | **Neutral runner contract.** Local `McpServerConfig`, a `ToolCallHandler` matching the new call layer, a structured-output ask, a step and usage result — the six SDK-derived fields leave `types.ts` (`AgentConfig`'s `permissionMode`, `agents`, `tools`, `outputFormat`, and `RunOverrides`' `preToolUseHooks`, `resume`), replaced by AI SDK shapes (`tools: ToolSet`, a `prepareStep`-shaped hook, `output: { schema }` — **amended at step 2**: this row said `output: Output.object(...)`, which cannot be the field's *shape*, because `Output.object({ schema })` returns `{ name, responseFormat, parseCompleteOutput, parsePartialOutput, … }` and carries no `schema` member (checked against `ai` 6.0.333), so it is not assignable to a `{ schema }` ask. The ask is `{ schema }`; S5 wraps `Output.object` around it at the call site, which is one line in `runAgent`). Split `GIT_TOOL_NAMES` (`git-tool.ts:5-10`) into a constants module with no SDK import. `AgentResult` and `Result` gain the token `usage` the Claude SDK already reports (`agent.ts:208`) and the replay already discards, so the baseline side records counts and not only a dollar total. `agent.ts` keeps a behaviour-identical Claude implementation. | yes (refactor) | `npm run build` (the only full typecheck; `tsx --test` does not typecheck) plus `npm test`; a byte-identical review prompt for a recorded bundle; `agentEnv` and both guard tests unchanged and green; a replay result file carries non-null `usage` beside `costUsd`. |
| **S3** | — | **The security seam.** Both guards on the new handler type — `pathGuardHook` (`run.ts:78`) and `replayToolGuard` (`replay.ts:358`) — with the normalisation described above applied *before* the prefix test — **amended at step 3**: the guard must also test the literal spelling it was given, not only the normalised one, for as long as the tool opening the file is not ours (see the amendment in section 3; checking only the normalised spelling is a live symlink bypass at this step). Symbol names rather than line ranges, deliberately: the ranges differ between the PR base and `main`, and the drift is what made the first version of this document stale. | yes | The adversarial table above passes; every existing denial assertion kept; the `agentEnv` / `pathGuardHook` tests in `run.test.ts` and the `replayToolGuard` pair in `replay.test.ts` rewritten, never deleted. |
| **S4** | — | ~~**Take the merge authority away: flip to `shadow`.**~~ **CANCELLED at step 5** (the engineer's decision, recorded in "S4 is cancelled" below). No `worker.ts` change, ever: `DELEGATE_GATING_MODE` stays `enforce`. The row is kept, struck through, so `S5`–`S12` keep their numbers and so a reader can see what the slot was for. The text below is what it would have been, unedited. Under `shadow` nothing is ever approved — `verdict` is `approve` only when `gating.mode === "enforce"` (`gates.ts:150-152`) — and the status line reports what the gate *would* have done, so the canary's numbers come from the deployed task rather than from a side run. | — (nothing to revert) | None. Superseded by the evidence the cancellation records: the per-PR eval cannot grade this, neither offline harness can, and the code-owner rule already requires a human here. |
| **S5** | **1. The call layer** | **The call-layer swap, on Anthropic.** `runAgent` over the AI SDK in a spawned Node child with the explicit allowlist env, still on `claude-opus-5-5` / `claude-sonnet-5-5` through `@ai-sdk/anthropic` — **neither provider nor model changes**. Tools are the `tool()` set we write (read, grep, glob, `git-tool`), each guarding its own paths; subagents stay child invocations returning usage to the parent; **the step and spend caps as delegate's own counters plus one abort**, with a test that each fires; `git-tool` keeps `isSafeRef` / `isSafePath` / truncation verbatim; `agentEnv` gains the provider key and drops `CLAUDE_`/`DISABLE_`, and is **shaped for a non-role credential** so S7 and S8 can add a bearer token without reshaping it. **`delegate/pricing/models.json` lands here with the Anthropic rows**, because the spend cap this step ships cannot fire against an empty table. | revert + deploy (image tag retained) | **Stage A**: call-layer parity at constant provider and model. **`costRatio` is gated on token counts, not dollars** — see the gate below — since only this side is table-priced. Deployed under **`enforce`** — S4 is cancelled at step 5, so there is no canary window, and a review from the deployed task after this step is a live reviewer with real merge authority. Its first approvals are therefore the second opinion a human already had to give (`delegate/review/**` is human-owned), not a canary. |
| **S6** | 1 | **Dependency removal.** `package.json:22`, regenerated lockfile, the 4 `CLAUDE_CODE_DISABLE_*` lines still in `delegate-eval.yml`, `eval/cache.ts:26`'s comment. **Amended at step 6**: the 20 this row counted were 12 in `delegate-eval.yml` and 8 in `delegate-eval-run.yml`; `main` has since deleted the second file and the first is down to 4, and those 4 are this step's scope. This row also said "`Skill` out of the default allowlist (`agent.ts:80`)", and that reference is stale. S5 deleted the `allowedTools: config.allowedTools ?? […]` fallback inside `runAgent`'s `query()` options (`7ccb6a6`; `0306ebc` deletes it), so `agent.ts` has no default allowlist to trim: `toolNamesFor` starts from `Object.keys(config.tools)`, and `Skill` can only come back by an agent declaring it. **What the step wants is already true**, and this change only pins it with a test. Also `delegate/review/eval/block-judge.ts`, which imports `query()` from the SDK for the no-API-key local path and has to move to the AI SDK's judge or be deleted. Now safe: nothing runs on the SDK any more. | revert | `npm test` and `npm run build` green; a full cold `delegate eval` after the lockfile change (every cached run is re-keyed); image size after. |
| **S7** | **2. The route** | **Create the Bedrock principal and declare its key, additively.** The step does four things, because a bearer token is a credential for an IAM principal and that principal has to be built: (1) a **dedicated IAM user and its policy in Pulumi** (`aws.iam.User`, `aws.iam.UserPolicy`, available in the pinned provider), scoped to the two profiles this reviewer uses — `global.anthropic.claude-opus-5-5` and `global.anthropic.claude-sonnet-5-5` — and to their foundation-model ARNs, composed with `bedrockInvokeResources` (`utils/bedrock-models.ts`) so the scoping is one function and not a hand-typed ARN list; (2) `deploy/bedrock-invoke-principals.test.ts` **extended to name that principal deliberately**, so the file list grows by exactly one reviewed entry instead of the test staying green by never looking at a console-made key; (3) the key itself minted as a **long-term** Bedrock API key, since a short-term one expires within 12 hours and the worker has no refresh path, with the value put into the live `DELEGATES` secret out of band first; (4) `deploy/delegate-secret.ts` gains `AWS_BEARER_TOKEN_BEDROCK` and **keeps `ANTHROPIC_API_KEY`**. **No `worker.ts` change** — the token reaches the child through `agentEnv`'s allowlist, not the task role, so the task role still holds no invoke grant. It also **states, in the PR body, which account the reviewer's task runs in and which profiles the principal may invoke**, the one thing this document cannot settle from the repo. Human-owned carve-out, its own PR. **Amended at step 7** (2026-12-02): the text above is superseded; see the amendment in "Provider and model: settled". What the step does instead: (1) in `deploy-infrastructure/delegate-bedrock.ts`, four tagged application inference profiles (prod and eval, Opus and Sonnet) and two roles, `delegate-bedrock-reviewer` trusted only by the worker's task role and `delegate-bedrock-eval` trusted only by `github-actions-delegate-eval`, each able to invoke only its own profiles; (2) one `sts:AssumeRole` statement on the task role and one on the eval CI role, and **no `bedrock:*` action on either**; (3) that file and its test carved back to human ownership in `CODEOWNERS`, and `deploy/bedrock-invoke-principals.test.ts` naming it deliberately; (4) the worker env `DELEGATE_BEDROCK_ROLE_ARN` and `DELEGATE_BEDROCK_PROFILES` as plain task env, set only after the infrastructure stack is applied. There is no key, no IAM user, no `DELEGATES` change and no `delegate-secret.ts` change. | yes | `pulumi preview` shows the new user, its policy and the one added entry in the task's `secrets`, and nothing else — explicitly **no** change to the task role's inline policy; `bedrock-invoke-principals.test.ts` passes **with the new principal named in it**; the policy's resource list is the two profiles and their foundation-model ARNs, asserted in Pulumi preview output; `check-secret-keys.ts` passes with both keys declared; the PR body names the account and the profiles; a real review still posts, still on Anthropic direct. **Amended at step 7**: the gate is now `pulumi preview` on the infrastructure stack showing four profiles, two roles, two inline policies and no IAM user; on the ops stack, one added `sts:AssumeRole` on the task role and one on `github-actions-delegate-eval`, with no `bedrock:*` added to either; `bedrock-invoke-principals.test.ts` passing with `deploy-infrastructure/delegate-bedrock.ts` named in it; after the apply, a token minted from the reviewer role invokes a prod profile and gets `AccessDenied` on an eval profile; and a real review still posts, still on Anthropic direct. |
| **S8** | 2 | **The provider move, to Bedrock, at constant model.** `@ai-sdk/amazon-bedrock` replaces `@ai-sdk/anthropic`; model ids become the `global.` profiles `utils/bedrock-models.ts` already lists and the region becomes explicit; `agentEnv` allowlists the bearer token and the region. **The models do not change** — `global.anthropic.claude-opus-5-5` and `global.anthropic.claude-sonnet-5-5` are both in that list. `structuredOutputMode` is **pinned** rather than left on Bedrock's `auto`, which switches between native output and a JSON tool per model and schema. **`delegate/pricing/models.json` gains the Bedrock rows here**, so the stage's nonzero `costUsd` gate has a rate to compute from. **Amended at step 7**: the model ids are the application inference profile ARNs S7 creates, resolved per run from `DELEGATE_BEDROCK_PROFILES`, not the `global.` system profile ids, and the bearer token is minted per run by the parent rather than read from `DELEGATES`. | yes (flip the provider import back, with both keys declared) | **Stage B**: same models, two routes, one variable. Quality gated; `costRatio` recorded, not gated, because the two sides price from different table rows. One review from the **deployed task** recording nonzero `costUsd`. And **one Bedrock Cost Explorer read naming the reviewer's principal**, checked against a single invocation from that task — the test of whether a bearer-token call is attributed in Cost and Usage the way a SigV4 call is, which the section above records as unverified rather than assumes. **Amended at step 7**: that read is now the Cost Explorer `service=delegate` line showing the deployed review's spend, since attribution is by profile tag, not by principal. **Amended at step 8**: before this gate is read, the stored block verdicts are re-judged on Bedrock at constant reviewer output (`review:rejudge`); at most one flipped case lets the Bedrock judge score Stage B, and more than one keeps the Anthropic judge for it. |
| **S9** | **3. The model** | **Declare the Fireworks key, additively.** The same pattern as S7, applied to the third provider: value into the secret out of band, then `FIREWORKS_API_KEY` added to the declared list while both earlier keys stay. **`delegate/pricing/models.json` gains the Fireworks row here.** It is **not** the last provider the plan uses: S10 moves only the subagents, so the Bedrock rows added in S8 stay live for the orchestrator and the Anthropic rows stay live for the judge. No code change. Human-owned carve-out, its own PR. | yes | As S7, and `check-secret-keys.ts` passes with three keys declared. |
| **S10** | 3 | **The model move, for the subagents only.** `scout`, `architect` and `deep-reviewer` move to Fireworks' `deepseek-v4p1-flash-1017-us`; **the orchestrator stays on Bedrock's `global.anthropic.claude-opus-5-5`**, so the structured verdict keeps the model Stage B proved. Per-agent, because each subagent already carries its own `model` field — no `prepareStep`, and no run spanning two providers. Fireworks US-only serves exactly one model, so pointing all four at it would collapse the two-tier split the reviewer ships today. Code only — both keys were declared in S7 and S9 and both stay declared, so the rollback is three config lines. | yes (point the three subagents back at Bedrock's `global.anthropic.claude-sonnet-5-5`) | `npm run build` and `npm test`; **Stage C** of the gate below, which now gates the subagents' quality and records the orchestrator as unchanged; and one review from the **deployed task**, not a local smoke prompt, recording nonzero `costUsd` — a smoke prompt cannot see the task definition's `secrets` and would pass on a key the task does not have. |
| **S11** | — | **Post-Stage-C production read, instead of restoring `enforce`.** **Amended at step 5**: there is nothing to restore, because S4 is cancelled and the mode never leaves `enforce`. The slot keeps its number and becomes the point where a human reads what the deployed reviewer did across the three stages: the `ReviewRecord`s for the whole S5→S10 window, with `action`, `gates` and `review_failed` counted against the same window length before S5. No deploy, no `worker.ts` change; this is a read, and if it goes badly the revert is the stage that regressed. | — (a read, nothing to revert) | The window's counts — approvals, comments, `review_failed` — against the pre-S5 baseline of the same length, and a named human who read the approvals made on the de-owned Pulumi trees. **This is not the S4 canary**: it observes a reviewer that is already deciding merges, so it cannot prevent a false approve, only find one, and the finding is a revert of a stage rather than a flip of a mode. |
| **S12** | — | **Docs and the plan amendment.** `CLAUDE.md:14,145`, `delegate/README.md:3,26,30`, `eval/README.md`, `docs/pr-previews.md:123` (also `getSecretVersion`→`getSecret`), and `docs/plan-gated-merges.md:378` as a **plan amendment, not a checklist edit**, because its "`anyOf` … because that is the keyword Anthropic's structured-output dialect supports" becomes false. | yes | Docs only; the amendment PR names its plan and step. |

**What S5 delivers that the old call-layer step did not.** Two things at once: **the provider seam** — a
`provider(modelId)` expression as a value, so S8 and S10 are a provider import and a key rather than a
rewrite — and **the mixing capability** — `prepareStep` returning `{ model }`, which is how a cheap
model covers the tool grind and a strong one gives the verdict. S5 does **not** configure mixing.
S5 is parity at a constant provider and a constant model, and turning mixing on before parity is
proven would make Stage A uninterpretable: a regression would have two candidate causes again. The
capability lands in S5; the configuration is deliberately deferred until after Stage C.

**Effort: ~14.0 engineering days** — **amended at step 5**: the previous figure was 14.25 (S1 0.5,
S2 2, S3 1, S4 0.25, S5 5, S6 1.5, S7 0.5, S8 1.5, S9 0.5, S10 0.75, S11 0.25, S12 0.5). S4's 0.25
is cancelled with the step and comes straight off: 14.25 − 0.25 = **14.0**. **S11 keeps its 0.25** and
changes meaning rather than size: it was a one-line human-owned PR, and it is now a read of a reviewed
window — not smaller, because the human who signs it makes the judgement the canary would have made.
That is the whole saving, and it is a quarter day: **the cancellation does not shorten the plan by
any other amount.** Plus the ~25% contingency the plan already carries, so **~17.5 days** rather than
~18. The contingency sentence stays honest for the same reason it did before — **S10's quarter day**
for per-agent model wiring and the scoped Stage C read, **S8's 1.5** for a provider swap with its own
model-id, region and structured-output work, and **S7 and S9's day between them** for a credential
declared and deployed twice are all still in the number, and none is affected by the cancellation.
**What it does not save** is the two-and-a-half-day premium for a three-stage sequence over a
two-stage one: that is Stage B's, and Stage B is still gated.

**Eval spend is three rounds and still lower than it was.** Stage A ~$330, Stage B ~$90–170, Stage C
~$90–170: roughly **$520–670**, against ~$840 for the previous two rounds plus its ad-hoc portability
leg. The leg is no longer a side run — it is Stage B, a gated round, and it reuses Stage A's Anthropic
side as its own Anthropic-direct side. Three rounds for one variable each is cheaper than two rounds
and one unmeasured claim.

**The credential rule applies twice, and that is the point.** S7 and S9 each *declare* a key while
every earlier key stays declared, so neither the code nor the task definition is ever in a state
where a running review lacks a key it needs. `deploy.yml` deploys on every push to `main`, and
`check-secret-keys.ts` notices only a *declared* key that is absent — so "add one, drop the other" in
a single infra PR takes every review down with no error anywhere.

**Nothing is ever dropped, because two providers stay live.** S10 moves only the subagents, so after
Stage 3 the worker runs on `AWS_BEARER_TOKEN_BEDROCK` for the orchestrator and `FIREWORKS_API_KEY` for
the three subagents, in the same task, at the same time. Both must be declared and injected for as
long as the split exists. There is no step in this plan that undeclares a provider key, and S9's "the
last provider it needs" is corrected above — it was the assumption that Fireworks replaced Bedrock,
which the orchestrator decision reverses.

`ANTHROPIC_API_KEY` therefore leaves the worker in three later PRs, none of them in this plan: it
stops being *used* at S8, when the Bedrock bearer token takes over, while staying declared; it is
*undeclared* after the canary, which is what makes it inert since the task definition injects only
declared keys; and its *value* is deleted weeks later — the one irreversible act. Until the second of
those, S8's rollback is real: the key is still declared and injected, so flipping the agent back to
Anthropic direct works with no deploy-ordering problem. The judge stays on Anthropic permanently
(above), so this key never fully goes away; only the worker's copy does. **Amended at step 8**: the judge moves to
Bedrock behind a re-judge comparison (the amendment under "The judge stays on Anthropic"), so once it
has moved, CI's copy of the key goes too. **The two keys that survive
Stage 3 are the other two**: the Bedrock token because the orchestrator runs on it, and the Fireworks
key because the subagents do.

**Two things deliberately not done.** `ReviewRecord` does not change (above). And
`.claude/skills/hill-climb/` does not move: `eval/arms.ts:45-47` reads its `targets/*.json` at
runtime as the `neverTouch` source of truth, so moving it is a code change, and `.dockerignore:4`
excludes `.claude`, so moving it into an agent-read path would start shipping it in the image. Its
`SKILL.md:15` credential line is stale for #488's loop and should be fixed where it is.

## The evidence gate, and why the old one did not work

**The hole.** `eval/arms.ts:63` refuses an arm that differs from the scorer in the `neverTouch`
paths, which `.claude/skills/hill-climb/targets/delegate-pr-reviewer.json:7-13` defines as
`delegate/review/eval/`, `delegate/review/`, `delegate/framework/`, `.github/`, `package.json`,
`package-lock.json`. The runner seam lives in exactly those paths, so **the arms harness cannot
grade a runner swap in either direction**. `delegate eval` has the same problem from another angle:
`eval/dispatch.ts:10` limits a candidate branch to two literal-only files (`CANDIDATE_FILES`).
Widening either list would let a candidate grade itself, which is the one property they exist to
guarantee. **Decided here: neither is widened, and the swap is not measured by either.**

**The gate instead: three cold A/Bs, human-assembled, one variable each.** The eval already takes a
results directory as its baseline (`--mode gate --base <dir>`), which is all a comparison needs if a
human assembles the pair. Every round **freezes the cases** at the current manifest — editing a case
invalidates its cached answer, and all three are structural questions, not prompt questions.

**Stage A — the call layer, at constant provider and model** (gates S5). Both sides on
`claude-opus-5-5` and `claude-sonnet-5-5`, both against `api.anthropic.com`: `results-old` (Claude
Agent SDK) and `results-new` (AI SDK), three runs per case, scored by **one** checkout — the branch's
`expect.ts`, so neither side grades itself. ~$330. This is the round that can be trusted most,
because the prompt, the output schema, the provider and both models are held fixed. A regression here
is the call layer, full stop.

**Stage B — the route, at constant model** (gates S8). `results-ai-sdk-anthropic` (Stage A's new
side, reused, so only one side is cold) against `results-ai-sdk-bedrock`: same two Claude models,
reached two ways, one variable. ~$90–170. **This is the round that measures the plan's central
claim**, and it is why the third stage exists: a call layer that works over exactly one provider is
indistinguishable, from the evidence, from one that is not portable at all. It also proves the pinned
`structuredOutputMode` for a schema this shape, which is the one place Bedrock's `auto` behaviour
could quietly change the call.

**Stage C — the subagents' model** (gates S10). `results-ai-sdk-bedrock` (Stage B's new side, reused)
against `results-ai-sdk-fireworks`, one variable changed: ~$90–170, since only the subagents' model
differs. **What it gates, per side**: the three subagents' contribution — whether `scout` still raises
the leads that lead to the findings, `deep-reviewer` still confirms them, and `architect` still adds
what it added — scored the same way Stages A and B score it. The orchestrator is **not** varied, so it
is not gated here; its model is unchanged from Stage B, and its structured-output conformance was
settled there. If the subagents fail, **the fallback is S10's own revert**: point them back at
Bedrock's `global.anthropic.claude-sonnet-5-5`, which S7's token already authorises. Stages A and B
stand — the call layer and the provider route are both already proven — so a failure here is a model
decision, not a plan restart, and it costs no new credential and no `delegate-secret.ts` change.
**Extending it to the orchestrator is a separate question** and deliberately not in this round: it
would re-measure the verdict on a new model, which is a decision about the reviewer's judgement and
not about portability.

**What every round gates on:** no case main passed on every run regresses; holdout counts only, never
holdout ids; the judge's pairwise verdict not-worse; `--final true` so a rerun that never happened
cannot pass.

**Decided here: Stage A gates on token counts, not on `costRatio`.** The two sides are not priced the
same way and cannot be made to be from the artifacts that exist. Only the new side is table-priced;
the old Claude Agent SDK side reports `total_cost_usd` itself (`delegate/framework/agent.ts:203`, and
`:223` on the error path) and every recorded baseline carries that number. A ratio of two differently
computed totals could move because of how cache reads, cache writes or a rate are accounted, rather
than because either call layer used more tokens — which is exactly the confound `COST_LIMIT` exists
to avoid. The alternative was re-pricing the old side through the table, and **it is not available
against the baselines that exist**: `Result` (`eval/replay.ts`) stores `costUsd` and no token counts,
so there is nothing to re-price with. It becomes available only for runs recorded after S2 starts
persisting `usage`, which is one more reason S2 does that.

So Stage A compares `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens` per case,
side by side, from the `usage` both sides now record; the gate is a token ratio with the same 1.1
ceiling `COST_LIMIT` already uses, and a human reads the dollar consequence rather than gating on it.
Stage A therefore does **not** claim the two sides "price the same table rows", because they do not.
Stages B and C record `costUsd` and gate nothing on it, since their two sides price from different
rows — Bedrock's Claude rates are not Anthropic's, and Fireworks' are not either — and a human reads
the first three production `costUsd` values against a billing line instead. The
zero-cost-with-tokens assertion runs automatically in all three.

> **Amendment (step 5): the canary is cancelled, and here is what that costs.** Three passages below —
> "The canary runs *under* the three rounds", "How a false approve is counted", and the paragraph
> that argues the ordering from them — described a window that will not open. They are kept, struck
> through at the head, because the argument for a canary is the argument against cancelling one, and a
> reader who only sees the decision cannot price it. The decision and its three verifying facts are in
> "S4 is cancelled, and what that trades". **What replaces them is
> nothing**: cancelling S4 removes a signal and creates none. The Stage A/B/C cold A/B rounds still
> gate S5, S8 and S10 and are unaffected — those are the primary measurement and they were always
> the thing that told you whether the reviewer still *finds* what it found before. What is lost is
> the production *would-approve* window: the only evidence about the reviewer's judgement on real
> PRs, at a real head SHA, with the deployed task's own configuration. No offline round covers that,
> and this document does not claim it does.
>
> **Why the engineer cancelled it, verified rather than assumed.** The per-PR eval does not exist:
> `delegate-eval.yml` triggers on an `issue_comment` (`delegate eval`) and `delegate-eval-run.yml` is
> `workflow_dispatch` only, so nothing measures a PR automatically; the only required status check on
> `main` is `["deploy"]` (ruleset 12708817, verified while writing this). Neither offline harness can
> grade the step — `CANDIDATE_FILES` (`eval/dispatch.ts:10`) lets a candidate differ in only the two
> prompt files, and the arms harness's `neverTouch` list (`targets/delegate-pr-reviewer.json`) covers
> `delegate/review/`, `delegate/framework/`, `package.json` and the lockfile. And **S4's stated
> premise does not hold for S5**: `delegate/review/**` is *not* on the `CODEOWNERS` opt-out list (only
> `/deploy/`, `/deploy-org/`, `/deploy-workbench/` and `/deploy-infrastructure/` are), so with
> `require_code_owner_review: true` and `require_last_push_approval: true` an S5 PR needs a human code
> owner whatever the gating mode is. `enforce` therefore costs nothing on the step it was aimed at and
> keeps a second opinion on it. The premise was aimed correctly for the case that *does* bite — a PR
> touching only an unowned Pulumi tree, where a bot approval genuinely decides the merge — but those
> are the human-owned carve-outs the later steps touch (S7's IAM user, S9's key declaration), which is
> where a human is already required. That case is the residual risk and it is named below rather than
> dropped.
>
> **What a human should watch after S5 deploys**, since nothing automates it. The reviewer is live with
> merge authority on the de-owned Pulumi trees from the first merge, so: (1) check each review's
> `ReviewRecord` action against what a human reviewer did on the same PR — an approval on a PR a human
> then asked to change is the failure this step can now produce and the canary would have caught;
> (2) watch `review_failed` against the pre-S5 rate, because a call-layer bug surfaces first as runs
> that never produce a verdict, and a failed run posts a failure comment rather than an approval;
> (3) watch the `costUsd` and step counts, which are new counters this step introduced, for a run
> that hits the step or spend cap on an ordinary PR — parity failure looks like a loop, not like a
> crash; (4) read the first few reviews on PRs touching `delegate/` itself, where the reviewer's
> findings are checkable against the diff by hand. None of that is a gate. It is the substitute for
> one, and it is weaker.

~~**The canary runs *under* the three rounds, not after them.**~~ `DELEGATE_GATING_MODE=shadow` was to
be deployed from S4, before the call layer lands, so 10–20 production reviews accumulate inside every
stage's window — no merge outcome can change by construction, because `decide` returns `approve` only
under `enforce`. The requirement was the same one: **zero false approves and `review_failed` at or
below baseline**, measured on the whole window from S4 through S10. S11 was to restore `enforce` only
after that holds. **Cancelled at step 5**: S4 never merged, so the window never opened.

~~**How a false approve is counted.**~~ Kept because it is the shape of the observation S11 now makes
without the `shadow` labelling: a **false approve is a record whose gate approved and whose merge was
wrong**. Under `shadow` the first half was mechanical — the status line read `Shadow: would approve`
exactly when `record.action === "commented"` and `record.gates` was empty (`statusForRecord`,
`run.ts:137`). Under `enforce` it is `record.action === "approved"`, which is the same filter over the
same stored records. The second half was always the judgement: for each approval, whether a later
finding, revert or hotfix showed the change should not have merged. `review_failed` is counted the
same either way — every record with no verdict — against the baseline of the same window length. What
changed is that an approval is now a real one, so a false approve has already merged by the time S11
counts it.

> That is the whole cost in one sentence: **the canary could stop a bad approval; S11 can only find
> one.** The offline gate and the canary were never alternatives — the cold A/Bs say whether the
> reviewer still *finds* what it found before, the canary said whether it *approves* what it should
> not — and cancelling S4 leaves the first intact and the second without a replacement. The engineer
> accepted that deliberately, on the evidence that the per-PR eval does not exist and that a human
> code owner is required on every path S5 touches. It is recorded as a **trade**, not as a
> simplification.

`replayKey` (`eval/cache.ts:26-33`) hashes `delegate/agents`, `delegate/framework`, `delegate/review`
and the lockfile, so S2, S5 and S6 each re-key the cache. Budget the cold sides in one calendar
window — and the three-way split keeps this affordable: Stage B reuses Stage A's new side and Stage C
reuses Stage B's, so only one side of each later round is priced from cold.

**An opportunity the call layer enables, not taken here.** The judge stays on Anthropic (**amended at
step 8**: it moves to Bedrock behind a re-judge comparison, which is a first use of this), but it no
longer has to stay on *one* Anthropic deployment: seat A could run on one provider and seat B on
another, which is a stronger independence claim than "different model family" because it also
removes a shared serving stack. That belongs to the eval's own work, not to this plan, and is
recorded so it is not lost.

## Load-bearing surface, and how to regenerate it

The old appendix listed 200 lines of `path:line` and was wrong within a week. This is only what
*carries* the dependency.

**Imports the SDK** (8 files import it and `package.json` declares it — 10 lines at `7ccb6a6`,
excluding eval fixtures):
`delegate/framework/agent.ts:1` (`query()`), `delegate/framework/types.ts:1` (`HookCallback`,
`Options`), `delegate/review/eval/block-judge.ts:1` (`query()`, the no-key local judge path),
`delegate/review/git-tool.ts:2` (`tool`, `createSdkMcpServer`), `delegate/review/run.ts:5`,
`delegate/review/eval/replay.ts:4` and `replay.test.ts:8` (`HookCallback`), `package.json:22`, and
`eval/dispatch.test.ts:126,163` — fixture *strings* asserting the candidate-diff rule, which must
survive as text. **Installs the binary:** `delegate/worker/Dockerfile:4`, unpinned (2.1.326 today,
~346 MB).

**Passes Claude-specific configuration:** `pr-reviewer.ts` (model, `maxTurns`/`maxBudgetUsd`, the
`tools`/`allowedTools` lists carrying `Task` and `StructuredOutput`, and `outputFormat`);
`pr-reviewer-subagents.ts` (each subagent's `tools` and `model: "claude-sonnet-5-5"`);
`agent.ts:71-91` (default `allowedTools` including `Skill`, `permissionMode`, `hooks.PreToolUse`,
`stderr`); `run.ts:47-73` (env allowlist, its `ANTHROPIC_*` names and `CLAUDE_`/`DISABLE_`
prefixes); `deploy/delegate-secret.ts` (the only human-owned file this plan changes); and
`.github/workflows/` (11 + 7 `ANTHROPIC_API_KEY` occurrences, 20 `CLAUDE_CODE_DISABLE_*` lines).

**Regenerate rather than trust** — the commands do not go stale, which is why the list above is short:

```bash
git grep -n '@anthropic-ai/claude-agent-sdk' -- ':!package-lock.json'   # the dependency
git grep -n 'claude-code' -- ':!package-lock.json'                      # the binary install
git grep -il -e claude -e anthropic -- ':!package-lock.json' ':!*.md'   # all of it, code only
git grep -c 'CLAUDE_CODE_DISABLE' -- .github/workflows/                 # the dead env vars
git grep -n 'ANTHROPIC_API_KEY' -- .github/workflows/
# After the swap these must be empty: the definition of done.
git grep -n '@anthropic-ai/claude-agent-sdk' -- ':!package-lock.json' ':!*.test.ts'
git grep -n 'claude-code' -- ':!package-lock.json'
# And these must stop being empty: the new surface.
git grep -n -e '"ai"' -e '@ai-sdk/' -- package.json
git grep -n '@ai-sdk/' -- delegate/
```

At `7ccb6a6`: 8 files import the SDK and `package.json` declares it (10 lines, excluding eval
fixtures); 121 files / 364 lines match `claude|anthropic` with docs, 107 / 286 in code. The count
moves weekly; the commands do not.

**Two things that look in scope and are not.** `delegate`'s `claude|anthropic` matches that belong to
a different system: `utils/bedrock-models.ts` and its tests, `deploy/bedrock-invoke-principals.test.ts`,
`deploy-workbench/bifrost/*`, `docs/bifrost-*.md`, `docs/workbench-account.md`, the `/anthropic/*`
prefix in `deploy-workbench/ingress.ts`, `gating.ts:247-248` and `codeowners.test.ts:87` (a
`CODEOWNERS` glob), and the `CLAUDE.md` string in
`eval/expected/ops-plan-amends-itself.bundle.json:18`, where editing it changes an eval case. And
the struck `@modelcontextprotocol/sdk` item: it is not in `package.json`, nothing imports it, and
`delegate/framework/mcp.ts` — the file the old plan feared would "lose its SDK" — **does not exist**.

## PR discipline, because every path here is human-owned

`.github/CODEOWNERS` owns `*` by default, and seven paths inside `deploy/` are re-owned after the
owner-less Pulumi lines so the reviewer cannot approve a change to its own logic or authority. So
**one file under an owned path pulls the whole PR into human review** — expected here, since `docs/`
is owned, and the reason each credential change is its own PR (S7, S9) and no step bundles infra with an
agent change. **Do not add anything to the opt-out list** to make any of this mergeable. And **CI
stays split**: `deploy.yml` runs `npm test` in the credential-less `test` job, and nothing here moves
a step that executes code into the job that assumes the deploy role.

**How an implementation PR binds to this plan.** Two lines in the PR body, each on its own line:

```
Plan: docs/delegate-harness-migration.md
Step: 5
```

`Step:` takes **digits only** — `STEP_LINE` is `/^[ \t]*step:[ \t]*(\d+)[ \t]*$/`
(`gating.ts:91`) — so this document's `S5` label must be written `Step: 5`, not `Step: S5`. A
malformed or duplicated `Step:` is silently ignored (`gating.ts:108-111`), which leaves the step's
status where it was rather than failing loudly, so getting this wrong is invisible. `Plan:` is what
the gate reads. `Step:` advances status **and** reaches the verdict: the harness locates that step's
text in this document and puts it in the reviewer's prompt as the spec the diff is judged against
(`pr-reviewer.ts`, `findPlanSteps`), so a `Step:` line that binds to the wrong list changes what the
model is asked. This document's own numbering collides in exactly that way — see the amendment
under "Provider and model: settled".

## What this document could not verify

**No code was run against a model.** The ≈900 MB figure — ~552 MB of platform packages npm installs
because no platform package in the lockfile declares `libc`, ~24 MB `@anthropic-ai/sdk`, ~4.7 MB
SDK, plus the ~346 MB global install — comes from `npm ci` / `npm install -g` on a scratch tree and
from the lockfile, not from an image build. And **five things about the AI SDK path need a spike in
the step that depends on them**, none of them asserted anywhere above:

1. **That `prepareStep` model switching behaves across providers with a message history that spans
   both.** The mechanism is documented and the type permits it (`PrepareStepResult.model`), but a
   history whose tool calls were produced by one provider and whose next step runs on another is not
   something the docs exercise, and provider-specific content parts (thinking signatures, cache
   markers, Anthropic's `container`) are where it would break. This is after Stage C, since mixing is
   configured only once the three stages are done.
2. **Which account the reviewer's Bedrock principal lives in, and what its residency decision is.**
   `utils/bedrock-models.ts` answers both for the workbench account, and
   `deploy/bedrock-invoke-principals.test.ts` pins that Bifrost's task role is the only principal in
   the repo with an `Allow`. The delegate worker is a different account running a different workload,
   so neither the model list nor its "carries no product or voter data" reasoning transfers. S7 states
   the account and the profiles and creates the principal, but *which* account is a decision this
   document cannot make from the repo, and it is the last thing S7 needs from a human.
   **Answered at step 7** (2026-12-02): the infrastructure account (394495727159), with four tagged
   `global.` application inference profiles whose residency was accepted for this workload in the TDD
   review. See the amendments in "Provider and model: settled" and the S7 row.
3. **That `Output.object` against `ReviewOutputSchema` works on Bedrock's JSON-tool path.** Bedrock's
   own documentation warns native structured output can be unreliable across workloads and accounts
   and defaults to `auto`, which falls back to a JSON tool, and the schema here is a two-branch
   discriminated union nested inside another union — the shape most likely to hit that fallback. This
   is the orchestrator's call, which stays on Bedrock, so Stage B measures it and Stage C does not
   touch it. **Fireworks no longer carries this risk**, because the subagents that move there answer in
   a single JSON line the orchestrator parses rather than through a validated object; whether Flash
   produces that line reliably is what Stage C measures.
4. **That a major-version `ai` upgrade stays contained behind `runAgent`.** The seam is designed for
   it, but AI SDK 7 already renames things AI SDK 6 documents (`stepCountIs`→`isStepCount`,
   `system`→`instructions`), and whether the next one lands inside one file is unproven.
5. **That a spawned Node child is enough isolation for the AI SDK path** — that no in-process
   provider fetch, retry or telemetry path reads something outside the allowlist. The child gives the
   boundary; whether the library respects it is measured, not assumed. **Partly answered at step 5**:
   the child path was exercised at runtime (spawned, spec over stdin, provider constructed from the
   allowlisted env, structured failure and result over stdout), which shows the boundary is *reached*
   with that environment. It does not show what the library does with it over a long run, which is
   still Stage A's to measure, and this document does not claim otherwise.

**And one thing the cancellation added to this list: how the reviewer's judgement moves under a live
`enforce` deploy.** S4's canary would have answered it before any approval counted. With S4
cancelled, the answer arrives as real approvals on real PRs, and the first place a wrong one shows is
the de-owned Pulumi trees where nobody else's approval stands beside the bot's. There is no offline
measurement of it and no canary — only the reading named under S11. That is the deliberate gap.

**Whether Flash can carry the review is unmeasured by design** — that is Stage C, and the fallback is
named. **Whether Bedrock's Claude is as good as Anthropic's Claude at this task is also unmeasured
by design** — that is Stage B, and it is the one stage whose failure falls back to staying on
Anthropic direct, which S8's rollback already allows. And **the arms harness's refusal
was read from source**, not reproduced.