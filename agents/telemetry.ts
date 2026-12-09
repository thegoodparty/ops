import { context, trace } from '@opentelemetry/api'
import type { RunStep } from './run'
import type { World } from './types'

// Telemetry the framework owns, so an agent file never mentions it.
//
// Two channels, and they answer different questions:
//
// - **This module** writes structured lines to stdout. They land wherever the
//   process's logs land, which for a Lambda is CloudWatch and for the CLI is a
//   terminal. That is the debugging channel and it always works.
// - **The AI SDK's own telemetry** (`experimental_telemetry` on the run) emits
//   OpenTelemetry spans per model call. Those are what Grafana Agent
//   Observability reads, and they are enabled by the caller through an exporter
//   rather than set up here, because a library does not get to decide where a
//   process's telemetry goes.
//
// The names below are chosen so the two channels join: the Grafana agent
// catalogue keys on `agent_name`, and the conversation view groups on
// `conversation_id`. Both are set from the run's own ids.

export type RunLogEvent = {
  agent: string
  run: string
  event:
    | 'run.start'
    | 'run.step'
    | 'run.complete'
    | 'run.failed'
    | 'tool.call'
  [key: string]: unknown
}

export type RunLogger = (event: RunLogEvent) => void

// One JSON object per line, which is what CloudWatch and every log store worth
// using want. Not pretty-printed: a wrapped line is unparseable.
export const stdoutLogger: RunLogger = (event) => {
  process.stdout.write(`${JSON.stringify(event)}\n`)
}

export const nullLogger: RunLogger = () => {}

// The attributes Grafana groups and filters on. Kept as a small constant object
// so the name cannot drift between the logger and the tracer.
export const telemetryAttributes = (agentId: string, runId: string) => ({
  agent_name: agentId,
  conversation_id: runId,
})

// A span around one run, so a run is one trace rather than N orphaned model
// calls. This is a no-op when no tracer provider is registered, which is the
// default and what the CLI wants.
export const traceRun = async <T>(
  agentId: string,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const tracer = trace.getTracer('agents')
  const span = tracer.startSpan(`agent.run ${agentId}`, {
    attributes: telemetryAttributes(agentId, runId),
  })
  return context.with(trace.setSpan(context.active(), span), async () => {
    try {
      return await fn()
    } finally {
      span.end()
    }
  })
}

// What a step contributes to the log line. Tool names and timings only: tool
// inputs and outputs can carry ticket text or log lines, and this channel is a
// log store, not a case fixture.
export const stepLogFields = (step: RunStep) => ({
  step: step.stepNumber,
  tools: step.toolCalls.map((call) => call.toolName),
  inputTokens: step.usage.inputTokens,
  outputTokens: step.usage.outputTokens,
})

// A guard every world must satisfy, asserted in tests rather than in its type:
// a tool set is not allowed to be empty, because an agent with no tools and an
// agent whose tools failed to wire look identical at run time.
export const assertWorldHasTools = (world: World, ctx: { instant: Date; runId: string }) => {
  const tools = world.tools(ctx)
  const names = Object.keys(tools)
  if (names.length === 0) throw new Error('a world must supply at least one tool')
  return names
}
