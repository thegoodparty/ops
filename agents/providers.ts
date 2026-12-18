import { createProviderRegistry } from 'ai'
import { createAnthropic } from '@ai-sdk/anthropic'
import type { LanguageModel } from 'ai'

// One provider behind one registry: Anthropic direct. An agent names
// `anthropic:<model>` and the registry resolves it.
//
// The key is `ANTHROPIC_API_KEY`, from the agent's own secret. Bedrock comes back
// later as a second entry (its credential would be the function's IAM role, with
// an explicit allowlist of models); for now one provider is the whole list.

const baseProviders = {
  anthropic: createAnthropic(),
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

// What a run sends alongside the model. `cacheControl` is not a default in the
// SDK and without it every step of a run pays the full prompt rate for a
// conversation already sent; the breakpoint goes on the last block and the
// provider moves it forward as the conversation grows.
export const PROVIDER_OPTIONS = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
} as const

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
