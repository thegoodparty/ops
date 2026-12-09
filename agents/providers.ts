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

const registry = createProviderRegistry({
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
})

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
