/**
 * The inference proxy Lambda's entrypoint: the thin AWS shell around
 * `inference-proxy-core.ts`.
 *
 * On one request it: reads the bearer JWT off the API Gateway REST v1 event,
 * verifies it and resolves the role (`verifyBearerToken`), gets the role's
 * Bifrost key from DynamoDB and mints it at the role's policy if absent or
 * expired (`resolveBifrostKey`), then forwards the request to Bifrost with that
 * key in the Authorization header and streams the response back.
 *
 * The caller never sees the Bifrost key. No log line carries it, the same rule
 * the mint kept (decision 3 of `docs/bifrost-virtual-keys.md`).
 *
 * API Gateway REST's `responseTransferMode: STREAM` is what makes this
 * possible: the Lambda writes a JSON metadata block, eight null bytes, then
 * the raw body, and each chunk from Bifrost is forwarded as it arrives. An HTTP
 * API (or any buffered integration) cannot do that, and a harness streaming
 * tokens needs it.
 */

import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

import {
  createJwksFetcher,
  type InferenceIdentitiesDocument,
  type JsonWebKeySet,
} from "./inference-identities";
import {
  INVALID_TOKEN_CHALLENGE,
  downstreamHeaders,
  forwardRequestFrom,
  isAllowedForwardPath,
  resolveBifrostKey,
  streamPrefix,
  upstreamHeaders,
  verifyBearerToken,
  type KeyStore,
  type RestProxyEvent,
  type StoredKey,
  type VerifiedIdentity,
} from "./inference-proxy-core";
import {
  MintFailure,
  listExactKey,
  mintIdentityKey,
  type VirtualKeyGateway,
} from "./vk-mint-core";
import { createBifrostGateway } from "./vk-mint-handler";

export const PROXY_SETUP_TOKEN_JSON_KEY = "BIFROST_SETUP_TOKEN";

const AWS_REGION = process.env.AWS_REGION ?? "us-west-2";

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

/** The DynamoDB item shape for one key: `pk` is the derived key name. */
export type KeyRecord = {
  pk: string;
  value: string;
  expiresAt: string | null;
  updatedAt: string;
};

export const KEY_TABLE_PK = "pk";

/**
 * The server-side key store over one DynamoDB table.
 *
 * `pk` is the derived key name (`{role}` or `{role}:{identity}`, lowercased),
 * so a lookup is one GetItem and the table holds exactly the identity names the
 * document can produce. `value` is the secret and nothing here logs it.
 */
export const createKeyStore = (args: {
  client: DynamoDBDocumentClient;
  tableName: string;
  now: () => Date;
}): KeyStore => {
  const { client, tableName, now } = args;
  return {
    get: async (keyName) => {
      const response = await client.send(
        new GetCommand({
          TableName: tableName,
          Key: { [KEY_TABLE_PK]: keyName },
        }),
      );
      const item = response.Item;
      if (!item || typeof item.value !== "string") return null;
      return {
        value: item.value,
        expiresAt:
          typeof item.expiresAt === "string" ? item.expiresAt : null,
      } satisfies StoredKey;
    },
    put: async (keyName, key) => {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            [KEY_TABLE_PK]: keyName,
            value: key.value,
            expiresAt: key.expiresAt,
            updatedAt: now().toISOString(),
          } satisfies KeyRecord,
        }),
      );
    },
    delete: async (keyName) => {
      await client.send(
        new DeleteCommand({
          TableName: tableName,
          Key: { [KEY_TABLE_PK]: keyName },
        }),
      );
    },
  };
};

/** A Bifrost response: status, headers, and the body as a byte stream. */
export type DownstreamResponse = {
  status: number;
  headers: Record<string, string>;
  body: ReadableStream<Uint8Array> | null;
};

/** The Lambda response stream API Gateway's STREAM mode writes into. */
export type ResponseWriter = {
  write: (bytes: Uint8Array | string) => void;
  end: () => void;
};

