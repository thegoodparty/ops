import { tool } from 'ai'
import { z } from 'zod'
import { BedrockAgentCoreClient, StartBrowserSessionCommand } from '@aws-sdk/client-bedrock-agentcore'
import { chromium } from 'playwright-core'
import type { World } from '../types'

const REGION = process.env.AWS_REGION ?? 'us-west-2'
const BROWSER_ID = process.env.AGENTCORE_BROWSER_ID ?? 'aws.browser.v1'
const SITE = process.env.PUBLIC_SITE_URL ?? 'https://goodparty.org'
const MAX_TEXT = 40_000

const startSession = async () => {
  const client = new BedrockAgentCoreClient({ region: REGION })
  const started = await client.send(
    new StartBrowserSessionCommand({
      browserIdentifier: BROWSER_ID,
      sessionTimeoutSeconds: 900,
    }),
  )
  const endpoint = started.streams?.automationStream?.streamEndpoint
  const token = started.streams?.automationStream?.token
  if (!endpoint || !token) {
    throw new Error('AgentCore Browser started a session without an automation endpoint')
  }
  return { wsUrl: endpoint, headers: { Authorization: `Bearer ${token}` } }
}

let browserPromise: Promise<Awaited<ReturnType<typeof chromium.connectOverCDP>>> | undefined

const browser = async () => {
  browserPromise ??= (async () => {
    const session = await startSession()
    return chromium.connectOverCDP(session.wsUrl, { headers: session.headers })
  })()
  return browserPromise
}

const visibleText = async (html: string): Promise<string> => {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)} [truncated]` : text
}

export const visitPage = async (
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const absolute = url.startsWith('http') ? url : `${env.PUBLIC_SITE_URL ?? SITE}${url}`
  const remote = await browser()
  const context = remote.contexts()[0]
  const page = await context.newPage()
  try {
    await page.goto(absolute, { waitUntil: 'networkidle', timeout: 45_000 })
    return await visibleText(await page.content())
  } finally {
    await page.close()
  }
}

export const browserTools = (world: World) => ({
  page: tool({
    description:
      'Load a page as a signed-in user sees it and return its visible text. Use this to check what the customer actually reads, not what the database holds.',
    inputSchema: z.object({
      url: z.string().describe('a site-relative path, e.g. /elected-official/1234'),
    }),
    execute: async ({ url }) => {
      const slug = url.replace(/^\/+/, '')
      const captured = world.pages[slug]
      if (captured !== undefined) return visibleText(captured)
      return visitPage(url)
    },
  }),
})
