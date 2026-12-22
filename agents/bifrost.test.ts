import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  BIFROST_PROXY_URL,
  BIFROST_TOKEN_AUDIENCE,
  TOKEN_CACHE_MS,
  createBifrostFetch,
  createIdentityFetch,
  createRolloverFetch,
  createTokenProvider,
  githubOidcToken,
  healthUrlFor,
  isRolloverStatus,
  isTransportFailure,
  resolveIdentityToken,
} from './bifrost'

// The Bifrost provider's own pieces: identity selection, the 401 token refresh,
// and the rollover retry. No AWS and no network.

const jsonResponse = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'application/json' } })

describe('selecting the identity token', () => {
  it('uses the GitHub OIDC token when its env is present', async () => {
    const seen: string[] = []
    const source = resolveIdentityToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://api.github.com/oidc?x=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-bearer',
        AWS_REGION: 'us-west-2',
      },
      fetch: async (input) => {
        seen.push(String(input))
        return jsonResponse(200, JSON.stringify({ value: 'gh-token' }))
      },
    })
    assert.equal(source?.kind, 'github')
    assert.equal(await source?.token(), 'gh-token')
    assert.equal(seen[0], `https://api.github.com/oidc?x=1&audience=${BIFROST_TOKEN_AUDIENCE}`)
  })

  it('falls back to STS when only AWS is present', () => {
    const source = resolveIdentityToken({
      env: { AWS_REGION: 'us-west-2' },
      fetch: async () => jsonResponse(200, '{}'),
    })
    assert.equal(source?.kind, 'sts')
  })

  it('requires an identity: neither GitHub nor AWS fails with both named', async () => {
    const token = createTokenProvider({ env: {} })
    await assert.rejects(() => token(), /neither in GitHub Actions .* nor in AWS/)
  })

  it('reuses a fetched token within the cache window and refreshes after it', async () => {
    let now = 1_000
    let calls = 0
    const source = githubOidcToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://api.github.com/oidc?x=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-bearer',
      },
      now: () => now,
      fetch: async () => {
        calls += 1
        return jsonResponse(200, JSON.stringify({ value: `token-${calls}` }))
      },
    })
    assert.equal(await source?.token(), 'token-1')
    assert.equal(await source?.token(), 'token-1')
    assert.equal(calls, 1)
    now += TOKEN_CACHE_MS + 1
    assert.equal(await source?.token(), 'token-2')
    assert.equal(calls, 2)
  })
})

