import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { readInferenceIdentities } from "../governance-parameters";
import {
  CAPTURED_KEY_NAME,
  MINT_AUDIENCE,
  checkInferenceIdentities,
  checkJwtClaims,
  createJwksFetcher,
  decodeJwt,
  expandKeyName,
  identityExpiry,
  identityGovernanceBody,
  resolveIdentity,
  roleForIdentityKey,
  validateInferenceIdentities,
  verifyJwtSignature,
  type InferenceIdentitiesDocument,
} from "./inference-identities";

/**
 * The inference identity contract: the document's validation, the (iss, sub)
 * resolution, the key name a role produces, and the token verification the
 * mint's second door rests on.
 */

const ISSUER = "https://issuer.example.test";

const document = (
  overrides: Partial<InferenceIdentitiesDocument> = {},
): InferenceIdentitiesDocument => ({
  profiles: {
    "agent-default": {
      provider_configs: [
        {
          provider: "bedrock",
          allowed_models: ["global.anthropic.claude-sonnet-5-5"],
          key_ids: ["*"],
          budgets: [{ max_limit: 200, reset_duration: "1M" }],
        },
      ],
    },
  },
  roles: {
    "bugboss-investigator": {
      issuer: ISSUER,
      sub: "arn:aws:sts::024901689212:assumed-role/bugboss-investigator/run",
      keyName: "bugboss-investigator",
      profile: "agent-default",
      ttl: "24h",
    },
    engineers: {
      issuer: ISSUER,
      sub: {
        pattern:
          "arn:aws:sts::024901689212:assumed-role/AWSReservedSSO_WorkbenchAccess_[^/]+/([^/]+)",
      },
      keyName: CAPTURED_KEY_NAME,
    },
  },
  ...overrides,
});

const role = (overrides: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  sub: "repo:thegoodparty/omni:ref:refs/heads/main",
  keyName: "github-omni-ci",
  profile: "agent-default",
  ttl: "1h",
  ...overrides,
});

const valid = (overrides: Record<string, unknown> = {}) => ({
  profiles: { "agent-default": document().profiles["agent-default"] },
  roles: { ci: role(overrides) },
});

const paths = (value: unknown): string[] =>
  validateInferenceIdentities(value).map((problem) => problem.path);

describe("the inference identities document", () => {
  it("accepts the committed shape", () => {
    assert.deepEqual(validateInferenceIdentities(document()), []);
    assert.deepEqual(validateInferenceIdentities(valid()), []);
  });

  it("refuses a role naming an undefined profile", () => {
    assert.ok(paths(valid({ profile: "nope" })).includes("roles.ci.profile"));
  });

  it("requires a ttl on a literal key and refuses one on a captured key", () => {
    const { ttl: _ttl, ...noTtl } = role();
    assert.ok(paths({ ...valid(), roles: { ci: noTtl } }).includes("roles.ci.ttl"));
    assert.ok(
      paths(valid({ ttl: "0s" })).includes("roles.ci.ttl"),
      "a zero duration is refused",
    );
    assert.ok(
      paths(valid({ ttl: "1q" })).includes("roles.ci.ttl"),
      "1q is not a quarter",
    );

    const captured = {
      profiles: {},
      roles: {
        engineers: {
          issuer: ISSUER,
          sub: { pattern: "role/([^/]+)" },
          keyName: CAPTURED_KEY_NAME,
          ttl: "24h",
          profile: "agent-default",
        },
      },
    };
    const problems = paths(captured);
    assert.ok(problems.includes("roles.engineers.ttl"));
    assert.ok(problems.includes("roles.engineers.profile"));
  });

  it("refuses an email-shaped literal key name", () => {
    assert.ok(paths(valid({ keyName: "jeff@goodparty.org" })).includes("roles.ci.keyName"));
  });

  it("requires $1 to have a sub pattern to capture", () => {
    assert.ok(
      paths(valid({ keyName: CAPTURED_KEY_NAME })).includes("roles.ci.keyName"),
      "a literal sub has nothing to capture",
    );
  });

  it("refuses duplicate literal key names across roles", () => {
    const doc = {
      profiles: valid().profiles,
      roles: {
        a: role(),
        b: role({ sub: "repo:thegoodparty/ops:ref:refs/heads/main" }),
      },
    };
    assert.ok(paths(doc).includes("roles.b.keyName"));
  });

  it("refuses a non-https issuer and a malformed sub pattern", () => {
    assert.ok(paths(valid({ issuer: "http://issuer.example.test" })).includes("roles.ci.issuer"));
    assert.ok(
      paths(valid({ sub: { pattern: "(" } })).includes("roles.ci.sub.pattern"),
    );
  });

  it("refuses description or is_active on a profile: those belong to the mint", () => {
    const doc = valid();
    const problems = validateInferenceIdentities({
      ...doc,
      profiles: {
        "agent-default": { ...doc.profiles["agent-default"], is_active: false },
      },
    }).map((problem) => problem.path);
    assert.ok(problems.includes("profiles.agent-default.is_active"));
  });

  it("checks the text form and reports a JSON error at the document", () => {
    assert.deepEqual(checkInferenceIdentities(JSON.stringify(document())), []);
    const problems = checkInferenceIdentities("{");
    assert.equal(problems.length, 1);
    assert.equal(problems[0].path, "document");
  });

  it("composes a profile into the governance body the reconciler sends", () => {
    const body = identityGovernanceBody(document().profiles["agent-default"]);
    assert.deepEqual(body.provider_configs, [
      {
        provider: "bedrock",
        allowed_models: ["global.anthropic.claude-sonnet-5-5"],
        key_ids: ["*"],
        budgets: [{ max_limit: 200, reset_duration: "1M" }],
      },
    ]);
    assert.deepEqual(body.budgets, []);
    assert.equal(body.calendar_aligned, true);
  });
});

