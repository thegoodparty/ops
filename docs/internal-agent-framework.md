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
agents/<name>/agent.ts    # one agent, exported as a value
agents/<name>/prompt.md   # its instructions
agents/<name>/evals.ts    # its cases, as tests
agents/tools/<source>.ts  # tools, one file per source, shared across agents
```

## A run is three phases, and only the middle one is open-ended

```
intake  →  the agentic loop  →  onComplete
```

The loop is the model deciding how many turns to take: `generateText` with the
agent's tools available on every step and a step cap that bounds it. Intake and
`onComplete` bracket that loop; neither is a model call, and neither decides
anything.

This is the correction the design needs most, and delegate is the evidence for
it. Delegate is not "input schema in, verdict out": an LLM call chooses which
post-mortems to read, then the agent reviews, then ordinary code posts the
review, anchors each finding to a diff line, dismisses a stale approval and
writes the record. The third phase is where its guarantees live.

The same is forced by the invocation model. An agent invoked asynchronously has
no response channel, so a verdict nobody acts on is a run that did nothing.

So an agent declares three things, and the framework runs them in order:

- **`intake`**, the schema of whatever the Lambda is invoked with.
  Deliberately separate from `input`: a ticket id and a page of assembled prose
  are the same request and a very different prompt, and the two shapes are
  allowed to differ.
- **`prepare`**, ordinary code that turns the request into what the loop reads.
  A throw fails the run — a partial context produces a confident wrong answer,
  which is worse than no answer at all. This is where delegate's post-mortem
  selection belongs, and where a ticket becomes prose.
- **`onComplete`**, ordinary code that acts on the answer. Required, because the
  omission should be visible where the agent is defined rather than discovered
  when a ticket never gets closed.

An eval runs the whole thing, intake and loop, and skips only `onComplete`:
grading must not post to a real ticket. Intake runs for real because the most
common way an agent answers wrongly is by being handed the wrong context.

The framework owns the rest once, so an agent file does not:

1. **A typed call**: `runAgent(def, request, log, options)` is the only entry
   point. The CLI, the Lambda and every eval call it, so there is one code path
   whether the agent runs on a laptop or in Lambda.
2. **Deploy**: one Lambda for the agent body, plus a separate webhook front door
   that acknowledges in under ten seconds and invokes the worker asynchronously.
   Two functions, because a webhook delivery that waits on an agent times out
   and gets redelivered. A second adapter (an ECS task, for agents that need
   longer than Lambda's 30-minute ceiling) is a later wrapper, not built now.
3. **Logging**: pino, one JSON object per line, as a per-run child logger so
   `agent` and `run` are on every line. Add OpenTelemetry when there is a reason
   to look across a fleet rather than one run.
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
  "request": { "ticketId": "86a7x3" },
  "documents": { "86a7x3": { "title": "...", "comments": ["..."] } },
  "expected": {
    "verdict": "unresolved",
    "reasoning": "the office's end date still reads 2027"
  }
}
```

| Source | What it reads |
| --- | --- |
| `github` | pull requests, commits and releases; refs resolve forever, and the instant fixes the view |
| `repo` | code at a commit, through a shell. No call takes a ref; the commit is the one the run was given |
| `databricks` | the warehouse, with `TIMESTAMP AS OF '<instant>'` bound into every table reference |
| `grafana` | Loki inside retention, the S3 archive past it, chosen by the instant |

### The repo source is a sandbox

Every repo tool is one `bash` tool over a small box: alpine with bash, git and
ripgrep, and nothing else. A command is a fresh bash with the working directory at
`/workspace`, the repository mounted at `/workspace/<owner>/<name>`, and the last
50 commits of history behind the checked-out commit. State across calls is the
filesystem, which is what a repository is.

The box is the same image in two places — `agents/tools/bash.Dockerfile` — and
`AGENT_SANDBOX_RUNTIME_ARN` picks the backend:

- **docker** (unset): a local container with `--network=none`, the checkout
  bind-mounted in. Eval runs and a laptop. No AWS credentials, no internet, and a
  command that reaches for the network fails where it happened.
- **AgentCore Runtime** (set): one microVM session per run, commands through
  `InvokeAgentRuntimeCommand`, the checkout cloned in. Production. Public egress,
  because the clone needs GitHub, so the commit boundary holds in the docker
  path only; the runtime's network mode is the one place to tighten that.

A ticket is not a source. It is intake's input: a case freezes it under
`documents`, and live intake fetches it from ClickUp. Everything a ticket can say
reaches the agent that way, so a tool would be a second path to the same data.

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

