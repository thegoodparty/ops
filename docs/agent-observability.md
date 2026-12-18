# Agent observability

One trace per agent run, in Grafana Cloud's Agent Observability. The run span is
named `invoke_agent <agent>`, and the AI SDK's `ai.generateText`,
`ai.generateText.doGenerate` and `ai.toolCall` spans hang off it, so a trace
shows the run's steps and the tool calls inside each.

The instrumentation is in `agents/tracing.ts` and is wired once in
`agents/run.ts`. An agent file never mentions it.

## Enabling it

Two environment variables, both required. With either unset, nothing is
exported and the run behaves exactly as it did before.

| Variable | Value |
| --- | --- |
| `AGENT_OTEL_TRACES_ENDPOINT` | The traces URL from the stack's Grafana Cloud OpenTelemetry tile. The full path, ending in `/otlp/v1/traces`. |
| `AGENT_OTEL_AUTHORIZATION` | The `Authorization` header value the tile prints, `Basic <base64 of instance id:token>`. |

Both go in the agent's own secret (`agent-<id>`), the same secret its tools read
credentials from: an agent that traces needs the two values, and the deploy gives
each agent a secret only its own role can read.

**These are assumptions.** The exact shape of the endpoint and the header for
Agent Observability has not been checked against a live Grafana Cloud stack. If
the tile prints something else, the two values go in unchanged; only these
names and the single header are this repo's choice.

Not `OTEL_EXPORTER_OTLP_ENDPOINT`: the OTel SDK reads that on its own and falls
back to `http://localhost:4318`, so a stray copy would export runs somewhere
nobody meant to send them.

## What is recorded

Model id, provider, plan-level token counts and step count, per-step token
counts and finish reason, tool names, and the run's status and closed failure
reason.

What is not: the prompt, the answer, tool inputs and tool outputs. The SDK
records inputs and outputs by default; both are off here, because a run's
prompt is ticket text and a tool's output is a page of the world.

One caveat that is the SDK's, not ours: a run span carries the closed failure
reason and never the message, but the AI SDK's own spans record a thrown
exception's message and stack on failure whatever `recordInputs` and
`recordOutputs` are set to. A failing model or tool call can therefore put its
error text in a span. That text is an error, not a prompt or a log window, but it
is not nothing and the docs should not claim otherwise.

## Cost

Force-flushed at the end of every run. A Lambda freezes its environment when
the handler resolves, so a batch still waiting on its timer would be dropped.
A collector that is unreachable is swallowed: it must never turn into a failed
run.
