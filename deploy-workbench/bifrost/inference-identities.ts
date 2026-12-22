/**
 * Inference identities: who may mint a Bifrost key with a signed token, and the
 * governance that key carries. One document, two maps: `policies` and `roles`.
 *
 * The person path (`vk-mint-core.ts`, `docs/bifrost-virtual-keys.md`) is
 * unchanged: a `WorkbenchAccess` session arrives SigV4-signed and gets its own
 * email-named key. This module is the second door, for callers that hold a
 * JWT: a GitHub Actions job, an AWS role session, a Google identity. The
 * caller presents the token; the mint verifies it against the issuer's JWKS
 * and finds the one role whose issuer and conditions match.
 *
 * A **policy** is governance only: `provider_configs`, `budgets`, `rate_limit`,
 * `calendar_aligned` -- the same fields an override may set. Policies are
 * referenced by roles and never appear in usage.
 *
 * A **role** is the identity. It has an issuer, a condition set (what a token
 * must satisfy to assume it), an optional way to derive an identity from the
 * token, and the policy its key gets. Attribution is the Bifrost key name:
 * `{role}` when the role has no identity rule (one identity), or
 * `{role}:{identity}` (many identities under one policy).
 *
 * Two properties are the point:
 *
 * - **The document is the whole authorisation.** Adding a role is a reviewed
 *   block in a committed file; nobody can widen their own access by asking.
 * - **The key name is the reconciler's handle.** A role names its key(s)
 *   deterministically, so the janitor converges governance onto every identity
 *   key and deactivates one whose role has left the document.
 */

import { createPublicKey, verify } from "node:crypto";

import {
  RECONCILED_FIELDS,
  governanceBody,
  governanceDesiredState,
  parseBifrostDuration,
  validateGovernanceOverrides,
  type GovernanceOverride,
  type GovernanceProblem,
} from "./governance-desired-state";

/**
 * The `aud` the mint requires in every token. A caller asks its issuer for a
 * token for this audience (`GetWebIdentityToken --audience`, GitHub's
 * `core.getIDToken("gp-bifrost-mint")`), so a token minted for some other
 * relying party cannot be replayed here.
 */
export const MINT_AUDIENCE = "gp-bifrost-mint";

/** The key every policy body is composed under; never a real person. */
const POLICY_KEY = "policy";

/** Identifier constraint for policies and roles. */
const NAME = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Characters a derived key name may hold. Looser than the role-name rule
 * because an identity is a claim value: an email has `@`, a UUID has hyphens.
 */
const KEY_NAME = /^[a-z0-9:._@+-]+$/;

/** A policy is a governance body: the reconciled fields only. */
export type InferencePolicy = GovernanceOverride;

/** One condition on a role: a claim path and the value it must have. */
export type RoleCondition = {
  /** Top-level claim (`sub`) or a slash/dot path to a nested one. */
  claim: string;
  /** Exact equality (after a string cast). */
  equals?: string;
  /** Regular expression matched against the whole value. */
  matches?: string;
};

export type InferenceRole = {
  /** The token issuer: an https URL whose OIDC discovery carries a JWKS. */
  issuer: string;
  /** All must hold for a token to assume the role. */
  conditions: RoleCondition[];
  /**
   * Claim path whose value is this caller's identity, used as the suffix of
   * the key name (`{role}:{value}`). Omitted: one identity, the role name.
   */
  identity?: string;
  /** Which policy in `policies` the role's key gets. */
  policy: string;
  /** The key's lifetime, a Bifrost duration (`2h`, `24h`). */
  ttl: string;
};

export type InferenceIdentitiesDocument = {
  policies: Record<string, InferencePolicy>;
  roles: Record<string, InferenceRole>;
};

export type ResolvedIdentity = {
  roleName: string;
  role: InferenceRole;
  policy: InferencePolicy;
  keyName: string;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TOP_LEVEL_FIELDS = ["policies", "roles"] as const;
const ROLE_FIELDS = ["issuer", "conditions", "identity", "policy", "ttl"] as const;
const CONDITION_FIELDS = ["claim", "equals", "matches"] as const;

const isHttpsUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch {
    return false;
  }
};

/**
 * Strip `//` and block comments from JSONC without touching string contents.
 *
 * The document is full of `https://` URLs, so a naive regex breaks on the
 * first issuer. This walks the text, tracking whether it is inside a quoted
 * string with escapes, and removes comments outside strings.
 */
