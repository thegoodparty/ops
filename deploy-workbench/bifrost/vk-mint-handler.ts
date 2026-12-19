/**
 * The mint Lambda's entrypoint: step 3 of `docs/bifrost-virtual-keys.md`.
 *
 * The thin shell around `vk-mint-core.ts`. It reads the Function URL event,
 * assumes the read-only membership role, reads the template and the setup
 * token, and speaks to the gateway over HTTP. The decisions — who may mint, the
 * exact-name filter, reactivate-not-recreate, the `409`-then-reread — are in
 * the core so they can be tested without an AWS mock; this file is the wiring,
 * plus the one thing that must not be got wrong here: **it logs neither the key
 * nor a request or response body.** A virtual key appears in both, in
 * plaintext, and the setup token is a deployment-wide admin credential
 * (decision 3).
 *
 * The caller is SigV4-verified by AWS (Function URL, `AuthType: AWS_IAM`) and
 * arrives as `requestContext.authorizer.iam.userArn`. The request body is
 * deliberately never parsed: a caller who posts `{"email": "someone@..."}`
 * gets their own key, because there is no code path that could read it.
 *
 * Environment, all set by `deploy-workbench/bifrost-vk-mint.ts`:
 *
 *   BIFROST_BASE_URL          http://bifrost.workbench.local:8080 — the task,
 *                             via Cloud Map, not the ALB (`/api` there is
 *                             behind oauth2-proxy and Google SSO)
 *   TEMPLATE_PARAMETER_NAME   the SSM String parameter holding the template
 *   OVERRIDES_PARAMETER_NAME  `/bifrost/governance-overrides`, the per-person
 *                             document step 2 added beside it
 *   SETUP_TOKEN_SECRET_NAME   `bifrost/gateway`, the gateway's own container
 *                             (decision 3)
 *   SETUP_TOKEN_SECRET_JSON_KEY  BIFROST_SETUP_TOKEN
 *   READER_ROLE_ARN           the management-account `bifrost-vk-reader`
 *   READER_SESSION_NAME       `VK_READER_SESSION_NAME`, imported from the role
 *
 * The two governance documents are read through one dependency
 * (`readGovernance`), in one call, for the same reason the reconciler reads them
 * together: a create body composed from the template and a *different* tick's
 * overrides is a key that starts drifted, and the step's whole point is that a
 * fresh key does not. A read that fails fails the mint rather than creating a
 * key with the template's governance only (`template-unavailable`), because a
 * key with the wrong governance is one a caller has to live with until the next
 * tick rewrites it, and a refusal costs nothing but the retry.
 *
 * Nothing here is allowed to grow. Decision 3's requirement is that this
 * function stays small and boring: "it reads a name, a template and the setup
 * token; it makes one or two calls; it returns a key." The second document does
 * not change that shape: it is the same read, from the same parameter family,
 * in the same dependency. Nor does `usage` in the response: it is the budget
 * counters on the key record the mint has already read, so it adds no call and
 * no permission, and the caller gets nothing about anyone but themselves.
 */

import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import {
  GetUserIdCommand,
  IdentitystoreClient,
  ListGroupMembershipsCommand,
  ResourceNotFoundException,
} from "@aws-sdk/client-identitystore";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";

import { IDENTITY_STORE_ID } from "../../utils/accounts";
import {
  ENGINEERS_GROUP_ID,
  GatewayFailure,
  KeyNameConflict,
  MintFailure,
  mintIdentityKey,
  mintVirtualKey,
  requireEngineer,
  workbenchAccessCaller,
  type Caller,
  type MembershipDirectory,
  type VirtualKey,
  type VirtualKeyGateway,
  type VirtualKeyTemplate,
} from "./vk-mint-core";
import { isEmailShaped } from "./key-name";
import {
  MINT_AUDIENCE,
  checkJwtClaims,
  configuredIssuers,
  createJwksFetcher,
  decodeJwt,
  identityExpiry,
  resolveIdentity,
  verifyJwtSignature,
  type InferenceIdentitiesDocument,
  type JsonWebKeySet,
} from "./inference-identities";
import type { GovernanceOverrides } from "./governance-desired-state";

