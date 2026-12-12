import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { bedrockFetchWithStopDetails, BEDROCK_JSON_INSTRUCTION, BEDROCK_MAX_OUTPUT_TOKENS, dropStrayClosers, extractJsonObject, fixQuoteSlips, liftTaggedSummary, requiredFieldsReminder, repairJsonAnswer, PROVIDER_OPTIONS, isBedrockKey, resolveModel, withBedrockCachePoint } from "./providers";

// The provider seam: a model key `<provider>:<model>` resolves to a model, and a
// bare key still means Anthropic. Nothing here makes a paid call: the requests are
// captured at `fetch` and answered with a 400.

const ARN = "arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc123";
const PROFILES = JSON.stringify({ "claude-opus-5-5": ARN });

type Captured = { url: string; headers: Record<string, string>; body: string };
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Runs one `doGenerate` against a stubbed `fetch` and returns the request it made. */
const capture = async (model: ReturnType<typeof resolveModel>, extra: object = {}): Promise<Captured> => {
  let seen: Captured | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen = {
      url: String(input instanceof Request ? input.url : input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? init.body : "",
    };
    return new Response("{}", { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  if (typeof model === "string") throw new Error("expected a model object");
  await Promise.resolve(
    model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }], ...extra } as never),
  ).catch(() => undefined);
  assert.ok(seen, "no request was made");
  return seen;
};

test("a bare key is Anthropic, with the prefix split on the first colon only", () => {
  const model = resolveModel("claude-opus-5-5", {});
  assert.equal(typeof model === "string" ? model : model.provider, "anthropic.messages");
  assert.equal(typeof model === "string" ? model : model.modelId, "claude-opus-5-5");
  const explicit = resolveModel("anthropic:claude-opus-5-5", {});
  assert.equal(typeof explicit === "string" ? explicit : explicit.modelId, "claude-opus-5-5");
});

test("an unknown prefix fails naming the whole key", () => {
  assert.throws(() => resolveModel("openai:gpt-9", {}), /unknown model provider "openai" in model key "openai:gpt-9"/);
  assert.throws(() => resolveModel("constructor:x", {}), /unknown model provider "constructor"/);
  assert.throws(() => resolveModel("bedrock:", {}), /model key "bedrock:" has no model name/);
});

test("an unmapped Bedrock name fails naming the key, and so does a missing or bad map", () => {
  assert.throws(
    () => resolveModel("bedrock:claude-sonnet-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES }),
    /"bedrock:claude-sonnet-5-5" in DELEGATE_BEDROCK_PROFILES/,
  );
  assert.throws(() => resolveModel("bedrock:claude-opus-5-5", {}), /"bedrock:claude-opus-5-5"/);
  assert.throws(() => resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: "{nope" }), /not valid JSON/);
  assert.throws(() => resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: "[]" }), /JSON object/);
});

test("bedrock: resolves to a Bedrock model whose id is the mapped ARN", () => {
  const model = resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
  assert.ok(typeof model !== "string");
  assert.equal(model.provider, "amazon-bedrock");
  assert.equal(model.modelId, ARN);
});

test("the Bedrock request goes to us-west-2 under the ARN, and the SDK knows the ARN is Claude", async () => {
  const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
  let req: Captured;
  try {
    req = await capture(resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES }), {
      responseFormat: { type: "json", schema: { type: "object", properties: { a: { type: "string" } } } },
      providerOptions: PROVIDER_OPTIONS,
    });
  } finally {
    if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
  }
  assert.ok(req.url.startsWith("https://bedrock-runtime.us-west-2.amazonaws.com/model/"), req.url);
  assert.ok(req.url.includes(encodeURIComponent(ARN)), req.url);
  // Bedrock gets no native structured output: the schema rides in the system
  // prompt instead (`promptOnlyJson`), because Bedrock's constrained decoding
  // came back empty or as a placeholder on 9 of 147 eval runs (#673) and 0 of
  // 153 with the schema in the prompt (#686).
  assert.doesNotMatch(req.body, /output_config/);
  const body = JSON.parse(req.body) as { system: { text: string }[] };
  const system = body.system.map((block) => block.text).join("");
  assert.ok(system.includes(BEDROCK_JSON_INSTRUCTION), system);
  assert.ok(system.includes('"properties":{"a":{"type":"string"}}'), system);
  // This schema requires nothing, so no required-fields reminder follows it.
  assert.doesNotMatch(system, /Write the fields in this order/);
});

