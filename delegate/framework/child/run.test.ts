import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { NoObjectGeneratedError } from "ai";
import { JSONParseError } from "@ai-sdk/provider";
import { isRepairable, requestShape, runChild } from "./run";
import { RAW_TEXT_LIMIT, type ChildSpec } from "../protocol";

// The child's loop, in-process, against a mock provider.
//
// `spawn.test.ts` proves the *process* boundary with a real `node` and a real
// provider that fails for lack of a key. It cannot prove the loop: what the model
// does there is fixed. This file is the other half — the tool loop, the subagent
// channel, the step events and the structured answer — driven by a provider whose
// responses are scripted, so the mechanics the plan cares about are exercised
// rather than inferred.

const checkout = () => {
  const root = mkdtempSync(join(tmpdir(), "child-run-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), "alpha\nbeta\n");
  return root;
};

const spec = (root: string, extra: Partial<ChildSpec> = {}): ChildSpec => ({
  model: "claude-opus-5-5",
  systemPrompt: "You are a test agent.",
  messages: [{ role: "user", content: "hi" }],
  root,
  allowedTools: ["Read"],
  guards: [{ kind: "paths", root }],
  maxSteps: 4,
  ...extra,
});

const usage = (input: number, output: number) => ({
  inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

type Step = Record<string, unknown>;

const textStep = (text: string, input = 10, output = 5): Step => ({
  content: [{ type: "text", text }],
  finishReason: { unified: "stop", raw: "stop" },
  usage: usage(input, output),
  warnings: [],
});

const toolStep = (calls: Array<{ id: string; name: string; input: unknown }>, input = 10, output = 5): Step => ({
  content: calls.map((c) => ({
    type: "tool-call",
    toolCallId: c.id,
    toolName: c.name,
    input: JSON.stringify(c.input),
  })),
  finishReason: { unified: "tool-calls", raw: "tool_use" },
  usage: usage(input, output),
  warnings: [],
});

/** A provider that returns each scripted step in turn. */
const scripted = (steps: Step[]) => {
  const model = new MockLanguageModelV3({ doGenerate: steps as never });
  return { provider: () => model, calls: () => model.doGenerateCalls.length };
};

test("the loop runs a tool, feeds the result back, and ends in the answer", async () => {
  // The whole point of S5: a tool list we write, a loop we drive. The model reads
  // a file through our Read tool, then answers — so the second step can only
  // succeed if the first step's result reached it.
  const root = checkout();
  const { provider, calls } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }]),
    textStep("it starts with alpha"),
  ]);

  const result = await runChild(spec(root, { allowedTools: ["Read"] }), { provider });

  assert.equal(result.ok, true);
  assert.equal(result.output, "it starts with alpha");
  assert.equal(result.steps, 2);
  assert.equal(calls(), 2, "the loop made a second model call with the tool's result");
  // The tool ran for real: its answer is what the second step saw.
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].toolName, "Read");
  assert.match(result.toolCalls[0].result ?? "", /alpha/);
});

test("a subagent call is a request to the parent, and its answer is recorded", async () => {
  // A subagent has its own model and its own spend, so the child asks the parent
  // rather than calling `generateText` a second time. The answer has to come back
  // **paired with the call**: `step.toolCalls` carries input only, so a loop that
  // passed them through as-is left `recordSubagentCall` storing a subagent that
  // never reported, and `traceLeads` read an empty scout result on every eval run.
  const root = checkout();
  const requests: Array<{ name: string; prompt: string }> = [];
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Task", input: { subagent_type: "scout", prompt: "find leads" } }]),
    textStep("done"),
  ]);

  const result = await runChild(
    spec(root, {
      allowedTools: ["Task"],
      subagents: { scout: { description: "Lead finder", prompt: "find leads" } },
    }),
    {
      provider,
      askSubagent: async (request) => {
        requests.push({ name: request.name, prompt: request.prompt });
        return { type: "response", id: request.id, ok: true, output: "LEAD: src/a.ts" };
      },
    },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(requests, [{ name: "scout", prompt: "find leads" }]);
  const call = result.toolCalls.find((c) => c.toolName === "Task");
  assert.ok(call !== undefined, "the Task call is recorded");
  assert.equal(call.result, "LEAD: src/a.ts", "the subagent's answer is stored beside its call");
});

