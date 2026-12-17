import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager'

// The one credential the framework owns: the model key the model resolver reads
// (`FIREWORKS_API_KEY`) before any agent code runs.
//
// Every other credential is the agent's own business. An agent fetches what it
// alone needs in its tools factory, and the deploy gives it a secret only it can
// read. This one is shared because the framework's `resolveModel` needs it on
// every run, and the framework should not depend on an agent fetching it first.
//
// The secret is named by `AGENT_MODEL_KEY_SECRET_ARN`; unset means there is
// nothing to load, which is every local run and every test. A secret that cannot
// be read is a warning and not a crash, so a run whose model is reached another
// way (a test's stub resolver) is unaffected.

export type ModelKeyLog = {
  warn: (fields: Record<string, unknown>, message: string) => void
}

export type LoadModelKeyOptions = {
  env?: NodeJS.ProcessEnv
  send?: (secretId: string) => Promise<string | undefined>
  log?: ModelKeyLog
}

const SECRET_ARN_ENV = 'AGENT_MODEL_KEY_SECRET_ARN'

// Milliseconds for a secret read that should take no time at all; bounded so a
// stalled call does not outlast the invocation.
const READ_TIMEOUT_MS = 10_000

const readSecret = async (secretId: string): Promise<string | undefined> => {
  const client = new SecretsManagerClient({
    requestHandler: { requestTimeout: READ_TIMEOUT_MS },
  })
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }), {
    abortSignal: AbortSignal.timeout(READ_TIMEOUT_MS),
  })
  return result.SecretString
}

// One read per process: the module-level memo belongs to the container and a
// warm invocation reuses it. Only a successful read is memoized, so a failed
// one retries on the next invocation instead of poisoning the container.
export const modelKeyLoader = (options: LoadModelKeyOptions = {}) => {
  let loaded: Promise<void> | undefined
  return async (log: ModelKeyLog | undefined = options.log): Promise<void> => {
    if (loaded) return loaded
    loaded = (async () => {
      const env = options.env ?? process.env
      const secretId = env[SECRET_ARN_ENV]
      if (!secretId) return
      try {
        const value = await (options.send ?? readSecret)(secretId)
        if (!value) {
          log?.warn({ secretId }, 'the model key secret has no string value; continuing without it')
          return
        }
        // The secret holds the bare key, not a JSON blob: one value, one env var.
        if (env.FIREWORKS_API_KEY === undefined) env.FIREWORKS_API_KEY = value
      } catch (error) {
        // Not memoized, so a retry gets another chance.
        loaded = undefined
        log?.warn(
          { secretId, error: String(error) },
          'the model key could not be read; continuing without it',
        )
      }
    })()
    return loaded
  }
}