/** Everything the handler needs, injected so a test drives it without AWS. */
export type ProxyDeps = {
  readIdentities: () => Promise<InferenceIdentitiesDocument>;
  /** Fetches an issuer's discovery document or JWKS. */
  fetchJson: (url: string) => Promise<unknown>;
  /** The JWKS cache; module-scoped in the real handler. */
  jwksFetcher: (
    issuer: string,
    options?: { force?: boolean },
  ) => Promise<JsonWebKeySet>;
  /** The server-side key store. */
  store: KeyStore;
  /** Mints a key through the gateway and returns its value. */
  mint: (args: {
    identity: VerifiedIdentity["identity"];
    expiresAt: string;
    onlyIfInactive?: boolean;
  }) => Promise<{
    value: string;
    action: "created" | "reactivated" | "existing";
    reactivated?: boolean;
  }>;
  /** Forwards one request to Bifrost, streaming the response body. */
  forward: (args: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: string | undefined;
  }) => Promise<DownstreamResponse>;
  now: () => Date;
  log: (entry: Record<string, unknown>) => void;
};

export type ProxyResponse =
  | {
      kind: "stream";
      status: number;
      headers: Record<string, string>;
      body: ReadableStream<Uint8Array> | null;
    }
  | {
      kind: "error";
      status: number;
      headers: Record<string, string>;
      body: string;
    };

/** The bearer JWT out of an API Gateway REST v1 event's headers. */
export const bearerFromEvent = (event: unknown): string | undefined => {
  if (typeof event !== "object" || event === null) return undefined;
  const headers = (event as { headers?: unknown }).headers;
  const multi = (event as { multiValueHeaders?: unknown }).multiValueHeaders;
  const values: string[] = [];
  const collect = (source: unknown): void => {
    if (typeof source !== "object" || source === null) return;
    for (const [name, value] of Object.entries(source)) {
      if (name.toLowerCase() !== "authorization") continue;
      if (typeof value === "string") values.push(value);
      else if (Array.isArray(value))
        for (const entry of value)
          if (typeof entry === "string") values.push(entry);
    }
  };
  collect(headers);
  collect(multi);
  for (const value of values) {
    const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
    if (match) return match[1];
  }
  return undefined;
};

const jsonError = (
  status: number,
  error: string,
  extraHeaders: Record<string, string> = {},
): ProxyResponse => ({
  kind: "error",
  status,
  headers: { "content-type": "application/json", ...extraHeaders },
  body: JSON.stringify({ error }),
});

/**
 * The proxy's decision for one event: verify, resolve the key, forward.
 *
 * Returns a stream response on success or an error response on any refusal, so
 * the entrypoint's only job is to write whichever it got. Nothing touches
 * DynamoDB or Bifrost until the token has verified and a role has matched.
 */
