import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createFireworks } from "@ai-sdk/fireworks";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import type { LanguageModel, LanguageModelMiddleware, ModelMessage } from "ai";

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
 * by provider name, so the other providers ignore this block. The `bedrock:`
 * model never sends the format at all now (`promptOnlyJson` removes it), so the
 * pin only matters if that middleware is taken off.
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
 * The output cap a `bedrock:` call sends, unless `bedrockMaxOutputTokens` names
 * a larger one for its model.
 *
 * `@ai-sdk/amazon-bedrock` sends no `maxTokens` unless one is given, and
 * Bedrock's default is far below what a review step needs: in the first Stage
 * B eval, 47 of the runs that ended with no review stopped on a step that
 * finished on `length` partway through a tool call. `@ai-sdk/anthropic` sends
 * the model's whole 128k on its own, but Bedrock reserves `maxTokens` against
 * the tokens-per-minute quota when a call starts, and a review fans out to
 * parallel subagents, so 128k per subagent call would throttle on reservations
 * no step uses.
 */
export const BEDROCK_MAX_OUTPUT_TOKENS = 32_000;

/**
 * The cap Opus gets: the model's whole 128k, as on Anthropic.
 *
 * Opus 5.5 always thinks (thinking cannot be disabled), and thinking tokens
 * count against `maxTokens`. At 32k the orchestrator's final structured answer
 * ran out on `length` partway through the JSON in production, failing the run
 * with "could not parse the response": five runs between Dec 8 and Dec 10, all
 * the orchestrator's last step, and none in the two weeks before on Anthropic's
 * 128k. Opus is one call at a time per review (the orchestrator), and its
 * quota is 30M tokens per minute, so the reservation does not throttle.
 */
export const BEDROCK_OPUS_MAX_OUTPUT_TOKENS = 128_000;

/** The output cap for a `bedrock:` key. */
export const bedrockMaxOutputTokens = (key: string): number =>
  key.includes("claude-opus") ? BEDROCK_OPUS_MAX_OUTPUT_TOKENS : BEDROCK_MAX_OUTPUT_TOKENS;

/** Whether a model key names Bedrock, the one provider that needs `withBedrockCachePoint` and `bedrockMaxOutputTokens`. */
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

type Prompt = LanguageModelV3CallOptions["prompt"];
type ToolResultOutput = Extract<
  Extract<Prompt[number], { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"];

const toolOutputText = (output: ToolResultOutput): string => {
  switch (output.type) {
    case "text":
    case "error-text":
      return output.value;
    case "content":
      return output.value.map((part) => (part.type === "text" ? part.text : `[${part.type}]`)).join("\n");
    default:
      return JSON.stringify("value" in output ? output.value : output);
  }
};

/**
 * The prompt with every tool call and tool result written out as text.
 *
 * Bedrock refuses tool content in a request with no tools, and
 * `@ai-sdk/amazon-bedrock` answers that by deleting the content, with only a
 * warning. Two of our calls have no tools: the forced last step and the repair
 * turn. Both lost every subagent result that way, and in production the repair
 * turn answered with an empty review. Text survives, so the model still sees
 * what it asked and what came back. A tool message becomes a user message,
 * which is where Bedrock puts tool results anyway.
 */
export const toolContentAsText = (prompt: Prompt): Prompt =>
  prompt.map((message) => {
    if (message.role === "assistant") {
      return {
        ...message,
        content: message.content.map((part) =>
          part.type === "tool-call"
            ? { type: "text" as const, text: `[Called ${part.toolName} with ${JSON.stringify(part.input)}]` }
            : part.type === "tool-result"
              ? { type: "text" as const, text: `[${part.toolName} returned]\n${toolOutputText(part.output)}` }
              : part,
        ),
      };
    }
    if (message.role === "tool") {
      return {
        ...message,
        role: "user" as const,
        content: message.content.flatMap((part) =>
          part.type === "tool-result"
            ? [{ type: "text" as const, text: `[${part.toolName} returned]\n${toolOutputText(part.output)}` }]
            : [],
        ),
      };
    }
    return message;
  });

/**
 * Applies `toolContentAsText` exactly when the Bedrock provider would strip:
 * no tools, or tools with `toolChoice: "none"` (the provider drops them then).
 */
const keepToolContentWithoutTools: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) =>
    (params.tools?.length ?? 0) === 0 || params.toolChoice?.type === "none"
      ? { ...params, prompt: toolContentAsText(params.prompt) }
      : params,
};

