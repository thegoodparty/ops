import { GetWebIdentityTokenCommand, STSClient } from '@aws-sdk/client-sts'
import { APICallError } from '@ai-sdk/provider'

/**
 * The agent framework's Bifrost provider: an OpenAI-compatible client that
 * authenticates to the inference proxy with the caller's own identity token and
 * retries a Bifrost rollover the way the omni `@goodparty_org/bifrost` package
 * does.
 *
 * The proxy (`inference.workbench.goodparty.org`) verifies the token, resolves
 * the role, and forwards to Bifrost with a server-side key, so no Bifrost key
 * ever reaches this process. The token comes from whichever identity this
 * process actually has:
 *
 *   1. On AWS (the agent Lambda), `sts:GetWebIdentityToken` — the token's `sub`
 *      is the function role's ARN, which the `agent-example` role matches.
 *   2. In GitHub Actions, the workflow's OIDC token, audience `gp-bifrost-mint`
 *      — its `sub` is `repo:thegoodparty/ops:pull_request` and its
 *      `job_workflow_ref` names `.github/workflows/agent-eval.yml`, which the
 *      `github-ops-agent-evals` role matches.
 *   3. Otherwise no token can be obtained, and the provider fails with a
 *      message saying which identity was expected.
 *
 * A Google ID token (a person's own login) is the planned third path; when the
 * proxy accepts it, it becomes the fallback here and nothing else changes.
 */

export const BIFROST_PROXY_URL =
  'https://inference.workbench.goodparty.org/v1'

/**
 * The `aud` the proxy requires in every token (`MINT_AUDIENCE` in
 * `deploy-workbench/bifrost/inference-identities.ts`). A token asked for any
 * other audience is refused, so both identity paths name the same one.
 */
export const BIFROST_TOKEN_AUDIENCE = 'gp-bifrost-mint'

/**
 * How long one fetched identity token is reused. STS tokens default to 300
 * seconds and GitHub's OIDC token lives about 5 minutes, both shorter than a
 * multi-step run, so the token is refreshed on behalf of the request that needs
 * it and reused only within this window.
 */
export const TOKEN_CACHE_MS = 60_000

export type IdentityTokenSource = {
  /** The token to present, refreshed when its cache expires, or forced. */
  token: TokenFetcher
  /** Which path produced it, for a log line. */
  kind: 'sts' | 'github'
}

export type IdentityTokenOptions = {
  /** The STS issuer of the account this runs in, for the log line. */
  region?: string
  /** Injected in a test so no AWS or GitHub call is made. */
  fetch?: typeof fetch
  env?: NodeJS.ProcessEnv
  now?: () => number
}

export type TokenFetcher = (options?: { force?: boolean }) => Promise<string>

const cached = (
  fetchToken: () => Promise<string>,
  now: () => number,
): TokenFetcher => {
  let token: string | undefined
  let at = 0
  return async (options = {}) => {
    if (
      options.force !== true &&
      token !== undefined &&
      now() - at < TOKEN_CACHE_MS
    ) {
      return token
    }
    token = await fetchToken()
    at = now()
    return token
  }
}

/**
 * The GitHub Actions OIDC token. The runner exposes a request URL and bearer
 * token through two environment variables (`ACTIONS_ID_TOKEN_REQUEST_URL` and
 * `ACTIONS_ID_TOKEN_REQUEST_TOKEN`), and the audience is appended as a query
 * parameter.
 */
export const githubOidcToken =
  (options: IdentityTokenOptions = {}): IdentityTokenSource | undefined => {
    const env = options.env ?? process.env
    const url = env.ACTIONS_ID_TOKEN_REQUEST_URL
    const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
    if (!url || !bearer) return undefined
    const fetchFn = options.fetch ?? fetch
    return {
      kind: 'github',
      token: cached(async () => {
        const response = await fetchFn(
          `${url}&audience=${encodeURIComponent(BIFROST_TOKEN_AUDIENCE)}`,
          {
            headers: {
              authorization: `Bearer ${bearer}`,
              accept: 'application/json; api-version=2.0',
            },
          },
        )
        if (!response.ok) {
          throw new Error(
            `GitHub OIDC token request answered ${response.status}`,
          )
        }
        const body = (await response.json()) as { value?: unknown }
        if (typeof body.value !== 'string' || body.value.length === 0) {
          throw new Error('GitHub OIDC token response carried no token')
        }
        return body.value
      }, options.now ?? (() => Date.now())),
    }
  }