export const proxyRequest = async (
  event: unknown,
  deps: ProxyDeps,
): Promise<ProxyResponse> => {
  const token = bearerFromEvent(event);
  if (!token) {
    const challenge: Record<string, string> = {
      "www-authenticate": INVALID_TOKEN_CHALLENGE,
    };
    return jsonError(401, "a bearer token is required", challenge);
  }

  let identities: InferenceIdentitiesDocument;
  try {
    identities = await deps.readIdentities();
  } catch {
    return jsonError(500, "could not read the inference identities document");
  }

  let verified: VerifiedIdentity;
  try {
    verified = await verifyBearerToken({
      token,
      document: identities,
      jwksFetcher: deps.jwksFetcher,
      now: deps.now(),
    });
  } catch (error) {
    if (error instanceof MintFailure) {
      deps.log({
        event: "inference-proxy",
        outcome: "refused",
        reason: error.code,
      });
      const challenge: Record<string, string> = {};
      if (error.status === 401) {
        challenge["www-authenticate"] = INVALID_TOKEN_CHALLENGE;
      }
      return jsonError(error.status, error.message, challenge);
    }
    deps.log({ event: "inference-proxy", outcome: "failed", reason: "verify" });
    return jsonError(500, "could not verify the token");
  }

  const request = forwardRequestFrom((event ?? {}) as RestProxyEvent);
  if (!request) {
    return jsonError(401, "the request could not be read");
  }
  // Only the inference prefixes and /health may reach Bifrost without the
  // ALB's oauth2-proxy; the proxy must not be a second way to the raw task
  // port (`/metrics`, the dashboard, `/api/*`).
  if (!isAllowedForwardPath(request.path)) {
    deps.log({
      event: "inference-proxy",
      outcome: "refused",
      reason: "path-not-allowed",
    });
    return jsonError(404, "this path is not served through the proxy");
  }

  let key: StoredKey;
  let action: string;
  try {
    const resolved = await resolveBifrostKey({
      identity: verified.identity,
      store: deps.store,
      mint: deps.mint,
      now: deps.now(),
    });
    key = resolved.key;
    action = resolved.action;
  } catch (error) {
    const reason =
      error instanceof MintFailure ? error.code : "key-unavailable";
    deps.log({
      event: "inference-proxy",
      outcome: "failed",
      reason,
      role: verified.identity.roleName,
      keyName: verified.identity.keyName,
    });
    if (error instanceof MintFailure) {
      return jsonError(error.status, error.message);
    }
    return jsonError(502, "could not resolve a Bifrost key");
  }

  let downstream: DownstreamResponse;
  try {
    downstream = await deps.forward({
      method: request.method,
      path: request.path,
      headers: upstreamHeaders(request.headers, key.value),
      body: request.body,
    });
  } catch {
    deps.log({
      event: "inference-proxy",
      outcome: "failed",
      reason: "gateway-unavailable",
      role: verified.identity.roleName,
      keyName: verified.identity.keyName,
    });
    return jsonError(502, "could not reach the gateway");
  }

  // A 401 from Bifrost is a missing key: the stored copy is dead (deleted or
  // reset outside the proxy). Drop it, mint a fresh one, retry once.
  //
  // A 403 is ambiguous: Bifrost refuses an *inactive* key with 403, and it
  // also refuses a model or provider the key is not allowed with 403. So the
  // 403 is not treated as "the key is dead" up front. The buffered answer is
  // kept, the key is force-minted (the mint reactivates an inactive key and
  // reports `reactivated`; an already-active key reports `existing`), and the
  // retry only happens when the key really was reactivated. Otherwise the
  // caller gets Bifrost's own 403, body intact: a model-denied request must
  // not look like a key problem, and must not rewrite the stored key.
  // Never more than one retry.
  if (downstream.status === 401) {
    await downstream.body?.cancel().catch(() => {});
    try {
      await deps.store.delete(verified.identity.keyName);
    } catch {
      deps.log({
        event: "inference-proxy",
        outcome: "failed",
        reason: "key-store-delete",
        role: verified.identity.roleName,
        keyName: verified.identity.keyName,
      });
    }
    let retryKey: StoredKey;
    try {
      const resolved = await resolveBifrostKey({
        identity: verified.identity,
        store: deps.store,
        mint: deps.mint,
        now: deps.now(),
        forceMint: true,
      });
      retryKey = resolved.key;
      action = resolved.action;
    } catch {
      return jsonError(401, "the gateway refused the key and it could not be re-minted");
    }
    try {
      downstream = await deps.forward({
        method: request.method,
        path: request.path,
        headers: upstreamHeaders(request.headers, retryKey.value),
        body: request.body,
      });
    } catch {
      return jsonError(502, "could not reach the gateway");
    }
    key = retryKey;
  } else if (downstream.status === 403) {
    const buffered = downstream.body ? await new Response(downstream.body).text() : "";
    let retryKey: StoredKey | undefined;
    try {
      const resolved = await resolveBifrostKey({
        identity: verified.identity,
        store: deps.store,
        mint: deps.mint,
        now: deps.now(),
        mintIfInactive: true,
      });
      if (resolved.action === "reactivated" || resolved.action === "created") {
        retryKey = resolved.key;
        action = resolved.action;
      }
    } catch {
      retryKey = undefined;
    }
    if (retryKey) {
      try {
        downstream = await deps.forward({
          method: request.method,
          path: request.path,
          headers: upstreamHeaders(request.headers, retryKey.value),
          body: request.body,
        });
        key = retryKey;
      } catch {
        return jsonError(502, "could not reach the gateway");
      }
    } else {
      // Not a key problem: hand Bifrost's own 403 back, body included.
      return {
        kind: "stream",
        status: 403,
        headers: downstreamHeaders(downstream.headers),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(buffered));
            controller.close();
          },
        }),
      };
    }
  }

  deps.log({
    event: "inference-proxy",
    outcome: "forwarded",
    role: verified.identity.roleName,
    keyName: verified.identity.keyName,
    keyAction: action,
    status: downstream.status,
  });

  return {
    kind: "stream",
    status: downstream.status,
    headers: downstreamHeaders(downstream.headers),
    body: downstream.body,
  };
};

