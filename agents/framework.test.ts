import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { getAgent, listAgents, registerAgent } from './registry'
import { runAgent } from './run'
import { logger } from './log'

// Every test here is about a guarantee an agent file should be able to assume.
// None calls a model: the suite runs in milliseconds and needs no credentials.

const log = logger.child({ agent: 'test' })

const noModel = () => {
  throw new Error('the model should not be reached')
}

const fakeAgent = (id: string, overrides: Partial<Parameters<typeof defineAgent>[0]> = {}) =>
  defineAgent({
    id,
    description: 'a test agent',
    instructions: 'do the thing',
    model: 'bedrock:anthropic.claude-opus-5-5',
    intake: z.object({ ticketId: z.string() }),
    prepare: (request: { ticketId: string }) => ({ input: { body: `ticket ${request.ticketId}` } }),
    input: z.object({ body: z.string() }),
    output: z.object({ resolved: z.boolean() }),
    tools: () => ({}),
    onComplete: () => {},
    ...overrides,
  } as never)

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

describe('the request an agent accepts', () => {
  it('fails before intake when the request does not fit', async () => {
    const agent = fakeAgent('intake-validation', {
      prepare: () => {
        throw new Error('intake should not be reached')
      },
    })
    const result = await runAgent(agent, { ticketId: 42 as never }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_invalid_input')
  })

  it('fails the run when intake throws', async () => {
    // A partial context produces a confident wrong answer, which is worse than no
    // answer at all.
    const agent = fakeAgent('intake-throws', {
      prepare: () => {
        throw new Error('the warehouse is down')
      },
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_intake')
    assert.equal(result.status === 'failed' && /warehouse is down/.test(result.message), true)
  })

  it('fails when intake produces something the input schema rejects', async () => {
    const agent = fakeAgent('intake-wrong-shape', {
      prepare: () => ({ input: { body: 42 as never } }),
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_intake')
  })
})

describe('the tools a run uses', () => {
  it("prefers the tools a caller supplies over the agent own set", async () => {
    // An eval binds a case to a fixed world and supplies its own tools. If the run
    // ignored them, every eval would silently reach the live sources and the
    // hermetic guarantee would be fiction — which it was until this test existed.
    //
    // The assertion is on what the run passed to the SDK, not on a model call, so
    // the resolver hands back a model whose call fails immediately: anything after
    // the tool set is irrelevant to the question.
    let supplied = 0
    const agent = fakeAgent('tool-override', {
      tools: () => {
        throw new Error('the live tool set must not be built when one is supplied')
      },
    })

    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      // A model object the SDK accepts far enough to read the tool set, then
      // fails. `tools` is evaluated as part of the same call options.
      resolveModel: () =>
        ({
          specificationVersion: 'v1',
          provider: 'test',
          modelId: 'test',
          doGenerate: async () => {
            throw new Error('model reached')
          },
          doStream: async () => {
            throw new Error('model reached')
          },
        }) as never,
      tools: () => {
        supplied += 1
        return {} as never
      },
    })

    assert.equal(supplied, 1)
  })
})

describe('onComplete', () => {
  it('does not run when the model cannot answer', async () => {
    let completed = false
    const agent = fakeAgent('no-complete', {
      onComplete: () => {
        completed = true
      },
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(completed, false)
  })
})