test("the step events a parent prices carry token counts and the tool's answer", async () => {
  // The parent's spend cap multiplies these counts by the price table, and its
  // `subagentCalls` record reads the tool results, so both have to survive the
  // event rather than only the returned result.
  const root = checkout();
  const seen: Array<{ inputTokens: number; toolCalls: Array<{ result?: string }> }> = [];
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }], 100, 20),
    textStep("done", 200, 30),
  ]);

  const result = await runChild(spec(root), { provider, onStep: (event) => seen.push(event as never) });

  assert.equal(result.ok, true);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].inputTokens, 100);
  assert.equal(seen[1].inputTokens, 200);
  assert.match(seen[0].toolCalls[0].result ?? "", /alpha/);
  // The run's own totals are the sum, not the last step's.
  assert.equal(result.usage.inputTokens, 300);
  assert.equal(result.usage.outputTokens, 50);
});

test("a structured ask returns the object and keeps the conversation", async () => {
  // The one mechanic the plan says does not dissolve: the run both calls tools and
  // ends in an object. The conversation comes back so a repair turn can continue
  // it — there is no session id to resume under this SDK.
  const root = checkout();
  const { provider } = scripted([
    textStep(JSON.stringify({ status: "complete", findings: [], summary: "clean" })),
  ]);

  const result = await runChild(
    spec(root, { output: { schema: { type: "object", properties: { status: { type: "string" } } } } }),
    { provider },
  );

  assert.equal(result.ok, true);
  assert.deepEqual(result.structuredOutput, { status: "complete", findings: [], summary: "clean" });
  assert.ok(result.messages.length > 0, "the conversation is carried for a repair turn");
});

test("a provider failure comes back as a value, not a rejection", async () => {
  // A failure is a result: an abort and a cap are both normal outcomes, and the
  // parent turns them into a failed review rather than a crash.
  const root = checkout();
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("the provider said no");
    },
  });

  const result = await runChild(spec(root), { provider: () => model });

  assert.equal(result.ok, false);
  assert.match((result as { error: string }).error, /provider said no/);
});

const filtered = (): Step => ({
  content: [],
  finishReason: { unified: "content-filter", raw: "refusal" },
  usage: usage(10, 0),
  warnings: [],
});

const answerSchema = { type: "object", properties: { status: { type: "string" } } };

test("a last step on content-filter is a refusal, not a generic failure", async () => {
  const root = checkout();
  const { provider } = scripted([filtered()]);

  const result = await runChild(spec(root, { output: { schema: answerSchema } }), { provider });

  assert.equal(result.ok, false);
  assert.equal((result as { refused?: boolean }).refused, true);
  assert.equal((result as { errorName: string }).errorName, "AI_NoOutputGeneratedError");
});

test("a refused step tells the log which stop reason the provider sent", async () => {
  const root = checkout();
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }]),
    filtered(),
  ]);
  const seen: { finishReason: string; refusal?: { rawFinishReason?: string } }[] = [];

  await runChild(spec(root, { output: { schema: answerSchema } }), {
    provider,
    onStep: (event) => seen.push(event as never),
  });

  assert.equal(seen[0]!.refusal, undefined);
  assert.equal(seen[1]!.finishReason, "content-filter");
  assert.equal(seen[1]!.refusal?.rawFinishReason, "refusal");
});

test("a refusal after tool steps is still a refusal", async () => {
  const root = checkout();
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }]),
    filtered(),
  ]);

  const result = await runChild(spec(root, { output: { schema: answerSchema } }), { provider });

  assert.equal(result.ok, false);
  assert.equal((result as { refused?: boolean }).refused, true);
});

test("no output on a step that stopped normally keeps the generic failure", async () => {
  // The gotcha: not every NoOutputGeneratedError is a refusal. An empty answer
  // that ended on `stop` is a model that said nothing, which is a fault to see.
  const root = checkout();
  const { provider } = scripted([
    { content: [], finishReason: { unified: "stop", raw: "end_turn" }, usage: usage(10, 0), warnings: [] },
  ]);

  const result = await runChild(spec(root, { output: { schema: answerSchema } }), { provider });

  assert.equal(result.ok, false);
  assert.equal((result as { refused?: boolean }).refused, undefined);
});

