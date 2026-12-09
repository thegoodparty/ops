# Internal agent framework

> **Status: proposal, not built.** This records a decision to build a small
> runtime for internal agents in this repo, the shape it takes, and the pieces
> it replaces. Where I make a call of my own it says **decided here** and gives
> the reasoning. Nothing here is implemented, so nothing in it is evidence that
> something works.

## The problem

We have one internal agent that gates work — the delegate reviewer, which every
omni merge waits on — and a second one we want, a verifier that decides whether
a reported bug is actually fixed. Building the second from scratch means
solving the same five problems again: decide the interface, choose where it
deploys, get it into observability, stand up an eval loop, and define its tools.

Delegate took months to reach a state we trust. The second agent should not.
The gap is not a better agent; it is the plumbing every agent needs and nobody
wants to write twice.

## The decision

One small framework in this repo, and each agent is a file in it.

```
agents/<name>.ts        # one agent, exported as a value
agents/<name>.md        # its instructions
evals/<name>/*.eval.ts  # its cases
```

The framework owns five things once, so an agent file does not:

1. **A typed call**: `runAgent(def, input)` is the only entry point. The CLI
   and every deploy adapter call it, so there is one code path whether the
   agent runs on a laptop or in Lambda.
2. **Deploy**: a worker for the agent body plus a separate webhook front door
   that acknowledges in under ten seconds and starts the worker asynchronously.
   Two pieces, because a webhook delivery that waits on an agent times out and
   gets redelivered. The worker has two adapters — Lambda for agents that finish
   inside its ceiling, an ECS task for agents that declare they may run longer;
   see "Delegate does not go to Lambda as it is".
3. **Observability**: Vercel AI SDK telemetry exported to Grafana Agent
   Observability by default, with `agent_name` set from the agent's id and
   `conversation_id` from the run id.
4. **A run record**: the turn transcript and the SQL the run issued, written to
   S3. For debugging and for replaying a run's inputs, never as an eval fixture.
5. **Evals**: one suite format, reusing the expected-result shape that
   `@goodparty_org/judge` already uses in omni (`run` / `judge` /
   `cases[].expected`, three attempts, every judgment must match), with the
   world boundary below as a first-class input.

**Decided here: not Vercel eve.** eve is filesystem-first in the way we want and
it is the direct inspiration, but it compiles to Vercel Functions and Workflows
and requires Vercel AI Gateway. We want the convention without the platform
coupling, and the convention is a few hundred lines. We take the parts that earn
their keep — one file per agent, a directory of evals, tool stubs — and leave the
deployment model.

**Decided here: the AI SDK, not the Claude Agent SDK.** `ai` 6.x with the
provider packages. It is already what delegate's harness runs on, it is
provider-neutral, and it means an agent's model is a string in its file rather
than a vendor's runtime.

## The world boundary

This is the part that carries the whole design.

An eval case pins **one instant**. Every tool answers as of that instant:

```json
// s3://gp-agent-cases/bug-verifier/11738-missing-incumbent/case.json
{
  "id": "11738-missing-incumbent",
  "instant": "2026-11-14T18:00:00Z",
  "ticket": { "id": "86a7x3", "title": "...", "comments": ["..."] },
  "pages": ["elected-official-1234"],
  "expected": {
    "resolved": false,
    "findings": ["the office's end date still reads 2027"]
  }
}
```

| Tool | Live | Under a case |
| --- | --- | --- |
| `ticket` | ClickUp API | the case's frozen copy, at the version the engineer worked from |
| `pullRequest` / `commits` | GitHub, refs | the same, resolved to the shas that existed at the instant |
| `deployment` | release history | the release state at the instant |
| `logs` | Loki range query | a captured slice, read from the case |
| `page` | a signed-in browser | the case's saved HTML |
| `sql` | Databricks | Databricks, with `TIMESTAMP AS OF '<instant>'` bound |

The consequence worth stating: **the tools are the same code in both modes**.
An eval does not stub tool calls; it binds the tools to a fixed world. The agent
can call anything in any order, write any SQL it likes, and the case still
grades the same way. That is what makes a case survive a prompt change.