describe("resolving a token's subject to a role", () => {
  it("matches an exact sub and names the literal key", () => {
    const resolution = resolveIdentity(document(), {
      iss: ISSUER,
      sub: "arn:aws:sts::024901689212:assumed-role/bugboss-investigator/run",
    });
    assert.equal(resolution.kind, "matched");
    if (resolution.kind !== "matched") return;
    assert.equal(resolution.identity.roleName, "bugboss-investigator");
    assert.equal(resolution.identity.keyName, "bugboss-investigator");
    assert.ok(resolution.identity.profile);
  });

  it("expands a captured key to the lowercased subject and gives it no profile", () => {
    const resolution = resolveIdentity(document(), {
      iss: ISSUER,
      sub: "arn:aws:sts::024901689212:assumed-role/AWSReservedSSO_WorkbenchAccess_abc/Jeff@GoodParty.org",
    });
    assert.equal(resolution.kind, "matched");
    if (resolution.kind !== "matched") return;
    assert.equal(resolution.identity.keyName, "jeff@goodparty.org");
    assert.equal(resolution.identity.profile, undefined);
  });

  it("refuses a subject that matches no role, and one that matches two", () => {
    assert.equal(
      resolveIdentity(document(), { iss: ISSUER, sub: "someone-else" }).kind,
      "none",
    );
    const overlapping = document({
      roles: {
        ...document().roles,
        anyone: {
          issuer: ISSUER,
          sub: { pattern: ".*" },
          keyName: "anyone",
          profile: "agent-default",
          ttl: "1h",
        },
      },
    });
    const resolution = resolveIdentity(overlapping, {
      iss: ISSUER,
      sub: "arn:aws:sts::024901689212:assumed-role/bugboss-investigator/run",
    });
    assert.equal(resolution.kind, "ambiguous");
  });

  it("does not match a pattern as a substring: the whole sub must match", () => {
    const doc = document({
      roles: {
        prefix: {
          issuer: ISSUER,
          sub: { pattern: "repo:thegoodparty/omni" },
          keyName: "prefix",
          profile: "agent-default",
          ttl: "1h",
        },
      },
    });
    assert.equal(
      resolveIdentity(doc, { iss: ISSUER, sub: "repo:thegoodparty/omni:ref:refs/heads/main" }).kind,
      "none",
    );
  });

  it("fails closed on a capture that does not expand to an email", () => {
    const doc = document({
      roles: {
        engineers: {
          issuer: ISSUER,
          sub: { pattern: "role/([^/]+)" },
          keyName: CAPTURED_KEY_NAME,
        },
      },
    });
    assert.equal(
      resolveIdentity(doc, { iss: ISSUER, sub: "role/not-an-email" }).kind,
      "invalid-key-name",
    );
  });

  it("keys a role's identity key back to its role and profile", () => {
    const found = roleForIdentityKey(
      document(),
      "bugboss-investigator",
      "bugboss-investigator",
    );
    assert.ok(found);
    assert.equal(found.roleName, "bugboss-investigator");
    assert.equal(
      roleForIdentityKey(document(), "bugboss-investigator", "different-name"),
      undefined,
    );
    assert.equal(roleForIdentityKey(document(), "gone", "bugboss-investigator"), undefined);
  });

  it("computes the key expiry from the role's ttl, RFC3339 with no fraction", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const expires = identityExpiry(document().roles["bugboss-investigator"], now);
    assert.equal(expires, "2026-12-19T12:00:00Z");
  });

  it("expands a captured key name through the exported helper", () => {
    assert.equal(
      expandKeyName(
        { sub: { pattern: "role/([^/]+)" }, keyName: CAPTURED_KEY_NAME },
        "role/Jeff@GoodParty.org",
      ),
      "jeff@goodparty.org",
    );
    assert.equal(
      expandKeyName({ sub: "literal", keyName: "literal-key" }, "literal"),
      "literal-key",
    );
  });
});