/**
 * The STS token for a role running in AWS. The client is only constructed when
 * a token is actually wanted, so importing this module on a laptop with no AWS
 * credentials costs nothing.
 */
export const stsToken = (
  options: IdentityTokenOptions = {},
): IdentityTokenSource => {
  // Constructed on first use, not at import: importing this module on a laptop
  // should not build a client, and a test that never asks for a token should
  // not either.
  let client: STSClient | undefined
  const sts = (): STSClient => {
    client ??= new STSClient({
      region: options.region ?? process.env.AWS_REGION ?? 'us-west-2',
    })
    return client
  }
  return {
    kind: 'sts',
    token: cached(async () => {
      const response = await sts().send(
        new GetWebIdentityTokenCommand({
          Audience: [BIFROST_TOKEN_AUDIENCE],
          SigningAlgorithm: 'RS256',
        }),
      )
      if (!response.WebIdentityToken) {
        throw new Error('STS returned no web identity token')
      }
      return response.WebIdentityToken
    }, options.now ?? (() => Date.now())),
  }
}

/**
 * The identity this process can present, in order: GitHub Actions, then AWS
 * STS. The order matters only when both are available (a GitHub job would be
 * in Actions, not an AWS task), and the first that can mint a token wins.
 *
 * Returns `undefined` when neither identity exists — the provider then fails
 * with a message naming both, rather than sending an unauthenticated request.
 */
export const resolveIdentityToken = (
  options: IdentityTokenOptions = {},
): IdentityTokenSource | undefined => {
  const env = options.env ?? process.env
  const github = githubOidcToken(options)
  if (github) return github
  if (
    env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
    env.AWS_EXECUTION_ENV !== undefined ||
    env.AWS_REGION !== undefined
  ) {
    return stsToken(options)
  }
  return undefined
}

/**
 * Fetches one bearer token for the proxy, preferring a caller-supplied one
 * (tests, and a future local Google login) and falling back to the identity.
 */
export const createTokenProvider = (
  options: IdentityTokenOptions & { token?: () => Promise<string> } = {},
): TokenFetcher => {
  if (options.token) return options.token
  const source = resolveIdentityToken(options)
  if (!source) {
    return async () => {
      throw new Error(
        'no inference identity: this process is neither in GitHub Actions ' +
          '(ACTIONS_ID_TOKEN_REQUEST_URL/TOKEN) nor in AWS (AWS_REGION). ' +
          'The Bifrost proxy needs an identity token.',
      )
    }
  }
  return source.token
}

// --- token refresh on 401 ------------------------------------------------

/**
 * The fetch to hand the AI SDK: fetch a token, send the request with
 * `Authorization: Bearer <token>`, and if the proxy answers 401 with
 * `invalid_token` (a token that expired mid-run) fetch a fresh one and retry
 * once.
 *
 * The proxy's 401 carries `www-authenticate: Bearer error="invalid_token"` both
 * when the token was missing and when it was stale, so a 401 always costs one
 * fresh token, not a re-mint.
 */
