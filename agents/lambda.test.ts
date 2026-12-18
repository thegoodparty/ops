import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

// The Lambda body dispatches on `payload.agent`. Every function gets the same
// bundle, so without `AGENT_ID` a caller who can invoke one agent's function
// could name another agent in the payload and run that agent's code under this
// function's role and secret.
import { handle } from './lambda'
import './index'

describe('the function runs only its own agent', () => {
  it('refuses a payload naming a different agent', async () => {
    const previous = process.env.AGENT_ID
    process.env.AGENT_ID = 'example'
    try {
      const result = await handle({ agent: 'other', request: {} })
      assert.equal(result.status, 'failed')
    } finally {
      if (previous === undefined) delete process.env.AGENT_ID
      else process.env.AGENT_ID = previous
    }
  })
})
