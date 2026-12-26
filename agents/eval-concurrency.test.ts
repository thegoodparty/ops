import { after, describe } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { defineAgentEvalSuite } from './eval'

// A suite's `concurrency` caps the number of agent runs in flight across every
// case, not the number of cases: a case is `attempts` runs, so a case-level cap
// of N would be `attempts * N` runs and would stop matching the budget the
// number was chosen for. Measured here with a fake model and no network.

const agent = defineAgent({
  id: 'concurrency-cap',
  description: 'a test agent',
  instructions: 'x',
  model: 'bedrock:global.anthropic.claude-opus-5-6',
  input: z.object({ i: z.number() }),
  prepare: (input) => ({ input }),
  output: z.object({ ok: z.boolean() }),
  tools: () => ({}),
})

let running = 0
let peak = 0
let runs = 0

const answeringModel = () =>
  ({
    specificationVersion: 'v2',
    provider: 'test',
    modelId: 'test',
    doGenerate: async () => {
      running += 1
      runs += 1
      peak = Math.max(peak, running)
      await new Promise((resolve) => setTimeout(resolve, 40))
      running -= 1
      return {
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
        content: [{ type: 'text', text: '{"ok":true}' }],
        warnings: [],
      }
    },
    doStream: async () => {
      throw new Error('not streamed')
    },
  }) as never

describe('a suite with a run concurrency', () => {
  defineAgentEvalSuite(
    agent,
    { tools: () => ({}), attempts: 2, concurrency: 4, resolveModel: answeringModel },
    Array.from({ length: 5 }, (_, i) => ({
      id: `case-${i}`,
      request: { i },
      world: { instant: '2026-01-01T00:00:00Z' },
      check: () => {},
    })),
  )
})

after(() => {
  assert.equal(runs, 10, 'every attempt ran')
  assert.ok(peak <= 4, `peak in-flight runs was ${peak}, expected at most 4`)
})