test("with AWS_BEARER_TOKEN_BEDROCK set, Bedrock sends it and never signs or looks for credentials", async () => {
  // The pin the ticket asks for. `@ai-sdk/amazon-bedrock` reads the token itself
  // when the client is created; with it set the request carries a bearer header and
  // no SigV4 signature, and no AWS credential is consulted (the provider has no
  // default-chain fallback to reach for in the first place: its only other path
  // reads AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY).
  const saved = { ...process.env };
  for (const k of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE"]) delete process.env[k];
  process.env.AWS_BEARER_TOKEN_BEDROCK = "bedrock-api-key-xyz";
  try {
    const req = await capture(resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES }), {
      responseFormat: { type: "json", schema: { type: "object", properties: { a: { type: "string" } } } },
      providerOptions: PROVIDER_OPTIONS,
    });
    assert.equal(req.headers.authorization, "Bearer bedrock-api-key-xyz");
    assert.equal(req.headers["x-amz-date"], undefined);
    assert.equal(req.headers["x-amz-security-token"], undefined);

    // Even with keys present, the token wins: no signature is produced.
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    const both = await capture(resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES }));
    assert.equal(both.headers.authorization, "Bearer bedrock-api-key-xyz");
    assert.equal(both.headers["x-amz-date"], undefined);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test("with no token and no credentials Bedrock fails for lack of credentials, not by finding some", async () => {
  const saved = { ...process.env };
  for (const k of ["AWS_BEARER_TOKEN_BEDROCK", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) delete process.env[k];
  try {
    const model = resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
    assert.ok(typeof model !== "string");
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("{}", { status: 400 });
    }) as typeof fetch;
    await assert.rejects(
      Promise.resolve(model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as never)),
      /credentials|AWS_ACCESS_KEY_ID/i,
    );
    assert.equal(fetched, false);
  } finally {
    Object.assign(process.env, saved);
  }
});

test("fireworks: resolves to the US router on the US base URL, and the key is read from the environment", async () => {
  const saved = process.env.FIREWORKS_API_KEY;
  process.env.FIREWORKS_API_KEY = "fw-key";
  try {
    const model = resolveModel("fireworks:deepseek-v4p1-flash-1017-us", {});
    assert.ok(typeof model !== "string");
    assert.equal(model.modelId, "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us");
    const req = await capture(model);
    assert.equal(req.url, "https://us.api.fireworks.ai/inference/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer fw-key");
    assert.equal(JSON.parse(req.body).model, "accounts/fireworks/routers/deepseek-v4p1-flash-1017-us");
  } finally {
    if (saved === undefined) delete process.env.FIREWORKS_API_KEY;
    else process.env.FIREWORKS_API_KEY = saved;
  }
});

test("every call carries Anthropic's cache breakpoint and Bedrock's pinned output mode", () => {
  assert.deepEqual(PROVIDER_OPTIONS, {
    anthropic: { cacheControl: { type: "ephemeral" } },
    bedrock: { structuredOutputMode: "outputFormat" },
  });
});

