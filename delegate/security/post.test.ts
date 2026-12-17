import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { postSecurityFinding, MAX_TEXT_LENGTH } from "./post";

const TOKEN = "xoxb-fake-test-token-1234";
const ENV = { SLACK_BOT_TOKEN: TOKEN };
const FINDING = { channel: "C0SEC", text: "Finding: missing authz on /foo" };

type Call = { url: string; init?: RequestInit };

const harness = (
  responder: () => Response = () =>
    new Response(JSON.stringify({ ok: true, ts: "1.2", channel: "C0SEC" })),
) => {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return responder();
  };
  return { calls, deps: { env: ENV, fetchFn } };
};

const rejection = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("expected rejection");
};

describe("postSecurityFinding", () => {
  it("posts to chat.postMessage and returns ts and channel", async () => {
    const { calls, deps } = harness();
    const out = await postSecurityFinding(FINDING, deps);
    assert.deepEqual(out, { ts: "1.2", channel: "C0SEC" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://slack.com/api/chat.postMessage");
    assert.equal(calls[0].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), FINDING);
    const headers = calls[0].init?.headers as Record<string, string>;
    assert.equal(headers.authorization, `Bearer ${TOKEN}`);
    assert.match(headers["content-type"], /application\/json/);
  });

  it("sends only channel, text and blocks", async () => {
    const { calls, deps } = harness();
    const extra = { ...FINDING, note: "xoxb-1234-abcd" };
    await postSecurityFinding(extra, deps);
    assert.deepEqual(Object.keys(JSON.parse(String(calls[0].init?.body))).sort(), ["channel", "text"]);
  });

  it("passes a timeout signal", async () => {
    const { calls, deps } = harness();
    await postSecurityFinding(FINDING, deps);
    assert.ok(calls[0].init?.signal instanceof AbortSignal);
  });

  it("sends blocks when given", async () => {
    const { calls, deps } = harness();
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "hi" } }];
    await postSecurityFinding({ ...FINDING, blocks }, deps);
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)).blocks, blocks);
  });

  it("throws the Slack error code, not the token, on ok:false", async () => {
    const { deps } = harness(
      () => new Response(JSON.stringify({ ok: false, error: "not_in_channel" })),
    );
    const msg = await rejection(postSecurityFinding(FINDING, deps));
    assert.match(msg, /not_in_channel/);
    assert.ok(!msg.includes(TOKEN));
  });

  it("throws only the status on a non-2xx response", async () => {
    const { deps } = harness(
      () => new Response(`secret body ${TOKEN}`, { status: 503 }),
    );
    const msg = await rejection(postSecurityFinding(FINDING, deps));
    assert.equal(msg, "Slack chat.postMessage failed: 503");
  });

  it("throws a fixed message, not the body, on a 2xx non-JSON response", async () => {
    const { deps } = harness(
      () => new Response(`secret body ${TOKEN}`, { status: 200 }),
    );
    const msg = await rejection(postSecurityFinding(FINDING, deps));
    assert.equal(msg, "Slack chat.postMessage response invalid");
  });

  it("hides the underlying error when fetch rejects", async () => {
    const deps = {
      env: ENV,
      fetchFn: async () => {
        throw new Error(`boom https://slack.com Bearer ${TOKEN}`);
      },
    };
    const msg = await rejection(postSecurityFinding(FINDING, deps));
    assert.equal(msg, "Slack chat.postMessage request failed");
  });

  it("refuses without a token and without calling fetch", async () => {
    const { calls, deps } = harness();
    const msg = await rejection(postSecurityFinding(FINDING, { ...deps, env: {} }));
    assert.match(msg, /SLACK_BOT_TOKEN missing/);
    assert.equal(calls.length, 0);
  });

  it("refuses without a channel", async () => {
    const { calls, deps } = harness();
    const msg = await rejection(
      postSecurityFinding({ ...FINDING, channel: "" }, deps),
    );
    assert.match(msg, /channel missing/);
    assert.equal(calls.length, 0);
  });

  it("refuses over-length text instead of truncating", async () => {
    const { calls, deps } = harness();
    const msg = await rejection(
      postSecurityFinding(
        { ...FINDING, text: "a".repeat(MAX_TEXT_LENGTH + 1) },
        deps,
      ),
    );
    assert.match(msg, /over 3000/);
    assert.equal(calls.length, 0);
  });

  it("allows text at exactly the limit", async () => {
    const { calls, deps } = harness();
    await postSecurityFinding(
      { ...FINDING, text: "a".repeat(MAX_TEXT_LENGTH) },
      deps,
    );
    assert.equal(calls.length, 1);
  });

  const secrets: [string, string][] = [
    ["slack", "leaked xoxb-1234-abcd in config"],
    ["slack app-level", "leaked xapp-1-A0123-456-abcdef in config"],
    ["slack refresh", "leaked xoxe-1-abcdef in config"],
    ["slack client", "leaked xoxc-1234-abcd in config"],
    ["slack cookie", "leaked xoxd-abcd1234 in config"],
    ["github refresh", "token ghr_abcdef1234567890 found"],
    ["github pat", "token ghp_abcdef1234567890 found"],
    ["github fine-grained", "github_pat_11ABCDEFG0abc"],
    ["aws access key", "key AKIAABCDEFGHIJKLMNOP here"],
    ["aws temp key", "key ASIAABCDEFGHIJKLMNOP here"],
    ["openai style", "sk-abcdefghijklmnopqrstuvwx"],
    ["stripe live", "sk_live_abc123"],
    ["stripe restricted", "rk_live_abc123"],
    ["private key", "-----BEGIN RSA PRIVATE KEY-----"],
    ["jwt", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig"],
  ];
  for (const [name, text] of secrets) {
    it(`refuses ${name}-shaped text without echoing it`, async () => {
      const { calls, deps } = harness();
      const msg = await rejection(
        postSecurityFinding({ ...FINDING, text }, deps),
      );
      assert.match(msg, /looks like a secret/);
      assert.ok(!msg.includes(text));
      assert.equal(calls.length, 0);
    });
  }

  it("refuses a secret inside blocks", async () => {
    const { calls, deps } = harness();
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: "ghp_abcdef1234567890" } },
    ];
    const msg = await rejection(
      postSecurityFinding({ ...FINDING, blocks }, deps),
    );
    assert.match(msg, /looks like a secret/);
    assert.ok(!msg.includes("ghp_"));
    assert.equal(calls.length, 0);
  });

  it("allows ordinary prose that mentions tokens", async () => {
    const { calls, deps } = harness();
    await postSecurityFinding(
      { ...FINDING, text: "The task-runner skips auth; sk- prefix absent" },
      deps,
    );
    assert.equal(calls.length, 1);
  });
});