export const SETUP_TOKEN_JSON_KEY = "BIFROST_SETUP_TOKEN";

/** The Identity Store and STS calls go to the directory's own region. */
const AWS_REGION = process.env.AWS_REGION ?? "us-west-2";

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export type HttpResponse = {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
};

export type HandlerDeps = {
  /**
   * Reads both governance documents out of SSM: the template and the per-person
   * overrides. Throws when either cannot be read or does not parse, which fails
   * the mint (there is no partial desired state to create from).
   */
  readGovernance: () => Promise<{
    template: VirtualKeyTemplate;
    overrides: GovernanceOverrides;
  }>;
  /** Reads the setup token out of the secret. Throws when it cannot. */
  readSetupToken: () => Promise<string>;
  /** Assumes the reader role and builds the two directory reads. */
  createDirectory: () => Promise<MembershipDirectory>;
  /** The gateway client, carrying the setup token. */
  createGateway: (setupToken: string) => VirtualKeyGateway;
  /**
   * The inference identities document: the profiles and roles the token door
   * resolves against. Optional so the person-path tests need not supply it;
   * absent, the token door refuses with 500 rather than admitting anyone.
   */
  readIdentities?: () => Promise<InferenceIdentitiesDocument>;
  /**
   * The issuer JWKS fetcher. Module-scoped in the real handler so the cache
   * survives warm invocations; a test injects one over a local key set.
   */
  jwksFetcher?: (issuer: string) => Promise<JsonWebKeySet>;
  /** Fetches one issuer's OIDC discovery and JWKS. Optional for the same reason. */
  fetchJson?: (url: string) => Promise<unknown>;
  /** The clock the token's `exp` and the key's `expires_at` are read against. */
  now?: () => Date;
  /** One structured line per invocation; never given a key or a body. */
  log: (entry: Record<string, unknown>) => void;
};

