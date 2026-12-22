/**
 * The inference proxy's decisions, with no AWS SDK and no network in them.
 *
 * The proxy replaces "mint a key and hand it to the caller": the caller presents
 * only its own identity token to the proxy's hostname
 * (`inference.workbench.goodparty.org`, `inference-proxy.ts`), and this
 * module maps that token to the Bifrost key the request is forwarded with. None
 * of the key ever leaves the server.
 *
 * The shape of one request:
 *
 * 1. **Verify the token** — the same checks the mint's token door runs
 *    (`inference-identities.ts`): the issuer must be one the document names,
 *    the signature must verify against the issuer's JWKS, and `iss`/`aud`/`exp`/
 *    `nbf` must hold. The gateway adds one check of its own: a token older than
 *    the role's own lifetime is refused even if its `exp` is still in the
 *    future, so a credential cannot be replayed for the whole of an
 *    issuer-granted long lifetime.
 * 2. **Resolve the role** — the one role in the document whose issuer and
 *    conditions match. Its policy is what the key carries; its derived name is
 *    what the key is called (`{role}` or `{role}:{identity}`, lowercased).
 * 3. **Get the key** — from the server-side key store (DynamoDB), creating it
 *    at the role's policy if this is the first request for the name. A re-request
 *    with a fresh token moves the key's expiry forward.
 * 4. **Forward** — hand the request to Bifrost with the key swapped into the
 *    header Bifrost expects, streaming the response back.
 *
 * Everything in this file is testable with injected deps. The handler (AWS
 * adapters, streaming plumbing) is `inference-proxy-handler.ts`.
 */

import {
  MINT_AUDIENCE,
  checkJwtClaims,
  configuredIssuers,
  decodeJwt,
  identityExpiry,
  resolveIdentity,
  verifyJwtSignature,
  type InferenceIdentitiesDocument,
  type JsonWebKeySet,
  type ResolvedIdentity,
} from "./inference-identities";
import type { InferencePolicy } from "./inference-identities";
import { MintFailure } from "./vk-mint-core";

/**
 * How old a token may be before the gateway refuses it, regardless of `exp`.
 *
 * The issuer decides how long a token lives; this is a second, independent
 * ceiling on how long the gateway will accept a freshly issued one for. The
 * call's decision: "if Google Workspace gives you an ID token that lasts 12
 * hours, we may actually enforce like a 1 hour time to live on that token".
 * It is the thing that makes the client helper refresh at all, and the
 * offboarding lever that does not depend on an issuer's revocation.
 *
 * Sixty minutes. Short enough that a leaked token is useless within an hour,
 * long enough that an engineer does not log in to Google more than once a
 * normal working day and a workload's job lifetime is unaffected (a workload
 * re-fetches its own token per run).
 */
export const MAX_TOKEN_AGE_SECONDS = 60 * 60;

/**
 * Headers the proxy strips from the inbound request before forwarding.
 *
 * The caller's credential in any form must never reach Bifrost: Bifrost
 * recognises a virtual key in four headers, and a caller that presented its
 * identity token in one of the others would have it forwarded verbatim. The
 * proxy replaces the credential header itself, below.
 */
export const STRIPPED_REQUEST_HEADERS = [
  "authorization",
  // Ask Bifrost for an uncompressed answer: Node's fetch would decompress it
  // anyway, and a compressed stream is one more thing between Bifrost and the
  // caller.
  "accept-encoding",
  "x-api-key",
  "x-bf-vk",
  "x-goog-api-key",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
] as const;

/**
 * The response headers the proxy does not copy back to the caller.
 *
 * A gateway hop adds its own framing headers; echoing them can produce a
 * response with two content-lengths or a stale `transfer-encoding`. Everything
 * else is passed through (the streaming content-type included, because the
 * caller's harness reads it).
 */
export const STRIPPED_RESPONSE_HEADERS = [
  "transfer-encoding",
  "connection",
  "keep-alive",
  "content-length",
  // Node's fetch decompresses the body but leaves the header, so copying it
  // would label plain JSON or SSE as gzip.
  "content-encoding",
  "set-cookie",
  "proxy-authenticate",
] as const;

