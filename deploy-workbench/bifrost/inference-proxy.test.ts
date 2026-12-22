import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateKeyPairSync, createSign } from "node:crypto";

import {
  MAX_TOKEN_AGE_SECONDS,
  isAllowedForwardPath,
  STRIPPED_REQUEST_HEADERS,
  downstreamHeaders,
  forwardRequestFrom,
  queryStringFrom,
  resolveBifrostKey,
  streamPrefix,
  STREAM_DELIMITER,
  upstreamHeaders,
  PROXY_ALLOWED_PATH_PREFIXES,
  verifyBearerToken,
  type KeyStore,
  type StoredKey,
} from "./inference-proxy-core";
import {
  MINT_AUDIENCE,
  type InferenceIdentitiesDocument,
  type JsonWebKeySet,
} from "./inference-identities";

/**
 * The proxy's decisions: verify the token, resolve the role, get the key,
 * shape the request. No AWS and no network in these.
 */

const NOW = new Date("2026-12-22T12:00:00Z");

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});

const jwks: JsonWebKeySet = {
  keys: [
    {
      kty: "RSA",
      kid: "k1",
      use: "sig",
      alg: "RS256",
      ...publicKey.export({ format: "jwk" }),
    },
  ],
};

const base64url = (value: string | Buffer): string =>
  Buffer.from(value).toString("base64url");

const signToken = (claims: Record<string, unknown>): string => {
  const header = base64url(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const payload = base64url(JSON.stringify(claims));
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
    },
  },
  roles: {
    "github-omni-pr": {
      issuer: ISSUER,
      conditions: [
        { claim: "sub", equals: "repo:thegoodparty/omni:pull_request" },
      ],
      identity: "run_id",
      policy: "workload-default",
      ttl: "2h",
    },
    "agent-example": {
      issuer: ISSUER,
      conditions: [{ claim: "sub", equals: "agent-example" }],
      policy: "workload-default",
      ttl: "24h",
    },
  },
};

const freshClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: MINT_AUDIENCE,
  sub: "repo:thegoodparty/omni:pull_request",
  run_id: "123456",
  iat: Math.floor(NOW.getTime() / 1000) - 60,
  exp: Math.floor(NOW.getTime() / 1000) + 3600,
  ...overrides,
});

const fetcher = async () => jwks;

