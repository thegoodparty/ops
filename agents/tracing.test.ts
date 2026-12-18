import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { trace } from '@opentelemetry/api'
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base'
import {
  boundedFlush,
  outcomeAttributes,
  providerOf,
  runAttributes,
  telemetrySettings,
  tracingConfig,
  useSpanProcessorForTest,
  withRunTrace,
} from './tracing'
import type { RunResult } from './types'

// The gate is the guarantee: an unconfigured process exports nothing, so a
// laptop, a test suite and a Lambda with no collector all behave exactly as they
// did before tracing existed. These tests set and clear the two variables
// themselves rather than assuming the suite's environment.

const withEnv = async (
  vars: Record<string, string | undefined>,
  body: () => Promise<void> | void,
) => {
  const previous = { ...process.env }
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await body()
  } finally {
    for (const key of Object.keys(vars)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
}

const ENDPOINT = 'AGENT_OTEL_TRACES_ENDPOINT'
const AUTHORIZATION = 'AGENT_OTEL_AUTHORIZATION'

describe('the collector gate', () => {
  it('is closed with neither variable set', () => {
    assert.equal(tracingConfig({}), undefined)
  })

  it('is closed with the endpoint alone, so half a config exports nothing', () => {
    assert.equal(
      tracingConfig({ [ENDPOINT]: 'https://example.invalid/otlp/v1/traces' }),
      undefined,
    )
    assert.equal(tracingConfig({ [AUTHORIZATION]: 'Basic abc' }), undefined)
  })

  it('is closed on an empty value, which is what an unset secret key looks like', () => {
    assert.equal(
      tracingConfig({ [ENDPOINT]: '  ', [AUTHORIZATION]: 'Basic abc' }),
      undefined,
    )
  })

  it('opens when both are set', () => {
    assert.deepEqual(
      tracingConfig({
        [ENDPOINT]: 'https://example.invalid/otlp/v1/traces',
        [AUTHORIZATION]: 'Basic abc',
      }),
      { url: 'https://example.invalid/otlp/v1/traces', authorization: 'Basic abc' },
    )
  })

  it('hands the SDK no telemetry settings while closed', async () => {
    await withEnv(
      { [ENDPOINT]: undefined, [AUTHORIZATION]: undefined },
      () => assert.equal(telemetrySettings('inspector'), undefined),
    )
  })

  it('runs straight through while closed, with no span to end', async () => {
    await withEnv(
      { [ENDPOINT]: undefined, [AUTHORIZATION]: undefined },
      async () => {
        const answer = await withRunTrace(
          { agentId: 'inspector', runId: 'run-1', model: 'bedrock:x' },
          async () => ({
            status: 'complete' as const,
            output: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
            steps: 1,
          }),
        )
        assert.equal(answer.status, 'complete')
      },
    )
  })
})

describe('what a trace carries', () => {
  it('names the agent, the run and the model on the run span', () => {
    assert.deepEqual(runAttributes('inspector', 'run-1', 'bedrock:anthropic.claude-opus-5-5'), {
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'inspector',
      'gen_ai.provider.name': 'bedrock',
      'gen_ai.request.model': 'bedrock:anthropic.claude-opus-5-5',
      'agent.run.id': 'run-1',
    })
  })

  it('carries the step count and both token counts of a complete run', () => {
    const result: RunResult<unknown> = {
      status: 'complete',
      output: {},
      usage: { inputTokens: 1200, outputTokens: 340 },
      steps: 4,
    }
    assert.deepEqual(outcomeAttributes(result), {
      'agent.run.status': 'complete',
      'agent.run.steps': 4,
      'gen_ai.usage.input_tokens': 1200,
      'gen_ai.usage.output_tokens': 340,
    })
  })

  it('carries the closed reason of a failure, never its message', () => {
    const result: RunResult<unknown> = {
      status: 'failed',
      reason: 'error_max_steps',
      message: 'the run reached its 20-step cap and the ticket said something secret',
      usage: { inputTokens: 10, outputTokens: 0 },
      steps: 21,
    }
    const attributes = outcomeAttributes(result)
    assert.equal(attributes['agent.run.error_reason'], 'error_max_steps')
    assert.equal(attributes['agent.run.status'], 'failed')
    // A message can quote the model or a tool result, so no attribute carries it.
    assert.deepEqual(Object.keys(attributes).sort(), [
      'agent.run.error_reason',
      'agent.run.status',
      'agent.run.steps',
      'gen_ai.usage.input_tokens',
      'gen_ai.usage.output_tokens',
    ])
  })

  it('turns the SDK telemetry on with no inputs or outputs recorded', async () => {
    await withEnv(
      {
        [ENDPOINT]: 'https://example.invalid/otlp/v1/traces',
        [AUTHORIZATION]: 'Basic abc',
      },
      () => {
        const settings = telemetrySettings('inspector')
        assert.equal(settings?.isEnabled, true)
        assert.equal(settings?.functionId, 'inspector')
        // The default is to record them, and a run's prompt is ticket text.
        assert.equal(settings?.recordInputs, false)
        assert.equal(settings?.recordOutputs, false)
        assert.notEqual(settings?.tracer, undefined)
      },
    )
  })

  it('names the provider half of the model string, and says unknown without one', async () => {
    assert.equal(providerOf('bedrock:anthropic.claude-opus-5-5'), 'bedrock')
    assert.equal(providerOf('fireworks:deepseek-v4p1-flash-1214-us'), 'fireworks')
    assert.equal(providerOf('a:b:c'), 'a')
    assert.equal(providerOf('bare-model'), 'unknown')
  })

  it('gives up on a flush that never settles', async () => {
    // A Lambda is about to freeze when this runs, so a wedged collector must
    // cost the run a trace, never the invocation.
    const wedged = new Promise<void>(() => {})
    const started = Date.now()
    const completed = await boundedFlush(() => wedged, 20)
    assert.equal(completed, false)
    assert.ok(Date.now() - started < 500, 'returned when the bound elapsed')
  })

  it('waits for a flush that settles, and reports it', async () => {
    assert.equal(await boundedFlush(async () => {}, 500), true)
    assert.equal(await boundedFlush(async () => { throw new Error('nope') }, 500), false)
  })

  it('starts a run span, nests the body under it and records the outcome', async () => {
    // The gate-open path is what production runs whenever the secret is set, and
    // it is the only place the span is named, the body nested under it and the
    // outcome attributes attached. A capturing exporter proves all three without
    // a collector.
    const exporter = new InMemorySpanExporter()
    useSpanProcessorForTest(new SimpleSpanProcessor(exporter))
    try {
      await withEnv(
        {
          [ENDPOINT]: 'https://example.invalid/otlp/v1/traces',
          [AUTHORIZATION]: 'Basic abc',
        },
        async () => {
          const result = await withRunTrace(
            {
              agentId: 'inspector',
              runId: 'run-9',
              model: 'bedrock:anthropic.claude-opus-5-5',
            },
            async () => {
              // A span the body creates must land under the run span: that nesting
              // is what makes one trace a run, and it only happens because the
              // body runs inside the run span's context.
              trace.getTracer('test').startSpan('body-span').end()
              return {
                status: 'failed' as const,
                reason: 'error_max_steps' as const,
                message: 'a message a span must not carry',
                usage: { inputTokens: 10, outputTokens: 0 },
                steps: 21,
              }
            },
          )
          assert.equal(result.status, 'failed')
        },
      )
      const spans = exporter.getFinishedSpans()
      const runSpan = spans.find((span) => span.name.startsWith('invoke_agent '))
      assert.ok(runSpan, `expected a run span, got ${spans.map((s) => s.name).join(', ')}`)
      assert.equal(runSpan.name, 'invoke_agent inspector')
      assert.equal(runSpan.attributes['agent.run.id'], 'run-9')
      assert.equal(runSpan.attributes['gen_ai.provider.name'], 'bedrock')
      assert.equal(runSpan.attributes['agent.run.status'], 'failed')
      assert.equal(runSpan.attributes['agent.run.error_reason'], 'error_max_steps')
      assert.equal(runSpan.attributes['agent.run.steps'], 21)
      const child = spans.find((span) => span.name === 'body-span')
      assert.ok(child, 'the body ran inside the run span, so its spans are captured')
      assert.equal(
        child.parentSpanContext?.spanId,
        runSpan.spanContext().spanId,
        'the body span is a child of the run span',
      )
      // The resource attribute Grafana Agent Observability requires before it
      // turns an exported gen_ai span into a generation.
      assert.equal(runSpan.resource.attributes['agento11y.record'], 'true')
      // The failure message is never on the span.
      assert.equal(
        JSON.stringify(runSpan.attributes).includes('a message a span must not carry'),
        false,
      )
    } finally {
      useSpanProcessorForTest(undefined)
    }
  })

  it('runs untraced rather than throwing when the tracing config cannot be built', async () => {
    // A malformed endpoint fails the exporter constructor. Tracing must cost a
    // trace, never a run, so the body still runs and its result comes back.
    await withEnv(
      { [ENDPOINT]: 'not a url', [AUTHORIZATION]: 'Basic abc' },
      async () => {
        const result = await withRunTrace(
          { agentId: 'inspector', runId: 'run-bad-url', model: 'bedrock:global.anthropic.claude-opus-5-5' },
          async () => ({
            status: 'complete' as const,
            output: 1,
            usage: { inputTokens: 1, outputTokens: 1 },
            steps: 1,
          }),
        )
        assert.equal(result.status, 'complete')
      },
    )
  })
})
