import { NoObjectGeneratedError, NoOutputGeneratedError, Output, generateText, stepCountIs } from "ai";
import type { LanguageModel, ModelMessage } from "ai";
import { buildTools } from "../../tools";
import {
  bedrockMaxOutputTokens,
  PROVIDER_OPTIONS,
  isBedrockKey,
  resolveModel,
  withBedrockCachePoint,
} from "./providers";
import { schemaValidator } from "./schema-validator";
import { RAW_TEXT_LIMIT } from "../protocol";
import type {
  ChildFailure,
  ChildRequest,
  ChildResult,
  ChildSpec,
  ChildStepEvent,
  ChildToolCall,
  ParentResponse,
} from "../protocol";
import type { TokenUsage } from "../types";

// The child: the agent's model call and its tools, in a process of its own.
//
// The boundary is `spawn`, not the library. The worker holds the whole
// `DELEGATES` bundle and `/proc/self/environ` is a regular file to any read tool,
// so the agent runs where only `agentEnv()`'s allowlist crossed. What lives here
// is the call and the tools; what does not is any budget policy — the step
// counter, the spend counter and the abort are the parent's (`agent.ts`), which
// prices each step as it arrives and kills this process when either cap fires.
//
// Two things this file is allowed to decide, because they are properties of the
// SDK's own machinery rather than of the budget: which failure is worth a repair
// turn (`isRepairable`), and the shape of the last step when the answer has to be
// an object (`prepareStep`).

/**
 * Whether a failure is one a re-prompt with the validation error could fix.
 *
 * The plan records the split and why it is the SDK's own: a `TypeValidationError`
 * under `NoObjectGeneratedError` is "the model answered the wrong shape" and is
 * worth one more call. A `JSONParseError` on a step that finished on `stop` is the
 * same mistake one level down, a model that answered in prose instead of JSON,
 * and is worth the same call. Anything else (a response cut off at the token
 * limit, a network error, an abort) is asking again for the same thing. `run.ts`
 * decides whether to spend the turn; this decides only whether the turn could
 * help.
 */
export const isRepairable = (err: unknown): boolean => {
  const { cause, finishReason } = err as { cause?: { name?: string }; finishReason?: string };
  if (cause?.name === "AI_TypeValidationError") return true;
  return NoObjectGeneratedError.isInstance(err) && cause?.name === "AI_JSONParseError" && finishReason === "stop";
};

/**
 * A tool's output, as the text the parent records beside the call.
 *
 * A tool's `execute` returns a string here (every tool we write does), but the
 * SDK's type is `unknown` and a future tool could return an object. Stringifying
 * is what keeps one such tool from dropping the subagent's whole answer, which is
 * the thing this field exists to carry.
 */
const asText = (output: unknown): string =>
  typeof output === "string" ? output : JSON.stringify(output) ?? String(output);

/**
 * The AI SDK's usage in the contract's shape.
 *
 * The AI SDK's `inputTokens` is the prompt total, cache reads and writes
 * included; the contract's is the uncached remainder, which is what the Claude
 * side recorded (`usage.input_tokens` excludes the cached part). Comparing a total
 * against a remainder is the mistake `TokenUsage` names, so the subtraction
 * happens here, once, rather than at every reader.
 */
export const toTokenUsage = (usage: {
  inputTokens?: number;
  outputTokens?: number;
  inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
}): TokenUsage => {
  const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  const inputTokens = usage.inputTokens ?? 0;
  return {
    inputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
    outputTokens: usage.outputTokens ?? 0,
    cacheReadTokens,
    cacheWriteTokens,
  };
};

export type ChildDeps = {
  /** Cancel the run: the parent's abort, its spend cap and its deadline, one signal. */
  signal?: AbortSignal;
  /** Injected by a test; production asks the parent over the pipe. */
  askSubagent?: (request: ChildRequest) => Promise<ParentResponse>;
  /** Injected by a test; production is `createAnthropic()`. */
  provider?: (modelId: string) => LanguageModel;
  /** Called as each model step finishes, so the parent can price it mid-run. */
  onStep?: (event: ChildStepEvent) => void;
};