describe("token verification", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const jwks = { keys: [{ ...jwk, kid: "k1" }] };

  const sign = (
    payload: Record<string, unknown>,
    header: Record<string, unknown> = { alg: "RS256", kid: "k1" },
  ): string => {
    const encode = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode(header)}.${encode(payload)}`;
    const signer = createSign("RSA-SHA256");
    signer.update(input);
    return `${input}.${signer.sign(privateKey).toString("base64url")}`;
  };

  const claims = (overrides: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    sub: "a-subject",
    aud: MINT_AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 600,
    ...overrides,
  });

  it("decodes three parts and rejects a malformed token", () => {
    const decoded = decodeJwt(sign(claims()));
    assert.ok(decoded);
    assert.equal(decoded.header.alg, "RS256");
    assert.equal(decoded.payload.sub, "a-subject");
    assert.equal(decodeJwt("not-a-jwt"), undefined);
    assert.equal(decodeJwt("a.b"), undefined);
  });

  it("verifies a signature against the matching kid and refuses a forgery", () => {
    const token = sign(claims());
    const decoded = decodeJwt(token)!;
    assert.equal(verifyJwtSignature(decoded, jwks), true);

    const forged = decodeJwt(sign(claims(), { alg: "RS256", kid: "other" }))!;
    assert.equal(verifyJwtSignature(forged, jwks), false);

    const tampered = sign(claims());
    const [h, p, s] = tampered.split(".");
    const altered = decodeJwt(`${h}.${Buffer.from(JSON.stringify(claims({ sub: "evil" }))).toString("base64url")}.${s}`)!;
    assert.equal(verifyJwtSignature(altered, jwks), false);
  });

  it("verifies RS384 and RS512 with their own digests, not SHA-256", () => {
    const signWith = (
      alg: "RS384" | "RS512",
      payload: Record<string, unknown>,
    ): string => {
      const encode = (value: unknown): string =>
        Buffer.from(JSON.stringify(value)).toString("base64url");
      const input = `${encode({ alg, kid: "k1" })}.${encode(payload)}`;
      const signer = createSign(
        alg === "RS384" ? "RSA-SHA384" : "RSA-SHA512",
      );
      signer.update(input);
      return `${input}.${signer.sign(privateKey).toString("base64url")}`;
    };
    for (const alg of ["RS384", "RS512"] as const) {
      const decoded = decodeJwt(signWith(alg, claims()))!;
      assert.equal(verifyJwtSignature(decoded, jwks), true, alg);
    }
  });

  it("refuses alg none and an HMAC algorithm, whatever the key says", () => {
    const unsigned = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(claims())).toString("base64url");
    const decoded = decodeJwt(`${unsigned}.${payload}.`)!;
    assert.equal(verifyJwtSignature(decoded, jwks), false);
    const hmac = decodeJwt(`${Buffer.from(JSON.stringify({ alg: "HS256", kid: "k1" })).toString("base64url")}.${payload}.sig`)!;
    assert.equal(verifyJwtSignature(hmac, jwks), false);
  });

  it("checks issuer, audience, sub, exp and nbf", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const base = { payload: claims({ exp: Math.floor(now.getTime() / 1000) + 60 }), issuer: ISSUER, audience: MINT_AUDIENCE, now };
    assert.deepEqual(checkJwtClaims(base), { ok: true });
    assert.equal(
      checkJwtClaims({ ...base, payload: { ...base.payload, iss: "https://other" } }).ok,
      false,
    );
    assert.equal(
      checkJwtClaims({ ...base, payload: { ...base.payload, aud: "other-service" } }).ok,
      false,
    );
    assert.equal(
      checkJwtClaims({ ...base, payload: { ...base.payload, exp: Math.floor(now.getTime() / 1000) - 120 } }).ok,
      false,
    );
    assert.equal(
      checkJwtClaims({ ...base, payload: { ...base.payload, nbf: Math.floor(now.getTime() / 1000) + 120 } }).ok,
      false,
    );
  });

  it("reads the JWKS through discovery and caches it, not caching a failure", async () => {
    let fetchCount = 0;
    let failing = false;
    const fetchJson = async (url: string): Promise<unknown> => {
      fetchCount++;
      if (failing) throw new Error("network");
      if (url.endsWith("/.well-known/openid-configuration")) {
        return { jwks_uri: `${ISSUER}/keys` };
      }
      return jwks;
    };
    const fetcher = createJwksFetcher({ now: () => 0, fetchJson });
    const first = await fetcher(ISSUER);
    assert.equal(first.keys.length, 1);
    const countAfterFirst = fetchCount;
    await fetcher(ISSUER);
    assert.equal(fetchCount, countAfterFirst, "a second call inside the ttl is served from cache");

    failing = true;
    await assert.rejects(
      createJwksFetcher({ now: () => 0, fetchJson })(ISSUER),
      /network/,
    );
  });
});

describe("the JWKS cache under key rotation", () => {
  const first = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const second = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwkFor = (pair: typeof first, kid: string): Record<string, unknown> => ({
    ...(pair.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid,
  });

  it("forces one refetch on an unknown kid and rate-limits it", async () => {
    let now = 0;
    let fetches = 0;
    let keys = [jwkFor(first, "k1")];
    const fetchJson = async (url: string): Promise<unknown> => {
      if (url.endsWith("/.well-known/openid-configuration")) {
        return { jwks_uri: `${ISSUER}/keys` };
      }
      fetches++;
      return { keys };
    };
    const fetcher = createJwksFetcher({ now: () => now, fetchJson });

    // Prime the cache with the old key set.
    const initial = await fetcher(ISSUER);
    assert.equal(initial.keys.length, 1);
    const afterPrime = fetches;

    // The issuer rotates: the cached set is still served inside the ttl...
    keys = [jwkFor(first, "k1"), jwkFor(second, "k2")];
    const cached = await fetcher(ISSUER);
    assert.equal(cached.keys.length, 1, "the ttl cache still returns the old set");

    // ...and a forced refetch picks the new key up.
    const forced = await fetcher(ISSUER, { force: true });
    assert.equal(forced.keys.length, 2);
    assert.equal(fetches, afterPrime + 1);

    // A second forced call inside the rate-limit window is served from cache.
    now += 5_000;
    const again = await fetcher(ISSUER, { force: true });
    assert.equal(again.keys.length, 2);
    assert.equal(fetches, afterPrime + 1, "no second fetch inside the window");

    // After the window, a forced refetch fetches again.
    now += 31_000;
    await fetcher(ISSUER, { force: true });
    assert.equal(fetches, afterPrime + 2);
  });
});

describe("the committed identity roles", () => {
  const committed = JSON.parse(readInferenceIdentities()) as InferenceIdentitiesDocument;
  const config = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "config.json"), "utf8"),
  ) as {
    providers?: Record<string, { keys: Array<{ models: string[] }> }>;
  };

  const served = (provider: string): string[] =>
    [...new Set((config.providers?.[provider]?.keys ?? []).flatMap((key) => key.models))];

  it("is valid at apply time", () => {
    assert.deepEqual(checkInferenceIdentities(readInferenceIdentities()), []);
  });

  it("names only models the gateway actually serves", () => {
    // Same contract the template's allowed_models obey: a model allowed here
    // but absent from config.json is a 404 at request time.
    for (const [name, profile] of Object.entries(committed.profiles)) {
      for (const entry of profile.provider_configs ?? []) {
        if (typeof entry === "string") continue;
        const available = served(entry.provider);
        assert.ok(
          available.length > 0,
          `profile ${name} names provider ${entry.provider}, which config.json does not serve`,
        );
        for (const model of entry.allowed_models ?? []) {
          assert.ok(
            available.includes(model),
            `profile ${name} allows ${model} on ${entry.provider}, which config.json does not serve`,
          );
        }
      }
    }
  });

  it("gives every literal role a profile that exists and a ttl", () => {
    for (const [name, role] of Object.entries(committed.roles)) {
      if (role.keyName === CAPTURED_KEY_NAME) continue;
      assert.ok(role.profile && role.profile in committed.profiles, `${name} has no profile`);
      assert.ok(role.ttl, `${name} has no ttl`);
    }
  });

  it("keeps the GitHub roles on a pull_request subject, not a main ref", () => {
    // A pull_request run presents repo:<owner>/<repo>:pull_request; a main run
    // presents :ref:refs/heads/main. The roles are named for PRs, so the
    // subjects must be the pull_request ones.
    const github = Object.entries(committed.roles).filter(
      ([, role]) => role.issuer === "https://token.actions.githubusercontent.com",
    );
    assert.ok(github.length >= 2);
    for (const [name, role] of github) {
      assert.match(
        String(role.sub),
        /^repo:thegoodparty\/(omni|ops):pull_request$/,
        `${name} does not match a pull_request subject`,
      );
    }
  });
});