/**
 * The instruction that replaces Bedrock's native structured output.
 *
 * With native `output_config.format`, 29 of 341 orchestrator answers on Bedrock
 * (Dec 8 to 10) had empty or placeholder prose (`"body":""`, `"path":"x"`),
 * against none of 383 on Anthropic, and every one came back with its keys in
 * alphabetical order, a sign of the constraint rather than the model. With the
 * schema in the prompt instead, the #686 eval had none in 153 runs, against 9 of
 * 147 with the native path. The SDK's own instruction path (#652, reverted by
 * #664) failed differently: one answer did not parse past its start, so a failed
 * parse here logs the whole answer (`rawText`) and gets a repair turn.
 */
export const BEDROCK_JSON_INSTRUCTION =
  "When you give your final answer, reply with only one JSON object that matches this JSON schema, with no markdown fences and no other text. Include every field the schema requires and no field it does not list, and leave an optional field out rather than setting it to null:";

/**
 * The JSON object in a final answer: from the first `{` to the last `}`, so
 * fences or a sentence on either side do not fail the parse. A text with no
 * object is returned as it was, and fails the parse with the model's words in
 * the log.
 */
export const extractJsonObject = (text: string): string => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  return start !== -1 && end > start ? text.slice(start, end + 1) : text;
};

/**
 * Structured output on Bedrock as an instruction. The schema goes at the end of
 * the system prompt, the request carries no response format, and a final text
 * answer is cut down to its object before the SDK parses and validates it
 * against the same schema. A step that calls tools is passed through untouched.
 */
/**
 * Drops closing brackets that close nothing open, and a `}` that closes the
 * whole object while the answer goes on with `,`. Both eval runs on #690 that
 * failed to parse did this: after the findings list the model wrote `}]}],"summary"`
 * or `}]],"summary"`, one or two closers too many. Anything else is left as it
 * was, so a real malformation still fails the parse and reaches the repair turn.
 */
export const dropStrayClosers = (text: string): string => {
  const stack: string[] = [];
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      if (stack[stack.length - 1] !== ch) continue;
      if (stack.length === 1 && /^[\s\]}]*,/.test(text.slice(i + 1))) continue;
      stack.pop();
    }
    out += ch;
  }
  return out;
};

/**
 * Fixes the two quote slips the full #690 eval found, one at a time where the
 * parser stopped: a stray `"` right after a closer (`}]","summary"`), which is
 * deleted, and a quote inside a string the model did not escape (`the PR's "wait
 * until #3747 is deployed" condition`), which is escaped. Gives up after 20
 * fixes or at any other error, and returns the text as it was unless the result
 * parses.
 */
export const fixQuoteSlips = (text: string): string => {
  let out = text;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      JSON.parse(out);
      return out;
    } catch (err) {
      const match = /position (\d+)/.exec(err instanceof Error ? err.message : "");
      if (match === null) return text;
      const pos = Number(match[1]);
      const before = out.slice(0, pos).trimEnd();
      if (out[pos] === '"' && /[\]}]$/.test(before)) {
        out = out.slice(0, pos) + out.slice(pos + 1);
      } else if (out[pos] !== '"' && before.endsWith('"') && !before.endsWith('\\"')) {
        const quote = before.length - 1;
        out = `${out.slice(0, quote)}\\${out.slice(quote)}`;
      } else {
        return text;
      }
    }
  }
  return text;
};

type JsonSchema = {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
};