/**
 * Run one call: `generateText` over the AI SDK, with our tools, bounded by our
 * step count, ended by the parent's signal.
 *
 * `messages` is the whole conversation, so a repair turn is the same array with
 * the validation error appended — there is no session to resume and no cwd to keep
 * fixed, which is the awkward class of problem this step removes rather than
 * ports.
 */
/**
 * What a refused request was made of, without what it said: for each message,
 * its role and each block's kind and size in characters. A refusal's category
 * says why the provider stopped; this says what it was looking at, which is
 * what a prompt or a history change has to act on. Content is left out so the
 * log carries no code or reasoning from the reviewed repo.
 */
export const requestShape = (body: unknown): string => {
  const parsed = typeof body === "string" ? (JSON.parse(body) as unknown) : body;
  const messages = (parsed as { messages?: { role?: string; content?: unknown }[] } | undefined)?.messages ?? [];
  const system = JSON.stringify((parsed as { system?: unknown } | undefined)?.system ?? "").length;
  const blocks = messages.map((message) => {
    const content = Array.isArray(message.content) ? message.content : [message.content];
    const parts = content.map((block) =>
      block !== null && typeof block === "object"
        ? `${Object.keys(block).join("+")}:${JSON.stringify(block).length}`
        : `text:${String(block).length}`,
    );
    return `${message.role ?? "?"}[${parts.join(",")}]`;
  });
  return `system:${system} ${blocks.join(" ")}`.slice(0, 2000);
};