/**
 * The header the proxy presents the Bifrost key in. `Authorization: Bearer`
 * is the one every Bifrost inference surface accepts (docs/bifrost-gateway.md,
 * "the same key can be used as x-bf-vk, Authorization: Bearer, x-api-key or
 * x-goog-api-key").
 */
export const BIFROST_KEY_HEADER = "authorization";

/**
 * The header and body of the 401 a failed token gets. RFC 6750's
 * `WWW-Authenticate` is what tells a CLI helper its token is stale and it
 * should refresh, rather than treating the refusal as a server fault.
 */
export const INVALID_TOKEN_CHALLENGE = 'Bearer error="invalid_token"';

/**
 * The one identity a verified token resolves to. `keyName` is the store key
 * and the Bifrost key name; `identity` carries the role and policy the key
 * must have.
 */
export type VerifiedIdentity = {
  identity: ResolvedIdentity;
  /** The token's `exp` as a Date, for the log line only. */
  expiresAt: Date;
};

/**
 * The checks a verified token must pass, in the order the caller pays least
 * for: decode, issuer allowlist, signature, claims, then the gateway's own
 * age ceiling, then the role match.
 *
 * Returns the resolved identity or throws a `MintFailure` (the shared type, so
 * one refusal vocabulary covers both the mint and the proxy). Every branch is a
 * refusal before the key store is touched.
 */
export const verifyBearerToken = async (args: {
  token: string;
  document: InferenceIdentitiesDocument;
  jwksFetcher: (
    issuer: string,
    options?: { force?: boolean },
  ) => Promise<JsonWebKeySet>;
  now: Date;
  maxTokenAgeSeconds?: number;
}): Promise<VerifiedIdentity> => {
  const { token, document, jwksFetcher, now } = args;
  const maxTokenAgeSeconds = args.maxTokenAgeSeconds ?? MAX_TOKEN_AGE_SECONDS;

  const decoded = decodeJwt(token);
  if (!decoded) {
    throw new MintFailure("invalid-token", "the bearer token is not a JWT");
  }

  const issuer =
    typeof decoded.payload.iss === "string" ? decoded.payload.iss : undefined;
  if (!issuer || !configuredIssuers(document).includes(issuer)) {
    throw new MintFailure(
      "invalid-token",
      "the token's issuer is not one the gateway trusts",
    );
  }

  let verified = false;
  try {
    verified = verifyJwtSignature(decoded, await jwksFetcher(issuer));
    if (!verified) {
      verified = verifyJwtSignature(
        decoded,
        await jwksFetcher(issuer, { force: true }),
      );
    }
  } catch {
    throw new MintFailure(
      "identities-unavailable",
      "could not read the issuer's signing keys",
    );
  }
  if (!verified) {
    throw new MintFailure("invalid-token", "the token's signature did not verify");
  }

  const claims = checkJwtClaims({
    payload: decoded.payload,
    issuer,
    audience: MINT_AUDIENCE,
    now,
  });
  if (!claims.ok) {
    throw new MintFailure("invalid-token", `token ${claims.reason}`);
  }

  // The gateway's own age ceiling, separate from `exp`. A token with no
  // numeric `iat` cannot prove it is fresh; treat it as stale rather than
  // trusting `exp` alone.
  const issuedAt = decoded.payload.iat;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) {
    throw new MintFailure("invalid-token", "token missing-iat");
  }
  if (issuedAt * 1000 < now.getTime() - maxTokenAgeSeconds * 1000) {
    throw new MintFailure("invalid-token", "token too-old");
  }

  const resolution = resolveIdentity(document, decoded.payload, issuer);
  if (resolution.kind === "none") {
    throw new MintFailure(
      "unknown-identity",
      "no role in the inference identities document matches this token",
    );
  }
  if (resolution.kind === "ambiguous") {
    throw new MintFailure(
      "ambiguous-identity",
      "more than one role matches this token",
    );
  }
  if (resolution.kind === "invalid-key-name") {
    throw new MintFailure(
      "invalid-token",
      "the matched role's identity claim did not produce a usable key name",
    );
  }

  const exp = decoded.payload.exp;
  if (typeof exp !== "number") {
    throw new MintFailure("invalid-token", "token missing-exp");
  }
  return {
    identity: resolution.identity,
    expiresAt: new Date(exp * 1000),
  };
};

