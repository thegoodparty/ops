import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createFireworks } from "@ai-sdk/fireworks";
import type { LanguageModel, ModelMessage } from "ai";

// Which provider a model key names.
//
// A key is `<provider>:<model>`, the convention CAP uses. A key with no prefix
// still means Anthropic direct: that fallback is temporary and goes when the
// last bare key does, so nothing that exists today changes until an agent config
// names `bedrock:` or `fireworks:`.
//
// Residency is fixed here, per client, and is not configurable: Bedrock is pinned
// to `us-west-2` and Fireworks to its US-only endpoint. A knob would be a way to
// send a call somewhere the decision said it must not go.

const BEDROCK_REGION = "us-west-2";
const FIREWORKS_US_BASE_URL = "https://us.api.fireworks.ai/inference/v1";

/**
 * `providerOptions` every call carries.
 *
 * Bedrock's structured output mode is pinned to `jsonTool`, which for these
 * models is the AI SDK's own JSON-instruction path, not a tool. Opus 5.5 and
 * Sonnet 5.5 reject a forced tool call, and when the provider knows the model
 * id (`bedrockModel` makes sure it does) it turns `jsonTool` into a schema in
 * the system prompt, a plain text answer, and its own `JsonObjectTextExtractor`
 * to pull the object out. The review tools and `auto` tool choice are kept on
 * every step, and the last step's `toolChoice: "none"` is unchanged.
 *
 * Neither other mode works here. `outputFormat`, and `auto` which picks it for
 * this schema, is Bedrock's native `output_config.format`: the SDK strips
 * `minLength` from it, and under that constraint the model wrote `""` into
 * required strings, so 19 of 147 runs in the first Stage B eval ended in
 * "response did not match schema" and the repair turn failed the same way. The
 * instruction path sends the schema whole, `minLength` included, and a wrong
 * shape is still a `TypeValidationError` that earns the repair turn.
 *
 * A Bedrock model the provider does not know to reject forced tool use would
 * get a real forced `json` tool from `jsonTool` instead, which can end a review
 * at step one. `providers.test.ts` pins the request shape for every `bedrock:`
 * key an agent names, so a new key, or an SDK release that changes the rule,
 * fails there rather than in a review.
 *
 * Anthropic caches nothing unless a breakpoint is asked for, and the AI SDK
 * sets none by default. Without one, every step of every run pays the full
 * prompt rate for a conversation it has already sent, which is what let a
 * 40-file PR cost more than the $10 spend cap before it answered. A top-level
 * `cacheControl` puts one breakpoint on the last block, and the provider moves
 * it forward as the conversation grows, so each tool step reads the previous
 * step's prompt at the cache rate. Bedrock does not read this key: there the
 * breakpoint is a `cachePoint` on a message, which `withBedrockCachePoint` adds.
 */
export const PROVIDER_OPTIONS = {
  anthropic: { cacheControl: { type: "ephemeral" } },
  bedrock: { structuredOutputMode: "jsonTool" },
} as const;

/**
 * The step's messages with a Bedrock cache point on the last one.
 *
 * `@ai-sdk/amazon-bedrock` has no request-level cache option and does not
 * translate Anthropic's `cacheControl`: it writes a `cachePoint` block only
 * where a message's own `providerOptions.bedrock.cachePoint` asks for one. So
 * without this every step of a `bedrock:` run pays the full input rate for the
 * whole conversation, which is the spend-cap failure `PROVIDER_OPTIONS`
 * describes. Called per step from `prepareStep`, whose messages override is
 * that step's alone, so the point moves forward with the conversation and a
 * request never carries more than this one (Bedrock allows four). The point
 * covers everything before it, tools and system included. The input is not
 * mutated: it is the SDK's own history.
 */
export const withBedrockCachePoint = (messages: ModelMessage[]): ModelMessage[] => {
  const last = messages.at(-1);
  if (last === undefined) return messages;
  const marked = {
    ...last,
    providerOptions: {
      ...last.providerOptions,
      bedrock: { ...last.providerOptions?.bedrock, cachePoint: { type: "default" } },
    },
  } as ModelMessage;
  return [...messages.slice(0, -1), marked];
};

/**
 * The output cap a `bedrock:` call sends.
 *
 * `@ai-sdk/amazon-bedrock` sends no `maxTokens` unless one is given, and
 * Bedrock's default is far below what a review step needs: in the first Stage
 * B eval, 47 of the runs that ended with no review stopped on a step that
 * finished on `length` partway through a tool call. `@ai-sdk/anthropic` sends
 * the model's whole 128k on its own, but Bedrock reserves `maxTokens` against
 * the tokens-per-minute quota when a call starts, and a review fans out to
 * parallel subagents, so 128k per call would throttle on reservations no step
 * uses. 32k is a starting value: an eval step that still finishes on
 * `length` is the sign to raise it.
 */
export const BEDROCK_MAX_OUTPUT_TOKENS = 32_000;

