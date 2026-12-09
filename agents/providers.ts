import { createAnthropic } from '@ai-sdk/anthropic'
import type { ResolveModel } from './types'

// Which provider answers is a string in the agent file, and this is the one
// place it becomes a client. Prefixes follow the AI SDK's own provider ids, so
// an agent says `anthropic/claude-opus-5-5` and nothing else changes.
//
// Only `anthropic` is wired today: it is what the two agents we have use, and a
// provider that nothing calls is a dependency and a key we would be maintaining
// for nobody. Adding one is a case in this switch.

export type ProviderEnv = Record<string, string | undefined>

const parse = (modelId: string): { provider: string; model: string } => {
  const slash = modelId.indexOf('/')
  if (slash === -1) {
    throw new Error(
      `model "${modelId}" has no provider prefix. Write it as "<provider>/<model>", e.g. "anthropic/claude-opus-5-5".`,
    )
  }
  return {
    provider: modelId.slice(0, slash),
    model: modelId.slice(slash + 1),
  }
}

export const resolveModel =
  (env: ProviderEnv = process.env): ResolveModel =>
  (modelId) => {
    const { provider, model } = parse(modelId)
    switch (provider) {
      case 'anthropic': {
        const apiKey = env.ANTHROPIC_API_KEY
        if (!apiKey) {
          throw new Error(
            'ANTHROPIC_API_KEY is not set. An anthropic/* agent needs it unless the caller passes its own resolver.',
          )
        }
        return createAnthropic({ apiKey })(model)
      }
      default:
        throw new Error(
          `unknown model provider "${provider}". Wire it in agents/providers.ts before an agent uses it.`,
        )
    }
  }