/** One Bifrost key, as the store holds it. */
export type StoredKey = {
  /** The secret value `sk-bf-*`. Never logged. */
  value: string;
  /** RFC3339, or null when the key has no expiry. */
  expiresAt: string | null;
};

/**
 * The server-side key store: one item per key name.
 *
 * `get` returns the current secret or null. `upsert` writes the item after a
 * mint. The store is what makes the key server-side only: the caller never
 * sees it, and the next request with the same identity name reuses it.
 */
export type KeyStore = {
  get: (keyName: string) => Promise<StoredKey | null>;
  put: (keyName: string, key: StoredKey) => Promise<void>;
  /** Drop a stored key the gateway no longer accepts, so the next call re-mints. */
  delete: (keyName: string) => Promise<void>;
};

/** What a mint did, mirroring the mint's own action vocabulary. */
export type KeyMintAction = "created" | "reactivated" | "existing";

/**
 * How close to its expiry a stored key may be before the proxy re-mints it.
 * A clock skew's worth of margin so a request that clears the check and then
 * takes a few seconds to reach Bifrost does not meet an expired key.
 */
export const KEY_EXPIRY_SKEW_SECONDS = 60;

/**
 * Whether a stored key is still usable. A key whose `expires_at` is absent or
 * unparseable is treated as live: the Bifrost key's own configured expiry is
 * then the authority, and the next refusal from Bifrost is a re-mint.
 */
export const isLive = (expiresAt: string | null, now: Date): boolean => {
  if (!expiresAt) return true;
  const at = Date.parse(expiresAt);
  if (Number.isNaN(at)) return true;
  return at > now.getTime() + KEY_EXPIRY_SKEW_SECONDS * 1000;
};

/**
 * The key for a verified identity: read from the store, or mint it at the
 * role's policy if absent.
 *
 * The mint is the same path the token door used (`mintIdentityKey`), so a key
 * is created already converged to the role's policy and the reconciler has
 * nothing to rewrite. Every failure is a `MintFailure`; the key value is
 * returned to the caller of this function and never logged.
 */
export const resolveBifrostKey = async (args: {
  identity: ResolvedIdentity;
  store: KeyStore;
  mint: (args: {
    identity: ResolvedIdentity;
    expiresAt: string;
    /** Reactivate an inactive key instead of updating an active one. */
    onlyIfInactive?: boolean;
  }) => Promise<{ value: string; action: KeyMintAction; reactivated?: boolean }>;
  now: Date;
  /**
   * Mint a fresh key even if a live one is stored. Set after Bifrost refused
   * the stored key with a 401 (deleted by hand or reset): `mintIdentityKey`
   * reactivates a deactivated key and returns its value, so the retry succeeds
   * without a second 401.
   */
  forceMint?: boolean;
  /**
   * Mint only if the stored key is not active in Bifrost. Set after a 403,
   * which is how Bifrost refuses an inactive key *and* a disallowed model: the
   * key is re-minted (reactivated) only when Bifrost reports it inactive, and
   * an ordinary model denial leaves the stored key and Bifrost untouched.
   */
  mintIfInactive?: boolean;
}): Promise<{
  key: StoredKey;
  action: KeyMintAction | "stored";
}> => {
  const { identity, store, mint, now } = args;
  const expiresAt = identityExpiry(identity.role, now);
  if (!expiresAt) {
    throw new MintFailure(
      "invalid-token",
      "the matched role carries no usable ttl",
    );
  }

  if (args.forceMint !== true && args.mintIfInactive !== true) {
    const stored = await store.get(identity.keyName);
    if (stored && stored.value.length > 0 && isLive(stored.expiresAt, now)) {
      return { key: stored, action: "stored" };
    }
  }

  const minted = await mint({
    identity,
    expiresAt,
    ...(args.mintIfInactive === true ? { onlyIfInactive: true } : {}),
  });
  const key: StoredKey = {
    value: minted.value,
    expiresAt,
  };
  if (minted.reactivated !== false) {
    await store.put(identity.keyName, key);
  }
  return { key, action: minted.action };
};

