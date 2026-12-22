import { createProviderRegistry } from 'ai'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createAnthropic } from '@ai-sdk/anthropic'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { LanguageModel, ModelMessage } from 'ai'
import { createBifrost } from './bifrost'

// One registry: Bifrost (through the inference proxy) for production, Bedrock
// direct and Anthropic direct only while a caller has a credential for them. An
// agent names `bifrost:<provider>/<model>` (for example
// `bifrost:bedrock/global.anthropic.claude-opus-5-6`), or the old
// `bedrock:<model>` / `anthropic:<model>`.
//
// The production path is Bifrost, because it is the only one that carries the
// gateway's governance (per-key budgets and rate limits, attribution by key
// name) and the retry that survives a gateway rollover. It needs no key in this
// process: the proxy verifies the caller's own identity token and forwards with
// a server-side key, so the agent's Lambda identity is the whole credential.
//
// Bedrock direct stays for as long as a caller can invoke it (the eval CI job
// names Bedrock through AGENT_MODEL in some setups), and Anthropic direct only
// when its key is in the environment, which is what the eval CI job has.

const bedrockRegion = process.env.AWS_REGION ?? 'us-west-2'

const baseProviders: Record<string, unknown> = {
  bifrost: createBifrost(),
  bedrock: createAmazonBedrock({
    region: bedrockRegion,
    credentialProvider: fromNodeProviderChain(),
    ...(process.env.AWS_BEARER_TOKEN_BEDROCK
      ? { apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK }
      : {}),
  }),
  // Anthropic direct exists only when a key is present. The deployed Lambda has
  // its IAM role and no key, so it uses Bifrost; the eval CI job has a key and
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
// the agent's real tools for the last step. `cacheControl` puts one breakpoint
// on the last block for Anthropic, and the provider moves it forward as the
// conversation grows.
export const PROVIDER_OPTIONS = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
  bedrock: { structuredOutputMode: 'outputFormat' },
} as const

// The step's messages with a Bedrock cache point on the last one.
//
// `@ai-sdk/amazon-bedrock` has no request-level cache option and does not
// translate Anthropic's `cacheControl`: it writes a `cachePoint` block only
// where a message's own `providerOptions.bedrock.cachePoint` asks for one. So
// without this every step of a `bedrock:` run pays the full input rate for the
// whole conversation. Called per step from `prepareStep`, whose messages
// override is that step's alone, so the point moves forward with the
// conversation and a request never carries more than this one. The input is not
// mutated: it is the SDK's own history.
export const withBedrockCachePoint = (messages: ModelMessage[]): ModelMessage[] => {
  const last = messages.at(-1)
  if (last === undefined) return messages
  const marked = {
    ...last,
    providerOptions: {
      ...last.providerOptions,
      bedrock: { ...last.providerOptions?.bedrock, cachePoint: { type: 'default' } },
    },
  } as ModelMessage
  return [...messages.slice(0, -1), marked]
}

export const isBedrockModel = (modelId: string): boolean =>
  modelId.startsWith('bedrock:')

// Bifrost's OpenAI-compatible surface answers the OpenAI chat shape, not
// Bedrock's, so a `bifrost:` id carries no provider options of its own (the
// cache point below is a Bedrock wire block, not something to send through the
// proxy). Prompt caching still happens: the gateway injects it for Bedrock with
// `prompt_cache.auto_inject` (a point on the system message and the last one,
// `config.json`), so the client does not place a cache point and the cache
// reads are the gateway's. `maxOutputTokensFor` still applies: Opus through
// Bifrost thinks the same way it does through Bedrock.

// Provider defaults are too low for a long answer or a large tool call:
// `@ai-sdk/amazon-bedrock` sends no cap at all, and `@ai-sdk/anthropic` falls
// back to about 4096 for a model id it does not recognise. So a cap is always
// sent, and it depends on the model:
//
// Opus 5.5 always thinks, and thinking tokens count against `maxTokens`. At 32k
// its final structured answer ran out on `length` partway through the JSON on
// Bedrock — five production runs in delegate between Dec 8 and Dec 10, all the
// orchestrator's last step, none on Anthropic's 128k — so Opus gets the model's
// whole 128k. Everything else gets 32k, which is enough and does not reserve the
// tokens-per-minute quota.
export const MAX_OUTPUT_TOKENS = 32_000
export const OPUS_MAX_OUTPUT_TOKENS = 128_000

export const maxOutputTokensFor = (modelId: string): number =>
  modelId.includes('claude-opus') ? OPUS_MAX_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS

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
