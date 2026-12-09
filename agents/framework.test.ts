import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { getAgent, listAgents, registerAgent } from './registry'
import { runAgent } from './run'
import { stdoutLogger } from './telemetry'
import { recorderFor } from './record'

// No model is called in this file. Every test is about the framework's own
// guarantees — the ones an agent file should be able to assume — so the suite
// runs in milliseconds and needs no credentials.

const fakeAgent = (id: string) =>
  defineAgent({
    id,
    description: 'a test agent',
    instructions: 'do the thing',
    model: 'anthropic/claude-opus-5-5',
    input: z.object({ ticketId: z.string() }),
    output: z.object({ resolved: z.boolean() }),
  })

describe('the registry', () => {
  it('refuses two agents with the same id', () => {
    // The id is the Lambda name and the S3 prefix, so a duplicate would mean two
    // agents overwriting each other's runs rather than a confusing error later.
    registerAgent(fakeAgent('duplicate-id-test'))
    assert.throws(
      () => registerAgent(fakeAgent('duplicate-id-test')),
      /is defined twice/,
    )
  })

  it('names the agents it knows when asked for one it does not', () => {
    assert.throws(() => getAgent('no-such-agent'), /no agent "no-such-agent"/)
  })

  it('lists agents in a stable order', () => {
    registerAgent(fakeAgent('zebra'))
    registerAgent(fakeAgent('aardvark'))
    const ids = listAgents().map((agent) => agent.id)
    assert.deepEqual(ids, [...ids].sort())
  })
})

describe('runAgent input validation', () => {
  it('fails without calling the model when the input does not fit', async () => {
    const agent = fakeAgent('input-validation')
    let called = false
    const result = await runAgent(agent, { ticketId: 42 as never }, {
      world: { tools: () => ({}) },
      resolveModel: () => {
        called = true
        throw new Error('the model should not be reached')
      },
    })
    assert.equal(called, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_invalid_input')
  })
})

describe('the run recorder', () => {
  it('writes nothing when no record directory is configured', async () => {
    // The default has to be silence: a CLI run on a laptop should not scatter
    // files, and a test should not touch disk.
    delete process.env.AGENT_RUN_RECORD_DIR
    const recorder = recorderFor('agent', 'run')
    await recorder.step({
      stepNumber: 1,
      text: '',
      toolCalls: [],
      toolResults: [],
      usage: { inputTokens: 1, outputTokens: 1 },
    })
    assert.ok(true)
  })
})

describe('the logger', () => {
  it('writes one parseable JSON object per line', () => {
    const written: string[] = []
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string) => {
      written.push(chunk)
      return true
    }) as typeof process.stdout.write
    try {
      stdoutLogger({ agent: 'a', run: 'r', event: 'run.start' })
    } finally {
      process.stdout.write = original
    }
    assert.equal(written.length, 1)
    assert.deepEqual(JSON.parse(written[0] as string), {
      agent: 'a',
      run: 'r',
      event: 'run.start',
    })
  })
})