/**
 * The role's policy as the create body leaves it to the mint. Exported so the
 * handler's mint adapter and a test agree on which policy a key is minted at.
 */
export const policyFor = (identity: ResolvedIdentity): InferencePolicy =>
  identity.policy;

/**
 * The Bifrost paths the proxy may forward to. These are the same inference
 * prefixes `ingress.ts` sends straight to the task (`INFERENCE_PATH_PATTERNS`),
 * plus `/health`: only those five may reach Bifrost without passing
 * oauth2-proxy, and the proxy is a second door that must not widen that list.
 *
 * `/metrics`, the dashboard, `/api/*` and anything a future Bifrost adds stay
 * refused: a caller behind the proxy holds a valid identity token and nothing
 * else, and an unlocked admin or metrics route on the raw task port would be a
 * bypass of the ALB's oauth2-proxy rule.
 */
export const PROXY_ALLOWED_PATH_PREFIXES = [
  "/v1/",
  "/anthropic/",
  "/openai/",
  "/genai/",
  "/cursor/",
] as const;

export const PROXY_ALLOWED_EXACT_PATHS = ["/health"] as const;

/**
 * Whether a Bifrost path is one the proxy may forward. A path must sit under
 * one of the inference prefixes (or be `/health` exactly); anything else is
 * refused before a key is resolved or minted.
 *
 * Matching is on the path before any query string, and a prefix requires the
 * trailing slash so `/v1` alone is not admitted and `/v1/../api/x` is refused
 * (the path is checked as sent; Bifrost's router canonicalises, but the
 * allowlist refuses the dot-segments itself).
 */
