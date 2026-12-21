import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { withBedrockCachePoint } from './providers'

// A Bedrock request has no request-level cache option: `@ai-sdk/amazon-bedrock`
// writes a cachePoint block only where a message's own providerOptions asks for
// one. Without this every step of a multi-step run re-sends the whole
// conversation at the full input rate.

describe('a Bedrock cache point', () => {
  it('puts one on the last message and nowhere else', () => {
    const messages = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: 'a' },
    ] as never[]
    const marked = withBedrockCachePoint(messages) as Array<{
      providerOptions?: { bedrock?: { cachePoint?: { type: string } } }
    }>
    assert.equal(marked.length, 3)
    assert.equal(marked[0].providerOptions?.bedrock?.cachePoint, undefined)
    assert.equal(marked[1].providerOptions?.bedrock?.cachePoint, undefined)
    assert.deepEqual(marked[2].providerOptions?.bedrock?.cachePoint, { type: 'default' })
  })

  it('does not mutate the input history', () => {
    // The array passed in is the SDK's own history; writing to it would
    // accumulate a cache point on every step.
    const messages = [{ role: 'user', content: 'u' }] as never[]
    withBedrockCachePoint(messages)
    assert.equal(
      (messages[0] as { providerOptions?: unknown }).providerOptions,
      undefined,
      'the original message is unchanged',
    )
  })

  it('keeps provider options the message already had', () => {
    const messages = [
      { role: 'user', content: 'u', providerOptions: { anthropic: { something: true } } },
    ] as never[]
    const marked = withBedrockCachePoint(messages) as Array<{
      providerOptions?: { anthropic?: unknown; bedrock?: { cachePoint?: unknown } }
    }>
    assert.deepEqual(marked[0].providerOptions?.anthropic, { something: true })
    assert.ok(marked[0].providerOptions?.bedrock?.cachePoint)
  })

  it('leaves an empty list alone', () => {
    assert.deepEqual(withBedrockCachePoint([]), [])
  })
})
