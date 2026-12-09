import { createProviderRegistry } from 'ai'
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock'
import { createFireworks } from '@ai-sdk/fireworks'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'

// One registry, two providers, and no per-model switch in our code.
//
// The AI SDK's provider registry addresses a model as `<provider>:<model>`, so an
// agent names `bedrock:anthropic.claude-opus-5-5` and nothing here needs to know
// which agents exist or which model they picked. Adding a provider is one line.
//
// Bedrock credentials come from the standard AWS chain. The SDK's Bedrock client
// does not walk it on its own — it reads static AWS_ACCESS_KEY_ID or a bearer
// token and otherwise reports no credentials — so the provider is constructed
// with `fromNodeProviderChain`, which is what makes an SSO profile or an instance
// role work the way every other AWS tool in this repo does.

const bedrockRegion = process.env.AWS_REGION ?? 'us-west-2'

export const registry = createProviderRegistry({
  bedrock: createAmazonBedrock({
    region: bedrockRegion,
    credentialProvider: fromNodeProviderChain(),
    // A bearer token wins when present: that is how a role-minted Bedrock token
    // is passed in, and it avoids assuming the role twice.
    ...(process.env.AWS_BEARER_TOKEN_BEDROCK
      ? { apiKey: process.env.AWS_BEARER_TOKEN_BEDROCK }
      : {}),
  }),
  fireworks: createFireworks({
    // The US endpoint, fixed rather than configurable: a knob here would be a way
    // to send a call somewhere it must not go.
    baseURL: 'https://us.api.fireworks.ai/inference/v1',
  }),
})

// What an agent's `model` string is. Resolving is the registry's job; this only
// turns a missing key into an error a person can act on.
export const resolveModel = (modelId: string) => {
  try {
    return registry.languageModel(modelId as never)
  } catch (error) {
    throw new Error(
      `could not resolve model "${modelId}": ${error instanceof Error ? error.message : String(error)}. Write it as "<provider>:<model>", e.g. "bedrock:anthropic.claude-opus-5-5" or "fireworks:accounts/fireworks/models/kimi-k3".`,
    )
  }
}