export const isAllowedForwardPath = (path: string): boolean => {
  // Decode percent-encoding (repeatedly, so a double-encoded `%252e%252e`
  // cannot slip through a single pass), turn backslashes into slashes, and
  // resolve `.`/`..` segments before matching. The WHATWG URL parser does all
  // three before `fetch` sends the request, so a check that looked at the raw
  // path could admit `/v1/%2e%2e/metrics` and then fetch `/metrics`.
  let decoded = path.split("?")[0];
  for (let pass = 0; pass < 5; pass++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return false;
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes("%")) return false;
  const slashed = decoded.replace(/\\/g, "/");
  const segments: string[] = [];
  for (const segment of slashed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  const normalized = `/${segments.join("/")}`;
  if ((PROXY_ALLOWED_EXACT_PATHS as readonly string[]).includes(normalized)) {
    return true;
  }
  return PROXY_ALLOWED_PATH_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
};

/**
 * The Bifrost path a caller asked for, from an API Gateway REST v1 event, and
 * the query string that must accompany it.
 *
 * The REST API's stage is stripped: the custom domain maps the whole hostname
 * onto the API, and the proxy forwards what follows it to Bifrost's own router.
 * `resource` is the path the API matched (a greedy proxy resource), and
 * `path` is the request's own path; the latter is what the caller asked for.
 */
export type ForwardRequest = {
  method: string;
  /** Path on Bifrost, including any query string. Always starts with `/`. */
  path: string;
  headers: Record<string, string>;
  body: string | undefined;
  isBase64Encoded: boolean;
};

export type RestProxyEvent = {
  httpMethod?: unknown;
  path?: unknown;
  pathParameters?: unknown;
  headers?: unknown;
  multiValueHeaders?: unknown;
  queryStringParameters?: unknown;
  multiValueQueryStringParameters?: unknown;
  body?: unknown;
  isBase64Encoded?: unknown;
};

const headerMap = (source: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (typeof source !== "object" || source === null) return out;
  for (const [name, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      const joined = value.filter((v): v is string => typeof v === "string");
      if (joined.length > 0) out[name.toLowerCase()] = joined.join(", ");
    } else if (typeof value === "string") {
      out[name.toLowerCase()] = value;
    }
  }
  return out;
};

/**
 * The query string a request carried, rebuilt from the event.
 *
 * API Gateway REST v1 delivers multi-value parameters in
 * `multiValueQueryStringParameters` and a merged single value in
 * `queryStringParameters`. The multi map is authoritative when present, since
 * it is the only one that preserves repeated keys; the single map fills in when
 * a test or a proxy event carries only that.
 */
export const queryStringFrom = (event: RestProxyEvent): string | undefined => {
  const multi = event.multiValueQueryStringParameters;
  const single = event.queryStringParameters;
  const parts: string[] = [];
  const encode = (name: string, value: string): string =>
    `${encodeURIComponent(name)}=${encodeURIComponent(value)}`;
  if (typeof multi === "object" && multi !== null) {
    for (const [name, value] of Object.entries(multi)) {
      const values = Array.isArray(value)
        ? value.filter((v): v is string => typeof v === "string")
        : [];
      for (const entry of values) parts.push(encode(name, entry));
    }
  } else if (typeof single === "object" && single !== null) {
    for (const [name, value] of Object.entries(single)) {
      if (typeof value === "string") parts.push(encode(name, value));
    }
  }
  return parts.length > 0 ? parts.join("&") : undefined;
};

/**
 * The path the caller asked for after the stage or base-path mapping.
 *
 * A REST v1 proxy event carries the whole path in `path` (stage included) and,
 * when the greedy proxy resource matched, the part after it in
 * `pathParameters.proxy`. The latter is what Bifrost's router expects: the
 * mapping strips the base path, so `proxy` is `/v1/chat/completions`, and
 * `path` may be `/prod/v1/chat/completions` or `/v1/chat/completions`
 * depending on the mapping. Prefer the proxy parameter whenever it exists.
 */
export const forwardPathFrom = (event: RestProxyEvent): string | undefined => {
  const params = event.pathParameters;
  if (typeof params === "object" && params !== null) {
    const proxy = (params as { proxy?: unknown }).proxy;
    if (typeof proxy === "string" && proxy.length > 0) {
      return proxy.startsWith("/") ? proxy : `/${proxy}`;
    }
  }
  if (typeof event.path !== "string" || !event.path.startsWith("/")) {
    return undefined;
  }
  return event.path;
};

export const forwardRequestFrom = (
  event: RestProxyEvent,
): ForwardRequest | undefined => {
  if (typeof event.httpMethod !== "string") return undefined;
  const basePath = forwardPathFrom(event);
  if (!basePath) return undefined;
  const query = queryStringFrom(event);
  const isBase64Encoded = event.isBase64Encoded === true;
  const rawBody = typeof event.body === "string" ? event.body : undefined;
  return {
    method: event.httpMethod,
    path: query ? `${basePath}?${query}` : basePath,
    headers: headerMap(event.headers ?? event.multiValueHeaders),
    body:
      rawBody === undefined
        ? undefined
        : isBase64Encoded
          ? Buffer.from(rawBody, "base64").toString("utf8")
          : rawBody,
    isBase64Encoded,
  };
};

/**
 * The headers to send Bifrost: the caller's, minus anything that carries the
 * caller's own credential or would confuse the hop, plus the Bifrost key.
 */
export const upstreamHeaders = (
  incoming: Record<string, string>,
  keyValue: string,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if ((STRIPPED_REQUEST_HEADERS as readonly string[]).includes(lower)) {
      continue;
    }
    out[lower] = value;
  }
  out[BIFROST_KEY_HEADER] = `Bearer ${keyValue}`;
  return out;
};

/**
 * The headers to give the caller: everything Bifrost sent except the hop's own
 * framing headers, which API Gateway already writes.
 */
export const downstreamHeaders = (
  incoming: Record<string, string>,
): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if ((STRIPPED_RESPONSE_HEADERS as readonly string[]).includes(lower)) {
      continue;
    }
    out[lower] = value;
  }
  return out;
};

/**
 * The restResponse format API Gateway's Lambda proxy streaming integration
 * requires: a JSON metadata block, then eight null bytes, then the raw payload.
 *
 * The delimiter must appear within the first 16 KB of the stream. Both the
 * status block and the delimiter are written before any body byte, so a
 * streaming response and an empty one use the same prefix.
 */
export const STREAM_DELIMITER = "\u0000".repeat(8);

export type StreamMetadata = {
  statusCode: number;
  headers?: Record<string, string>;
  multiValueHeaders?: Record<string, string[]>;
  cookies?: string[];
};

export const streamPrefix = (metadata: StreamMetadata): string =>
  `${JSON.stringify(metadata)}${STREAM_DELIMITER}`;