/** Write one proxy result to API Gateway's response stream. */
export const writeProxyResponse = async (
  response: ProxyResponse,
  writer: ResponseWriter,
): Promise<void> => {
  const metadata =
    response.kind === "error"
      ? { statusCode: response.status, headers: response.headers }
      : {
          statusCode: response.status,
          headers: { ...response.headers, "transfer-encoding": "chunked" },
        };
  writer.write(streamPrefix(metadata));

  if (response.kind === "error") {
    writer.write(response.body);
    writer.end();
    return;
  }
  if (!response.body) {
    writer.end();
    return;
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) writer.write(value);
    }
  } finally {
    reader.releaseLock();
  }
  writer.end();
};

/**
 * The streaming Lambda entrypoint.
 *
 * `awslambda.streamifyResponse` is the Node runtime's built-in streaming API;
 * it is declared ambiently by the runtime, not by `@types/node`, so the cast
 * below is the one place it is named.
 */
type StreamifyResponse = (
  handler: (
    event: unknown,
    responseStream: ResponseWriter,
    context: unknown,
  ) => Promise<void>,
) => (event: unknown, context: unknown) => Promise<void>;

const awslambda = (
  globalThis as { awslambda?: { streamifyResponse?: StreamifyResponse } }
).awslambda;

export const buildStreamingHandler =
  (deps: ProxyDeps) =>
  async (event: unknown, responseStream: ResponseWriter): Promise<void> => {
    const response = await proxyRequest(event, deps);
    await writeProxyResponse(response, responseStream);
  };

/** Real deps: clients built per call, the identities cache module-scoped. */
const IDENTITIES_CACHE_TTL_MS = 60 * 1000;
let identitiesCache:
  | { at: number; value: InferenceIdentitiesDocument }
  | undefined;

const defaultFetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`fetch ${url} answered ${response.status}`);
  return (await response.json()) as unknown;
};

const defaultJwksFetcher = createJwksFetcher({
  now: () => Date.now(),
  fetchJson: defaultFetchJson,
});

const readSetupToken = async (): Promise<string> => {
  const secrets = new SecretsManagerClient({ region: AWS_REGION });
  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: requireEnv("SETUP_TOKEN_SECRET_NAME") }),
  );
  const raw = response.SecretString;
  if (!raw) throw new Error("the setup-token secret has no string value");
  const parsed: unknown = JSON.parse(raw);
  const token =
    typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)[
          process.env.SETUP_TOKEN_SECRET_JSON_KEY ?? PROXY_SETUP_TOKEN_JSON_KEY
        ]
      : undefined;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("the setup-token secret has no BIFROST_SETUP_TOKEN");
  }
  return token;
};

