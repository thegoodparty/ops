import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DELEGATE_BEDROCK_PROD_PROFILES } from "../../../deploy/components/worker";
import {
  BEDROCK_MAX_OUTPUT_TOKENS,
  PROVIDER_OPTIONS,
  isBedrockKey,
  resolveModel,
  toProfileUrl,
  withBedrockCachePoint,
} from "./providers";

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

test("bedrock: resolves to a Bedrock model the SDK knows by the key's name", () => {
  // The ARN does not name the model, and the provider reads every capability
  // from the id: given the ARN it cannot tell this model rejects a forced tool
  // call. The ARN goes in the URL instead (next test).
  const model = resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
  assert.ok(typeof model !== "string");
  assert.equal(model.provider, "amazon-bedrock");
  assert.equal(model.modelId, "claude-opus-5-5");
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
  assert.equal(req.url, `https://bedrock-runtime.us-west-2.amazonaws.com/model/${encodeURIComponent(ARN)}/converse`);
  // The body never names the model, so the profile is the only model Bedrock
  // sees. `modelFamily: "anthropic"` is what gives the request Anthropic's
  // structured-output handling at all: without it there is no schema anywhere.
  assert.ok(!req.body.includes("claude-opus-5-5"), "the body does not name the model");
  assert.match(req.body, /You MUST answer with only a JSON object/);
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
    bedrock: { structuredOutputMode: "jsonTool" },
  });
});

// **The structured answer is the SDK's JSON-instruction path, for every model
// we call on Bedrock.** `jsonTool` means that only for a model the provider
// knows rejects a forced tool call (Opus 5.5, Sonnet 5.5); for any other it is
// a real forced `json` tool, which can end a review at step one, and
// `outputFormat`/`auto` is the native constraint that let the model write `""`
// into required strings. Every key an agent names is in the prod profile map
// (`pr-reviewer.test.ts` pins that), so this covers a new key and an SDK
// release that changes the rule alike.
for (const name of Object.keys(DELEGATE_BEDROCK_PROD_PROFILES)) {
  test(`bedrock:${name} asks for its object by instruction, keeping the review tools`, async () => {
    const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
    process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
    let req: Captured;
    try {
      req = await capture(
        resolveModel(`bedrock:${name}`, { DELEGATE_BEDROCK_PROFILES: JSON.stringify({ [name]: ARN }) }),
        {
          responseFormat: {
            type: "json",
            schema: { type: "object", properties: { summary: { type: "string", minLength: 1 } }, required: ["summary"] },
          },
          tools: [{ type: "function", name: "Read", description: "read", inputSchema: { type: "object", properties: {} } }],
          toolChoice: { type: "auto" },
          providerOptions: PROVIDER_OPTIONS,
        },
      );
    } finally {
      if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
      else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
    }
    const body = JSON.parse(req.body) as {
      system?: Array<{ text?: string }>;
      toolConfig?: { tools?: Array<{ toolSpec?: { name?: string } }>; toolChoice?: unknown };
      additionalModelRequestFields?: { output_config?: unknown };
    };
    assert.equal(body.additionalModelRequestFields?.output_config, undefined, "no native output_config");
    assert.deepEqual(body.toolConfig?.tools?.map((t) => t.toolSpec?.name), ["Read"], "no json tool beside the review tools");
    assert.deepEqual(body.toolConfig?.toolChoice, { auto: {} }, "no forced tool choice");
    const system = (body.system ?? []).map((b) => b.text ?? "").join("");
    assert.match(system, /You MUST answer with only a JSON object/);
    assert.ok(system.includes('"minLength":1'), "the schema goes whole, minLength included");
  });
}

test("a Bedrock answer in a markdown fence comes back as the bare object", async () => {
  // The SDK's `JsonObjectTextExtractor` does this on the instruction path; this
  // pins that it runs for our models, so `Output.object` parses the object. It
  // tracks strings and nesting, so a brace inside a string value and a note after
  // the fence are fine. It takes the first balanced object, so prose before the
  // answer that itself holds braces would win; the instruction forbids any text.
  const saved = process.env.AWS_BEARER_TOKEN_BEDROCK;
  process.env.AWS_BEARER_TOKEN_BEDROCK = "tok";
  const answer = '{"summary":"a } in a string","n":{"x":1}}';
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        output: { message: { role: "assistant", content: [{ text: "```json\n" + answer + "\n```\nDone {ok}." }] } },
        stopReason: "end_turn",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;
  try {
    const model = resolveModel("bedrock:claude-opus-5-5", { DELEGATE_BEDROCK_PROFILES: PROFILES });
    assert.ok(typeof model !== "string");
    const result = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      responseFormat: { type: "json", schema: { type: "object", properties: { summary: { type: "string" } } } },
      providerOptions: PROVIDER_OPTIONS,
    } as never);
    const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    assert.equal(text, answer);
  } finally {
    if (saved === undefined) delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    else process.env.AWS_BEARER_TOKEN_BEDROCK = saved;
  }
});

test("toProfileUrl swaps only the model segment, and refuses what it cannot rewrite safely", async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    seen.push(String(input instanceof Request ? input.url : input));
    return new Response("{}");
  }) as typeof fetch;
  const send = toProfileUrl("claude-opus-5-5", ARN);
  const base = "https://bedrock-runtime.us-west-2.amazonaws.com/model/";

  await send(`${base}claude-opus-5-5/converse`, { headers: { authorization: "Bearer tok" } });
  assert.deepEqual(seen, [`${base}${encodeURIComponent(ARN)}/converse`]);

  // Sending it unchanged would call the base model outside its profile.
  await assert.rejects(send(`${base}claude-sonnet-5-5/converse`, {}), /does not name model "claude-opus-5-5"/);
  // The provider signs before it calls this, so a rewritten URL breaks a signature.
  await assert.rejects(
    send(`${base}claude-opus-5-5/converse`, { headers: { authorization: "AWS4-HMAC-SHA256 Credential=x" } }),
    /SigV4/,
  );
  assert.equal(seen.length, 1);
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
