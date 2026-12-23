import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    model: 'bedrock:global.anthropic.claude-opus-5-5',
    input: z.object({ ticketId: z.string() }),
    prepare: (input: { ticketId: string }) => ({ input: { body: `ticket ${input.ticketId}` } }),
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
  it('fails before prepare when the input does not fit', async () => {
    const agent = fakeAgent('input-validation', {
      prepare: () => {
        throw new Error('prepare should not be reached')
      },
    })
    const result = await runAgent(agent, { ticketId: 42 as never }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_invalid_input')
  })

  it('fails the run when prepare throws', async () => {
    // A partial context produces a confident wrong answer, which is worse than no
    // answer at all.
    const agent = fakeAgent('prepare-throws', {
      prepare: () => {
        throw new Error('the warehouse is down')
      },
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_prepare')
    assert.equal(result.status === 'failed' && /warehouse is down/.test(result.message), true)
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
    const instant = '2026-12-01T00:00:00.000Z'
    const agent = fakeAgent('tool-override', {
      prepare: () => ({
        input: { body: 'prepared', discarded: true },
        world: { instant: '2026-12-02T00:00:00.000Z', pages: { prepared: '<body>prepared</body>' } },
      }),
      tools: () => {
        throw new Error('the live tool set must not be built when one is supplied')
      },
    })

    const toolCalls: unknown[] = []
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant, pages: { fixture: '<body>fixture</body>' } },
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
      tools: (world, input) => {
        supplied += 1
        toolCalls.push({ world, input })
        return {}
      },
    })

    assert.equal(supplied, 1)
    assert.deepEqual(toolCalls, [{
      world: {
        instant,
        pages: { prepared: '<body>prepared</body>', fixture: '<body>fixture</body>' },
        // Always present, empty when nothing prepared a checkout.
        checkouts: {},
      },
      // Whatever prepare returns reaches the tools verbatim; there is no second
      // schema between them to strip anything.
      input: { body: 'prepared', discarded: true },
    }])
  })
})

describe('the world a run builds', () => {
  it('carries every field prepare put in it, and removes the checkout when the run ends', async () => {
    // A field on `World` that this merge forgets is silent: the tools see an empty
    // object and the model reports that the run had nothing to read. `checkouts`
    // shipped that way once.
    //
    // The directory is one the test owns: the run deletes every checkout dir in
    // its finally, so a literal path here would be a real recursive delete.
    const dir = mkdtempSync(join(tmpdir(), 'world-merge-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    assert.equal(existsSync(dir), true)
    let seen: unknown
    const agent = fakeAgent('world-merge', {
      prepare: () => ({ input: { body: 'prepared' }, world: { checkouts: { 'x/y': checkout } } }),
      tools: (world: { checkouts?: unknown }) => {
        seen = world.checkouts
        return {} as never
      },
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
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
    })
    assert.deepEqual(seen, { 'x/y': checkout })
    assert.equal(existsSync(dir), false, 'the run removes the checkout it was given')
  })
})

describe('a Bedrock run', () => {
  it('sends a cache point on the step it asks the model for', async () => {
    // `@ai-sdk/amazon-bedrock` writes a cachePoint only where a message asks for
    // one. Without it every step of a multi-step run pays the full input rate
    // for the whole conversation, and nothing else in the suite would notice.
    let sent: { prompt?: unknown[] } | undefined
    const agent = fakeAgent('cache-point', {
      model: 'bedrock:global.anthropic.claude-opus-5-5',
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () =>
        ({
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'test',
          doGenerate: async (options: { prompt?: unknown[] }) => {
            sent = options
            return {
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
              content: [{ type: 'text', text: '{"resolved":true}' }],
              warnings: [],
            }
          },
          doStream: async () => {
            throw new Error('not streamed')
          },
        }) as never,
    })
    const last = (sent?.prompt ?? []).at(-1) as
      | { providerOptions?: { bedrock?: { cachePoint?: unknown } } }
      | undefined
    assert.deepEqual(last?.providerOptions?.bedrock?.cachePoint, { type: 'default' })
  })

  it('does not send a cache point for an Anthropic direct model', async () => {
    let sent: { prompt?: unknown[] } | undefined
    const agent = fakeAgent('no-cache-point', { model: 'anthropic:claude-opus-5-5' })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () =>
        ({
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'test',
          doGenerate: async (options: { prompt?: unknown[] }) => {
            sent = options
            return {
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
              content: [{ type: 'text', text: '{"resolved":true}' }],
              warnings: [],
            }
          },
          doStream: async () => {
            throw new Error('not streamed')
          },
        }) as never,
    })
    const last = (sent?.prompt ?? []).at(-1) as
      | { providerOptions?: { bedrock?: unknown } }
      | undefined
    assert.equal(last?.providerOptions?.bedrock, undefined)
  })
})

