# Internal agent framework

> **Status: proposal, not built.** This records a decision to build a small
> runtime for internal agents in this repo, the shape it takes, and the pieces
> it replaces. Where I make a call of my own it says **decided here** and gives
> the reasoning. Nothing here is implemented, so nothing in it is evidence that
> something works.

## The problem

We have one internal agent that gates work — the delegate reviewer, which every
omni merge waits on — and a second one we want, `inspector`, which decides
whether a reported bug is actually fixed. Building the second from scratch means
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
2. **Deploy**: one Lambda for the agent body, plus a separate webhook front door
   that acknowledges in under ten seconds and invokes the worker asynchronously.
   Two functions, because a webhook delivery that waits on an agent times out
   and gets redelivered. A second adapter (an ECS task, for agents that need
   longer than Lambda's 30-minute ceiling) is a later wrapper, not built now.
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
// s3://gp-agent-cases/inspector/11738-missing-incumbent/case.json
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

`inspector`: input is a ClickUp ticket, output is a verdict.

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

## What this replaces, and when

**Delegate's harness** (`delegate/framework/` plus `delegate/framework/child/`,
about 2,200 lines excluding tests). This framework is its replacement, not an
extension of it. Nothing in this change touches delegate: the migration is its
own piece of work, done after the first agent has run on the framework.

The order is three separate changes, reviewed on their own:

1. **The framework** (this design, then the code): the call shape, the world
   boundary, the eval loop, one deploy adapter.
2. **The first agent, `inspector`**: decides whether a reported bug is actually
   fixed. It is the framework's proof that the plumbing is small enough to
   disappear behind one file.
3. **Delegate onto the framework**, once inspector has shipped and been used.
   Delegate's review logic, dispatch, gating and record-keeping stay; the loop
   under them is what goes.

Doing it in that order means the framework earns its shape on a new agent before
anything that gates every omni merge depends on it.

## Deploy adapters

The framework ships one adapter — Lambda, which is what inspector needs — and
`runAgent` is written so a second one is a wrapper rather than a change. That
matters for step 3 and is not built now.

Lambda's asynchronous ceiling is 30 minutes. That is the whole of the constraint
for inspector, and it is generous for a run that reads a handful of documents
and returns a verdict. Delegate's own deadline (currently 45 minutes) is a
question for step 3, not this one: it can be lowered to fit under 30, or delegate
can get an ECS adapter, and which one is worth deciding with inspector's numbers
in hand rather than now.

## Prerequisites outside this repo

- **Databricks retention**: `delta.logRetentionDuration` and
  `delta.deletedFileRetentionDuration` raised to years on the tables inspector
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
