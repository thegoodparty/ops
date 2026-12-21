import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { defineAgent } from './types'
import { registerAgent } from './registry'
import { handle } from './lambda'

// The Lambda body dispatches on `payload.agent`. Every function gets the same
// bundle, so without `AGENT_ID` a caller who can invoke one agent's function
// could name another agent in the payload and run that agent's code under this
// function's role and secret.
//
// The stub agent is registered on purpose: if it were not, `getAgent` would
// throw and the handler would return the same failure without the guard, and
// the test would pass with the guard deleted.
let ran = false
registerAgent(
  defineAgent({
    id: 'other',
    description: 'a stub the guard must never run',
    instructions: 'x',
    model: 'bedrock:global.anthropic.claude-opus-5-5',
    input: z.object({}),
    prepare: () => {
      ran = true
      throw new Error('the guard must refuse before prepare runs')
    },
    output: z.object({}),
    tools: () => ({}),
  } as never),
)

describe('the function runs only its own agent', () => {
  it('refuses a payload naming a different agent, and never reaches it', async () => {
    const previous = process.env.AGENT_ID
    process.env.AGENT_ID = 'example'
    try {
      const result = await handle({ agent: 'other', request: {} })
      assert.equal(result.status, 'failed')
      assert.equal(ran, false, 'the other agent must not have run')
    } finally {
      if (previous === undefined) delete process.env.AGENT_ID
      else process.env.AGENT_ID = previous
    }
  })
})
