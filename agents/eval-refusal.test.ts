import { after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { defineAgentEvalSuite } from './eval'

// A model that declines to answer finishes a step on `content-filter` and
// produces no object; the run reports `error_refused` and the check is handed
// `refused: true`, so a case that accepts a refusal can pass. Without the flag
// a refusal was just an error and `acceptRefusal` in the pr-reviewer's manifest
// could never take effect.

const agent = defineAgent({
  id: 'refusal-accepted',
  description: 'a test agent',
  instructions: 'x',
  model: 'bedrock:global.anthropic.claude-opus-5-6',
  input: z.object({}),
  prepare: () => ({ input: {} }),
  output: z.object({ ok: z.boolean() }),
  tools: () => ({}),
})

const decliningModel = () =>
  ({
    specificationVersion: 'v2',
    provider: 'test',
    modelId: 'test',
    doGenerate: async () => ({
      finishReason: 'content-filter',
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 0 } },
      content: [],
      warnings: [],
    }),
    doStream: async () => {
      throw new Error('not streamed')
    },
  }) as never

let outcome: { refused: boolean } | undefined

describe('a refused run', () => {
  defineAgentEvalSuite(
    agent,
    { tools: () => ({}), attempts: 1, resolveModel: decliningModel },
    [
      {
        id: 'a check that accepts a refusal passes',
        request: {},
        world: { instant: '2026-01-01T00:00:00Z' },
        check: ({ refused }) => {
          outcome = { refused: refused === true }
          assert.equal(refused, true)
        },
      },
    ],
  )
})

after(() => {
  assert.deepEqual(outcome, { refused: true })
})
