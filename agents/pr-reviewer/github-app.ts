import { createAppAuth } from '@octokit/auth-app'

// The reviewer's own GitHub App, a separate identity from delegate so its
// approvals come from a bot that cannot approve its own PRs. The worker/writer
// credentials arrive by environment (a Lambda's agent secret, or a local .env);
// when the key is absent a caller that only reads public data gets undefined and
// uses no token.
export const normalizePrivateKey = (raw: string): string =>
  [
    '-----BEGIN RSA PRIVATE KEY-----',
    raw
      .replace(/-----BEGIN RSA PRIVATE KEY-----/, '')
      .replace(/-----END RSA PRIVATE KEY-----/, '')
      .replace(/\s+/g, ''),
    '-----END RSA PRIVATE KEY-----',
  ].join('\n')

export const reviewerAppId = (env: NodeJS.ProcessEnv = process.env): number =>
  Number(env.REVIEWER_APP_ID ?? 3615711)

export const reviewerInstallationId = (env: NodeJS.ProcessEnv = process.env): number =>
  Number(env.REVIEWER_APP_INSTALLATION_ID ?? 129861839)

// One installation token per process: it lives an hour and a Lambda container
// reuses the process, so a per-invocation mint would spend a round trip on every
// run and gain nothing. A failed mint is not kept.
let cached: { at: number; token: Promise<string> } | undefined
const REFRESH_MS = 45 * 60 * 1000

export const reviewerToken = async (env: NodeJS.ProcessEnv = process.env): Promise<string> => {
  const now = Date.now()
  if (cached === undefined || now - cached.at >= REFRESH_MS) {
    const raw = env.REVIEWER_APP_PRIVATE_KEY
    if (!raw) {
      throw new Error('REVIEWER_APP_PRIVATE_KEY is not set, so no GitHub App installation token can be minted')
    }
    const auth = createAppAuth({
      appId: reviewerAppId(env),
      privateKey: normalizePrivateKey(raw),
      installationId: reviewerInstallationId(env),
    })
    const token = auth({ type: 'installation' }).then((result) => result.token)
    token.catch(() => {
      if (cached?.token === token) cached = undefined
    })
    cached = { at: now, token }
  }
  return cached.token
}
