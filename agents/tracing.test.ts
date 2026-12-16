import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  boundedFlush,
  outcomeAttributes,
  providerOf,
  runAttributes,
  telemetrySettings,
  tracingConfig,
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
})
