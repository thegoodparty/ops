import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager'
import { secretLoader, type SecretsManagerSender } from './secrets'

const fakeClient = (respond: () => Promise<unknown>) => {
  const commands: unknown[] = []
  const client: SecretsManagerSender = {
    send: (async (command: unknown) => {
      commands.push(command)
      return respond()
    }) as SecretsManagerSender['send'],
  }
  return { client, commands }
}

const fakeLog = () => {
  const warnings: { fields: Record<string, unknown>; message: string }[] = []
  return {
    warnings,
    log: {
      warn: (fields: Record<string, unknown>, message: string) => {
        warnings.push({ fields, message })
      },
    },
  }
}

const withSecret = (secretString: string | undefined) =>
  fakeClient(async () => ({ SecretString: secretString }))

describe('loading agent secrets', () => {
  it('does nothing when the env var naming the secret is unset', async () => {
    // Local and CLI runs have no secret to read, so the loader must not reach
    // AWS or warn there.
    const { client, commands } = withSecret(JSON.stringify({ GH_TOKEN: 'x' }))
    const { log, warnings } = fakeLog()
    const env: NodeJS.ProcessEnv = {}
    await secretLoader({ env, client, log })()
    assert.deepEqual(commands, [])
    assert.deepEqual(env, {})
    assert.equal(warnings.length, 0)
  })

  it('puts every string key into the environment', async () => {
    const { client, commands } = withSecret(
      JSON.stringify({
        GH_TOKEN: 'gh',
        GRAFANA_SERVICE_ACCOUNT_TOKEN: 'grafana',
      }),
    )
    const { log } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    await secretLoader({ env, client, log })()
    assert.equal(env.GH_TOKEN, 'gh')
    assert.equal(env.GRAFANA_SERVICE_ACCOUNT_TOKEN, 'grafana')
    assert.equal(commands.length, 1)
    const command = commands[0] as GetSecretValueCommand
    assert.equal(command.input.SecretId, 'arn:aws:secret')
  })

  it('does not overwrite a variable that is already set', async () => {
    // A local .env, a test override, or the function's own environment wins.
    const { client } = withSecret(
      JSON.stringify({ GH_TOKEN: 'from-secret', LOG_ARCHIVE_BUCKET: 'from-secret' }),
    )
    const { log } = fakeLog()
    const env: NodeJS.ProcessEnv = {
      AGENT_SECRET_ARN: 'arn:aws:secret',
      GH_TOKEN: 'from-env',
    }
    await secretLoader({ env, client, log })()
    assert.equal(env.GH_TOKEN, 'from-env')
    assert.equal(env.LOG_ARCHIVE_BUCKET, 'from-secret')
  })

  it('fetches once per process, however many runs use it', async () => {
    // The memo is the cold start. A warm invocation must not pay for a second
    // Secrets Manager call.
    const { client, commands } = withSecret(JSON.stringify({ GH_TOKEN: 'gh' }))
    const { log } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    const load = secretLoader({ env, client, log })
    await load()
    delete env.GH_TOKEN
    await load()
    assert.equal(commands.length, 1)
    assert.equal(env.GH_TOKEN, undefined)
  })

  it('warns and continues when the secret cannot be read', async () => {
    const { client } = fakeClient(async () => {
      throw new Error('AccessDeniedException')
    })
    const { log, warnings } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    await secretLoader({ env, client, log })()
    assert.deepEqual(env, { AGENT_SECRET_ARN: 'arn:aws:secret' })
    assert.match(warnings[0]?.message ?? '', /could not be read/)
    assert.match(String(warnings[0]?.fields.error), /AccessDeniedException/)
  })

  it('retries a read that failed on the next invocation', async () => {
    // Filling the secret in should not need a new container, so a failed read is
    // not memoised.
    const responses: Array<() => Promise<unknown>> = [
      async () => {
        throw new Error('ResourceNotFoundException')
      },
      async () => ({ SecretString: JSON.stringify({ GH_TOKEN: 'gh' }) }),
    ]
    const { client, commands } = fakeClient(async () => responses.shift()!())
    const { log, warnings } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    const load = secretLoader({ env, client, log })
    await load()
    await load()
    assert.equal(commands.length, 2)
    assert.equal(warnings.length, 1)
    assert.equal(env.GH_TOKEN, 'gh')
  })

  it('warns and continues when the value is not a JSON object', async () => {
    for (const bad of [undefined, '', 'not json', '["GH_TOKEN"]']) {
      const { client } = withSecret(bad)
      const { log, warnings } = fakeLog()
      const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
      await secretLoader({ env, client, log })()
      assert.equal(warnings.length, 1, `expected one warning for ${JSON.stringify(bad)}`)
      assert.deepEqual(env, { AGENT_SECRET_ARN: 'arn:aws:secret' })
    }
  })

  it('ignores a value that is not a string, and says which', async () => {
    const { client } = withSecret(
      JSON.stringify({ GH_TOKEN: 'gh', DATABRICKS_WAREHOUSE_ID: 18583 }),
    )
    const { log, warnings } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    await secretLoader({ env, client, log })()
    assert.equal(env.GH_TOKEN, 'gh')
    assert.equal(env.DATABRICKS_WAREHOUSE_ID, undefined)
    assert.match(JSON.stringify(warnings[0]?.fields), /DATABRICKS_WAREHOUSE_ID/)
  })

  it('does not log a malformed secret, because a parse error quotes its input', async () => {
    // Node's JSON.parse error includes a slice of the string it failed on, so a
    // short malformed secret can end up in CloudWatch verbatim. The warning says
    // only that it did not parse.
    const { client } = withSecret('sk-live-abc123-not-json')
    const { log, warnings } = fakeLog()
    const env: NodeJS.ProcessEnv = { AGENT_SECRET_ARN: 'arn:aws:secret' }
    await secretLoader({ env, client, log })()
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(JSON.stringify(warnings[0]), /sk-live-abc123/)
  })
})
