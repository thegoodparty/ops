import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { getAgent, listAgents, registerAgent } from './registry'
import { runAgent } from './run'

// Every test here is about a guarantee an agent file should be able to assume,
// and none of them calls a model: the suite runs in milliseconds and needs no
// credentials.

const fakeAgent = (id: string) =>
  defineAgent({
    id,
    description: 'a test agent',
    instructions: 'do the thing',
    model: 'bedrock:anthropic.claude-opus-5-5',
    input: z.object({ ticketId: z.string() }),
    output: z.object({ resolved: z.boolean() }),
    tools: () => ({}),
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
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () => {
        called = true
        throw new Error('the model should not be reached')
      },
    })
    assert.equal(called, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_invalid_input')
  })

  it('rejects an input that is not an object', async () => {
    // One shape for every input is what lets a prompt rely on its fields
    // existing, so a string is a definition error rather than a valid call.
    const agent = fakeAgent('object-input')
    const result = await runAgent(agent, 'a string' as never, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () => {
        throw new Error('the model should not be reached')
      },
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_invalid_input')
  })
})