test("a Bedrock request built from withBedrockCachePoint ends its last message in a cachePoint block", async () => {
  // The wire check behind the per-step marking: the provider turns a message's
  // `providerOptions.bedrock.cachePoint` into a `cachePoint` content block, and
  // nothing else in the request asks for caching (it does not read
  // `PROVIDER_OPTIONS.anthropic`). Without the marking the body has none.
  const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
  const prompt = [
    { role: "system", content: "sys" },
    { role: "user", content: [{ type: "text", text: "first" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
  ];
  try {
    const model = () => resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
    const bare = await capture(model(), { prompt, providerOptions: PROVIDER_OPTIONS });
    assert.doesNotMatch(bare.body, /cachePoint/);

    const marked = await capture(model(), {
      prompt: withBedrockCachePoint(prompt as never),
      providerOptions: PROVIDER_OPTIONS,
    });
    const body = JSON.parse(marked.body) as { messages: Array<{ role: string; content: unknown[] }> };
    const points = JSON.stringify(body).match(/"cachePoint"/g) ?? [];
    assert.equal(points.length, 1, marked.body);
    const last = body.messages.at(-1);
    assert.equal(last?.role, "user");
    assert.deepEqual(last?.content.at(-1), { cachePoint: { type: "default" } });
  } finally {
    if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
  }
});

test("withBedrockCachePoint marks only the last message, keeps its other options, and mutates nothing", () => {
  const input = [
    { role: "user", content: "a" },
    { role: "user", content: "b", providerOptions: { anthropic: { x: 1 }, bedrock: { y: 2 } } },
  ] as never[];
  const before = JSON.stringify(input);
  const out = withBedrockCachePoint(input) as Array<{ providerOptions?: Record<string, unknown> }>;
  assert.equal(JSON.stringify(input), before);
  assert.equal(out[0], input[0]);
  assert.deepEqual(out[1].providerOptions, { anthropic: { x: 1 }, bedrock: { y: 2, cachePoint: { type: "default" } } });
  assert.deepEqual(withBedrockCachePoint([]), []);
  assert.equal(isBedrockKey("bedrock:claude-opus-5-5"), true);
  assert.equal(isBedrockKey("claude-opus-5-5"), false);
});

test("a Bedrock request with BEDROCK_MAX_OUTPUT_TOKENS carries it as inferenceConfig.maxTokens", async () => {
  // Without it the body has no `maxTokens` and Bedrock applies its own small
  // default. Pinned on the wire, where a dropped option would show.
  const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
  try {
    const model = () => resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
    const bare = JSON.parse((await capture(model())).body) as { inferenceConfig?: { maxTokens?: number } };
    assert.equal(bare.inferenceConfig?.maxTokens, undefined);
    const capped = JSON.parse((await capture(model(), { maxOutputTokens: BEDROCK_MAX_OUTPUT_TOKENS })).body) as {
      inferenceConfig?: { maxTokens?: number };
    };
    assert.equal(capped.inferenceConfig?.maxTokens, 32_000);
  } finally {
    if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
  }
});

/** A conversation that has already run a subagent: one tool call and its answer. */
const AFTER_A_SUBAGENT = [
  { role: "user", content: [{ type: "text", text: "Review this PR." }] },
  {
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "t1", toolName: "Task", input: { subagent: "deep-reviewer" } }],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "t1",
        toolName: "Task",
        output: { type: "text", value: "Confirmed: the guard trusts a query-string personId." },
      },
    ],
  },
  { role: "user", content: [{ type: "text", text: "Now answer." }] },
];

const bedrockRequest = async (extra: object): Promise<Captured> => {
  const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
  try {
    return await capture(resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES }), extra);
  } finally {
    if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
  }
};

const TASK_TOOL = {
  type: "function",
  name: "Task",
  description: "Run a subagent.",
  inputSchema: { type: "object", properties: { subagent: { type: "string" } } },
};

