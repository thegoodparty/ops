import { createProviderRegistry } from 'ai'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { LanguageModel } from 'ai'

// One registry: Bedrock for production, Anthropic direct only when its key is
// in the environment. An agent names `bedrock:<model>` or `anthropic:<model>`.
//
// The credential is the function's own IAM role, through the standard AWS chain
// (which the SDK's Bedrock client does not walk on its own: it reads static
// AWS_ACCESS_KEY_ID or a bearer token and otherwise reports no credentials). The
// deploy grants that role invoke on an explicit list of models
// (`AGENT_BEDROCK_MODELS` in deploy-infrastructure/agents), so there is no key
// to store or rotate — and no ANTHROPIC_API_KEY in any secret.

const bedrockRegion = process.env.AWS_REGION ?? 'us-west-2'

const baseProviders: Record<string, unknown> = {
  bedrock: createAmazonBedrock({
    region: bedrockRegion,
    credentialProvider: fromNodeProviderChain(),
    ...(process.env.AWS_BEARER_TOKEN_BEDROCK
      ? { apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK }
      : {}),
  }),
  // Anthropic direct exists only when a key is present. The deployed Lambda has
  // its IAM role and no key, so it uses Bedrock; the eval CI job has a key and
  // no AWS role, so it can name `anthropic:...` models through AGENT_MODEL.
  ...(process.env.ANTHROPIC_API_KEY ? { anthropic: createAnthropic() } : {}),
}

// A gitignored module a developer may add beside this file, merged into the
// registry at import time. Production has one provider and a laptop sometimes has
// another, and keeping the extra out of this file means the deployed provider
// list is exactly what is written above.
//
// The module name is held in a variable so esbuild cannot resolve it. A literal
// `require('./providers.local')` is a fixed string, so a build on a laptop that
// has the file would inline it — and whatever endpoint or key it holds — into
// the deployed bundle.
const LOCAL_PROVIDERS_MODULE = './providers.local'

const local = (): Record<string, unknown> => {
  try {
    const mod = require(LOCAL_PROVIDERS_MODULE) as { providers?: Record<string, unknown> }
    return mod.providers ?? {}
  } catch (error) {
    // Only the absent file is expected. A local file that exists but fails to
    // import (an uninstalled SDK, a syntax error, a throw) is a real failure and
    // must not silently fall back to the base provider — that would send a run
    // meant for a local endpoint to the real, billed API with no error.
    const code = (error as { code?: string }).code
    const message = error instanceof Error ? error.message : String(error)
    if (code === 'MODULE_NOT_FOUND' && message.includes(LOCAL_PROVIDERS_MODULE)) return {}
    throw error
  }
}

const registry = createProviderRegistry({ ...baseProviders, ...local() } as never)

// What a run sends alongside the model. `structuredOutputMode: 'outputFormat'`
// keeps the answer an object call rather than a forced json tool competing with
// the agent's real tools for the last step.
export const PROVIDER_OPTIONS = {
  bedrock: { structuredOutputMode: 'outputFormat' },
} as const

export const BEDROCK_MAX_OUTPUT_TOKENS = 32_000

export const isBedrockModel = (modelId: string): boolean =>
  modelId.startsWith('bedrock:')

// A local run points `AGENT_MODEL` (or `AGENT_MODEL_<ID>`) at a provider it has.
// Production sets neither, so an agent file's own model string is what ships.
export const modelFor = (agentId: string, defaultModel: string): string => {
  const key = `AGENT_MODEL_${agentId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`
  return process.env[key] ?? process.env.AGENT_MODEL ?? defaultModel
}

export type ResolveModel = (modelId: string) => LanguageModel

export const resolveModel = (modelId: string): LanguageModel => {
  try {
    return registry.languageModel(modelId as never)
  } catch (error) {
    throw new Error(
      `could not resolve model "${modelId}": ${error instanceof Error ? error.message : String(error)}. Write it as "<provider>:<model>".`,
    )
  }
}