/**
 * A closing line naming the fields each shape of the answer must have, in the
 * order to write them: list fields last. In the full #690 evals, 5 of 306
 * Bedrock reviews stopped after a long `findings` list and never wrote
 * `summary`, which the schema requires; the first fix, a reminder of the fields
 * alone, still left 4 and 1. Writing the short fields first means a long
 * list no longer sits between the model and the field it forgets. The parser
 * does not care about order. Empty when the schema names no required fields.
 */
export const requiredFieldsReminder = (schema: unknown): string => {
  if (typeof schema !== "object" || schema === null) return "";
  const root = schema as JsonSchema;
  const isList = (branch: JsonSchema, key: string): boolean => {
    const type = branch.properties?.[key]?.type;
    return type === "array" || (Array.isArray(type) && type.includes("array"));
  };
  const shapes = [root, ...(root.anyOf ?? []), ...(root.oneOf ?? [])]
    .filter((branch) => (branch.required ?? []).length > 0)
    .map((branch) => {
      const required = branch.required ?? [];
      return [...required.filter((key) => !isList(branch, key)), ...required.filter((key) => isList(branch, key))];
    });
  if (shapes.length === 0) return "";
  const listed = shapes.map((required) => `{${required.join(", ")}}`).join(" or ");
  return `\nWrite the fields in this order, with any list last, and check that the object has every one before you close it: ${listed}.`;
};

/**
 * Moves a `<summary>` block the model wrote after the object into the object, when
 * the object has no `summary` and the schema has one. One #690 review closed the
 * object after its findings and wrote the summary below it as a tag. Returns the
 * object unchanged otherwise.
 */
export const liftTaggedSummary = (original: string, json: string, schema: unknown): string => {
  if (typeof schema !== "object" || schema === null) return json;
  if (topLevelDefinitions(schema as JsonSchema, "summary").length === 0) return json;
  const tag = /<summary>([\s\S]*?)<\/summary>/.exec(original.slice(original.lastIndexOf("}") + 1));
  if (tag === null || tag[1]!.trim() === "") return json;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return json;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value) || "summary" in value) return json;
  return JSON.stringify({ ...value, summary: tag[1]!.trim() });
};

const allowsNull = (schema: JsonSchema | undefined): boolean =>
  schema !== undefined &&
  (schema.type === "null" ||
    (Array.isArray(schema.type) && schema.type.includes("null")) ||
    [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].some(allowsNull));

/** Every definition the schema gives a top-level key, across its `anyOf`/`oneOf` branches. */
const topLevelDefinitions = (schema: JsonSchema, key: string): JsonSchema[] =>
  [schema, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].flatMap((branch) =>
    branch.properties?.[key] !== undefined ? [branch.properties[key]] : [],
  );

/**
 * The answer, made to parse and fit where a known slip stopped it: stray closers
 * (`dropStrayClosers`), quote slips (`fixQuoteSlips`) and a top-level field set to `null` where the schema does
 * not allow null, which is how the model said "no plan" in #690 (`planConsistency:
 * null` on a review with no plan). Returns the text unchanged when neither applies
 * or the result still does not parse.
 */
