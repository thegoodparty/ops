/**
 * Inference identities: named roles a non-person caller assumes with a signed
 * token, and the Bifrost key governance each role's key carries.
 *
 * The person path (`vk-mint-core.ts`, `docs/bifrost-virtual-keys.md`) is
 * unchanged: a `WorkbenchAccess` session arrives SigV4-signed and gets its
 * own email-named key. This module is the second door for callers that are
 * not a person's AWS session: a GitHub Actions workflow, an AWS role, a
 * Lambda. The caller presents a JWT from its issuer; the mint verifies the
 * signature against that issuer's JWKS and looks the `(iss, sub)` up in this
 * document.
 *
 * A **profile** is governance only: the same fields a per-person override may
 * set (`provider_configs`, `budgets`, `rate_limit`, `calendar_aligned`). There
 * is one `engineers` profile shared by every engineer who can assume the role,
 * not one profile per person.
 *
 * A **role** is the grant: an issuer, a `sub` matcher, the profile it gets and
 * the lifetime of the key it mints. `keyName` is either a literal (one
 * workload, one key) or a template over the `sub` pattern's capture groups
 * (`"$1"`), which is how a shared role still attributes spend per person: the
 * captured email is the key's name, the same key the person path mints, while
 * every holder gets the role's profile.
 *
 * Two properties are the point:
 *
 * - **The document is the whole authorisation.** Adding a role is a reviewed
 *   block in a JSON file; nobody can widen their own access by asking, and the
 *   mint holds no second rule.
 * - **The key name is the reconciler's handle.** A role names its key(s)
 *   deterministically, so the janitor can converge governance onto every
 *   identity key and deactivate one whose role has left the document. A key
 *   named like an email belongs to the person path, so an identity role may
 *   not produce one unless the sub template does it deliberately — see
 *   `resolveKeyName`.
 */

import { createPublicKey, verify } from "node:crypto";

import { isEmailShaped } from "./key-name";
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

/** The key every profile body is composed under; never a real person. */
const PROFILE_KEY = "profile";

/** A profile is a governance body: the reconciled fields only. */
export type InferenceProfile = GovernanceOverride;

/**
 * The key name a shared role expands to: the captured subject, which for the
 * engineers role is the person's email. A captured name is governed like a
 * person's key (template + overrides, membership check), not by a profile, so
 * `profile` is omitted on such a role.
 */
export const CAPTURED_KEY_NAME = "$1";

export type InferenceIdentityRole = {
  /** The token issuer: an https URL whose OIDC discovery carries a JWKS. */
  issuer: string;
  /** Exact `sub`, or a pattern matched against the whole `sub`. */
  sub: string | { pattern: string };
  /**
   * The Bifrost key name: a literal (one workload, one key), or `$1` to use
   * the first capture of the `sub` pattern (the shared engineers role, where
   * the captured subject is the person's email and the key stays that
   * person's).
   */
  keyName: string;
  /**
   * Which profile in `profiles` the key's governance comes from. Required for
   * a literal key name; forbidden when `keyName` is `$1`, because a captured
   * email-named key is the person key the Function URL door mints, governed
   * by the template and overrides.
   */
  profile?: string;
  /**
   * The key's lifetime, a Bifrost duration (`1d`, `12h`, `30s`). Required for
   * a literal key name; forbidden when `keyName` is `$1`, because the person
   * key it names expires by membership, not by the clock.
   */
  ttl?: string;
};

export type InferenceIdentitiesDocument = {
  profiles: Record<string, InferenceProfile>;
  roles: Record<string, InferenceIdentityRole>;
};

export type ResolvedIdentity = {
  roleName: string;
  role: InferenceIdentityRole;
  /** The role's profile, or `undefined` for a captured (per-person) key. */
  profile: InferenceProfile | undefined;
  keyName: string;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const TOP_LEVEL_FIELDS = ["$comment", "profiles", "roles"] as const;
const ROLE_FIELDS = ["issuer", "sub", "keyName", "profile", "ttl"] as const;

const PROFILE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const ROLE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const KEY_NAME = /^[a-z0-9][a-z0-9._-]*$/;

const isHttpsUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.length > 0;
  } catch {
    return false;
  }
};

