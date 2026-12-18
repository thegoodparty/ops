import { SpanStatusCode, context, trace } from '@opentelemetry/api'
import type { Tracer } from '@opentelemetry/api'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto'
import { resourceFromAttributes } from '@opentelemetry/resources'
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base'
import type { TelemetrySettings } from 'ai'
import type { RunResult } from './types'
import { logger } from './log'

// A run in Grafana Cloud's Agent Observability: one trace per run, with a span
// per model call and per tool call from the AI SDK, under one `invoke_agent
// <agent>` span.
//
// Off unless both of these are set, so a laptop and a test suite export nothing:
//
//   AGENT_OTEL_TRACES_ENDPOINT  the full OTLP/HTTP traces URL from the Grafana
//                               Cloud stack's OpenTelemetry tile, /v1/traces and
//                               all. Assumed, not looked up: the exact shape for
//                               Agent Observability has not been checked against a
//                               live stack.
//   AGENT_OTEL_AUTHORIZATION    the Authorization header value Grafana issues
//                               with it, `Basic <instance id:token in base64>`.
//
// Both belong in the shared AGENT_SECRETS secret, which is the intended home for
// anything an agent needs. Named for this rather than reusing OTEL_*: the OTel
// SDK reads those on its own and falls back to localhost:4318, so a stray
// variable would export a run somewhere nobody meant to send it.
//
// A run's prompt, its answers and its tool inputs are the world, ticket text and
// log lines, and none of them is recorded here. The SDK's default is to record
// them; `recordInputs` and `recordOutputs` are off. Model id, token usage and
// finish reason do not depend on either flag.

// A flush is the last thing a run does, inside a Lambda that is about to freeze
// or die, so it is bounded: the batch processor's own flush limit and the
// exporter's timeout plus retries can together outlast the invocation. A trace
// that could not be exported in time is dropped, never turned into a failed run
// or a killed invocation.
export const FLUSH_TIMEOUT_MS = 3_000

// Exported so a test can drive it with a flush that never settles.
export const boundedFlush = async (
  flush: () => Promise<void>,
  ms: number,
): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  const completed = await Promise.race([
    flush().then(
      () => true,
      () => false,
    ),
    // Not unref'd: an unref'd timer lets the event loop drain while this await
    // is still pending, which is the same hang the bound exists to prevent. It
    // is cleared as soon as the flush settles, so it holds nothing open.
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms)
    }),
  ])
  if (timer) clearTimeout(timer)
  return completed
}

const flushWithin = async (ms: number): Promise<void> => {
  if (!provider) return
  await boundedFlush(() => provider!.forceFlush(), ms)
}

const ENDPOINT = 'AGENT_OTEL_TRACES_ENDPOINT'
const AUTHORIZATION = 'AGENT_OTEL_AUTHORIZATION'
const SERVICE = 'agent-runs'

export type TracingConfig = {
  url: string
  authorization: string
}

export const tracingConfig = (
  env: NodeJS.ProcessEnv = process.env,
): TracingConfig | undefined => {
  const url = env[ENDPOINT]?.trim()
  const authorization = env[AUTHORIZATION]?.trim()
  if (!url || !authorization) return undefined
  return { url, authorization }
}

// Built once, on the first run that traces. The exporter owns a batch processor,
// and the OTel provider is process-global, so a second one per run would only
// hold a timer and a socket each and warn about the override.
let provider: NodeTracerProvider | undefined

// A span processor a test installs so it can capture exported spans without a
// collector. Exported for that reason only; production never sets it, and the
// provider is still built here so a test reads the real resource.
let testProcessor: SpanProcessor | undefined

export const useSpanProcessorForTest = (
  next: SpanProcessor | undefined,
): void => {
  testProcessor = next
  provider = undefined
  // An earlier test in the same process may have registered a global provider
  // already, which makes the next `register()` a no-op and sends the spans to
  // that provider's exporter instead of the test's. Clearing the globals lets
  // the provider built under the test be the one that registers.
  trace.disable()
  context.disable()
}

export const activeProvider = (): NodeTracerProvider | undefined => provider

// Throws when the exporter or provider cannot be built, and a throw here is
// caught by both callers: a bad tracing config must cost a trace, never a run.
// A configuration that cannot be built is remembered as unusable for the life of
// the process, so every later run does not retry the same failing constructor.
let unusable = false