// Bedrock refuses tool content in a request that has no tools, and the SDK
// handles that by deleting every tool call and tool result from the prompt. The
// forced last step and the repair turn are both tool-less, so on Bedrock the
// model answered them without anything its subagents had found, and production
// repair turns came back as an empty review. The content has to reach the model
// as text instead.
test("a Bedrock call with no tools keeps what the subagents found, as text", async () => {
  for (const extra of [{}, { tools: [TASK_TOOL], toolChoice: { type: "none" } }]) {
    const req = await bedrockRequest({ prompt: AFTER_A_SUBAGENT, ...extra });
    assert.match(req.body, /Confirmed: the guard trusts a query-string personId\./);
    assert.match(req.body, /deep-reviewer/);
    assert.doesNotMatch(req.body, /"toolUse"|"toolResult"/);
  }
});

test("a Bedrock call with tools still sends tool content as tool content", async () => {
  const req = await bedrockRequest({ prompt: AFTER_A_SUBAGENT, tools: [TASK_TOOL] });
  assert.match(req.body, /"toolUse"/);
  assert.match(req.body, /"toolResult"/);
});

test("extractJsonObject keeps a bare object, unwraps a fence and drops prose around it", () => {
  assert.equal(extractJsonObject('{"a":1}'), '{"a":1}');
  assert.equal(extractJsonObject('```json\n{"a":{"b":2}}\n```'), '{"a":{"b":2}}');
  assert.equal(extractJsonObject('Here is the review:\n{"a":1}\nLet me know if you need more.'), '{"a":1}');
  assert.equal(extractJsonObject("no object here"), "no object here");
});

// The shape the reviewer's schema takes: a review or a failure, with an
// optional plan answer that is an object when present.
const REVIEW_LIKE = {
  oneOf: [
    {
      type: "object",
      properties: { findings: { type: "array" }, summary: { type: "string" }, planConsistency: { type: "object" } },
      required: ["findings", "summary"],
      additionalProperties: false,
    },
    { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: false },
  ],
};

test("dropStrayClosers removes the extra closers the model wrote after the findings list", () => {
  // The two shapes #690's unparseable answers had, cut down.
  assert.equal(dropStrayClosers('{"findings":[{"a":1}]}],"summary":"s"}'), '{"findings":[{"a":1}],"summary":"s"}');
  assert.equal(dropStrayClosers('{"findings":[{"a":1}]],"summary":"s"}'), '{"findings":[{"a":1}],"summary":"s"}');
  // A bracket inside a string is text, not structure.
  assert.equal(dropStrayClosers('{"summary":"a ]} b"}'), '{"summary":"a ]} b"}');
});

test("repairJsonAnswer fixes known slips and leaves everything else as the model wrote it", () => {
  assert.equal(repairJsonAnswer('{"findings":[{"a":1}]],"summary":"s"}', REVIEW_LIKE), '{"findings":[{"a":1}],"summary":"s"}');
  // "No plan" said as null, where the schema wants an object or nothing.
  assert.equal(repairJsonAnswer('{"findings":[],"summary":"s","planConsistency":null}', REVIEW_LIKE), '{"findings":[],"summary":"s"}');
  // A valid answer is returned byte for byte, and one no rule fixes is too, so it
  // still fails the parse and reaches the repair turn.
  const valid = '{ "findings": [], "summary": "s" }';
  assert.equal(repairJsonAnswer(valid, REVIEW_LIKE), valid);
  assert.equal(repairJsonAnswer('{"findings":[,"summary":"s"}', REVIEW_LIKE), '{"findings":[,"summary":"s"}');
  // A null the schema allows stays.
  const nullable = { type: "object", properties: { note: { type: ["string", "null"] } } };
  assert.equal(repairJsonAnswer('{"note":null}', nullable), '{"note":null}');
});

test("fixQuoteSlips deletes a stray quote after a closer and escapes quotes the model left bare", () => {
  // Both from the full #690 eval, cut down.
  assert.equal(fixQuoteSlips('{"findings":[{"a":1}]","summary":"s"}'), '{"findings":[{"a":1}],"summary":"s"}');
  const bare = '{"summary":"The PR\'s "wait until deployed" note does not hold."}';
  assert.deepEqual(JSON.parse(fixQuoteSlips(bare)), { summary: 'The PR\'s "wait until deployed" note does not hold.' });
  // Valid text comes back as it was, and so does text these two fixes do not make parse.
  assert.equal(fixQuoteSlips('{"a":"b"}'), '{"a":"b"}');
  assert.equal(fixQuoteSlips('{"a":[,"b"]}'), '{"a":[,"b"]}');
  assert.equal(fixQuoteSlips('{"a" "b"}'), '{"a" "b"}');
});