export const createIdentityFetch = (options: {
  token: TokenFetcher
  fetch?: typeof fetch
}): typeof fetch => {
  const inner = options.fetch ?? fetch
  return async (input, init) => {
    const send = async (token: string): Promise<Response> => {
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${token}`)
      return inner(input, { ...init, headers })
    }

    const token = await options.token()
    const response = await send(token)
    if (response.status !== 401) return response
    await response.body?.cancel().catch(() => {})
    // Forced: inside the cache window the plain fetch would hand back the very
    // token the proxy just rejected, and the retry would fail the same way.
    const fresh = await options.token({ force: true })
    return send(fresh)
  }
}

// --- rollover retry ------------------------------------------------------

/**
 * The same rollover model as the omni `@goodparty_org/bifrost` provider: a
 * Bifrost deploy replaces the single gateway task and the load balancer answers
 * 503 for roughly three minutes. A 503 (or a connection failure) is retried
 * against `/health` until it goes green, up to this deadline; a 503 from a
 * healthy gateway is an upstream provider failing and is not replayed.
 */
export const ROLLOVER_DEADLINE_MS = 240_000
export const PROBE_INTERVAL_MS = 5_000
export const PROBE_TIMEOUT_MS = 3_000

// Connection-level failures a retry can outlast. Unmatched errors are thrown
// on the first attempt.
const TRANSPORT_FAILURE =
  /(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|other side closed|fetch failed|network error|connection (?:refused|reset|closed|lost)|getaddrinfo|no such host|TLS|handshake|timed out)/i

export const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause
  const causeText =
    cause instanceof Error
      ? `${'code' in cause && typeof cause.code === 'string' ? `${cause.code} ` : ''}${cause.message}`
      : ''
  return [error.message, causeText].filter(Boolean).join(' ')
}

/**
 * A gateway in a rollover is seen as a 503 (the ALB in front of Bifrost, or the
 * proxy's own Bifrost 503 passthrough) or a 502 (the proxy answers 502 when it
 * cannot reach the Bifrost task at all). Both are retried while `/health` is
 * red.
 */
export const isRolloverStatus = (status: number): boolean =>
  status === 502 || status === 503

export const isTransportFailure = (error: unknown): boolean =>
  TRANSPORT_FAILURE.test(describeError(error))

/**
 * `/health` beside the `/v1` base. During a rollover the gateway's health route
 * answers 503 and goes green exactly when inference works again, which is a
 * cheaper signal than replaying the inference request itself.
 */
export const healthUrlFor = (baseURL: string): string => {
  try {
    const url = new URL(baseURL)
    url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}/health`
    url.search = ''
    return url.toString()
  } catch {
    return ''
  }
}

export const probeGatewayHealth = async ({
  baseURL,
  fetchFn = fetch,
  timeoutMs = PROBE_TIMEOUT_MS,
}: {
  baseURL: string
  fetchFn?: typeof fetch
  timeoutMs?: number
}): Promise<boolean> => {
  const url = healthUrlFor(baseURL)
  if (!url) return false
  try {
    // Through the proxy: `/health` is forwarded to Bifrost, so this answers
    // 200 only when Bifrost itself is healthy. (The proxy's own liveness would
    // still be 401 during a rollover, which is why the probe carries a token.)
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    await response.body?.cancel()
    return response.ok
  } catch {
    return false
  }
}

export type RolloverOptions = {
  baseURL: string
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>
  probe?: () => Promise<boolean>
  deadlineMs?: number
  probeIntervalMs?: number
}

const defaultSleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })

export const createRolloverFetch = (
  options: RolloverOptions,
): typeof fetch => {
  const inner = options.fetch ?? fetch
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? defaultSleep
  const deadlineMs = options.deadlineMs ?? ROLLOVER_DEADLINE_MS
  const probeIntervalMs = options.probeIntervalMs ?? PROBE_INTERVAL_MS
  // The probe goes through the same authenticated fetch: `/health` is forwarded
  // to Bifrost by the proxy, and carries a token like inference does.
  const probe =
    options.probe ??
    (() => probeGatewayHealth({ baseURL: options.baseURL, fetchFn: inner }))

  const healthyNow = async (): Promise<boolean> => {
    try {
      return await probe()
    } catch {
      return false
    }
  }

  const waitForGateway = async (
    deadline: number,
    signal?: AbortSignal | null,
  ): Promise<boolean> => {
    for (;;) {
      const left = deadline - now()
      if (left <= 0) return false
      await sleep(Math.min(probeIntervalMs, left), signal)
      if (signal?.aborted) return false
      if (now() >= deadline) return false
      if (await probe()) return true
    }
  }

  const urlOf = (input: Parameters<typeof fetch>[0]): string =>
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url

  // The AI SDK retries a retryable error itself, so after our deadline the
  // error has to be one it will not retry.
  const exhausted = (
    url: string,
    init: RequestInit | undefined,
    last: { response?: Response; error?: unknown },
  ) => {
    if (last.response !== undefined) {
      return new APICallError({
        message: `Bifrost answered ${last.response.status} for ${deadlineMs}ms`,
        url,
        requestBodyValues: init?.body,
        statusCode: last.response.status,
        isRetryable: false,
      })
    }
    return new APICallError({
      message: `Bifrost unreachable for ${deadlineMs}ms: ${describeError(last.error)}`,
      url,
      requestBodyValues: init?.body,
      isRetryable: false,
    })
  }

  const retryingFetch: typeof fetch = async (input, init) => {
    const signal = init?.signal
    const deadline = now() + deadlineMs
    const last: { response?: Response; error?: unknown } = {}

    for (;;) {
      try {
        const response = await inner(input, init)
        if (response.ok || !isRolloverStatus(response.status)) return response
        last.response = response
        last.error = undefined
      } catch (error) {
        if (signal?.aborted) throw error
        if (!isTransportFailure(error)) throw error
        last.response = undefined
        last.error = error
      }

      if (!(await healthyNow())) {
        const healthy = await waitForGateway(deadline, signal)
        if (signal?.aborted) throw signal?.reason ?? new Error('aborted')
        if (healthy) continue
        throw exhausted(urlOf(input), init, last)
      }
      if (last.response !== undefined) return last.response
      throw last.error
    }
  }

  return retryingFetch
}