/** One request to Bifrost, returned as a streaming response. */
export const forwardToBifrost = async (args: {
  baseUrl: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
}): Promise<DownstreamResponse> => {
  const url = `${args.baseUrl.replace(/\/+$/, "")}${args.path}`;
  const response = await fetch(url, {
    method: args.method,
    headers: args.headers,
    body: args.body === undefined ? undefined : args.body,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  return {
    status: response.status,
    headers,
    body: response.body as ReadableStream<Uint8Array> | null,
  };
};

/**
 * Mint (or reactivate) a role's key only when Bifrost reports it inactive.
 *
 * A 403 from Bifrost is ambiguous: an inactive key and a disallowed model or
 * provider are both 403. This reads the exact key (paging the substring
 * search the way the mint does, so a name that shares a prefix with others is
 * still found) and touches nothing unless the key is missing or inactive.
 * Returns `reactivated: false` when the key is already active, so the caller
 * knows the 403 was not about the key.
 */
export const mintActivation = async (args: {
  gateway: VirtualKeyGateway;
  identity: VerifiedIdentity["identity"];
  expiresAt: string;
}): Promise<{
  value: string;
  action: "created" | "reactivated" | "existing";
  reactivated?: boolean;
}> => {
  const { gateway, identity, expiresAt } = args;
  const existing = await listExactKey(gateway, identity.keyName);
  if (existing && existing.is_active === true) {
    return {
      value: typeof existing.value === "string" ? existing.value : "",
      action: "existing",
      reactivated: false,
    };
  }
  const result = await mintIdentityKey({
    gateway,
    roleName: identity.roleName,
    keyName: identity.keyName,
    policy: identity.policy,
    expiresAt,
    deleteOnExpire: identity.role.identity !== undefined,
  });
  return {
    value: result.key,
    action: result.action,
    reactivated: result.action !== "existing",
  };
};

/**
 * The deployed Lambda's dependency set, built on the first invocation rather
 * than at module load, so importing this module (in a test, or a bundler) does
 * not read environment variables or construct a client.
 */
const createRealDeps = (): ProxyDeps => ({
  readIdentities: async () => {
    const now = Date.now();
    if (identitiesCache && now - identitiesCache.at < IDENTITIES_CACHE_TTL_MS) {
      return identitiesCache.value;
    }
    const ssm = new SSMClient({ region: AWS_REGION });
    const response = await ssm.send(
      new GetParameterCommand({
        Name: requireEnv("IDENTITIES_PARAMETER_NAME"),
      }),
    );
    const value = response.Parameter?.Value;
    if (!value) throw new Error("IDENTITIES_PARAMETER_NAME has no value");
    const parsed = JSON.parse(value) as InferenceIdentitiesDocument;
    identitiesCache = { at: now, value: parsed };
    return parsed;
  },

  fetchJson: defaultFetchJson,
  jwksFetcher: defaultJwksFetcher,

  store: createKeyStore({
    client: DynamoDBDocumentClient.from(
      new DynamoDBClient({ region: AWS_REGION }),
    ),
    tableName: requireEnv("KEY_TABLE_NAME"),
    now: () => new Date(),
  }),

  mint: async ({ identity, expiresAt, onlyIfInactive }) => {
    const setupToken = await readSetupToken();
    const gateway: VirtualKeyGateway = createBifrostGateway({
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      setupToken,
    });
    if (onlyIfInactive === true) {
      const result = await mintActivation({
        gateway,
        identity,
        expiresAt,
      });
      return result;
    }
    const result = await mintIdentityKey({
      gateway,
      roleName: identity.roleName,
      keyName: identity.keyName,
      policy: identity.policy,
      expiresAt,
      deleteOnExpire: identity.role.identity !== undefined,
    });
    return { value: result.key, action: result.action };
  },

  forward: async ({ method, path, headers, body }) =>
    forwardToBifrost({
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      method,
      path,
      headers,
      body,
    }),

  now: () => new Date(),
  log: (entry) => console.log(JSON.stringify(entry)),
});

let realDeps: ProxyDeps | undefined;
const depsOnce = (): ProxyDeps => {
  realDeps ??= createRealDeps();
  return realDeps;
};

const streamingHandler = (event: unknown, responseStream: ResponseWriter) =>
  buildStreamingHandler(depsOnce())(event, responseStream);

export const handler: (event: unknown, responseStream: ResponseWriter) => Promise<void> =
  (awslambda?.streamifyResponse ?? ((fn: unknown) => fn))(
    streamingHandler,
  ) as (event: unknown, responseStream: ResponseWriter) => Promise<void>;