Almost nothing needs capturing to write one: GitHub resolves refs forever, the
warehouse keeps its own history, and logs come from the archive. A ticket is the
exception, because a report has no history to ask for and its text matters to the
verdict. What a case cannot avoid is expiry — the warehouse's time travel is
bounded by Delta retention, so a case whose instant falls outside it dies with a
loud error rather than grading a different world.

## The first agent

`inspector`: intake is a ticket id, the loop reads the ticket as prose, the
answer is a verdict.

```ts
{ verdict: 'resolved' | 'unresolved' | 'inconclusive',
  reasoning: string,    // why, in terms the next person acts on
  evidence: string[] }  // what was looked at
```

Three states, not two. `resolved` means provably fixed, `unresolved` means
provably not, and `inconclusive` means the end state could not be reached — a
deploy still in flight, a page that will not load, a report that does not name the
thing it is about. The first live run produced `inconclusive` on all three
attempts for exactly that last reason, and reporting it as `unresolved` would have
had the agent claim a fault it never saw.

Read-only tools only, and no browser: it cannot see the page, so it traces the
value through the code instead. Its single write is the verdict, and the gate is
a ClickUp permission: the agent's identity holds the Resolved transition, the
people on bug rotation do not. That is what makes it a gate rather than a
suggestion.

It ships in shadow first — verdict as a comment, humans keep closing tickets —
until its suite passes every case three times running. The permissions flip is
the last step, and it is reversible.

## The steps

Each step is one PR. They are ordered because each depends on the one above it,
and the order is the point: the framework earns its shape on a new agent before
anything that gates every omni merge depends on it.

- [ ] 1. **The framework.** `agents/` with `defineAgent`, `runAgent`, the three
      phases, the world boundary, the eval loop and the tool-source layout. No
      agent yet, so this lands as pure runtime with its own tests. The model
      resolves through the AI SDK's provider registry, tested across two providers
      rather than assumed to work on either. Production runs through **Bifrost**
      via the inference proxy (`agents/bifrost.ts`): the caller's own identity
      token (STS in the Lambda, GitHub OIDC in Actions) is presented to the
      proxy and a server-side key does the forwarding, with the gateway's
      rollover retry around it, so no Bifrost key lives in the process.
- [ ] 2. **`inspector`.** The first agent: decides whether a reported bug is
      actually fixed. A ticket id goes in, a three-state verdict comes out, and its
      tools are one file per source under `agents/tools/`. It is the framework's
      proof that the plumbing disappears behind one file, and it ships with an
      eval suite a person adds cases to by naming a commit.
- [ ] 3. **Deploy.** One Lambda per agent directory, into the infrastructure
      account alongside the swarm and the sheriff. Discovery is by the same rule
      the registry uses, so the deploy and the runtime cannot disagree about what
      an agent is.
- [ ] 4. **Code mode and the `ai` 7 upgrade.** Every agent gets the code-mode tool
      at the framework level, so an agent file never mentions it and no agent can
      be added without it. This is the step that forces `ai` 7, and it is separate
      because the upgrade touches delegate's own tool contract.
- [ ] 5. **`inspector` in shadow.** The verdict posts as a comment and a human
      keeps closing tickets, until every case in the suite passes three times
      running. The ClickUp permission flip — only the agent's identity may move a
      ticket to Resolved — is the last action of this step and is reversible.
- [ ] 6. **Delegate onto the framework.** Delegate's review logic, dispatch,
      gating and record-keeping stay; the loop under them (`delegate/framework/`
      and its child, about 2,200 lines excluding tests) is what goes. Its own
      deadline and adapter are decided with inspector's numbers in hand rather
      than now.

## What this replaces

Delegate's harness is replaced, not extended, and by step 6 rather than before
it. Nothing in steps 1 to 5 touches delegate; step 6 is the one that does.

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

## Deliberately not in this plan

**The browser tool.** `inspector` cannot load a page today, and step 2's prompt
says so: it traces the value through the code instead. Rendering a page as a
particular user needs impersonation, and a browser that renders anonymously
answers a different question than the one the agent asks — it would see a sign-out
wall, or a marketing page, and report a verdict built on neither.

The shape that would work is a token minted in gp-api for a named user, handed to
a managed browser session as a session cookie, then rendered. That is its own
design piece: gp-api has to expose a minting path an agent may call, someone has
to decide which users an agent may impersonate, and every mint needs an audit
trail. None of that is small, and none of it blocks the verdict — most of what
`inspector` decides is "the fix never touched the field the page reads", which the
source answers.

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
