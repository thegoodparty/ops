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