test("an answer that does not parse carries its full text for the log", async () => {
  // #664's parse failure could not be read: the error message stops after a few
  // hundred characters. The whole answer, capped, rides on the failure instead.
  const root = checkout();
  const answer = `{"answer": "${"x".repeat(30_000)}`;
  const { provider } = scripted([textStep(answer)]);

  const result = await runChild(spec(root, { output: { schema: answerSchema } }), { provider });

  assert.equal(result.ok, false);
  const rawText = (result as { rawText?: string }).rawText;
  assert.equal(rawText, answer.slice(0, RAW_TEXT_LIMIT));
});

test("when prompt-only JSON cut prose away, the failure carries what the model wrote", async () => {
  // The slice alone hides the cause: a summary written after the object is gone
  // from it. The provider keeps the original on the step's metadata.
  const root = checkout();
  const written = '{"answer": 1}\n\nSummary: the change is fine.';
  const { provider } = scripted([
    { ...textStep('{"answer": 1}'), providerMetadata: { delegate: { unextractedText: written } } } as never,
  ]);

  const needsSummary = { ...answerSchema, required: ["summary"], properties: { summary: { type: "string" } } };
  const result = await runChild(spec(root, { output: { schema: needsSummary } }), { provider });

  assert.equal(result.ok, false);
  assert.equal((result as { rawText?: string }).rawText, written);
});

test("every model call asks Anthropic for a prompt cache breakpoint", async () => {
  // Anthropic caches nothing unless a request asks, and the AI SDK asks for
  // nothing by default. Without the breakpoint each tool step re-sends the whole
  // conversation at the full input rate, which is how a 40-file PR spent $10
  // before the reviewer answered. Pinned at the call the provider receives, not
  // at our own config, because that is where a dropped option shows.
  const root = checkout();
  const model = new MockLanguageModelV3({
    doGenerate: async () => textStep("done") as never,
  });

  await runChild(spec(root), { provider: () => model });

  const call = model.doGenerateCalls[0] as { providerOptions?: Record<string, unknown> };
  assert.deepEqual(
    (call.providerOptions as { anthropic?: unknown } | undefined)?.anthropic,
    { cacheControl: { type: "ephemeral" } },
  );
});

test("a bedrock: model gets a cache point on each step's last message, and only there", async () => {
  // `@ai-sdk/amazon-bedrock` ignores Anthropic's `cacheControl` and has no
  // request-level cache option, so a `bedrock:` run caches only if each step's
  // prompt carries a message-level `cachePoint`. One per call, on the last
  // message, so it moves forward with the conversation like Anthropic's
  // breakpoint and never piles up past Bedrock's limit of four.
  const root = checkout();
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }]),
    textStep("done"),
  ]);
  let model: ReturnType<typeof provider> | undefined;
  const result = await runChild(spec(root, { model: "bedrock:claude-opus-5-5" }), {
    provider: () => (model = provider()),
  });

  assert.equal(result.ok, true);
  const calls = (model?.doGenerateCalls ?? []) as Array<{
    prompt: Array<{ role: string; providerOptions?: { bedrock?: { cachePoint?: unknown } } }>;
  }>;
  assert.equal(calls.length, 2);
  for (const call of calls) {
    const marked = call.prompt.filter((m) => m.providerOptions?.bedrock?.cachePoint !== undefined);
    assert.equal(marked.length, 1, "exactly one cache point per call");
    assert.deepEqual(call.prompt.at(-1)?.providerOptions?.bedrock?.cachePoint, { type: "default" });
  }
  // The second call's last message is the tool result, so the point moved.
  assert.equal(calls[1].prompt.at(-1)?.role, "tool");
  // The history the run returns is the SDK's, unmarked: the point is per call.
  assert.ok(result.ok && result.messages.every((m) => (m as { providerOptions?: { bedrock?: unknown } }).providerOptions?.bedrock === undefined));
});

test("a non-Bedrock model gets no Bedrock cache point", async () => {
  const root = checkout();
  const model = new MockLanguageModelV3({ doGenerate: async () => textStep("done") as never });
  await runChild(spec(root), { provider: () => model });
  const call = model.doGenerateCalls[0] as { prompt: Array<{ providerOptions?: { bedrock?: unknown } }> };
  assert.ok(call.prompt.every((m) => m.providerOptions?.bedrock === undefined));
});