`sql` is the one tool that stays live in an eval, so an eval run needs
warehouse credentials. That is the deliberate cost of not extracting table data
out of Databricks: `TIMESTAMP AS OF` resolves to the table version at that
instant, including the schema it had then, so a later migration cannot change a
passing case. A case whose instant has fallen past Delta retention errors
loudly rather than grading a different world.

## What a case is not

Not a recording of an agent run. A run record shows what an agent happened to
look at; a case is a world a person defines, so it can test something the
previous run never touched. Cases are written by hand, in one sitting, when
someone finds a verification that was wrong.

Only two things need capturing to write one: the ticket, and the rendered pages.
Everything else is resolvable from the instant.

## The first agent

`bug-verifier`: input is a ClickUp ticket, output is a verdict.

```ts
{ resolved: boolean,
  findings: string[],   // what is still wrong, if anything
  evidence: string[],   // what was looked at
  needsHuman: boolean } // the override path
```

Read-only tools only. Its single write is the verdict, and the gate is a ClickUp
permission: the agent's identity holds the Resolved transition, the people on
bug rotation do not. That is what makes it a gate rather than a suggestion.

It ships in shadow first — verdict as a comment, humans keep closing tickets —
until its suite passes every case three times running. The permissions flip is
the last step, and it is reversible.

## What this replaces

**Delegate's harness** (`delegate/framework/` plus `delegate/framework/child/`,
about 2,200 lines excluding tests). This framework is its replacement, not an
extension of it. Delegate's review logic, dispatch, gating and record-keeping
stay; the loop under them goes away once the bug verifier has proven the new one
on real traffic.

## Delegate does not go to Lambda as it is

An earlier draft of this said delegate would move to Lambda because it is API
driven. That is wrong in one place that matters, and the correction shapes the
framework rather than just the migration.

Delegate's worker runs with a 45-minute wall-clock deadline
(`AGENT_DEADLINE_MS`, default `45 * 60 * 1000` in
`delegate/worker/entrypoint.ts`), chosen to stay under the one-hour Bedrock
role-chain cap and because ECS has no per-task timeout of its own. Lambda's
asynchronous ceiling is 30 minutes. A review that ran past 30 minutes would be
killed by the platform, so the entrypoint's own abort, status write and failure
comment would never run — and that gate blocks every omni merge. It would fail
open, silently.

Two further mismatches point the same way. The worker checks the PR's repo out
with `git` into `/app/review` and shells out to `gh` and `git`, which is a
filesystem and a process table, not an API. And a review is the one agent whose
cost of being wrong is a bad merge, so its ceiling should be generous.

**Decided here: the framework gets two deploy adapters, not one.** A Lambda
adapter for agents that finish inside the platform limit, and a task adapter
(ECS Fargate, the shape delegate uses now) for agents that declare they may run
longer. The adapters differ in where the run executes and how the result is
reported; `runAgent` is the same call either way, and an agent picks by
declaring a budget, not by importing anything.

So delegate can move to the framework first — the thing worth replacing is the
harness — while staying on ECS until its deadline comes down or Lambda's ceiling
rises. Moving delegate onto Lambda is then a separate, later question that does
not gate the framework.

## Prerequisites outside this repo

- **Databricks retention**: `delta.logRetentionDuration` and
  `delta.deletedFileRetentionDuration` raised to years on the tables the verifier
  reads (under `mart_civics`, not the `mart_gp_api` views, which are views and
  have no history). A `gp-data-platform` dbt change.
- **Log archive**: a us-east-1 bucket for Grafana Cloud Logs Export, so logs past
  Loki's 60-day retention are still there when a case is built. In omni's gp-api
  Pulumi stack, prod only. The export hookup in the Grafana UI is manual and
  happens after the bucket exists.

## Open questions

- Whether the webhook front door is one shared function for every agent or one
  per agent. One shared function is less to deploy and means an agent cannot be
  added without touching a route table; one per agent is the opposite trade.
- Whether `sql` should be read-only at the warehouse role, rather than by
  convention in the prompt.
- How the `page` tool gets a signed-in browser inside a Lambda. That is the one
  tool whose live implementation needs something the platform does not give
  away: a headless browser with a session. Options are a containerised image for
  that adapter, an external browser service, or capturing pages only at case
  time and never fetching them live.
