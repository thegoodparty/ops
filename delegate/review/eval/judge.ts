import { generateText, jsonSchema, tool as aiTool } from "ai";
import type { FinishReason, LanguageModel } from "ai";

export const DEFAULT_JUDGE_MODEL = "claude-sonnet-5-5";

export interface JudgeRequest {
  system: string;
  prompt: string;
}

export interface JudgeResponse {
  toolInput: Record<string, unknown> | null;
  stopReason: string;
}

export type JudgeModel = (request: JudgeRequest) => Promise<JudgeResponse>;

export interface JudgeTool {
  name: string;
  description: string;
  input_schema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
}

// The verdict comes back as a tool call. The model cannot be forced to make
// it (that is a 400 on this model), so the tool is strict and the caller asks
// for exactly one call; a reply with no call is a judge failure, not a verdict.
export const createAnthropicJudgeModel = (
  args: { apiKey?: string; model?: string; tool?: JudgeTool } = {},
): JudgeModel => {
  const model = args.model ?? DEFAULT_JUDGE_MODEL;
  const tool = args.tool;
  return async (request) => {
    const apiKey = args.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("the judge needs an Anthropic API key: pass apiKey or set ANTHROPIC_API_KEY");
    if (!tool) throw new Error("the judge needs a tool to answer through: pass tool");
    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model,
        max_tokens: 16000,
        system: request.system,
        tools: [{ ...tool, strict: true }],
        tool_choice: { type: "auto" },
        messages: [{ role: "user", content: request.prompt }],
      }),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`judge model call failed: HTTP ${response.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
      stop_reason?: string;
    };
    const block = parsed.content?.find(
      (part) => part.type === "tool_use" && part.name === tool.name,
    );
    return { toolInput: block?.input ?? null, stopReason: parsed.stop_reason ?? "" };
  };
};

// The AI SDK's unified finish reason, in the Anthropic vocabulary the callers
// already read. Bedrock's Converse stop reasons are Anthropic's, so the raw one
// is used when the provider gives it and this is only the fallback.
// `ai` 7 added a reason for a run a caller cut short, so a record keyed exactly on
// FinishReason fails on one version or the other. The lookup is by string and the
// fallback below covers a reason this table does not name.
const STOP_REASONS: Record<string, string> = {
  "tool-calls": "tool_use",
  stop: "end_turn",
  length: "max_tokens",
  "content-filter": "refusal",
  error: "error",
  other: "other",
};

/**
 * The same judge through the AI SDK, for a Bedrock model (`resolveModel`
 * builds it from the profile map). Same request as the Anthropic one: the
 * strict tool, `auto` tool choice (forcing the call is still a 400 on this
 * model, and the Bedrock provider passes a forced choice through for an ARN
 * model id), 16000 output tokens and a 120-second abort. A reply with no call
 * is `toolInput: null`, as it is there.
 */
export const createBedrockJudgeModel = (args: {
  model: LanguageModel;
  tool: JudgeTool;
  timeoutMs?: number;
}): JudgeModel => {
  const { model, tool } = args;
  const timeoutMs = args.timeoutMs ?? 120_000;
  return async (request) => {
    const result = await generateText({
      model,
      system: request.system,
      prompt: request.prompt,
      tools: {
        [tool.name]: aiTool({
          description: tool.description,
          inputSchema: jsonSchema(tool.input_schema),
          strict: true,
        }),
      },
      toolChoice: "auto",
      maxOutputTokens: 16000,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(timeoutMs),
    });
    const call = result.toolCalls.find((c) => c.toolName === tool.name);
    const input = call?.input;
    return {
      toolInput: input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null,
      stopReason: result.rawFinishReason ?? STOP_REASONS[result.finishReason] ?? result.finishReason,
    };
  };
};