test("a bedrock: model sends an explicit output cap, Opus its whole 128k, and Anthropic gets none from us", async () => {
  // Opus 5.5 always thinks, and thinking counts against the cap. At 32k the
  // orchestrator's final answer ran out on `length` mid-JSON in production
  // (5 runs, Dec 8 to 10), which it never did at Anthropic's 128k.
  // `@ai-sdk/amazon-bedrock` sends no `maxTokens` unless asked, and Bedrock's
  // default cut review steps off mid tool call (`finishReason: "length"`), which
  // ended most failed runs in the first Stage B eval with no review at all.
  const root = checkout();
  const bedrock = new MockLanguageModelV3({ doGenerate: async () => textStep("done") as never });
  await runChild(spec(root, { model: "bedrock:claude-opus-5-5" }), { provider: () => bedrock });
  assert.equal((bedrock.doGenerateCalls[0] as { maxOutputTokens?: number }).maxOutputTokens, 128_000);
  const sonnet = new MockLanguageModelV3({ doGenerate: async () => textStep("done") as never });
  await runChild(spec(root, { model: "bedrock:claude-sonnet-5-5" }), { provider: () => sonnet });
  assert.equal((sonnet.doGenerateCalls[0] as { maxOutputTokens?: number }).maxOutputTokens, 32_000);

  const anthropic = new MockLanguageModelV3({ doGenerate: async () => textStep("done") as never });
  await runChild(spec(root), { provider: () => anthropic });
  assert.equal((anthropic.doGenerateCalls[0] as { maxOutputTokens?: number }).maxOutputTokens, undefined);
});

// A reply that is not JSON at all is the same failure as one in the wrong shape
// when the model finished normally: asking again with the error is what fixes
// it. Bedrock's empty answers arrive this way, and without a repair turn each one
// failed the review. A reply cut off at the token limit is not repairable:
// asking again would hit the same limit.
test("an unparseable answer that finished normally is repairable, a truncated one is not", () => {
  const notJson = (finishReason: "stop" | "length") =>
    new NoObjectGeneratedError({
      message: "No object generated: could not parse the response.",
      cause: new JSONParseError({ text: "Here is my review", cause: new SyntaxError("Unexpected token") }),
      text: "Here is my review",
      response: { id: "r", timestamp: new Date(0), modelId: "m" },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as never,
      finishReason,
    });
  assert.equal(isRepairable(notJson("stop")), true);
  assert.equal(isRepairable(notJson("length")), false);
  assert.equal(isRepairable(new Error("Cannot connect to API")), false);
});

test("requestShape names each block's kind and size and none of its text", () => {
  const shape = requestShape({
    system: [{ text: "be brief" }],
    messages: [
      { role: "user", content: [{ text: "secret code" }] },
      { role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "hm", signature: "s" } } }, { toolUse: {} }] },
    ],
  });
  assert.match(shape, /^system:\d+ user\[text:\d+\] assistant\[reasoningContent:\d+,toolUse:\d+\]$/);
  assert.doesNotMatch(shape, /secret/);
});

test("a failed answer keeps the conversation it ended, tool results and answer included", async () => {
  // The repair turn continues `messages`. On a failure they used to be the input
  // only, so the turn never saw the subagents' results or its own bad answer: on
  // #711 it gave up for want of evidence, and on #701 it wrote a review blind.
  const root = checkout();
  const answer = '{"answer": 1}\nWait, corrected:\n{"answer": 2}';
  const { provider } = scripted([
    toolStep([{ id: "c1", name: "Read", input: { file_path: "src/a.ts" } }]),
    textStep(answer),
  ]);

  const result = await runChild(spec(root, { output: { schema: answerSchema } }), { provider });

  assert.equal(result.ok, false);
  const roles = result.messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "tool", "assistant"]);
  assert.match(JSON.stringify(result.messages[2]), /alpha/, "the tool's result is in the conversation");
  assert.match(JSON.stringify(result.messages[3]), /corrected/, "the failed answer is the last turn");
});

test("a failure before any step keeps the input conversation", async () => {
  const root = checkout();
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("network down");
    },
  });

  const result = await runChild(spec(root), { provider: () => model });

  assert.equal(result.ok, false);
  assert.deepEqual(result.messages, [{ role: "user", content: "hi" }]);
});