describe('a caller-supplied checkout that the run never uses', () => {
  const noModel = () => {
    throw new Error('the model should not be reached')
  }

  it('is removed when the request fails validation', async () => {
    // An eval supplies a checkout per attempt and every comment says runAgent
    // removes it. The two early returns (invalid input, a throwing prepare) used
    // to skip that, leaving ~300MB per attempt on the runner's disk.
    const dir = mkdtempSync(join(tmpdir(), 'world-invalid-input-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    const agent = fakeAgent('invalid-input-checkout')
    const result = await runAgent(agent, { ticketId: 42 as never }, log, {
      world: { instant: new Date().toISOString(), pages: {}, checkouts: { 'x/y': checkout } },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(existsSync(dir), false, 'the caller-supplied checkout is removed')
  })

  it('is removed when prepare throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'world-prepare-throws-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    const agent = fakeAgent('prepare-throws-checkout', {
      prepare: () => {
        throw new Error('the selector call failed')
      },
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {}, checkouts: { 'x/y': checkout } },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.status === 'failed' && result.reason, 'error_prepare')
    assert.equal(existsSync(dir), false, 'the caller-supplied checkout is removed')
  })
})

describe('onComplete', () => {
  it('sees the run\'s checkouts before they are removed', async () => {
    // `onComplete` acts on the same world as the loop and may read the checkout
    // while reporting, so the directories must outlive it and still be removed.
    const dir = mkdtempSync(join(tmpdir(), 'world-on-complete-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    let seenInHandler = false
    let seenAfter = true
    const agent = fakeAgent('on-complete-checkout', {
      prepare: () => ({ input: { body: 'prepared' }, world: { checkouts: { 'x/y': checkout } } }),
      onComplete: () => {
        seenInHandler = existsSync(dir)
      },
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () =>
        ({
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'test',
          doGenerate: async () => ({
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            content: [{ type: 'text', text: '{"resolved":true}' }],
            warnings: [],
          }),
          doStream: async () => {
            throw new Error('not streamed')
          },
        }) as never,
    })
    seenAfter = existsSync(dir)
    assert.equal(seenInHandler, true, 'onComplete runs before the checkout is removed')
    assert.equal(seenAfter, false, 'the run removes the checkout afterwards')
  })

  it('is skipped when the agent has none', async () => {
    // Optional because a shadow run reports to a human and a caller polling a run
    // route reads the result, so the run must complete without one rather than
    // failing on an undefined call.
    const agent = defineAgent({
      id: 'no-on-complete',
      description: 'a test agent',
      instructions: 'do the thing',
      model: 'bedrock:global.anthropic.claude-opus-5-5',
      input: z.object({ ticketId: z.string() }),
      prepare: (input: { ticketId: string }) => ({ input: input }),
      output: z.object({ resolved: z.boolean() }),
      tools: () => ({}) as never,
    })

    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: () =>
        ({
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'test',
          doGenerate: async () => ({
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            content: [{ type: 'text', text: '{"resolved":true}' }],
            warnings: [],
          }),
          doStream: async () => {
            throw new Error('not streamed')
          },
        }) as never,
    })

    assert.equal(result.status, 'complete')
  })

  it('gives each phase the parsed request, so a schema default applies to both', async () => {
    // `prepare` runs after validation and `onComplete` after the answer, and they
    // must see the same value: a phase reading an unvalidated request can act on
    // defaults the schema never applied. The schema has a default and the request
    // omits that key, so parsed and raw differ — a run that skipped parsing would
    // hand each phase a value missing it.
    const seen: { phase: string; request: unknown; instant: string }[] = []
    const agent = defineAgent({
      id: 'same-request',
      description: 'a test agent',
      instructions: 'do the thing',
      model: 'bedrock:global.anthropic.claude-opus-5-5',
      input: z.object({ ticketId: z.string(), channel: z.string().default('web') }),
      prepare: (input, ctx) => {
        seen.push({ phase: 'prepare', request: ctx.input, instant: ctx.instant })
        return { input: { ticketId: input.ticketId } }
      },
      output: z.object({ resolved: z.boolean() }),
      tools: () => ({}) as never,
      onComplete: (run, ctx) => {
        seen.push({
          phase: 'onComplete',
          request: ctx.input,
          instant: ctx.instant,
        })
        void run
      },
    })

    const instant = '2026-12-01T00:00:00.000Z'
    await runAgent(agent, { ticketId: 'x' } as never, log, {
      world: { instant, pages: {} },
      resolveModel: () =>
        ({
          specificationVersion: 'v2',
          provider: 'test',
          modelId: 'test',
          doGenerate: async () => ({
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
            content: [{ type: 'text', text: '{"resolved":true}' }],
            warnings: [],
          }),
          doStream: async () => {
            throw new Error('not streamed')
          },
        }) as never,
    })

    assert.deepEqual(seen, [
      { phase: 'prepare', request: { ticketId: 'x', channel: 'web' }, instant },
      { phase: 'onComplete', request: { ticketId: 'x', channel: 'web' }, instant },
    ])
  })

  it('runs with the failed result when prepare throws', async () => {
    // A prepare failure (a failed checkout fetch, a missing post-mortems folder)
    // is reported the same way a loop failure is, and before the caller's
    // checkouts are removed.
    const dir = mkdtempSync(join(tmpdir(), 'world-prepare-report-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    let seen: { status?: string; reason?: string } | undefined
    const agent = fakeAgent('prepare-failure-reports', {
      prepare: () => {
        throw new Error('the checkout fetch failed')
      },
      onComplete: (result: { status?: string; reason?: string } | { output: unknown }) => {
        seen = 'status' in result ? { status: result.status, reason: result.reason } : undefined
      },
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {}, checkouts: { 'x/y': checkout } },
      resolveModel: noModel,
    })
    assert.deepEqual(seen, { status: 'failed', reason: 'error_prepare' })
  })

  it('keeps the original failure in the message when onComplete throws', async () => {
    // A run that fails in prepare and then fails to report must still say why it
    // failed first: nothing else carries that cause.
    const agent = fakeAgent('prepare-fails-report-fails', {
      prepare: () => {
        throw new Error('the checkout fetch failed')
      },
      onComplete: () => {
        throw new Error('github is down')
      },
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    if (result.status !== 'failed') return
    assert.equal(result.reason, 'error_on_complete')
    assert.match(result.message, /error_prepare: prepare failed: the checkout fetch failed/)
    assert.match(result.message, /onComplete failed: github is down/)
  })

  it('runs with the failed result when the model cannot answer', async () => {
    // A run that failed before answering (a cap, a refusal, a schema failure)
    // still reports: the check would otherwise sit pending and no human would
    // be told. `onComplete` gets the closed failure reason instead of an output.
    let seen: { status?: string; reason?: string } = {}
    const agent = fakeAgent('failed-run-reports', {
      onComplete: (result: { status?: string; reason?: string } | { output: unknown }) => {
        seen = { status: 'status' in result ? result.status : 'complete', reason: 'reason' in result ? result.reason : undefined }
      },
    })
    const result = await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: noModel,
    })
    assert.equal(result.status, 'failed')
    assert.equal(seen.status, 'failed')
    assert.equal(seen.reason, 'error')
  })
})

describe('a prepared string prompt, and a caller world the prepare sees', () => {
  const answeringModel = (seen: { prompt?: unknown }) => () =>
    ({
      specificationVersion: 'v2',
      provider: 'test',
      modelId: 'test',
      doGenerate: async (options: { prompt?: unknown }) => {
        seen.prompt = options.prompt
        return {
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
          content: [{ type: 'text', text: '{"resolved":true}' }],
          warnings: [],
        }
      },
      doStream: async () => {
        throw new Error('not streamed')
      },
    }) as never

  it('sends a string prompt verbatim, not JSON-quoted', async () => {
    // An agent whose prepare assembles an XML bundle (the PR reviewer) hands the
    // model prose, not a quoted string wrapper.
    const seen: { prompt?: unknown } = {}
    const agent = fakeAgent('verbatim', {
      prepare: () => ({ input: '<bundle>hello</bundle>' }),
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {} },
      resolveModel: answeringModel(seen),
    })
    const last = (seen.prompt as { content?: unknown }[]).at(-1)
    assert.deepEqual(last?.content, [{ type: 'text', text: '<bundle>hello</bundle>' }])
  })

  it('lets prepare read a checkout the caller supplied', async () => {
    // An eval binds a checkout to the case's world; prepare must read that tree
    // rather than fetch a second one over it.
    const dir = mkdtempSync(join(tmpdir(), 'prep-checkout-'))
    const checkout = { repo: 'x/y', dir, sha: 'abc' }
    let seen = false
    const agent = fakeAgent('caller-checkout', {
      prepare: (_input, ctx) => {
        seen = ctx.world.checkouts?.['x/y']?.dir === dir
        return { input: { body: 'x' }, world: { checkouts: ctx.world.checkouts } }
      },
    })
    await runAgent(agent, { ticketId: 'x' }, log, {
      world: { instant: new Date().toISOString(), pages: {}, checkouts: { 'x/y': checkout } },
      resolveModel: answeringModel({}),
    })
    assert.equal(seen, true)
  })
})