/** Whether a model key names Bedrock, the one provider that needs `withBedrockCachePoint` and `BEDROCK_MAX_OUTPUT_TOKENS`. */
export const isBedrockKey = (key: string): boolean => key.startsWith("bedrock:");

let parsedProfiles: { raw: string; map: Record<string, string> } | undefined;

/** `DELEGATE_BEDROCK_PROFILES` as a name -> application inference profile ARN map, parsed once per distinct value. */
const bedrockProfiles = (env: NodeJS.ProcessEnv): Record<string, string> => {
  const raw = env.DELEGATE_BEDROCK_PROFILES ?? "";
  if (parsedProfiles?.raw === raw) return parsedProfiles.map;
  let map: Record<string, string> = {};
  if (raw !== "") {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new Error("DELEGATE_BEDROCK_PROFILES is not valid JSON");
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error("DELEGATE_BEDROCK_PROFILES must be a JSON object of name to profile ARN");
    }
    map = value as Record<string, string>;
  }
  parsedProfiles = { raw, map };
  return map;
};

const profileArnFor = (id: string, env: NodeJS.ProcessEnv): string => {
  const arn = bedrockProfiles(env)[id];
  if (typeof arn !== "string" || arn === "") {
    throw new Error(`no Bedrock inference profile for "bedrock:${id}" in DELEGATE_BEDROCK_PROFILES`);
  }
  return arn;
};

/**
 * A Bedrock model the SDK knows by name, sent to an application inference profile.
 *
 * The profile ARN is what attributes the spend and what our IAM allows, but it
 * does not name the model, and the provider reads every capability from the id
 * it is given: whether the model rejects a forced tool call, and so whether
 * `jsonTool` becomes its JSON-instruction path (`PROVIDER_OPTIONS`). So the
 * provider gets the key's name (`claude-opus-5-5`), and `toProfileUrl` puts the
 * ARN back in the one place it is needed, the request URL. The body does not
 * carry the model id, so the request Bedrock receives is the one it received
 * before, apart from where the schema sits.
 *
 * `modelFamily` stays: the provider's Anthropic shaping (tools, caching,
 * structured output) keys on it, not on the name. The bearer token is read
 * from the `env` given, so a caller holding its own token (the eval judge) need
 * not put it in `process.env`; when it is absent the provider reads
 * `process.env` itself, which is how the child gets it.
 */
const bedrockModel = (id: string, arn: string, env: NodeJS.ProcessEnv): LanguageModel =>
  createAmazonBedrock({
    region: BEDROCK_REGION,
    apiKey: env.AWS_BEARER_TOKEN_BEDROCK,
    fetch: toProfileUrl(id, arn),
  })(id, { modelFamily: "anthropic" });

/**
 * A fetch that sends a request built for `modelId` to the profile `arn` instead.
 *
 * Only the path segment the provider wrote changes. A URL without that segment
 * throws rather than going out unchanged, because unchanged would call the base
 * model outside its profile. So does a SigV4-signed request: the provider signs
 * before it calls this, so a rewritten URL would no longer match the signature.
 * Every caller authenticates with the bearer token today (`run.ts`,
 * `block-judge.ts`), and this keeps a change to that from failing obscurely.
 */
export const toProfileUrl =
  (modelId: string, arn: string): typeof fetch =>
  async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const from = `/model/${encodeURIComponent(modelId)}/`;
    if (!url.includes(from)) {
      throw new Error(`Bedrock request URL does not name model "${modelId}", so it cannot be sent to its profile`);
    }
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if ((headers.get("authorization") ?? "").startsWith("AWS4-")) {
      throw new Error("a SigV4-signed Bedrock request cannot be sent to a profile URL; use the bearer token");
    }
    const target = url.replace(from, `/model/${encodeURIComponent(arn)}/`);
    return fetch(input instanceof Request ? new Request(target, input) : target, init);
  };

const providers: Record<string, (id: string, env: NodeJS.ProcessEnv) => LanguageModel> = {
  anthropic: (id) => createAnthropic()(id),
  bedrock: (id, env) => bedrockModel(id, profileArnFor(id, env), env),
  fireworks: (id) =>
    createFireworks({ baseURL: FIREWORKS_US_BASE_URL })(`accounts/fireworks/routers/${id}`),
};

/**
 * The model a key names. Throws, naming the key, for an unknown provider or a
 * Bedrock name with no profile, so a bad config fails at child start rather than
 * on the first call.
 */
export const resolveModel = (key: string, env: NodeJS.ProcessEnv = process.env): LanguageModel => {
  const colon = key.indexOf(":");
  const provider = colon === -1 ? "anthropic" : key.slice(0, colon);
  const id = colon === -1 ? key : key.slice(colon + 1);
  const make = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  if (make === undefined) throw new Error(`unknown model provider "${provider}" in model key "${key}"`);
  if (id === "") throw new Error(`model key "${key}" has no model name`);
  return make(id, env);
};
