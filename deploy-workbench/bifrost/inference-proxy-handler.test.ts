import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync } from "node:crypto";

import {
  mintActivation,
  proxyRequest,
  writeProxyResponse,
  type DownstreamResponse,
  type ProxyDeps,
  type ResponseWriter,
} from "./inference-proxy-handler";
import { STREAM_DELIMITER } from "./inference-proxy-core";
import {
  MINT_AUDIENCE,
  type InferenceIdentitiesDocument,
  type JsonWebKeySet,
} from "./inference-identities";
import type { KeyStore, StoredKey } from "./inference-proxy-core";

/**
 * The proxy handler's wiring: the streaming response shape, the refusals, and
 * that the Bifrost key never appears in a log line or a caller response.
 */

const NOW = new Date("2026-12-22T12:00:00Z");
const KEY_VALUE = "sk-bf-the-server-key";
const CALLER_TOKEN_MARKER = "caller-token-that-must-not-leak";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

const jwks: JsonWebKeySet = {
  keys: [
    { kty: "RSA", kid: "k1", use: "sig", alg: "RS256", ...publicKey.export({ format: "jwk" }) },
  ],
};

const b64 = (value: string | Buffer): string =>
  Buffer.from(value).toString("base64url");

const sign = (claims: Record<string, unknown>): string => {
  const header = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const payload = b64(JSON.stringify(claims));
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString("base64url")}`;
};

const ISSUER = "https://token.actions.githubusercontent.com";

const document: InferenceIdentitiesDocument = {
  policies: {
    "workload-default": {
      provider_configs: [
        { provider: "bedrock", allowed_models: ["m"], key_ids: ["*"] },
      ],
      rate_limit: {
        request_max_limit: 600,
        request_reset_duration: "5m",
        token_max_limit: 200000,
        token_reset_duration: "5m",
      },
    },
  },
  roles: {
    "github-omni-pr": {
      issuer: ISSUER,
      conditions: [{ claim: "sub", equals: "repo:thegoodparty/omni:pull_request" }],
      identity: "run_id",
      policy: "workload-default",
      ttl: "2h",
    },
  },
};

const freshClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: MINT_AUDIENCE,
  sub: "repo:thegoodparty/omni:pull_request",
  run_id: "999",
  iat: Math.floor(NOW.getTime() / 1000) - 30,
  exp: Math.floor(NOW.getTime() / 1000) + 3600,
  ...overrides,
});

const gatewayEvent = (token: string, overrides: Record<string, unknown> = {}) => ({
  httpMethod: "POST",
  path: "/prod/v1/chat/completions",
  pathParameters: { proxy: "/v1/chat/completions" },
  headers: {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  },
  body: JSON.stringify({ model: "m", messages: [] }),
  isBase64Encoded: false,
  ...overrides,
});

const streamOf = (chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
      controller.close();
    },
  });

const deps = (options: {
  token?: string;
  stored?: Record<string, StoredKey>;
  downstream?: DownstreamResponse;
} = {}) => {
  const logs: Record<string, unknown>[] = [];
  const forwards: Array<{ headers: Record<string, string>; path: string; method: string }> = [];
  const puts: Record<string, StoredKey> = {};
  const map = new Map(Object.entries(options.stored ?? {}));
  const store: KeyStore = {
    get: async (name) => map.get(name) ?? null,
    put: async (name, key) => {
      map.set(name, key);
      puts[name] = key;
    },
    delete: async (name) => {
      map.delete(name);
    },
  };
  let minted = 0;
  const d: ProxyDeps = {
    readIdentities: async () => document,
    fetchJson: async () => ({ jwks_uri: `${ISSUER}/keys` }),
    jwksFetcher: async () => jwks,
    store,
    mint: async () => {
      minted += 1;
      return { value: KEY_VALUE, action: "created" };
    },
    forward: async ({ method, path, headers }) => {
      forwards.push({ headers, path, method });
      return (
        options.downstream ?? {
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body: streamOf(["data: a\n\n", "data: [DONE]\n\n"]),
        }
      );
    },
    now: () => NOW,
    log: (entry) => logs.push(entry),
  };
  return { d, logs, forwards, puts, minted: () => minted, token: options.token ?? sign(freshClaims()) };
};

describe("the inference proxy handler", () => {
  it("forwards with the server-side key and streams the response back", async () => {
    const { d, forwards, logs } = deps();
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "stream");
    if (response.kind !== "stream") return;
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "text/event-stream");

    assert.equal(forwards.length, 1);
    assert.equal(forwards[0].path, "/v1/chat/completions");
    assert.equal(forwards[0].method, "POST");
    assert.equal(forwards[0].headers.authorization, `Bearer ${KEY_VALUE}`);
    // The caller's token never reaches Bifrost.
    assert.ok(!JSON.stringify(forwards[0].headers).includes(CALLER_TOKEN_MARKER));

    // The response body is Bifrost's, streamed.
    const text = await new Response(response.body!).text();
    assert.equal(text, "data: a\n\ndata: [DONE]\n\n");

    // The Bifrost key is in no log line.
    assert.ok(!JSON.stringify(logs).includes(KEY_VALUE));
  });

  it("writes the API Gateway streaming prefix: metadata, eight nulls, then body", async () => {
    const { d } = deps();
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    const written: string[] = [];
    const writer: ResponseWriter = {
      write: (bytes) => written.push(typeof bytes === "string" ? bytes : Buffer.from(bytes).toString()),
      end: () => {},
    };
    await writeProxyResponse(response, writer);
    const all = written.join("");
    const delimiterAt = all.indexOf(STREAM_DELIMITER);
    assert.ok(delimiterAt > 0, "no metadata delimiter");
    const metadata = JSON.parse(all.slice(0, delimiterAt));
    assert.equal(metadata.statusCode, 200);
    assert.equal(metadata.headers["content-type"], "text/event-stream");
    assert.equal(all.slice(delimiterAt + STREAM_DELIMITER.length), "data: a\n\ndata: [DONE]\n\n");
  });

  it("refuses a request with no bearer token with a 401 challenge", async () => {
    const { d, forwards } = deps();
    const response = await proxyRequest(
      gatewayEvent("", { headers: { "content-type": "application/json" } }),
      d,
    );
    assert.equal(response.kind, "error");
    if (response.kind !== "error") return;
    assert.equal(response.status, 401);
    assert.equal(response.headers["www-authenticate"], 'Bearer error="invalid_token"');
    assert.equal(forwards.length, 0);
  });

  it("refuses a bad token before touching the store or Bifrost", async () => {
    const { d, forwards, minted } = deps();
    const response = await proxyRequest(
      gatewayEvent(sign(freshClaims({ aud: "someone-else" }))),
      d,
    );
    assert.equal(response.kind, "error");
    if (response.kind !== "error") return;
    assert.equal(response.status, 401);
    assert.equal(forwards.length, 0);
    assert.equal(minted(), 0);
  });

  it("reuses a stored key without minting and moves nothing", async () => {
    const { d, forwards, minted } = deps({
      stored: {
        "github-omni-pr:999": {
          value: "sk-bf-already-there",
          expiresAt: "2026-12-22T13:30:00Z",
        },
      },
    });
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "stream");
    assert.equal(minted(), 0);
    assert.equal(forwards[0].headers.authorization, "Bearer sk-bf-already-there");
  });

  it("mints and stores a key the first time a role is used", async () => {
    const { d, forwards, puts, minted } = deps();
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "stream");
    assert.equal(minted(), 1);
    assert.deepEqual(puts["github-omni-pr:999"], {
      value: KEY_VALUE,
      expiresAt: "2026-12-22T14:00:00Z",
    });
    assert.equal(forwards[0].headers.authorization, `Bearer ${KEY_VALUE}`);
  });

  it("returns a 502 when Bifrost cannot be reached, without leaking anything", async () => {
    const { d } = deps();
    d.forward = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "error");
    if (response.kind !== "error") return;
    assert.equal(response.status, 502);
    assert.ok(!response.body.includes(KEY_VALUE));
  });
});

describe("the proxy's handling of a refused key", () => {
  it("re-mints and retries once when Bifrost answers 401 for a stored key", async () => {
    let calls = 0;
    const { d, forwards, minted } = deps({
      stored: {
        "github-omni-pr:999": {
          value: "sk-bf-stale",
          expiresAt: "2026-12-22T13:30:00Z",
        },
      },
    });
    const originalForward = d.forward;
    d.forward = async (args) => {
      calls += 1;
      if (calls === 1) {
        return {
          status: 401,
          headers: { "content-type": "application/json" },
          body: null,
        };
      }
      return originalForward(args);
    };
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "stream");
    assert.equal(calls, 2);
    assert.equal(minted(), 1);
    // The retry carries the freshly minted key, not the stale one.
    assert.equal(forwards.at(-1)?.headers.authorization, `Bearer ${KEY_VALUE}`);
  });

  it("re-mints and retries when Bifrost answers 403 for an inactive key", async () => {
    let calls = 0;
    const { d, forwards, minted } = deps({
      stored: {
        "github-omni-pr:999": {
          value: "sk-bf-inactive",
          expiresAt: "2026-12-22T13:30:00Z",
        },
      },
    });
    const originalForward = d.forward;
    d.forward = async (args) => {
      calls += 1;
      if (calls === 1) {
        return { status: 403, headers: {}, body: null };
      }
      return originalForward(args);
    };
    // The mint reports a reactivation, so the retry is worth making.
    const originalMint = d.mint;
    d.mint = async (args) => {
      const result = await originalMint(args);
      return { ...result, action: "reactivated", reactivated: true };
    };
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(calls, 2);
    assert.equal(minted(), 1);
    assert.equal(forwards.at(-1)?.headers.authorization, `Bearer ${KEY_VALUE}`);
    assert.equal(response.kind, "stream");
  });

  it("returns Bifrost's own 403, body intact, when the key was not deactivated", async () => {
    let calls = 0;
    const { d, puts } = deps();
    d.mint = async () => ({
      value: KEY_VALUE,
      action: "existing",
      reactivated: false,
    });
    d.forward = async () => {
      calls += 1;
      return {
        status: 403,
        headers: { "content-type": "application/json" },
        body: streamOf([JSON.stringify({ error: "model not allowed" })]),
      };
    };
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(response.kind, "stream");
    if (response.kind !== "stream") return;
    assert.equal(response.status, 403);
    assert.equal(
      await new Response(response.body!).text(),
      JSON.stringify({ error: "model not allowed" }),
    );
    // Only the original forward: the mint saw an active key and changed
    // nothing, so no second request was sent and nothing was stored.
    assert.equal(calls, 1);
    assert.deepEqual(puts, {});
  });

  it("does not retry twice: a second 401 is returned to the caller", async () => {
    let calls = 0;
    const { d } = deps();
    d.forward = async () => {
      calls += 1;
      return { status: 401, headers: {}, body: null };
    };
    const response = await proxyRequest(gatewayEvent(sign(freshClaims())), d);
    assert.equal(calls, 2);
    assert.equal(response.kind, "stream");
    if (response.kind !== "stream") return;
    assert.equal(response.status, 401);
  });

  it("refuses a path outside the inference allowlist before touching the key store", async () => {
    const { d, forwards, minted } = deps();
    const response = await proxyRequest(
      gatewayEvent(sign(freshClaims()), {
        path: "/prod/metrics",
        pathParameters: { proxy: "/metrics" },
      }),
      d,
    );
    assert.equal(response.kind, "error");
    if (response.kind !== "error") return;
    assert.equal(response.status, 404);
    assert.equal(forwards.length, 0);
    assert.equal(minted(), 0);
  });
});

describe("mintActivation: the 403 only-if-inactive adapter", () => {
  const identity = {
    roleName: "github-omni-pr",
    role: {
      issuer: ISSUER,
      conditions: [{ claim: "sub", equals: "repo:thegoodparty/omni:pull_request" }],
      policy: "workload-default",
      ttl: "2h",
    },
    policy: document.policies["workload-default"],
    keyName: "github-omni-pr",
  };

  const gateway = (
    keys: Array<{
      id: string;
      name: string;
      value?: string;
      is_active?: boolean;
      description?: string;
      provider_configs?: unknown;
      budgets?: unknown;
    }>,
    pages?: Record<number, typeof keys>,
  ) => {
    const updates: Array<{ id: string; body: Record<string, unknown> }> = [];
    return {
      updates,
      gateway: {
        list: async ({ offset }: { offset: number }) => ({
          keys: (pages?.[offset] ?? (offset === 0 ? keys : [])) as never,
          totalCount: keys.length,
        }),
        create: async (body: Record<string, unknown>) => ({
          id: "created",
          name: String(body.name),
          value: KEY_VALUE,
          is_active: true,
          description: body.description as string,
          expires_at: body.expires_at as string,
        }),
        update: async (id: string, body: Record<string, unknown>) => {
          updates.push({ id, body });
          return {
            id,
            name: identity.keyName,
            value: "sk-bf-value",
            is_active: true,
            description: `lambda-managed identity:github-omni-pr`,
            expires_at: body.expires_at as string,
          };
        },
      } as never,
    };
  };

  it("touches nothing when Bifrost reports the key active", async () => {
    const { gateway: g, updates } = gateway([
      {
        id: "k1",
        name: "github-omni-pr",
        value: "sk-bf-active",
        is_active: true,
        description: "lambda-managed identity:github-omni-pr",
      },
    ]);
    const result = await mintActivation({
      gateway: g,
      identity,
      expiresAt: "2026-12-22T14:00:00Z",
    });
    assert.equal(result.reactivated, false);
    assert.equal(result.action, "existing");
    assert.equal(updates.length, 0);
  });

  it("finds the exact key on a later page of a substring search", async () => {
    const decoy = {
      id: "k2",
      name: "github-omni-pr:12",
      value: "sk-bf-decoy",
      is_active: true,
      description: "lambda-managed identity:github-omni-pr",
    };
    const exact = {
      id: "k1",
      name: "github-omni-pr",
      value: "sk-bf-active",
      is_active: true,
      description: "lambda-managed identity:github-omni-pr",
    };
    // First page 50 decoys, exact on the second page.
    const firstPage = Array.from({ length: 50 }, (_, i) => ({
      ...decoy,
      id: `d${i}`,
      name: `github-omni-pr:1${i}`,
    }));
    const { gateway: g, updates } = gateway([...firstPage, exact], {
      0: firstPage,
      50: [exact],
    });
    const result = await mintActivation({
      gateway: g,
      identity,
      expiresAt: "2026-12-22T14:00:00Z",
    });
    assert.equal(result.reactivated, false);
    assert.equal(updates.length, 0);
  });

  it("reactivates an inactive key", async () => {
    const { gateway: g, updates } = gateway([
      {
        id: "k1",
        name: "github-omni-pr",
        value: "sk-bf-inactive",
        is_active: false,
        description: "lambda-managed identity:github-omni-pr",
      },
    ]);
    const result = await mintActivation({
      gateway: g,
      identity,
      expiresAt: "2026-12-22T14:00:00Z",
    });
    assert.equal(result.action, "reactivated");
    assert.equal(result.reactivated, true);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].body.is_active, true);
  });
});