test("requiredFieldsReminder lists each shape's required fields with lists last, and nothing for a schema with none", () => {
  const review = {
    oneOf: [
      { type: "object", properties: { status: { type: "string" }, findings: { type: "array" }, summary: { type: "string" } }, required: ["status", "findings", "summary"] },
      { type: "object", properties: {}, required: ["status", "reason"] },
    ],
  };
  assert.equal(
    requiredFieldsReminder(review),
    "\nWrite the fields in this order, with any list last, and check that the object has every one before you close it: {status, summary, findings} or {status, reason}.",
  );
  assert.equal(requiredFieldsReminder({ type: "object", properties: { a: { type: "string" } } }), "");
  assert.equal(requiredFieldsReminder(undefined), "");
});

test("liftTaggedSummary moves a <summary> block written after the object into it, only when the object has none", () => {
  const schema = { type: "object", properties: { status: { type: "string" }, summary: { type: "string" } } };
  const original = '{"status":"complete","findings":[]}\n<summary>\nAll good.\n</summary>';
  assert.equal(liftTaggedSummary(original, '{"status":"complete","findings":[]}', schema), '{"status":"complete","findings":[],"summary":"All good."}');
  const has = '{"status":"complete","summary":"kept"}';
  assert.equal(liftTaggedSummary(`${has}\n<summary>other</summary>`, has, schema), has);
  assert.equal(liftTaggedSummary('{"status":"complete"}', '{"status":"complete"}', schema), '{"status":"complete"}');
  assert.equal(liftTaggedSummary(original, '{"status":"complete","findings":[]}', { type: "object", properties: { status: { type: "string" } } }), '{"status":"complete","findings":[]}');
});

const CONVERSE = "https://bedrock-runtime.us-west-2.amazonaws.com/model/arn/converse";

const fakeBedrock = (answer: Record<string, unknown>) => {
  const sent: Record<string, unknown>[] = [];
  const inner = (async (_input: unknown, init?: RequestInit) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;
  return { sent, inner };
};

const bearer = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { Authorization: "Bearer k" },
  body: JSON.stringify(body),
});

test("a refused Converse answer carries Claude's stop details through trace", async () => {
  const details = { type: "refusal", category: "cyber", explanation: "x" };
  const { sent, inner } = fakeBedrock({
    stopReason: "content_filtered",
    additionalModelResponseFields: { stop_details: details },
  });

  const response = await bedrockFetchWithStopDetails(inner)(
    CONVERSE,
    bearer({ additionalModelResponseFieldPaths: ["/delta/stop_sequence"] }),
  );

  assert.deepEqual(sent[0]!.additionalModelResponseFieldPaths, ["/delta/stop_sequence", "/stop_details"]);
  assert.deepEqual(((await response.json()) as { trace: unknown }).trace, { stopDetails: details });
});

test("an answer that was not refused, and a signed request, go through as they were", async () => {
  const answered = { stopReason: "end_turn", additionalModelResponseFields: { stop_details: null } };
  const plain = fakeBedrock(answered);
  const response = await bedrockFetchWithStopDetails(plain.inner)(CONVERSE, bearer({}));
  assert.deepEqual(await response.json(), answered);

  const signed = fakeBedrock(answered);
  const body = JSON.stringify({ messages: [] });
  await bedrockFetchWithStopDetails(signed.inner)(CONVERSE, {
    method: "POST",
    headers: { Authorization: "AWS4-HMAC-SHA256 Credential=x" },
    body,
  });
  assert.deepEqual(signed.sent[0], { messages: [] });
});