export const repairJsonAnswer = (text: string, schema: unknown): string => {
  let value: unknown;
  let changed = false;
  try {
    value = JSON.parse(text);
  } catch {
    try {
      value = JSON.parse(fixQuoteSlips(dropStrayClosers(text)));
      changed = true;
    } catch {
      return text;
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value) && typeof schema === "object" && schema !== null) {
    for (const [key, field] of Object.entries(value)) {
      if (field !== null) continue;
      if (topLevelDefinitions(schema as JsonSchema, key).some(allowsNull)) continue;
      delete (value as Record<string, unknown>)[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(value) : text;
};

const promptOnlyJson: LanguageModelMiddleware = {
  specificationVersion: "v3",
  transformParams: async ({ params }) => {
    const format = params.responseFormat;
    if (format?.type !== "json" || format.schema === undefined) return params;
    const instruction = `${BEDROCK_JSON_INSTRUCTION}\n${JSON.stringify(format.schema)}${requiredFieldsReminder(format.schema)}`;
    const index = params.prompt.findIndex((message) => message.role === "system");
    const prompt =
      index === -1
        ? [{ role: "system" as const, content: instruction }, ...params.prompt]
        : params.prompt.map((message, i) =>
            i === index && message.role === "system"
              ? { ...message, content: `${message.content}\n\n${instruction}` }
              : message,
          );
    return {
      ...params,
      prompt,
      responseFormat: undefined,
      providerOptions: { ...params.providerOptions, delegate: { promptOnlyJson: true, schema: format.schema as never } },
    };
  },
  wrapGenerate: async ({ doGenerate, params }) => {
    const result = await doGenerate();
    if (params.providerOptions?.delegate?.promptOnlyJson !== true) return result;
    if (result.content.some((part) => part.type === "tool-call")) return result;
    const schema = params.providerOptions?.delegate?.schema;
    const content = result.content.map((part) =>
      part.type === "text"
        ? { ...part, text: liftTaggedSummary(part.text, repairJsonAnswer(extractJsonObject(part.text), schema), schema) }
        : part,
    );
    const original = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    const extracted = content.map((part) => (part.type === "text" ? part.text : "")).join("");
    // What the model actually wrote, kept when extraction changed it, so a failed
    // parse can be read as the model wrote it rather than as the slice that failed.
    return original === extracted
      ? { ...result, content }
      : {
          ...result,
          content,
          providerMetadata: { ...result.providerMetadata, delegate: { unextractedText: original } },
        };
  },
};

/**
 * Bedrock's `fetch`, asking for and passing on why Claude refused a step.
 *
 * Through Converse a Claude refusal arrives as `stopReason: "content_filtered"`
 * and nothing else, unless the request names `/stop_details` among its
 * `additionalModelResponseFieldPaths`; then the refusal's category and
 * explanation come back with it. `@ai-sdk/amazon-bedrock` asks only for
 * `/delta/stop_sequence` and keeps none of the other fields, so this adds the
 * path on the way out and, on a refused answer, copies the details into the
 * response's `trace`, the one free-form field the SDK passes through to
 * `providerMetadata`. Any other request and response go through unchanged,
 * and so does a SigV4-signed request: its signature covers the body, so only a
 * bearer-token request (the API key the worker holds) is changed.
 */
export const bedrockFetchWithStopDetails =
  (inner: typeof fetch = (input, init) => globalThis.fetch(input, init)): typeof fetch =>
  async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const bearer = new Headers(init?.headers).get("authorization")?.startsWith("Bearer ") === true;
    if (!bearer || !/\/converse$/.test(url) || typeof init?.body !== "string") return inner(input, init);
    const body = JSON.parse(init.body) as { additionalModelResponseFieldPaths?: string[] };
    const paths = body.additionalModelResponseFieldPaths ?? [];
    const asked = { ...body, additionalModelResponseFieldPaths: [...new Set([...paths, "/stop_details"])] };
    const response = await inner(input, { ...init, body: JSON.stringify(asked) });
    if (!response.ok) return response;
    const answer = (await response.json()) as {
      stopReason?: string;
      trace?: Record<string, unknown>;
      additionalModelResponseFields?: { stop_details?: unknown };
    };
    const details = answer.additionalModelResponseFields?.stop_details;
    const passed =
      answer.stopReason === "content_filtered" && details !== undefined
        ? { ...answer, trace: { ...answer.trace, stopDetails: details } }
        : answer;
    return new Response(JSON.stringify(passed), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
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
    wrapLanguageModel({
      model: createAmazonBedrock({
        region: BEDROCK_REGION,
        apiKey: env.AWS_BEARER_TOKEN_BEDROCK,
        fetch: bedrockFetchWithStopDetails(),
      })(
        profileArnFor(id, env),
        { modelFamily: "anthropic" },
      ),
      middleware: [promptOnlyJson, keepToolContentWithoutTools],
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