describe("verifying a bearer token", () => {
  it("resolves a fresh token to its role and derived key name", async () => {
    const verified = await verifyBearerToken({
      token: signToken(freshClaims()),
      document,
      jwksFetcher: fetcher,
      now: NOW,
    });
    assert.equal(verified.identity.roleName, "github-omni-pr");
    assert.equal(verified.identity.keyName, "github-omni-pr:123456");
  });

  it("uses the role name alone when the role derives no identity", async () => {
    const verified = await verifyBearerToken({
      token: signToken(freshClaims({ sub: "agent-example" })),
      document,
      jwksFetcher: fetcher,
      now: NOW,
    });
    assert.equal(verified.identity.keyName, "agent-example");
  });

  it("refuses a token older than the gateway's own ceiling even with a live exp", async () => {
    const stale = signToken(
      freshClaims({
        iat: Math.floor(NOW.getTime() / 1000) - MAX_TOKEN_AGE_SECONDS - 60,
        exp: Math.floor(NOW.getTime() / 1000) + 3600,
      }),
    );
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: stale,
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /too-old/,
    );
  });

  it("refuses a token with no iat", async () => {
    const { iat: _iat, ...withoutIat } = freshClaims();
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: signToken(withoutIat),
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /missing-iat/,
    );
  });

  it("refuses a token whose issuer the document does not name", async () => {
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: signToken(freshClaims({ iss: "https://evil.example" })),
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /issuer is not one the gateway trusts/,
    );
  });

  it("refuses a token with the wrong audience", async () => {
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: signToken(freshClaims({ aud: "someone-else" })),
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /audience-mismatch/,
    );
  });

  it("refuses a token signed with another key", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const header = base64url(JSON.stringify({ alg: "RS256", kid: "k1" }));
    const payload = base64url(JSON.stringify(freshClaims()));
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${payload}`);
    const forged = `${header}.${payload}.${signer
      .sign(other.privateKey)
      .toString("base64url")}`;
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: forged,
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /signature did not verify/,
    );
  });

  it("refuses a valid token no role names", async () => {
    await assert.rejects(
      () =>
        verifyBearerToken({
          token: signToken(freshClaims({ sub: "repo:someone/else:pull_request" })),
          document,
          jwksFetcher: fetcher,
          now: NOW,
        }),
      /no role in the inference identities document matches/,
    );
  });
});

describe("the server-side key store", () => {
  const store = (initial: Record<string, StoredKey>): KeyStore => {
    const map = new Map(Object.entries(initial));
    return {
      get: async (name) => map.get(name) ?? null,
      put: async (name, key) => {
        map.set(name, key);
      },
      delete: async (name) => {
        map.delete(name);
      },
    };
  };

  const identity = {
    roleName: "github-omni-pr",
    role: document.roles["github-omni-pr"],
    policy: document.policies["workload-default"],
    keyName: "github-omni-pr:123456",
  };

  it("returns a live stored key without minting", async () => {
    let minted = 0;
    const result = await resolveBifrostKey({
      identity,
      store: store({
        [identity.keyName]: {
          value: "sk-bf-stored",
          expiresAt: "2026-12-22T14:30:00Z",
        },
      }),
      mint: async () => {
        minted += 1;
        return { value: "sk-bf-new", action: "created" };
      },
      now: NOW,
    });
    assert.equal(result.key.value, "sk-bf-stored");
    assert.equal(result.action, "stored");
    assert.equal(minted, 0);
  });

  it("mints and stores a key when none is stored", async () => {
    const s = store({});
    const result = await resolveBifrostKey({
      identity,
      store: s,
      mint: async () => ({ value: "sk-bf-new", action: "created" }),
      now: NOW,
    });
    assert.equal(result.key.value, "sk-bf-new");
    assert.equal(result.action, "created");
    assert.deepEqual(await s.get(identity.keyName), {
      value: "sk-bf-new",
      expiresAt: "2026-12-22T14:00:00Z",
    });
  });

  it("re-mints when the stored key has expired", async () => {
    let minted = 0;
    const result = await resolveBifrostKey({
      identity,
      store: store({
        [identity.keyName]: {
          value: "sk-bf-old",
          expiresAt: "2026-12-22T11:59:00Z",
        },
      }),
      mint: async () => {
        minted += 1;
        return { value: "sk-bf-new", action: "reactivated" };
      },
      now: NOW,
    });
    assert.equal(result.key.value, "sk-bf-new");
    assert.equal(result.action, "reactivated");
    assert.equal(minted, 1);
  });
});

describe("shaping the proxied request", () => {
  it("reads the path from the greedy proxy parameter when present", () => {
    const request = forwardRequestFrom({
      httpMethod: "POST",
      path: "/prod/v1/chat/completions",
      pathParameters: { proxy: "/v1/chat/completions" },
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: "{}",
      isBase64Encoded: false,
    });
    assert.equal(request?.path, "/v1/chat/completions");
    assert.equal(request?.method, "POST");
    assert.equal(request?.body, "{}");
  });

  it("rebuilds repeated query parameters from the multi map", () => {
    assert.equal(
      queryStringFrom({
        multiValueQueryStringParameters: { tag: ["a", "b"], q: ["x"] },
      }),
      "tag=a&tag=b&q=x",
    );
  });

  it("swaps the caller's credential for the Bifrost key and keeps nothing that could leak it", () => {
    const outgoing = upstreamHeaders(
      {
        authorization: "Bearer caller-token",
        "x-api-key": "caller-key",
        "x-bf-vk": "caller-vk",
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      "sk-bf-server-key",
    );
    assert.equal(outgoing.authorization, "Bearer sk-bf-server-key");
    assert.equal(outgoing["content-type"], "application/json");
    assert.equal(outgoing["anthropic-version"], "2023-06-01");
    assert.equal(outgoing["x-api-key"], undefined);
    assert.equal(outgoing["x-bf-vk"], undefined);
    for (const name of STRIPPED_REQUEST_HEADERS) {
      if (name === "authorization") continue;
      assert.equal(outgoing[name], undefined, `${name} should be stripped`);
    }
  });

  it("drops the hop's framing headers from the response", () => {
    const headers = downstreamHeaders({
      "content-type": "text/event-stream",
      "transfer-encoding": "chunked",
      "content-length": "42",
      "x-request-id": "abc",
    });
    assert.deepEqual(headers, {
      "content-type": "text/event-stream",
      "x-request-id": "abc",
    });
  });

  it("drops content-encoding, which fetch has already undone, and asks upstream for none", () => {
    const headers = downstreamHeaders({
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    assert.equal(headers["content-encoding"], undefined);
    const outgoing = upstreamHeaders(
      { "accept-encoding": "gzip, br", "content-type": "application/json" },
      "sk-bf-key",
    );
    assert.equal(outgoing["accept-encoding"], undefined);
  });

  it("writes the metadata block, eight null bytes, then the payload", () => {
    const prefix = streamPrefix({ statusCode: 200, headers: { a: "b" } });
    assert.equal(prefix, `${JSON.stringify({ statusCode: 200, headers: { a: "b" } })}${STREAM_DELIMITER}`);
    assert.equal(STREAM_DELIMITER.length, 8);
  });
});

describe("the proxy's path allowlist", () => {
  it("admits the five inference prefixes and /health", () => {
    for (const path of [
      "/v1/chat/completions",
      "/anthropic/v1/messages",
      "/openai/v1/responses",
      "/genai/v1beta/models/gemini:generateContent",
      "/cursor/chat/completions",
      "/health",
    ]) {
      assert.equal(isAllowedForwardPath(path), true, path);
    }
  });

  it("refuses admin, metrics and every other path, including encoded traversal", () => {
    for (const path of [
      "/metrics",
      "/api/governance/virtual-keys",
      "/",
      "/v1",
      "/v1/../api/governance/virtual-keys",
      "/v1/%2e%2e/metrics",
      "/v1/%2e%2e/api/governance/virtual-keys",
      "/v1/%252e%252e/metrics",
      "/v1/.%2e/metrics",
      "/v1/%2e./metrics",
      "/v1/x\\..\\..\\metrics",
      "/oauth2/start",
      "/health/extra",
    ]) {
      assert.equal(isAllowedForwardPath(path), false, path);
    }
  });

  it("checks the path before any query string", () => {
    assert.equal(isAllowedForwardPath("/v1/models?foo=bar"), true);
    assert.equal(isAllowedForwardPath("/metrics?foo=/v1/x"), false);
  });

  it("matches the prefixes ingress.ts sends straight to Bifrost", () => {
    const ingress = readFileSync(
      resolve(__dirname, "../ingress.ts"),
      "utf8",
    );
    const block = /INFERENCE_PATH_PATTERNS = \[([\s\S]*?)\] as const/.exec(ingress);
    assert.ok(block, "INFERENCE_PATH_PATTERNS not found in ingress.ts");
    const patterns = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    // Each ingress "/x/*" is the proxy's "/x/" prefix.
    assert.deepEqual(
      [...PROXY_ALLOWED_PATH_PREFIXES].sort(),
      patterns.map((p) => p.replace(/\*$/, "")).sort(),
    );
  });
});