const json = (statusCode: number, body: unknown): HttpResponse => ({
  statusCode,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

/**
 * The handler, with its AWS and Bifrost dependencies injected.
 *
 * The order of the checks is the design's: identity first (nothing else costs
 * anything if the caller is wrong), then live membership, then the template,
 * then the gateway. A refusal before the gateway is reached has not read the
 * key name into any log but its own.
 */
export const createHandler =
  (deps: HandlerDeps) =>
  async (event: unknown): Promise<HttpResponse> => {
    const caller = workbenchAccessCaller(event);
    if (!caller) {
      // Not a WorkbenchAccess session. The second door: a verified JWT from an
      // identity role. Anything else, including a direct `lambda:Invoke` with
      // no authorizer and no token, is refused.
      const token = bearerToken(event);
      if (token) return identityDoor(event, token, deps);
      deps.log({ event: "vk-mint", outcome: "refused", reason: "caller" });
      return json(403, {
        error:
          "this endpoint mints a key for a WorkbenchAccess session or a verified identity token only",
      });
    }

    try {
      // Decision 1's second half, before anything is minted. A directory read
      // that fails becomes a 503 in `requireEngineer`, so this cannot fall
      // through to a create.
      let directory: MembershipDirectory;
      try {
        directory = await deps.createDirectory();
      } catch {
        throw new MintFailure(
          "membership-unavailable",
          "could not assume the directory role",
        );
      }
      await requireEngineer(directory, caller.email);

      let governance: {
        template: VirtualKeyTemplate;
        overrides: GovernanceOverrides;
      };
      try {
        governance = await deps.readGovernance();
      } catch {
        throw new MintFailure(
          "template-unavailable",
          "could not read the governance documents",
        );
      }

      let setupToken: string;
      try {
        setupToken = await deps.readSetupToken();
      } catch {
        throw new MintFailure(
          "template-unavailable",
          "could not read the setup token",
        );
      }

      const result = await mintVirtualKey({
        gateway: deps.createGateway(setupToken),
        template: governance.template,
        overrides: governance.overrides,
        email: caller.email,
      });

      deps.log({
        event: "vk-mint",
        outcome: result.action,
        email: result.email,
      });
      // The response is the one place the key appears, and it is the caller's
      // own key: the Function URL response is not logged by Lambda. `usage` is
      // that key's own spend and caps (`keyUsage`), read from the record the
      // mint already fetched, and is not logged either.
      return json(200, {
        key: result.key,
        email: result.email,
        usage: result.usage,
      });
    } catch (error) {
      return failureResponse(deps, error, { email: caller.email });
    }
  };

/**
 * The `Authorization: Bearer <jwt>` header of an event, if any.
 *
 * ALB lambda-target events carry `headers` (case varies) and, when
 * multi-value header mode is on, `multiValueHeaders`. Both are read; the
 * bearer scheme is matched case-insensitively per RFC 6750.
 */
export const bearerToken = (event: unknown): string | undefined => {
  if (typeof event !== "object" || event === null) return undefined;
  const headers = (event as { headers?: unknown }).headers;
  const multi = (event as { multiValueHeaders?: unknown }).multiValueHeaders;
  const values: string[] = [];
  const collect = (source: unknown): void => {
    if (typeof source !== "object" || source === null) return;
    for (const [name, value] of Object.entries(source)) {
      if (name.toLowerCase() !== "authorization") continue;
      if (typeof value === "string") values.push(value);
      else if (Array.isArray(value)) {
        for (const entry of value) if (typeof entry === "string") values.push(entry);
      }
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

/**
 * The token door: verify the JWT, resolve the role, mint the role's key.
 *
 * Every failure is a refusal before the gateway is reached, and no log line
 * carries the token. A captured key name (`$1`) is the person key: it gets the
 * same `Engineers` membership check and the same template + overrides as the
 * Function URL door, so a person has one key with one policy whichever door
 * they came through. A literal key name gets the role's profile and the role's
 * ttl as `expires_at`, so the caller re-mints with a fresh token to refresh.
 */
const identityDoor = async (
  event: unknown,
  token: string,
  deps: HandlerDeps,
): Promise<HttpResponse> => {
  try {
    const decoded = decodeJwt(token);
    if (!decoded) {
      throw new MintFailure("invalid-token", "the bearer token is not a JWT");
    }
    const now = deps.now ? deps.now() : new Date();

    let identities: InferenceIdentitiesDocument | undefined;
    try {
      identities = deps.readIdentities ? await deps.readIdentities() : undefined;
    } catch {
      throw new MintFailure(
        "identities-unavailable",
        "could not read the inference identities document",
      );
    }
    if (!identities) {
      throw new MintFailure(
        "identities-unavailable",
        "the inference identities document is not configured",
      );
    }

    const issuer =
      typeof decoded.payload.iss === "string" ? decoded.payload.iss : undefined;
    if (!issuer || !configuredIssuers(identities).includes(issuer)) {
      throw new MintFailure(
        "invalid-token",
        "the token's issuer is not one the mint trusts",
      );
    }

    let jwks;
    let verified = false;
    try {
      const fetcher =
        deps.jwksFetcher ??
        (deps.fetchJson
          ? createJwksFetcher({
              now: () => now.getTime(),
              fetchJson: deps.fetchJson,
            })
          : defaultJwksFetcher);
      jwks = await fetcher(issuer);
      verified = verifyJwtSignature(decoded, jwks);
      if (!verified) {
        // A key the issuer rotated in since the cache was filled: one forced
        // refetch, rate-limited by the fetcher, before refusing.
        jwks = await fetcher(issuer, { force: true });
        verified = verifyJwtSignature(decoded, jwks);
      }
    } catch {
      throw new MintFailure(
        "identities-unavailable",
        "could not read the issuer's signing keys",
      );
    }
    if (!verified) {
      throw new MintFailure(
        "invalid-token",
        "the token's signature did not verify",
      );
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

    const sub = decoded.payload.sub as string;
    const resolution = resolveIdentity(identities, { iss: issuer, sub });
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
        "the token's subject did not produce a usable key name",
      );
    }
    const identity = resolution.identity;

    let governance: {
      template: VirtualKeyTemplate;
      overrides: GovernanceOverrides;
    };
    try {
      governance = await deps.readGovernance();
    } catch {
      throw new MintFailure(
        "template-unavailable",
        "could not read the governance documents",
      );
    }

    let setupToken: string;
    try {
      setupToken = await deps.readSetupToken();
    } catch {
      throw new MintFailure(
        "template-unavailable",
        "could not read the setup token",
      );
    }
    const gateway = deps.createGateway(setupToken);

    if (identity.profile === undefined) {
      // A captured key name: the person key. Membership and template govern it,
      // exactly as the Function URL door does.
      if (!isEmailShaped(identity.keyName)) {
        throw new MintFailure(
          "invalid-token",
          "the token's subject did not produce an email key name",
        );
      }
      let directory: MembershipDirectory;
      try {
        directory = await deps.createDirectory();
      } catch {
        throw new MintFailure(
          "membership-unavailable",
          "could not assume the directory role",
        );
      }
      await requireEngineer(directory, identity.keyName);
      const result = await mintVirtualKey({
        gateway,
        template: governance.template,
        overrides: governance.overrides,
        email: identity.keyName,
      });
      deps.log({
        event: "vk-mint",
        door: "identity",
        role: identity.roleName,
        outcome: result.action,
        email: result.email,
      });
      return json(200, {
        key: result.key,
        email: result.email,
        usage: result.usage,
      });
    }

    const expiresAt = identityExpiry(identity.role, now);
    if (!expiresAt) {
      throw new MintFailure(
        "invalid-token",
        "the matched role carries no usable ttl",
      );
    }
    const result = await mintIdentityKey({
      gateway,
      roleName: identity.roleName,
      keyName: identity.keyName,
      profile: identity.profile,
      expiresAt,
    });
    deps.log({
      event: "vk-mint",
      door: "identity",
      role: identity.roleName,
      outcome: result.action,
      keyName: result.keyName,
    });
    return json(200, {
      key: result.key,
      name: result.keyName,
      role: result.role,
      expires_at: result.expiresAt,
      usage: result.usage,
    });
  } catch (error) {
    return failureResponse(deps, error, { door: "identity" });
  }
};

const defaultFetchJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    // An issuer that never answers must not hold the invocation: the token
    // door is public, and a slow issuer would spend the Lambda's timeout.
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`fetch ${url} answered ${response.status}`);
  return (await response.json()) as unknown;
};

/**
 * The module-scoped JWKS fetcher: one cache per warm Lambda, so the 5-minute
 * TTL actually hits. Built once at module load, the same way the clients the
 * other handlers create inside each call are not: this one is pure (a Map and
 * a fetch), so a warm invocation reuses the keys instead of re-discovering
 * the issuer on every bearer value that decodes as a JWT.
 */
const defaultJwksFetcher = createJwksFetcher({
  now: () => Date.now(),
  fetchJson: defaultFetchJson,
});

const failureResponse = (
  deps: HandlerDeps,
  error: unknown,
  context: Record<string, unknown>,
): HttpResponse => {
  if (error instanceof MintFailure) {
    deps.log({
      event: "vk-mint",
      outcome: "refused",
      reason: error.code,
      ...context,
    });
    return json(error.status, { error: error.message });
  }
  // Anything else is a bug or an outage. The message is the error's class and,
  // for a GatewayFailure, its status — never a body, because a body could be
  // a key.
  const reason =
    error instanceof GatewayFailure
      ? `gateway-${error.status}`
      : error instanceof Error
        ? error.name
        : "unknown";
  deps.log({
    event: "vk-mint",
    outcome: "failed",
    reason,
    ...context,
  });
  return json(502, { error: "could not mint a key" });
};

/**
 * The Identity Store client, as the directory reads use it: the SDK class's
 * `send`, picked rather than redeclared so the real client is assignable, the
 * same shape `deploy-infrastructure/group-sync/identity.ts` uses. A test hands
 * in an object with the same method.
 */
export type IdentityStoreSender = Pick<IdentitystoreClient, "send">;

/**
 * The two directory reads, over an injected client and scoped to the
 * `Engineers` group.
 *
 * `GetUserId` resolves the email the caller's session name already is;
 * `ListGroupMemberships` returns user ids and is paged to the end, because a
 * partial read would decide membership from half the group. Neither is a
 * `DescribeUser`, so nothing here reads a person's name or metadata.
 */
export const createMembershipDirectory = (args: {
  client: IdentityStoreSender;
  identityStoreId?: string;
  groupId?: string;
}): MembershipDirectory => {
  const identityStoreId = args.identityStoreId ?? IDENTITY_STORE_ID;
  const groupId = args.groupId ?? ENGINEERS_GROUP_ID;

  return {
    getUserId: async (email: string) => {
      try {
        const response = (await args.client.send(
          new GetUserIdCommand({
            IdentityStoreId: identityStoreId,
            AlternateIdentifier: {
              UniqueAttribute: {
                AttributePath: "emails.value",
                AttributeValue: email,
              },
            },
          }),
        )) as { UserId?: string };
        return response.UserId ?? null;
      } catch (error) {
        // No such user is "not a member", not an outage. Every other error is
        // thrown so the caller fails closed with a 503.
        if (error instanceof ResourceNotFoundException) return null;
        throw error;
      }
    },

    listMemberUserIds: async () => {
      const ids: string[] = [];
      let nextToken: string | undefined;
      do {
        const page = (await args.client.send(
          new ListGroupMembershipsCommand({
            IdentityStoreId: identityStoreId,
            GroupId: groupId,
            ...(nextToken ? { NextToken: nextToken } : {}),
          }),
        )) as {
          GroupMemberships?: Array<{ MemberId?: { UserId?: string } }>;
          NextToken?: string;
        };
        for (const membership of page.GroupMemberships ?? []) {
          const userId = membership.MemberId?.UserId;
          if (userId) ids.push(userId);
        }
        nextToken = page.NextToken;
      } while (nextToken);
      return ids;
    },
  };
};

/**
 * The gateway client, over `fetch`, carrying the setup token.
 *
 * The header is `X-Bifrost-Setup-Token`, which is the OSS setup lock's header at
 * the pinned tag (`SetupTokenHeader` in `handlers/middlewares.go`, checked
 * against `transports/v2.3.0` rather than assumed). A response body is parsed
 * and never logged; a non-2xx becomes a `GatewayFailure` that carries only the
 * status, so no error path can put a response body — or a key — into a log.
 *
 * Exported so `vk-mint-handler.test.ts` can drive it against a local server:
 * the request shapes, the `virtual_keys: null` case and the `409` are things a
 * fake gateway cannot prove.
 */
export const createBifrostGateway = (args: {
  baseUrl: string;
  setupToken: string;
}): VirtualKeyGateway => {
  const base = args.baseUrl.replace(/\/+$/, "");

  const call = async (
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-Bifrost-Setup-Token": args.setupToken,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: response.status, json: parsed };
  };

  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};

  /**
   * The governance the response carries, copied through as the janitor's own
   * `toKey` copies it (`vk-janitor-handler.ts`), because `keyUsage` reads it off
   * the record this returns: without the copy the mint reports `budgets: []` for
   * a key that has budgets, which it did until this was fixed. The gateway
   * sends these on the create and update responses as well as the list —
   * `createVirtualKey` hydrates `preloadedVk` from the model configs it just
   * wrote before `SendJSON` — so nothing here needs a second call or a wider
   * permission, and a shape it does not recognise is copied as nothing rather
   * than guessed at.
   *
   * Absent stays absent, which is where this differs from the janitor's version
   * on purpose. The janitor's `toKey` reports a missing `calendar_aligned` as
   * `null` because its diff compares against a value; the mint's `usage` is read
   * by `gp-bifrost-key --usage`, which tells "no budgets on this key" from "the
   * governance could not be read" by whether `calendar_aligned` is present at
   * all. Defaulting it here would make that second answer unreachable, and a
   * future regression in this copy would print "nothing is capped" instead of
   * saying it could not read the key. The real gateway always sends it
   * (`CalendarAligned` on `TableVirtualKey` has no `omitempty`), so a key with no
   * budgets still carries it through.
   *
   * `rate_limit` is copied although nothing in `keyUsage` reads it: the two
   * adapters describe the same wire, and a field one of them silently drops is
   * how the budgets went missing in the first place.
   */
  const toKey = (value: unknown): VirtualKey => {
    const raw = record(value);
    return {
      id: String(raw.id ?? ""),
      name: String(raw.name ?? ""),
      value: typeof raw.value === "string" ? raw.value : null,
      is_active: typeof raw.is_active === "boolean" ? raw.is_active : null,
      expires_at: typeof raw.expires_at === "string" ? raw.expires_at : null,
      delete_after_expire:
        typeof raw.delete_after_expire === "boolean"
          ? raw.delete_after_expire
          : null,
      description:
        typeof raw.description === "string" ? raw.description : null,
      ...(typeof raw.calendar_aligned === "boolean"
        ? { calendar_aligned: raw.calendar_aligned }
        : {}),
      ...(Array.isArray(raw.budgets) ? { budgets: raw.budgets } : {}),
      ...(Array.isArray(raw.provider_configs)
        ? { provider_configs: raw.provider_configs }
        : {}),
      ...(Object.keys(record(raw.rate_limit)).length > 0
        ? { rate_limit: record(raw.rate_limit) }
        : {}),
    } as VirtualKey;
  };

  /**
   * `virtual_keys` is `null` rather than `[]` on an empty result — observed
   * against the deployed gateway, and handled explicitly rather than with a
   * `??` that would hide a malformed body.
   */
  const listFrom = (value: unknown): VirtualKey[] =>
    Array.isArray(value) ? value.map(toKey) : [];

  return {
    list: async ({ search, limit, offset }) => {
      const { status, json: payload } = await call(
        "GET",
        `/api/governance/virtual-keys?search=${encodeURIComponent(search)}&limit=${limit}&offset=${offset}`,
      );
      if (status !== 200) throw new GatewayFailure(status);
      const body = record(payload);
      const totalCount =
        typeof body.total_count === "number" ? body.total_count : undefined;
      return {
        keys: listFrom(body.virtual_keys),
        ...(totalCount === undefined ? {} : { totalCount }),
      };
    },

    create: async (body) => {
      const { status, json: payload } = await call(
        "POST",
        "/api/governance/virtual-keys",
        body,
      );
      // Decision 4: the unique name index is what makes a concurrent first
      // call safe, and the loser's answer is a re-read.
      if (status === 409) throw new KeyNameConflict();
      // 201 is accepted beside 200 because "created" may reasonably answer
      // either: the pinned handler sends 200 (`SendJSON`), and that is what the
      // deployed gateway was observed to answer, but a 201 from a future tag is
      // not a failure worth turning into a 502.
      if (status !== 200 && status !== 201) throw new GatewayFailure(status);
      return toKey(record(payload).virtual_key);
    },

    update: async (id, body) => {
      const { status, json: payload } = await call(
        "PUT",
        `/api/governance/virtual-keys/${encodeURIComponent(id)}`,
        body,
      );
      if (status !== 200) throw new GatewayFailure(status);
      return toKey(record(payload).virtual_key);
    },
  };
};

/**
 * The real dependency set. Clients are built inside each function rather than
 * at module load, so importing this module (in a test, or in a bundler) does
 * not construct one.
 */
/** How long one warm Lambda reuses the identities document. */
const IDENTITIES_CACHE_TTL_MS = 60 * 1000;
let identitiesCache: { at: number; value: InferenceIdentitiesDocument } | undefined;

export const handler = createHandler({
  readGovernance: async () => {
    const ssm = new SSMClient({ region: AWS_REGION });
    const read = async (name: string): Promise<unknown> => {
      const response = await ssm.send(
        new GetParameterCommand({ Name: requireEnv(name) }),
      );
      const value = response.Parameter?.Value;
      if (!value) throw new Error(`${name} has no value`);
      return JSON.parse(value) as unknown;
    };

    // Both documents, in the shape the reconciler reads them in, so the create
    // path and the tick that follows it compute from the same pair. The shape
    // and the contents were validated at apply time (decision 10), so what is
    // read here is trusted to have been reviewed; a malformed one still fails
    // the mint rather than creating a key from a guess.
    return {
      template: (await read("TEMPLATE_PARAMETER_NAME")) as VirtualKeyTemplate,
      overrides: (await read(
        "OVERRIDES_PARAMETER_NAME",
      )) as GovernanceOverrides,
    };
  },

  readIdentities: async () => {
    // A short module-scope cache, for the same reason the JWKS fetcher is
    // module-scoped: a public route must not spend an SSM read per unauthenticated
    // bearer value. The reconciler's five-minute tick is the freshness bound the
    // rest of the deployment already lives with.
    const now = Date.now();
    if (identitiesCache && now - identitiesCache.at < IDENTITIES_CACHE_TTL_MS) {
      return identitiesCache.value;
    }
    const ssm = new SSMClient({ region: AWS_REGION });
    const response = await ssm.send(
      new GetParameterCommand({ Name: requireEnv("IDENTITIES_PARAMETER_NAME") }),
    );
    const value = response.Parameter?.Value;
    if (!value) throw new Error("IDENTITIES_PARAMETER_NAME has no value");
    const parsed = JSON.parse(value) as InferenceIdentitiesDocument;
    identitiesCache = { at: now, value: parsed };
    return parsed;
  },

  readSetupToken: async () => {
    const secrets = new SecretsManagerClient({ region: AWS_REGION });
    const response = await secrets.send(
      new GetSecretValueCommand({
        SecretId: requireEnv("SETUP_TOKEN_SECRET_NAME"),
      }),
    );
    const raw = response.SecretString;
    if (!raw) throw new Error("the setup-token secret has no string value");
    const parsed: unknown = JSON.parse(raw);
    const token =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)[
            process.env.SETUP_TOKEN_SECRET_JSON_KEY ?? SETUP_TOKEN_JSON_KEY
          ]
        : undefined;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("the setup-token secret has no BIFROST_SETUP_TOKEN");
    }
    return token;
  },

  createDirectory: async () => {
    const sts = new STSClient({ region: AWS_REGION });
    const assumed = await sts.send(
      new AssumeRoleCommand({
        RoleArn: requireEnv("READER_ROLE_ARN"),
        // Imported from the role's own module and passed in as configuration,
        // so CloudTrail records every directory read under one name.
        RoleSessionName: requireEnv("READER_SESSION_NAME"),
      }),
    );
    const credentials = assumed.Credentials;
    if (
      !credentials?.AccessKeyId ||
      !credentials.SecretAccessKey ||
      !credentials.SessionToken
    ) {
      throw new Error("the reader role returned no credentials");
    }
    return createMembershipDirectory({
      client: new IdentitystoreClient({
        region: AWS_REGION,
        credentials: {
          accessKeyId: credentials.AccessKeyId,
          secretAccessKey: credentials.SecretAccessKey,
          sessionToken: credentials.SessionToken,
        },
      }),
    });
  },

  createGateway: (setupToken: string) =>
    createBifrostGateway({
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      setupToken,
    }),

  log: (entry) => console.log(JSON.stringify(entry)),
});