/**
 * The full fetch for a Bifrost call through the proxy: identity token (with a
 * one-time refresh on 401) inside the rollover retry.
 */
export const createBifrostFetch = (options: {
  token: TokenFetcher
  baseURL?: string
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>
  probe?: () => Promise<boolean>
  deadlineMs?: number
  probeIntervalMs?: number
}): typeof fetch => {
  const baseURL = options.baseURL ?? BIFROST_PROXY_URL
  const authenticated = createIdentityFetch({
    token: options.token,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
  return createRolloverFetch({
    ...options,
    baseURL,
    fetch: authenticated,
  })
}

// --- the provider --------------------------------------------------------

export type BifrostProviderOptions = {
  /** Overrides the proxy base URL (a test, or a local proxy). */
  baseURL?: string
  /** Overrides the identity token (a test, or a future Google login). */
  token?: TokenFetcher
  fetch?: typeof fetch
  env?: NodeJS.ProcessEnv
  /** Rollover retry knobs, forwarded to `createRolloverFetch`. */
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>
  probe?: () => Promise<boolean>
  deadlineMs?: number
  probeIntervalMs?: number
}

/**
 * A Bifrost model provider for the agent framework: an OpenAI-compatible client
 * pointed at the inference proxy, with an identity token on every request and a
 * rollover retry around it.
 *
 * A model id is `<provider>/<model>` the way Bifrost's own OpenAI surface names
 * it (`bedrock/global.anthropic.claude-haiku-5-5`,
 * `fireworks/accounts/fireworks/models/deepseek-v4p1-flash-1214-us`) — note the
 * slash, which is what the proxy forwards to Bifrost. The agent registry's
 * `bifrost:` prefix is stripped before the id reaches this function.
 */
export const createBifrost = (options: BifrostProviderOptions = {}) => {
  const { createOpenAICompatible } = require('@ai-sdk/openai-compatible') as typeof import('@ai-sdk/openai-compatible')
  const baseURL = (options.baseURL ?? BIFROST_PROXY_URL).replace(/\/+$/, '')
  const token = createTokenProvider({ ...options })
  const fetchFn = createBifrostFetch({
    token,
    baseURL,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    ...(options.probe ? { probe: options.probe } : {}),
    ...(options.deadlineMs ? { deadlineMs: options.deadlineMs } : {}),
    ...(options.probeIntervalMs ? { probeIntervalMs: options.probeIntervalMs } : {}),
  })
  const compatible = createOpenAICompatible({
    name: 'bifrost',
    baseURL,
    // The token fetch sets the Authorization header itself, so this is a
    // placeholder the SDK requires to be non-empty.
    apiKey: 'identity-token',
    fetch: fetchFn,
    includeUsage: true,
    supportsStructuredOutputs: true,
  })
  return {
    provider: compatible,
    baseURL,
    languageModel: (modelId: string) => compatible.chatModel(modelId),
  }
}
