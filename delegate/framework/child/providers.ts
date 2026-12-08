import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createFireworks } from "@ai-sdk/fireworks";
import { Output } from "ai";
import type { FlexibleSchema, LanguageModel, ModelMessage } from "ai";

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
 * `providerOptions` every call carries. Bedrock's structured output mode is
 * pinned so the call shape cannot change per model id: `outputFormat` is the
 * native `output_config.format` path, the one `@ai-sdk/anthropic` already takes
 * for these models, and it lets a review keep its tools on every step and still
 * end in an object. `jsonTool` would instead add a forced `json` tool next to the
 * review tools, which lets the model end the loop at step one. Options are keyed
 * by provider name, so the other providers ignore this block.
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
  bedrock: { structuredOutputMode: "outputFormat" },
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

/**
 * The structured answer for a `bedrock:` call: asked for as text, checked by us.
 *
 * Sent as Bedrock's native `output_config.format`, the schema reaches Bedrock
 * without `minLength` (the SDK strips what the constraint cannot express), and
 * under that constraint the model wrote `""` into required strings: 19 of 147
 * runs in the first Stage B eval ended in "response did not match schema", and
 * the repair turn failed the same way because it ran under the same constraint.
 * The forced `json` tool (`structuredOutputMode: "jsonTool"`) is not an option
 * either: Opus 5.5 and Sonnet 5.5 reject forced tool use, and the SDK cannot
 * see that through a profile ARN.
 *
 * So the request asks for text, `bedrockJsonInstruction` puts the schema in the
 * system prompt, and the parse is `Output.object`'s own, which keeps the repair
 * taxonomy: a wrong shape is still a `TypeValidationError` and earns the one
 * repair turn, now answered without a constraint that allows the same mistake.
 * A markdown fence or a sentence around the object is stripped before parsing,
 * since nothing enforces the bare object any more.
 */
export const bedrockTextOutput = (schema: FlexibleSchema<unknown>) => {
  const object = Output.object({ schema });
  return {
    ...object,
    responseFormat: Promise.resolve({ type: "text" as const }),
    parseCompleteOutput: (
      options: { text: string },
      context: Parameters<typeof object.parseCompleteOutput>[1],
    ) => object.parseCompleteOutput({ text: extractJsonObject(options.text) }, context),
  };
};

/** The object in a text answer: a fence or surrounding prose dropped, the text itself when there is no `{...}` to find. */
export const extractJsonObject = (text: string): string => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start === -1 || end < start ? text : text.slice(start, end + 1);
};

/** The system-prompt suffix that carries the schema a `bedrockTextOutput` call is checked against. */
export const bedrockJsonInstruction = (schema: unknown): string =>
  [
    "",
    "",
    "Your final answer is a single JSON object that matches the JSON schema below, with nothing before or after it and no markdown fence. A string with a minLength must not be empty.",
    "",
    JSON.stringify(schema),
  ].join("\n");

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

const providers: Record<string, (id: string, env: NodeJS.ProcessEnv) => LanguageModel> = {
  anthropic: (id) => createAnthropic()(id),
  // The ARN does not name the model, so the SDK cannot tell it is Claude from the
  // id; `modelFamily` says so, and without it the Anthropic request shaping
  // (tools, structured output, caching) is skipped. The bearer token is read
  // from the `env` given, so a caller holding its own token (the eval judge)
  // need not put it in `process.env`; when it is absent the provider reads
  // `process.env` itself, which is how the child gets it.
  bedrock: (id, env) =>
    createAmazonBedrock({ region: BEDROCK_REGION, apiKey: env.AWS_BEARER_TOKEN_BEDROCK })(profileArnFor(id, env), {
      modelFamily: "anthropic",
    }),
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