const tracerFor = (config: TracingConfig): Tracer | undefined => {
  if (unusable) return undefined
  if (!provider) {
    try {
      provider = new NodeTracerProvider({
        // `agento11y.record` is the opt-in Grafana Cloud Agent Observability
        // needs before it turns exported `gen_ai.*` spans into generations;
        // without it the spans land in Tempo and appear nowhere as agent runs.
        // Set on the resource so every span of a traced run carries it.
        resource: resourceFromAttributes({
          'service.name': SERVICE,
          'agento11y.record': 'true',
        }),
        spanProcessors: [
          testProcessor ??
            new BatchSpanProcessor(
              new OTLPTraceExporter({
                url: config.url,
                headers: { authorization: config.authorization },
              }),
            ),
        ],
      })
      // `register()` installs the global context manager, which is what makes
      // `context.with(trace.setSpan(...))` nest the body's spans under the run
      // span. A test gets the same registration, with its own processor, so the
      // nesting it asserts is the production one.
      provider.register()
    } catch (error) {
      unusable = true
      logger.warn(
        { error: String(error) },
        'tracing could not be initialised; runs will not be traced',
      )
      return undefined
    }
  }
  return provider.getTracer(SERVICE)
}

// Handed to `generateText` so its `ai.generateText`, per-step
// `ai.generateText.doGenerate` and `ai.toolCall` spans land in this run's trace.
// Undefined when the gate is closed: a disabled SDK still walks every attribute
// it would have sent.
export const telemetrySettings = (functionId: string): TelemetrySettings | undefined => {
  const config = tracingConfig()
  if (!config) return undefined
  const tracer = tracerFor(config)
  if (!tracer) return undefined
  return {
    isEnabled: true,
    functionId,
    recordInputs: false,
    recordOutputs: false,
    tracer,
  }
}

// `<provider>:<model>` is the framework's model string, and the provider half is
// what `gen_ai.provider.name` wants: Grafana Agent Observability classifies an
// agent invocation by provider, and without it the run is filed under no
// provider at all.
export const providerOf = (model: string): string => {
  const separator = model.indexOf(':')
  return separator === -1 ? 'unknown' : model.slice(0, separator)
}

export const runAttributes = (
  agentId: string,
  runId: string,
  model: string,
): Record<string, string> => ({
  'gen_ai.operation.name': 'invoke_agent',
  'gen_ai.agent.name': agentId,
  'gen_ai.provider.name': providerOf(model),
  'gen_ai.request.model': model,
  'agent.run.id': runId,
})

// What the run knew only once it was over. The run span carries the closed
// reason, never the message: a message can quote whatever the model or a tool
// said. The AI SDK's own spans are a caveat — they record a thrown error's
// message whatever `recordInputs`/`recordOutputs` say, which no option here can
// turn off.
export const outcomeAttributes = (
  result: RunResult<unknown>,
): Record<string, string | number> => ({
  'agent.run.status': result.status,
  'agent.run.steps': result.steps,
  'gen_ai.usage.input_tokens': result.usage.inputTokens,
  'gen_ai.usage.output_tokens': result.usage.outputTokens,
  ...(result.status === 'failed' ? { 'agent.run.error_reason': result.reason } : {}),
})

export const withRunTrace = async <Output>(
  run: { agentId: string; runId: string; model: string },
  body: () => Promise<RunResult<Output>>,
): Promise<RunResult<Output>> => {
  const config = tracingConfig()
  if (!config) return body()
  const tracer = tracerFor(config)
  // No tracer means tracing could not be initialised. A run must not fail for
  // the sake of a trace, so the body still runs, untraced.
  if (!tracer) return body()
  const span = tracer.startSpan(`invoke_agent ${run.agentId}`, {
    attributes: runAttributes(run.agentId, run.runId, run.model),
  })
  try {
    const result = await context.with(trace.setSpan(context.active(), span), body)
    span.setAttributes(outcomeAttributes(result))
    if (result.status === 'failed') {
      span.setStatus({ code: SpanStatusCode.ERROR, message: result.reason })
    }
    return result
  } catch (error) {
    // Not `recordException`: it writes the error's message and stack to the span,
    // which is what the AI SDK's own spans already do. The status carries the
    // closed reason only.
    span.setStatus({ code: SpanStatusCode.ERROR, message: 'error' })
    throw error
  } finally {
    span.end()
    // A Lambda freezes its environment as soon as the handler resolves and the
    // CLI exits, so a batch still waiting on its timer would be dropped. A
    // collector that is unreachable must never turn into a failed run.
    await flushWithin(FLUSH_TIMEOUT_MS)
  }
}
