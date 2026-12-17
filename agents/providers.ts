import { createProviderRegistry } from 'ai'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createFireworks } from '@ai-sdk/fireworks'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { LanguageModel } from 'ai'

// Two providers behind one registry. An agent names `<provider>:<model>` and the
// registry resolves it, so nothing in our code switches on a provider and adding
// one is a line.
//
// Bedrock is where model spend is accounted. Its credentials come from the
// standard AWS chain, which the SDK's Bedrock client does not walk on its own: it
// reads static AWS_ACCESS_KEY_ID or a bearer token and otherwise reports no
// credentials, so an SSO profile would fail as though there were none.
//
// Fireworks is the cheap, high-throughput option on FIREWORKS_API_KEY. Its US
// endpoint is fixed rather than configurable: a knob would be a way to send a call
// somewhere it must not go.

const bedrockRegion = process.env.AWS_REGION ?? 'us-west-2'

const baseProviders = {
  bedrock: createAmazonBedrock({
    region: bedrockRegion,
    credentialProvider: fromNodeProviderChain(),
    ...(process.env.AWS_BEARER_TOKEN_BEDROCK
      ? { apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK }
      : {}),
  }),
  fireworks: createFireworks({
    baseURL: 'https://us.api.fireworks.ai/inference/v1',
  }),
}

// A gitignored module a developer may add beside this file, merged into the
// registry at import time. Production has two providers and a laptop sometimes has
// a third, and keeping the extra out of this file means the deployed provider list
// is exactly what is written above.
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
    // Only a missing local file is expected. A syntax error or a throw inside a
    // present one is a real failure and must not silently fall back to the two
    // base providers.
    if ((error as { code?: string }).code === 'MODULE_NOT_FOUND') return {}
    throw error
  }
}

const registry = createProviderRegistry({ ...baseProviders, ...local() } as never)

// What a run sends alongside the model, per provider. Both were learned the hard
// way in delegate and neither is a default in the SDK.
//
// `maxOutputTokens` for Bedrock: `@ai-sdk/amazon-bedrock` sends no cap unless one
// is given, and Bedrock's own default is low enough to cut a step off mid tool
// call, which reads as an agent that stopped working rather than as a cap that was
// too small. `structuredOutputMode` keeps the answer an object call rather than a
// forced json tool competing with the agent's real tools for the last step.
export const PROVIDER_OPTIONS = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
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