export const stripJsoncComments = (text: string): string => {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

export const parseInferenceIdentities = (text: string): unknown =>
  JSON.parse(stripJsoncComments(text));

const checkPolicy = (
  policy: unknown,
  path: string,
  problems: GovernanceProblem[],
): void => {
  if (!isPlainObject(policy)) {
    problems.push({ path, message: "must be an object of governance fields" });
    return;
  }
  for (const key of Object.keys(policy)) {
    if (key === "$comment") continue;
    if (!(RECONCILED_FIELDS as readonly string[]).includes(key)) {
      problems.push({
        path: `${path}.${key}`,
        message: `is not a governance field a policy sets (${RECONCILED_FIELDS.join(
          ", ",
        )})`,
      });
    }
  }
  if (policy.provider_configs === "inherit") {
    problems.push({
      path: `${path}.provider_configs`,
      message:
        '"inherit" has nothing to inherit from: a policy is the whole provider list',
    });
    return;
  }
  // The field rules are the override validator's own: no second transcription
  // of what a budget, a provider config or a rate limit may be.
  const wrapped = validateGovernanceOverrides({
    "policy@placeholder.invalid": policy,
  });
  const prefix = "policy@placeholder.invalid.";
  for (const problem of wrapped) {
    problems.push({
      path:
        problem.path === "policy@placeholder.invalid"
          ? path
          : `${path}.${problem.path.slice(prefix.length)}`,
      message: problem.message,
    });
  }
};

const checkCondition = (
  condition: unknown,
  path: string,
  problems: GovernanceProblem[],
): void => {
  if (!isPlainObject(condition)) {
    problems.push({ path, message: "must be an object" });
    return;
  }
  for (const key of Object.keys(condition)) {
    if (!(CONDITION_FIELDS as readonly string[]).includes(key)) {
      problems.push({
        path: `${path}.${key}`,
        message: `is not a field of a condition (${CONDITION_FIELDS.join(", ")})`,
      });
    }
  }
  if (typeof condition.claim !== "string" || condition.claim.trim() === "") {
    problems.push({ path: `${path}.claim`, message: "must name a claim" });
  }
  const hasEquals = typeof condition.equals === "string";
  const hasMatches = typeof condition.matches === "string";
  if (hasEquals === hasMatches) {
    problems.push({
      path,
      message: "must set exactly one of equals or matches",
    });
  }
  if (hasMatches) {
    try {
      new RegExp(condition.matches as string);
    } catch (error) {
      problems.push({
        path: `${path}.matches`,
        message: `is not a valid regular expression: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
    }
  }
};

export const validateInferenceIdentities = (
  value: unknown,
): GovernanceProblem[] => {
  const problems: GovernanceProblem[] = [];
  if (!isPlainObject(value)) {
    return [{ path: "document", message: "must be an object" }];
  }

  for (const key of Object.keys(value)) {
    if (!(TOP_LEVEL_FIELDS as readonly string[]).includes(key)) {
      problems.push({
        path: key,
        message: "is not a field of the document (policies, roles)",
      });
    }
  }

  const policies = isPlainObject(value.policies) ? value.policies : undefined;
  if (!policies) {
    problems.push({
      path: "policies",
      message: "must be an object keyed by policy name",
    });
  } else {
    for (const [name, policy] of Object.entries(policies)) {
      const path = `policies.${name}`;
      if (!NAME.test(name)) {
        problems.push({
          path,
          message: "is not a policy name (lowercase letters, digits and hyphens)",
        });
      }
      checkPolicy(policy, path, problems);
    }
  }

  const roles = isPlainObject(value.roles) ? value.roles : undefined;
  if (!roles) {
    problems.push({
      path: "roles",
      message: "must be an object keyed by role name",
    });
  } else {
    for (const [roleName, role] of Object.entries(roles)) {
      const path = `roles.${roleName}`;
      if (!NAME.test(roleName)) {
        problems.push({
          path,
          message: "is not a role name (lowercase letters, digits and hyphens)",
        });
      }
      if (!isPlainObject(role)) {
        problems.push({ path, message: "must be an object" });
        continue;
      }
      for (const key of Object.keys(role)) {
        if (!(ROLE_FIELDS as readonly string[]).includes(key)) {
          problems.push({
            path: `${path}.${key}`,
            message: `is not a field of a role (${ROLE_FIELDS.join(", ")})`,
          });
        }
      }
      if (typeof role.issuer !== "string" || !isHttpsUrl(role.issuer)) {
        problems.push({
          path: `${path}.issuer`,
          message: "must be an https issuer URL",
        });
      }
      if (!Array.isArray(role.conditions) || role.conditions.length === 0) {
        problems.push({
          path: `${path}.conditions`,
          message: "must be a non-empty array of conditions",
        });
      } else {
        role.conditions.forEach((condition, index) =>
          checkCondition(condition, `${path}.conditions[${index}]`, problems),
        );
      }
      if (role.identity !== undefined) {
        if (typeof role.identity !== "string" || role.identity.trim() === "") {
          problems.push({
            path: `${path}.identity`,
            message: "must be a claim path",
          });
        }
      }
      if (typeof role.policy !== "string" || role.policy === "") {
        problems.push({
          path: `${path}.policy`,
          message: "must name a policy in this document",
        });
      } else if (policies && !(role.policy in policies)) {
        problems.push({
          path: `${path}.policy`,
          message: `names policy "${role.policy}", which this document does not define`,
        });
      }
      if (typeof role.ttl !== "string") {
        problems.push({
          path: `${path}.ttl`,
          message: "is required: an identity key must expire",
        });
      } else {
        const ms = parseBifrostDuration(role.ttl);
        if (ms === undefined || ms <= 0) {
          problems.push({
            path: `${path}.ttl`,
            message: `is not a positive duration Bifrost accepts: "${role.ttl}"`,
          });
        }
      }
    }
  }

  return problems;
};

export const checkInferenceIdentities = (
  text: string,
): GovernanceProblem[] => {
  let parsed: unknown;
  try {
    parsed = parseInferenceIdentities(text);
  } catch (error) {
    return [
      {
        path: "document",
        message: `is not valid JSON: ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
    ];
  }
  return validateInferenceIdentities(parsed);
};

export const formatInferenceIdentityProblems = (
  problems: readonly GovernanceProblem[],
): string => problems.map((problem) => `  ${problem.path}: ${problem.message}`).join("\n");

/** The policy as the governance body a create or convergence sends. */
export const policyGovernanceState = (policy: InferencePolicy) =>
  governanceDesiredState({
    template: {},
    overrides: { [POLICY_KEY]: policy },
    email: POLICY_KEY,
  });

export const policyGovernanceBody = (policy: InferencePolicy) =>
  governanceBody(policyGovernanceState(policy).state);

/**
 * A claim's value. A top-level name reads `payload[name]`; a path with dots or
 * slashes walks nested objects, so `https://sts.amazonaws.com/identity_store_user_id`
 * works for the STS token's namespaced claim.
 */
export const claimValue = (
  payload: Record<string, unknown>,
  path: string,
): string | undefined => {
  const found = lookupClaim(payload, path);
  // Numeric claims such as GitHub's `run_id` are legitimate identity values:
  // accept them as their decimal string rather than refusing the role.
  if (typeof found === "string") return found;
  if (typeof found === "number" && Number.isFinite(found)) return String(found);
  return undefined;
};

/**
 * A key can be a full claim name (`sub`) or one that itself contains dots and
 * slashes (`https://sts.amazonaws.com/`), so a path is resolved by trying each
 * split point as a key boundary, preferring the whole rest as a single key.
 */
const lookupClaim = (value: unknown, path: string): unknown => {
  if (!isPlainObject(value)) return undefined;
  if (path in value) return value[path];
  // A claim name can itself contain dots and slashes (`https://sts.amazonaws.com/`),
  // so the split point is a key that is a prefix of the whole path, not a
  // separator position.
  for (const key of Object.keys(value)) {
    if (key === "" || !path.startsWith(key)) continue;
    const rest = path.slice(key.length).replace(/^[./]/, "");
    if (rest === "") return value[key];
    const found = lookupClaim(value[key], rest);
    if (found !== undefined) return found;
  }
  return undefined;
};

const conditionHolds = (
  condition: RoleCondition,
  payload: Record<string, unknown>,
): boolean => {
  const value = claimValue(payload, condition.claim);
  if (value === undefined) return false;
  if (condition.equals !== undefined) return value === condition.equals;
  if (condition.matches !== undefined) {
    try {
      return new RegExp(`^(?:${condition.matches})$`).test(value);
    } catch {
      return false;
    }
  }
  return false;
};

export type RoleResolution =
  | { kind: "matched"; identity: ResolvedIdentity }
  | { kind: "none" }
  | { kind: "ambiguous"; roles: string[] }
  | { kind: "invalid-key-name" };

/**
 * The role a verified token belongs to: same issuer, all conditions hold, and
 * exactly one such role. The key name is `{role}` when the role has no
 * identity field, or `{role}:{identity claim value}`.
 */
export const resolveIdentity = (
  document: InferenceIdentitiesDocument,
  payload: Record<string, unknown>,
  issuer: string,
): RoleResolution => {
  const matched = Object.entries(document.roles).filter(
    ([, role]) =>
      role.issuer === issuer &&
      role.conditions.every((condition) => conditionHolds(condition, payload)),
  );
  if (matched.length === 0) return { kind: "none" };
  if (matched.length > 1) {
    return { kind: "ambiguous", roles: matched.map(([name]) => name) };
  }
  const [roleName, role] = matched[0];
  const policy = document.policies[role.policy];
  if (!policy) return { kind: "none" };

  let keyName = roleName;
  if (role.identity !== undefined) {
    const value = claimValue(payload, role.identity);
    if (value === undefined || value.trim() === "") {
      return { kind: "invalid-key-name" };
    }
    keyName = `${roleName}:${value}`;
  }
  const normalized = keyName.toLowerCase();
  if (!KEY_NAME.test(normalized)) return { kind: "invalid-key-name" };
  return { kind: "matched", identity: { roleName, role, policy, keyName: normalized } };
};

/**
 * Whether a key name belongs to a role's key set. A role with no identity rule
 * owns exactly its role name; a role with one owns `{role}:{anything}`, since
 * the identity values are not enumerable from the document.
 */
export const roleOwnsKey = (
  document: InferenceIdentitiesDocument,
  roleName: string,
  keyName: string,
): boolean => {
  const role = document.roles[roleName];
  if (!role) return false;
  if (role.identity === undefined) return keyName === roleName;
  return keyName.startsWith(`${roleName}:`);
};

/** Every issuer the document names, for the mint's allowlist check. */
export const configuredIssuers = (
  document: InferenceIdentitiesDocument,
): string[] =>
  [...new Set(Object.values(document.roles).map((role) => role.issuer))].sort();

/** RFC3339 with a `Z`, no fractional seconds: the shape Bifrost stores. */
export const rfc3339 = (date: Date): string =>
  date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The key's expiry for one mint. A role always carries a valid ttl. */
export const identityExpiry = (
  role: InferenceRole,
  now: Date,
): string | undefined => {
  if (role.ttl === undefined) return undefined;
  const ms = parseBifrostDuration(role.ttl);
  if (ms === undefined || ms <= 0) return undefined;
  return rfc3339(new Date(now.getTime() + ms));
};

/* -------------------------------------------------------------------------
 * Token verification
 *
 * A JWT checked against an issuer's JWKS with `node:crypto`, no dependency.
 * Nothing here trusts a claim before the signature is checked.
 * ---------------------------------------------------------------------- */

export type JwtHeader = { alg: string; kid?: string };
export type JwtPayload = Record<string, unknown>;

export type DecodedJwt = {
  header: JwtHeader;
  payload: JwtPayload;
  signingInput: string;
  signature: Buffer;
};

const ALLOWED_ALGORITHMS = new Set([
  "RS256",
  "RS384",
  "RS512",
  "ES256",
  "ES384",
  "ES512",
]);

const base64urlJson = (part: string): unknown => {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
};

export const decodeJwt = (token: string): DecodedJwt | undefined => {
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  const [rawHeader, rawPayload, rawSignature] = parts;
  const header = base64urlJson(rawHeader);
  const payload = base64urlJson(rawPayload);
  if (!isPlainObject(header) || !isPlainObject(payload)) return undefined;
  if (typeof header.alg !== "string") return undefined;
  return {
    header: {
      alg: header.alg,
      ...(typeof header.kid === "string" ? { kid: header.kid } : {}),
    },
    payload,
    signingInput: `${rawHeader}.${rawPayload}`,
    signature: Buffer.from(rawSignature, "base64url"),
  };
};

export type JsonWebKeySet = { keys: Record<string, unknown>[] };

export const findJwk = (
  jwks: JsonWebKeySet,
  kid: string | undefined,
): Record<string, unknown> | undefined => {
  const usable = jwks.keys.filter(
    (key) => typeof key.kty === "string" && typeof key.kid === "string",
  );
  if (kid !== undefined) {
    const byKid = usable.find((key) => key.kid === kid);
    if (byKid) return byKid;
  }
  if (kid === undefined && usable.length === 1) return usable[0];
  return undefined;
};

export const verifyJwtSignature = (
  decoded: DecodedJwt,
  jwks: JsonWebKeySet,
): boolean => {
  if (!ALLOWED_ALGORITHMS.has(decoded.header.alg)) return false;
  const jwk = findJwk(jwks, decoded.header.kid);
  if (!jwk) return false;
  try {
    const key = createPublicKey({ key: jwk as never, format: "jwk" });
    if (decoded.header.alg.startsWith("RS")) {
      const rsaSha =
        decoded.header.alg === "RS256"
          ? "RSA-SHA256"
          : decoded.header.alg === "RS384"
            ? "RSA-SHA384"
            : "RSA-SHA512";
      return verify(
        rsaSha,
        Buffer.from(decoded.signingInput),
        key,
        decoded.signature,
      );
    }
    const sha =
      decoded.header.alg === "ES256"
        ? "sha256"
        : decoded.header.alg === "ES384"
          ? "sha384"
          : "sha512";
    return verify(
      sha,
      Buffer.from(decoded.signingInput),
      { key, dsaEncoding: "ieee-p1363" },
      decoded.signature,
    );
  } catch {
    return false;
  }
};

export type ClaimCheck = { ok: true } | { ok: false; reason: string };

/**
 * The claims a verified token must carry: the issuer it was verified for, the
 * mint's audience, and a live `exp` (with a small skew allowance for `nbf`).
 */
export const checkJwtClaims = (args: {
  payload: JwtPayload;
  issuer: string;
  audience: string;
  now: Date;
  skewSeconds?: number;
}): ClaimCheck => {
  const skew = (args.skewSeconds ?? 60) * 1000;
  const now = args.now.getTime();

  if (args.payload.iss !== args.issuer) {
    return { ok: false, reason: "issuer-mismatch" };
  }
  const aud = args.payload.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (!audiences.includes(args.audience)) {
    return { ok: false, reason: "audience-mismatch" };
  }
  if (typeof args.payload.sub !== "string" || args.payload.sub === "") {
    return { ok: false, reason: "missing-sub" };
  }
  if (typeof args.payload.exp !== "number") {
    return { ok: false, reason: "missing-exp" };
  }
  if (args.payload.exp * 1000 <= now - skew) {
    return { ok: false, reason: "expired" };
  }
  if (typeof args.payload.nbf === "number" && args.payload.nbf * 1000 > now + skew) {
    return { ok: false, reason: "not-yet-valid" };
  }
  return { ok: true };
};

type CachedJwks = { at: number; keys: JsonWebKeySet };

/** How long one issuer's key set is reused inside a warm Lambda. */
export const JWKS_TTL_MS = 5 * 60 * 1000;

/**
 * How soon a forced refetch may repeat for one issuer, so a storm of random
 * `kid`s cannot turn into a fetch storm against the issuer.
 */
export const JWKS_FORCED_REFRESH_MIN_MS = 30 * 1000;

/**
 * The JWKS fetcher, through the issuer's OIDC discovery document and cached
 * per issuer. A failed discovery is not cached, so the next mint retries.
 */
export const createJwksFetcher = (args: {
  now: () => number;
  fetchJson: (url: string) => Promise<unknown>;
  cache?: Map<string, CachedJwks>;
}): ((
  issuer: string,
  options?: { force?: boolean },
) => Promise<JsonWebKeySet>) => {
  const cache = args.cache ?? new Map<string, CachedJwks>();
  const lastForced = new Map<string, number>();
  return async (issuer, options = {}) => {
    const cached = cache.get(issuer);
    if (cached && args.now() - cached.at < JWKS_TTL_MS) {
      const last = lastForced.get(issuer);
      const canForce =
        options.force === true &&
        (last === undefined || args.now() - last >= JWKS_FORCED_REFRESH_MIN_MS);
      if (!canForce) return cached.keys;
      lastForced.set(issuer, args.now());
    } else if (options.force === true) {
      lastForced.set(issuer, args.now());
    }

    const discovery = await args.fetchJson(
      `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
    );
    const jwksUri =
      isPlainObject(discovery) && typeof discovery.jwks_uri === "string"
        ? discovery.jwks_uri
        : undefined;
    if (!jwksUri || !isHttpsUrl(jwksUri)) {
      throw new Error("the issuer's discovery document has no https jwks_uri");
    }
    const jwks = await args.fetchJson(jwksUri);
    if (!isPlainObject(jwks) || !Array.isArray(jwks.keys)) {
      throw new Error("the issuer's JWKS has no keys array");
    }
    const keys: JsonWebKeySet = { keys: jwks.keys.filter(isPlainObject) };
    cache.set(issuer, { at: args.now(), keys });
    return keys;
  };
};