export const runChild = async (spec: ChildSpec, deps: ChildDeps = {}): Promise<ChildResult> => {
  const log: ChildToolCall[] = [];
  let nextRequestId = 1;

  // The subagent channel. A subagent has its own model and its own spend, so the
  // call goes to the parent's `runAgent` rather than being a second
  // `generateText` here: that keeps a subagent's tokens attributable to the model
  // that spent them and its budget separate from the orchestrator's.
  const askSubagent = async (request: ChildRequest): Promise<ParentResponse> => {
    if (deps.askSubagent === undefined) {
      return { type: "response", id: request.id, ok: false, error: "subagents are unavailable in this runtime" };
    }
    return deps.askSubagent(request);
  };

  const tools = buildTools(spec, log, (name, prompt) =>
    askSubagent({ type: "request", id: nextRequestId++, name, prompt }),
  );
  const messages = spec.messages as ModelMessage[];
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let steps = 0;
  // The finish reason of the most recent step, which is what tells a refusal
  // from any other empty answer: `NoOutputGeneratedError` is the SDK's name for
  // "the last step produced no output", and only the step knows why.
  let lastFinishReason: string | undefined;
  let lastUnextractedText: string | undefined;
  // What the model has said so far, kept step by step so a failure can return it.
  // The SDK's error carries none of it, and a repair turn that continues only the
  // input never sees the tool results it gathered or the answer it is fixing.
  let responseMessages: ModelMessage[] = [];

  try {
    const result = await generateText({
      model: (deps.provider ?? ((modelId: string) => resolveModel(modelId)))(spec.model),
      providerOptions: PROVIDER_OPTIONS,
      // Bedrock gets no output cap unless one is sent, and its default cuts a
      // review step off mid tool call (`bedrockMaxOutputTokens`).
      ...(isBedrockKey(spec.model) ? { maxOutputTokens: bedrockMaxOutputTokens(spec.model) } : {}),
      system: spec.systemPrompt,
      messages,
      // The contract's `ToolSet` is a loose description of a tool, not the SDK's
      // type: `buildTools` returns real `tool()` values, so the cast at this one
      // boundary is the whole translation and nothing upstream has to know the
      // SDK exists. The reverse direction (`ToolSet` -> the SDK) is the one that
      // does not hold, and nothing here needs it.
      tools: tools as unknown as Parameters<typeof generateText>[0]["tools"],
      stopWhen: stepCountIs(spec.maxSteps),
      // The one mechanic the plan says does not dissolve: a review both calls
      // tools and ends in an object, and `generateText` resolves `output` only
      // when the last step finishes on `stop` rather than on a tool call. So the
      // final step gets no tools, which leaves the object the only thing the
      // model can return. `stopWhen` bounds the loop; this makes the last step
      // answer. A `bedrock:` model also gets its cache point here, on whatever
      // the step's last message is (`withBedrockCachePoint`).
      prepareStep: ({ stepNumber, messages: stepMessages }) => ({
        ...(isBedrockKey(spec.model) ? { messages: withBedrockCachePoint(stepMessages) } : {}),
        ...(spec.output !== undefined && stepNumber >= spec.maxSteps - 1
          ? { activeTools: [], toolChoice: "none" as const }
          : {}),
      }),
      ...(spec.output !== undefined
        ? { output: Output.object({ schema: schemaValidator(spec.output.schema) }) }
        : {}),
      ...(deps.signal !== undefined ? { abortSignal: deps.signal } : {}),
      onStepFinish: (step) => {
        const stepUsage = toTokenUsage(step.usage);
        usage.inputTokens += stepUsage.inputTokens;
        usage.outputTokens += stepUsage.outputTokens;
        usage.cacheReadTokens += stepUsage.cacheReadTokens;
        usage.cacheWriteTokens += stepUsage.cacheWriteTokens;
        steps += 1;
        lastFinishReason = step.finishReason;
        // Cumulative: each step's `response.messages` is every message since the call began.
        responseMessages = step.response.messages;
        const unextracted = step.providerMetadata?.delegate?.unextractedText;
        lastUnextractedText = typeof unextracted === "string" ? unextracted : undefined;
        // **Pair each call with what its tool answered.** `step.toolCalls` carries
        // input only, so a `Task` call reached the parent with no `result` and
        // `recordSubagentCall` stored a subagent that never reported — which left
        // `traceLeads` reading an empty scout result on every eval run. The
        // results are on the same step, keyed by `toolCallId`.
        const outputs = new Map(
          step.toolResults.map((toolResult) => [toolResult.toolCallId, toolResult.output]),
        );
        deps.onStep?.({
          type: "step",
          stepNumber: step.stepNumber,
          ...stepUsage,
          finishReason: step.finishReason,
          ...(step.finishReason === "content-filter"
            ? {
                refusal: {
                  ...(step.rawFinishReason !== undefined ? { rawFinishReason: step.rawFinishReason } : {}),
                  ...(step.providerMetadata !== undefined
                    ? { providerMetadata: JSON.stringify(step.providerMetadata).slice(0, 2000) }
                    : {}),
                  ...(step.request?.body !== undefined ? { request: requestShape(step.request.body) } : {}),
                },
              }
            : {}),
          text: (step.text ?? "").slice(0, 400),
          toolCalls: step.toolCalls.map((call) => {
            const output = outputs.get(call.toolCallId);
            return {
              toolName: call.toolName,
              input: (call.input ?? {}) as Record<string, unknown>,
              ...(output !== undefined ? { result: asText(output) } : {}),
            };
          }),
        });
      },
    });

    return {
      ok: true,
      output: result.text ?? "",
      ...(spec.output !== undefined ? { structuredOutput: result.output } : {}),
      usage,
      steps: result.steps.length,
      toolCalls: log,
      messages: [...messages, ...result.response.messages],
    };
  } catch (err) {
    // **A refusal is a deliberate outcome, not a crash.** The model declining to
    // answer (`finishReason: "content-filter"`) surfaces as the SDK's
    // `NoOutputGeneratedError`, which says nothing about why. Only a last step
    // that finished on `content-filter` qualifies: the same error after a `stop`
    // or a `length` is a model that ended with nothing, and stays the generic
    // failure so a real fault is never relabelled as a refusal.
    const refused = NoOutputGeneratedError.isInstance(err) && lastFinishReason === "content-filter";
    const failure: ChildFailure = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      // Carried rather than flattened: a caller logging this is reading the SDK's
      // own vocabulary, and `repairable` is derived from its cause.
      errorName: (err as { name?: string }).name ?? "Error",
      repairable: isRepairable(err),
      ...(refused ? { refused: true } : {}),
      ...(NoObjectGeneratedError.isInstance(err) && err.text !== undefined
        ? { rawText: (lastUnextractedText ?? err.text).slice(0, RAW_TEXT_LIMIT) }
        : {}),
      ...(steps > 0 ? { usage } : {}),
      steps,
      toolCalls: log,
      messages: [...messages, ...responseMessages],
    };
    return failure;
  }
};
