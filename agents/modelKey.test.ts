import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { modelKeyLoader } from './modelKey'

const ARN = 'arn:aws:secretsmanager:us-west-2:394495727159:secret:agent-model-key'

describe('the shared model key loader', () => {
  it('does nothing when the env var naming the secret is unset', async () => {
    // Local and tests have no secret to read.
    let called = 0
    const env: NodeJS.ProcessEnv = {}
    await modelKeyLoader({
      env,
      send: async () => {
        called += 1
        return 'key'
      },
    })()
    assert.equal(called, 0)
    assert.equal(env.FIREWORKS_API_KEY, undefined)
  })

  it('sets FIREWORKS_API_KEY from the secret, and does not overwrite one already set', async () => {
    const env: NodeJS.ProcessEnv = { AGENT_MODEL_KEY_SECRET_ARN: ARN }
    await modelKeyLoader({ env, send: async () => 'from-secret' })()
    assert.equal(env.FIREWORKS_API_KEY, 'from-secret')

    const preset: NodeJS.ProcessEnv = { AGENT_MODEL_KEY_SECRET_ARN: ARN, FIREWORKS_API_KEY: 'local' }
    await modelKeyLoader({ env: preset, send: async () => 'from-secret' })()
    assert.equal(preset.FIREWORKS_API_KEY, 'local')
  })

  it('reads once per process', async () => {
    let reads = 0
    const env: NodeJS.ProcessEnv = { AGENT_MODEL_KEY_SECRET_ARN: ARN }
    const load = modelKeyLoader({
      env,
      send: async () => {
        reads += 1
        return 'key'
      },
    })
    await load()
    await load()
    assert.equal(reads, 1)
  })

  it('warns and continues when the secret cannot be read, and retries next time', async () => {
    let calls = 0
    const warnings: string[] = []
    const env: NodeJS.ProcessEnv = { AGENT_MODEL_KEY_SECRET_ARN: ARN }
    const load = modelKeyLoader({
      env,
      send: async () => {
        calls += 1
        if (calls === 1) throw new Error('throttled')
        return 'recovered'
      },
      log: { warn: (_fields, message) => warnings.push(message) },
    })
    await load()
    assert.equal(env.FIREWORKS_API_KEY, undefined)
    assert.equal(warnings.length, 1)
    await load()
    assert.equal(env.FIREWORKS_API_KEY, 'recovered')
    assert.equal(calls, 2)
  })
})