/**
 * The `sub` matcher as a regular expression when it is a pattern, or `null`
 * when it is a literal. A pattern must match the whole sub, so anchoring is
 * applied here rather than left to each document's author.
 */
export const subPattern = (
  sub: InferenceIdentityRole["sub"],
): RegExp | undefined => {
  if (typeof sub !== "object") return undefined;
  try {
    return new RegExp(`^(?:${sub.pattern})$`);
  } catch {
    return undefined;
  }
};

const KEY_NAME_TEMPLATE = /\$(\d+)/g;

const checkSub = (
  value: unknown,
  path: string,
  problems: GovernanceProblem[],
): void => {
  if (typeof value === "string") {
    if (value.trim() === "") {
      problems.push({ path, message: "must be a non-empty subject" });
    }
    return;
  }
  if (!isPlainObject(value) || typeof value.pattern !== "string") {
    problems.push({
      path,
      message:
        'must be the exact sub string, or { "pattern": "<regular expression>" }',
    });
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "pattern") {
      problems.push({
        path: `${path}.${key}`,
        message: "is not a field of a sub matcher; only pattern is",
      });
    }
  }
  try {
    new RegExp(value.pattern);
  } catch (error) {
    problems.push({
      path: `${path}.pattern`,
      message: `is not a valid regular expression: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
};

const checkProfile = (
  profile: unknown,
  path: string,
  problems: GovernanceProblem[],
): void => {
  if (!isPlainObject(profile)) {
    problems.push({ path, message: "must be an object of governance fields" });
    return;
  }
  for (const key of Object.keys(profile)) {
    if (key === "$comment") continue;
    if (!(RECONCILED_FIELDS as readonly string[]).includes(key)) {
      problems.push({
        path: `${path}.${key}`,
        message: `is not a governance field a profile sets (${RECONCILED_FIELDS.join(
          ", ",
        )}); description and is_active belong to the mint, not the profile`,
      });
    }
  }
  if (profile.provider_configs === "inherit") {
    problems.push({
      path: `${path}.provider_configs`,
      message:
        '"inherit" has nothing to inherit from: a profile is the whole provider list, not a delta on a template',
    });
    return;
  }
  // The field rules are the override validator's own, wrapped under a
  // placeholder person so the two documents cannot disagree about what a
  // budget, a provider config or a rate limit may be.
  const wrapped = validateGovernanceOverrides({
    "profile@placeholder.invalid": profile,
  });
  const prefix = "profile@placeholder.invalid.";
  for (const problem of wrapped) {
    problems.push({
      path:
        problem.path === "profile@placeholder.invalid"
          ? path
          : `${path}.${problem.path.slice(prefix.length)}`,
      message: problem.message,
    });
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
        message: `is not a field of the document (profiles, roles)`,
      });
    }
  }

  const profiles = isPlainObject(value.profiles) ? value.profiles : undefined;
  if (!profiles) {
    problems.push({
      path: "profiles",
      message: "must be an object keyed by profile name",
    });
  } else {
    for (const [name, profile] of Object.entries(profiles)) {
      const path = `profiles.${name}`;
      if (!PROFILE_NAME.test(name)) {
        problems.push({
          path,
          message: "is not a profile name (lowercase letters, digits and hyphens)",
        });
      }
      checkProfile(profile, path, problems);
    }
  }

  const roles = isPlainObject(value.roles) ? value.roles : undefined;
  if (!roles) {
    problems.push({
      path: "roles",
      message: "must be an object keyed by role name",
    });
  } else {
    const literals = new Map<string, string>();
    for (const [roleName, role] of Object.entries(roles)) {
      const path = `roles.${roleName}`;
      if (!ROLE_NAME.test(roleName)) {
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
      checkSub(role.sub, `${path}.sub`, problems);

      const keyName = role.keyName;
      if (typeof keyName !== "string" || keyName.trim() === "") {
        problems.push({
          path: `${path}.keyName`,
          message: "must be the key's name, e.g. \"github-omni-ci\", or $1 to use the captured subject",
        });
      } else if (keyName === CAPTURED_KEY_NAME) {
        if (!subPattern(role.sub as InferenceIdentityRole["sub"])) {
          problems.push({
            path: `${path}.keyName`,
            message:
              "uses $1 but sub is a literal with nothing to capture; make sub a pattern or keyName a literal",
          });
        }
        if (role.profile !== undefined) {
          problems.push({
            path: `${path}.profile`,
            message:
              "is not allowed with keyName $1: a captured key is named by the subject (an email), so it is governed per person from the template and the overrides, the same as the Function URL door",
          });
        }
        if (role.ttl !== undefined) {
          problems.push({
            path: `${path}.ttl`,
            message:
              "is not allowed with keyName $1: the captured key is the person key, which expires by Engineers membership rather than by the clock, the same as the Function URL door",
          });
        }
      } else if (keyName.includes("$")) {
        problems.push({
          path: `${path}.keyName`,
          message: `may only use a capture as the whole name (${CAPTURED_KEY_NAME}); a literal is a fixed key name`,
        });
      } else {
        if (isEmailShaped(keyName)) {
          problems.push({
            path: `${path}.keyName`,
            message:
              "is email-shaped; an email-named key belongs to the person path (docs/bifrost-virtual-keys.md). Use keyName $1 with a sub pattern that captures the email instead",
          });
        } else if (!KEY_NAME.test(keyName)) {
          problems.push({
            path: `${path}.keyName`,
            message:
              "must be lowercase letters, digits, dots, underscores and hyphens",
          });
        } else if (literals.has(keyName)) {
          problems.push({
            path: `${path}.keyName`,
            message: `duplicates the key name ${literals.get(keyName)} uses; one key has one role`,
          });
        } else {
          literals.set(keyName, roleName);
        }
        if (typeof role.profile !== "string" || role.profile === "") {
          problems.push({
            path: `${path}.profile`,
            message: "must name a profile in this document",
          });
        } else if (profiles && !(role.profile in profiles)) {
          problems.push({
            path: `${path}.profile`,
            message: `names profile "${role.profile}", which this document does not define`,
          });
        }
      }

      if (keyName === CAPTURED_KEY_NAME) {
        // The profile and ttl checks for a captured key are the refusals above.
      } else if (typeof role.ttl !== "string") {
        problems.push({
          path: `${path}.ttl`,
          message:
            "is required: an identity key must expire so the caller re-mints with the token instead of holding it forever",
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

export const checkInferenceIdentities = (text: string): GovernanceProblem[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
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

/** The profile as the governance body a create or convergence sends. */
export const identityGovernanceState = (profile: InferenceProfile) =>
  governanceDesiredState({
    template: {},
    overrides: { [PROFILE_KEY]: profile },
    email: PROFILE_KEY,
  });

export const identityGovernanceBody = (profile: InferenceProfile) =>
  governanceBody(identityGovernanceState(profile).state);

const matchesSub = (
  matcher: InferenceIdentityRole["sub"],
  sub: string,
): boolean => {
  if (typeof matcher === "string") return matcher === sub;
  const pattern = subPattern(matcher);
  return pattern !== undefined && pattern.test(sub);
};

export type RoleResolution =
  | { kind: "matched"; identity: ResolvedIdentity }
  | { kind: "none" }
  | { kind: "ambiguous"; roles: string[] }
  | { kind: "invalid-key-name" };

/**
 * The role a verified `(iss, sub)` belongs to, with the key name the token
 * expands to. Fail closed: a pair that matches two roles is refused rather
 * than resolved by ordering, and an expansion that is not a valid, non-email
 * key name is refused rather than minted.
 */
export const resolveIdentity = (
  document: InferenceIdentitiesDocument,
  claims: { iss: string; sub: string },
): RoleResolution => {
  const matched = Object.entries(document.roles).filter(
    ([, role]) => role.issuer === claims.iss && matchesSub(role.sub, claims.sub),
  );
  if (matched.length === 0) return { kind: "none" };
  if (matched.length > 1) {
    return { kind: "ambiguous", roles: matched.map(([name]) => name) };
  }
  const [roleName, role] = matched[0];
  const profile =
    role.profile === undefined ? undefined : document.profiles[role.profile];
  if (role.profile !== undefined && !profile) return { kind: "none" };

  const keyName = expandKeyName(role, claims.sub);
  if (!keyName) return { kind: "invalid-key-name" };
  return { kind: "matched", identity: { roleName, role, profile, keyName } };
};

/**
 * The key name a role produces for one sub.
 *
 * A literal is returned as is. `$1` expands to the first capture of the sub
 * pattern, lowercased, and must come out email-shaped: a captured key is a
 * person's key whichever door minted it, so the mint applies the same
 * `Engineers` membership check it applies to the Function URL door.
 */
export const expandKeyName = (
  role: Pick<InferenceIdentityRole, "sub" | "keyName">,
  sub: string,
): string | undefined => {
  if (role.keyName !== CAPTURED_KEY_NAME) {
    return KEY_NAME.test(role.keyName) && !isEmailShaped(role.keyName)
      ? role.keyName
      : undefined;
  }
  const pattern = subPattern(role.sub);
  if (!pattern) return undefined;
  const match = pattern.exec(sub);
  const captured = match?.[1]?.trim().toLowerCase();
  if (!captured || !isEmailShaped(captured)) return undefined;
  return captured;
};

/** Every issuer the document names, for the mint's allowlist check. */
export const configuredIssuers = (
  document: InferenceIdentitiesDocument,
): string[] =>
  [...new Set(Object.values(document.roles).map((role) => role.issuer))].sort();

/**
 * The role and profile an identity key should hold, by the role name its
 * description carries and the key's name. `undefined` means the role left the
 * document (or no longer owns this name), which is the revocation signal.
 */
export const roleForIdentityKey = (
  document: InferenceIdentitiesDocument,
  roleName: string,
  keyName: string,
): { roleName: string; role: InferenceIdentityRole; profile: InferenceProfile } | undefined => {
  const role = document.roles[roleName];
  if (!role) return undefined;
  if (role.keyName !== keyName) return undefined;
  if (role.profile === undefined) return undefined;
  const profile = document.profiles[role.profile];
  if (!profile) return undefined;
  return { roleName, role, profile };
};

/** The role that owns a key name, if any. */
export const roleForKeyName = (
  document: InferenceIdentitiesDocument,
  keyName: string,
):
  | {
      roleName: string;
      role: InferenceIdentityRole;
      profile: InferenceProfile;
    }
  | undefined => {
  for (const [roleName, role] of Object.entries(document.roles)) {
    if (role.keyName !== keyName) continue;
    const profile =
      role.profile === undefined ? undefined : document.profiles[role.profile];
    if (profile) return { roleName, role, profile };
  }
  return undefined;
};

/** RFC3339 with a `Z`, no fractional seconds: the shape Bifrost stores. */
export const rfc3339 = (date: Date): string =>
  date.toISOString().replace(/\.\d{3}Z$/, "Z");

/** The key's expiry for one mint. A role always carries a valid ttl. */
export const identityExpiry = (
  role: InferenceIdentityRole,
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
 * The JWKS fetcher, through the issuer's OIDC discovery document and cached
 * per issuer. A failed discovery is not cached, so the next mint retries.
 */
/**
 * How soon a forced refetch may repeat for one issuer, so a storm of random
 * `kid`s cannot turn into a fetch storm against the issuer.
 */
export const JWKS_FORCED_REFRESH_MIN_MS = 30 * 1000;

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
