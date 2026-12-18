import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager'
import { logger } from './log'

// The credentials a deployed agent needs, read from that agent's own secret and
// put into the environment, so a deployed run sees them exactly as a local one
// whose `.env` set them does.
//
// One secret per agent, named `agent-<id>` by the deploy, holding a JSON object
// of environment variable name to string value. The env var naming it is
// `AGENT_SECRET_ARN`; unset means there is nothing to read, which is every local
// run and every test. Each agent's role can read only its own secret, so one
// agent cannot read another's credentials.
//
// A secret that cannot be read is a warning and not a crash. A run whose tools
// need none of these credentials should not fail because the secret is missing,
// and a run that does need one fails inside the tool that needed it, naming the
// variable, which is the same failure a local run gets.

export type SecretsManagerSender = Pick<SecretsManagerClient, 'send'>

export type SecretsLog = {
  warn: (fields: Record<string, unknown>, message: string) => void
}

export type LoadSecretOptions = {
  env?: NodeJS.ProcessEnv
  client?: SecretsManagerSender
  log?: SecretsLog
}

const SECRET_ID_ENV = 'AGENT_SECRET_ARN'

// A secret read should take milliseconds. Ten seconds is generous for a cold
// TLS handshake and short enough that a stall does not outlast the run.
export const SECRET_READ_TIMEOUT_MS = 10_000

const fetchSecrets = async (options: LoadSecretOptions): Promise<boolean> => {
  const env = options.env ?? process.env
  const log = options.log ?? logger
  const secretId = env[SECRET_ID_ENV]
  if (!secretId) return false

  // Bounded, because this await is before the run's own deadline handling: a
  // stalled Secrets Manager call that never times out would consume the
  // shutdown margin and let the invocation be killed before it records anything.
  // The SDK's default handler does not bound a stalled request, so the abort
  // signal is what does.
  const client =
    options.client ??
    new SecretsManagerClient({ requestHandler: { requestTimeout: SECRET_READ_TIMEOUT_MS } })
  let secretString: string | undefined
  try {
    const result = await client.send(
      new GetSecretValueCommand({ SecretId: secretId }),
      { abortSignal: AbortSignal.timeout(SECRET_READ_TIMEOUT_MS) },
    )
    secretString = result.SecretString
  } catch (error) {
    log.warn(
      { secretId, error: String(error) },
      'agent secrets could not be read; continuing without them',
    )
    return false
  }

  if (!secretString) {
    log.warn(
      { secretId },
      'agent secrets has no string value; continuing without it',
    )
    return false
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(secretString)
  } catch {
    // No error value in the log line: Node's JSON.parse error quotes a slice of
    // its input, so a short malformed secret can land credential material in
    // CloudWatch. The fact that it did not parse is the whole signal.
    log.warn(
      { secretId },
      'agent secrets is not JSON; continuing without it',
    )
    return false
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    log.warn(
      { secretId },
      'agent secrets is not a JSON object; continuing without it',
    )
    return false
  }

  const ignored: string[] = []
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value !== 'string') {
      ignored.push(name)
      continue
    }
    // An environment that already has the variable wins: a local .env, a test
    // override and the function's own environment must not be replaced by the
    // shared secret.
    if (env[name] === undefined) env[name] = value
  }
  if (ignored.length > 0) {
    log.warn(
      { secretId, ignored },
      'agent secrets has non-string values; ignored',
    )
  }
  return true
}

// One fetch per process. Lambda reuses a container across invocations, so the
// memo is the cold start: a warm invocation reuses what it already wrote.
//
// Only a successful read is memoised. A failed one is retried on the next
// invocation, so filling the secret in or recovering from a throttled call does
// not need a new container, and the warning repeats until the secret works
// rather than going quiet while every run still has no credentials.
export const secretLoader = (
  options: LoadSecretOptions = {},
): (() => Promise<void>) => {
  let loaded: Promise<void> | null = null
  return () => {
    loaded ??= fetchSecrets(options).then((ok) => {
      if (!ok) loaded = null
    })
    return loaded
  }
}