describe('the identity fetch', () => {
  it('presents the token and retries once on 401 with a fresh one (through the cache)', async () => {
    // The retry has to bypass the token cache: inside the 60s window a plain
    // fetch would hand back the token the proxy just rejected.
    let tokenCalls = 0
    const source = githubOidcToken({
      env: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://api.github.com/oidc?x=1',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'gh-bearer',
      },
      fetch: async () => {
        tokenCalls += 1
        return jsonResponse(200, JSON.stringify({ value: `token-${tokenCalls}` }))
      },
    })
    assert.ok(source)
    const seen: string[] = []
    const fetchFn = createIdentityFetch({
      token: source!.token,
      fetch: async (_input, init) => {
        const headers = new Headers(init?.headers)
        seen.push(headers.get('authorization') ?? '')
        return seen.length === 1
          ? jsonResponse(401, JSON.stringify({ error: 'expired' }))
          : jsonResponse(200, JSON.stringify({ ok: true }))
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/models`, {})
    assert.equal(response.status, 200)
    assert.deepEqual(seen, ['Bearer token-1', 'Bearer token-2'])
    assert.equal(tokenCalls, 2)
  })

  it('does not retry a non-401', async () => {
    let calls = 0
    const fetchFn = createIdentityFetch({
      token: async () => 't',
      fetch: async () => {
        calls += 1
        return jsonResponse(500, '{}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/models`, {})
    assert.equal(response.status, 500)
    assert.equal(calls, 1)
  })
})

describe('the rollover retry', () => {
  it('retries a 503 while the gateway health is red, then answers', async () => {
    let now = 0
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      probe: async () => now >= 10_000,
      fetch: async () => {
        calls += 1
        return calls === 1
          ? new Response('', { status: 503 })
          : jsonResponse(200, JSON.stringify({ ok: true }))
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
  })

  it('retries a 502 from the proxy (Bifrost unreachable during a rollover) too', async () => {
    let now = 0
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      probe: async () => now >= 5_000,
      fetch: async () => {
        calls += 1
        return calls === 1
          ? jsonResponse(502, '{"error":"could not reach the gateway"}')
          : jsonResponse(200, '{}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
  })

  it('returns a 503 from a healthy gateway without replaying it', async () => {
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      probe: async () => true,
      fetch: async () => {
        calls += 1
        return jsonResponse(503, '{"error":"provider"}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 503)
    assert.equal(calls, 1)
  })

  it('bounds the wait at the deadline', async () => {
    let now = 0
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      probe: async () => false,
      deadlineMs: 10_000,
      probeIntervalMs: 5_000,
      fetch: async () => {
        calls += 1
        return new Response('', { status: 503 })
      },
    })
    await assert.rejects(
      () => fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {}),
      /Bifrost answered 503/,
    )
    assert.equal(calls, 1)
  })

  it('retries a connection failure the same way', async () => {
    let now = 0
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      probe: async () => now >= 5_000,
      fetch: async () => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
        return jsonResponse(200, '{}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
  })

  it('does not retry an error that is not a transport failure', async () => {
    let calls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      probe: async () => false,
      fetch: async () => {
        calls += 1
        throw new Error('bad request syntax')
      },
    })
    await assert.rejects(() => fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {}), /bad request syntax/)
    assert.equal(calls, 1)
  })
})

describe('the combined Bifrost fetch', () => {
  it('adds the token and retries a rollover', async () => {
    let now = 0
    let calls = 0
    const fetchFn = createBifrostFetch({
      token: async () => 'identity',
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      probe: async () => now >= 5_000,
      fetch: async (_input, init) => {
        calls += 1
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer identity')
        return calls === 1 ? new Response('', { status: 503 }) : jsonResponse(200, '{}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 200)
    assert.equal(calls, 2)
  })
})

describe('the probe', () => {
  it('puts /health beside the /v1 base', () => {
    assert.equal(
      healthUrlFor('https://inference.workbench.goodparty.org/v1'),
      'https://inference.workbench.goodparty.org/health',
    )
  })

  it('classifies status and transport failures', () => {
    assert.equal(isRolloverStatus(503), true)
    assert.equal(isRolloverStatus(502), true)
    assert.equal(isRolloverStatus(500), false)
    assert.equal(isTransportFailure(new Error('fetch failed')), true)
    assert.equal(isTransportFailure(new Error('500 Internal Servershop')), false)
  })
})

describe('the default rollover probe', () => {
  it('sends /health through the authenticated fetch and decides retry from it', async () => {
    // No `probe` injected: the production default is probeGatewayHealth, which
    // goes through the same authenticated fetch (with the bearer token) to
    // `<origin>/health`.
    let now = 0
    const seen: Array<{ url: string; auth: string | null }> = []
    let inferenceCalls = 0
    let healthCalls = 0
    const fetchFn = createBifrostFetch({
      token: async () => 'identity',
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
      fetch: async (input, init) => {
        const url = String(input)
        const auth = new Headers(init?.headers).get('authorization')
        seen.push({ url, auth })
        if (url.endsWith('/health')) {
          healthCalls += 1
          // Red on the first probe, green on the next: a rollover that recovers.
          return healthCalls === 1 ? jsonResponse(502, '{}') : jsonResponse(200, '{}')
        }
        inferenceCalls += 1
        return inferenceCalls === 1
          ? jsonResponse(502, '{"error":"could not reach the gateway"}')
          : jsonResponse(200, '{"ok":true}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 200)
    assert.equal(inferenceCalls, 2)
    const health = seen.find((s) => s.url.endsWith('/health'))
    assert.ok(health, 'the default probe called /health')
    assert.equal(health.auth, 'Bearer identity')
  })

  it('does not replay a 503 when /health answers 200', async () => {
    let inferenceCalls = 0
    const fetchFn = createRolloverFetch({
      baseURL: BIFROST_PROXY_URL,
      fetch: async (input) => {
        if (String(input).endsWith('/health')) return jsonResponse(200, '{}')
        inferenceCalls += 1
        return jsonResponse(503, '{"error":"provider"}')
      },
    })
    const response = await fetchFn(`${BIFROST_PROXY_URL}/chat/completions`, {})
    assert.equal(response.status, 503)
    assert.equal(inferenceCalls, 1)
  })
})
