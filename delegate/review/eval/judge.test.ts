import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV3 } from "ai/test";
import { MATCH_TOOL } from "./block-judge";
import { createBedrockJudgeModel } from "./judge";

// The Bedrock judge adapter against a mock AI SDK model: no network, no spend.

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

const request = { system: "sys", prompt: "Call record_match exactly once." };

describe("createBedrockJudgeModel", () => {
  it("returns the tool call's input and Bedrock's stop reason, sending the strict tool with auto choice", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "tool-call", toolCallId: "t1", toolName: "record_match", input: JSON.stringify({ match: true, finding: 2, why: "w" }) }],
        finishReason: { unified: "tool-calls", raw: "tool_use" },
        usage,
        warnings: [],
      }),
    });
    const response = await createBedrockJudgeModel({ model, tool: MATCH_TOOL })(request);
    assert.deepEqual(response, { toolInput: { match: true, finding: 2, why: "w" }, stopReason: "tool_use" });

    const call = model.doGenerateCalls[0];
    assert.equal(call.maxOutputTokens, 16000);
    assert.deepEqual(call.toolChoice, { type: "auto" });
    assert.equal(call.tools?.length, 1);
    const sent = call.tools?.[0] as { name: string; strict?: boolean; inputSchema: unknown };
    assert.equal(sent.name, "record_match");
    assert.equal(sent.strict, true);
    assert.deepEqual(sent.inputSchema, MATCH_TOOL.input_schema);
    assert.deepEqual(call.prompt[0], { role: "system", content: "sys" });
  });

  it("maps the unified finish reason when the provider gives no raw one", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "tool-call", toolCallId: "t1", toolName: "record_match", input: JSON.stringify({ match: false, why: "w" }) }],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      }),
    });
    const response = await createBedrockJudgeModel({ model, tool: MATCH_TOOL })(request);
    assert.equal(response.stopReason, "tool_use");
  });

  it("returns no tool input when the model answers in text, as the Anthropic judge does", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        content: [{ type: "text", text: "It matches." }],
        finishReason: { unified: "stop", raw: "end_turn" },
        usage,
        warnings: [],
      }),
    });
    const response = await createBedrockJudgeModel({ model, tool: MATCH_TOOL })(request);
    assert.deepEqual(response, { toolInput: null, stopReason: "end_turn" });
  });

  it("rejects once the abort fires on a model that never answers", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: ({ abortSignal }) =>
        new Promise((_, reject) => {
          abortSignal?.addEventListener("abort", () => reject(abortSignal.reason), { once: true });
        }),
    });
    // AbortSignal.timeout does not hold the event loop open; this timer does.
    const keepAlive = setTimeout(() => undefined, 5000);
    const started = Date.now();
    try {
      await assert.rejects(createBedrockJudgeModel({ model, tool: MATCH_TOOL, timeoutMs: 50 })(request), /abort|timeout/i);
    } finally {
      clearTimeout(keepAlive);
    }
    assert.ok(Date.now() - started < 5000);
    assert.equal(model.doGenerateCalls.length, 1);
  });
});
