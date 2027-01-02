import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { readInferenceIdentities } from "../governance-parameters";
import {
  MINT_AUDIENCE,
  checkInferenceIdentities,
  checkJwtClaims,
  claimValue,
  createJwksFetcher,
  decodeJwt,
  identityExpiry,
  parseInferenceIdentities,
  policyGovernanceBody,
  resolveIdentity,
  roleOwnsKey,
  stripJsoncComments,
  validateInferenceIdentities,
  verifyJwtSignature,
  type InferenceIdentitiesDocument,
} from "./inference-identities";

/**
 * The inference identity contract: the document's validation, the role
 * resolution, the derived key name, and the token verification the mint's
 * second door rests on.
 */

const ISSUER = "https://issuer.example.test";

const document = (
  overrides: Partial<InferenceIdentitiesDocument> = {},
): InferenceIdentitiesDocument => ({
  policies: {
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
      conditions: [
        {
          claim: "sub",
          equals: "arn:aws:sts::024901689212:assumed-role/bugboss-investigator/run",
        },
      ],
      policy: "agent-default",
      ttl: "24h",
    },
    engineers: {
      issuer: ISSUER,
      conditions: [
        { claim: "sub", matches: "role/AWSReservedSSO_WorkbenchAccess_[a-f0-9]+" },
      ],
      identity: "https://sts.amazonaws.com/identity_store_user_id",
      policy: "agent-default",
      ttl: "365d",
    },
  },
  ...overrides,
});

const role = (overrides: Record<string, unknown> = {}) => ({
  issuer: ISSUER,
  conditions: [{ claim: "sub", equals: "repo:thegoodparty/omni:pull_request" }],
  policy: "agent-default",
  ttl: "1h",
  ...overrides,
});

const valid = (overrides: Record<string, unknown> = {}) => ({
  policies: { "agent-default": document().policies["agent-default"] },
  roles: { ci: role(overrides) },
});

const paths = (value: unknown): string[] =>
  validateInferenceIdentities(value).map((problem) => problem.path);

describe("the inference identities document", () => {
  it("accepts the committed shape, comments and all", () => {
    assert.deepEqual(
      checkInferenceIdentities(readInferenceIdentities()),
      [],
      "the committed document is valid JSONC in this shape",
    );
    assert.deepEqual(validateInferenceIdentities(document()), []);
    assert.deepEqual(validateInferenceIdentities(valid()), []);
  });

  it("strips JSONC comments without mangling https URLs", () => {
    const text = `{
      // leading comment
      "a": "https://example.test/path", // trailing comment
      "b": "has // slashes inside" /* block */,
      "c": "escaped \\" // not a comment"
    }`;
    const parsed = JSON.parse(stripJsoncComments(text)) as Record<string, string>;
    assert.equal(parsed.a, "https://example.test/path");
    assert.equal(parsed.b, "has // slashes inside");
    assert.equal(parsed.c, 'escaped " // not a comment');
  });

  it("parses the committed JSONC document", () => {
    const doc = parseInferenceIdentities(readInferenceIdentities()) as InferenceIdentitiesDocument;
    assert.ok(Object.keys(doc.policies).length > 0);
    assert.ok(Object.keys(doc.roles).length > 0);
  });

  it("refuses a role naming an undefined policy", () => {
    assert.ok(paths(valid({ policy: "nope" })).includes("roles.ci.policy"));
  });

  it("requires a ttl and refuses a zero or malformed one", () => {
    const { ttl: _ttl, ...noTtl } = role();
    assert.ok(paths({ ...valid(), roles: { ci: noTtl } }).includes("roles.ci.ttl"));
    assert.ok(paths(valid({ ttl: "0s" })).includes("roles.ci.ttl"));
    assert.ok(paths(valid({ ttl: "1q" })).includes("roles.ci.ttl"));
  });

  it("requires at least one condition, each naming a claim and one operator", () => {
    assert.ok(
      paths({ ...valid(), roles: { ci: role({ conditions: [] }) } }).includes(
        "roles.ci.conditions",
      ),
    );
    assert.ok(
      paths(
        valid({ conditions: [{ claim: "sub" }] }),
      ).includes("roles.ci.conditions[0]"),
      "a condition with neither equals nor matches is refused",
    );
    assert.ok(
      paths(
        valid({
          conditions: [{ claim: "sub", equals: "a", matches: "b" }],
        }),
      ).includes("roles.ci.conditions[0]"),
      "a condition with both operators is refused",
    );
    assert.ok(
      paths(
        valid({ conditions: [{ claim: "sub", matches: "(" }] }),
      ).includes("roles.ci.conditions[0].matches"),
    );
  });

  it("refuses a non-https issuer and an empty identity", () => {
    assert.ok(paths(valid({ issuer: "http://issuer.example.test" })).includes("roles.ci.issuer"));
    assert.ok(paths(valid({ identity: "" })).includes("roles.ci.identity"));
  });

  it("checks the text form and reports a JSON error at the document", () => {
    assert.deepEqual(checkInferenceIdentities(JSON.stringify(document())), []);
    const problems = checkInferenceIdentities("{");
    assert.equal(problems.length, 1);
    assert.equal(problems[0].path, "document");
  });

  it("composes a policy into the governance body the reconciler sends", () => {
    const body = policyGovernanceBody(document().policies["agent-default"]);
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

describe("resolving a verified token to a role", () => {
  const claims = (overrides: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    sub: "arn:aws:sts::024901689212:assumed-role/bugboss-investigator/run",
    ...overrides,
  });

  it("matches an exact condition and names the key after the role", () => {
    const resolution = resolveIdentity(document(), claims(), ISSUER);
    assert.equal(resolution.kind, "matched");
    if (resolution.kind !== "matched") return;
    assert.equal(resolution.identity.roleName, "bugboss-investigator");
    assert.equal(resolution.identity.keyName, "bugboss-investigator");
    assert.ok(resolution.identity.policy);
  });

  it("matches a regex condition and names the key after the identity claim", () => {
    const resolution = resolveIdentity(
      document(),
      claims({
        sub: "role/AWSReservedSSO_WorkbenchAccess_abc123",
        "https://sts.amazonaws.com/": {
          identity_store_user_id: "48F1F340-F0D1-706E-ABFC-97D6CC5E0F40",
        },
      }),
      ISSUER,
    );
    assert.equal(resolution.kind, "matched");
    if (resolution.kind !== "matched") return;
    assert.equal(
      resolution.identity.keyName,
      "engineers:48f1f340-f0d1-706e-abfc-97d6cc5e0f40",
    );
  });

  it("refuses a subject that matches no role, and one that matches two", () => {
    assert.equal(resolveIdentity(document(), claims({ sub: "someone" }), ISSUER).kind, "none");
    const overlapping = document({
      roles: {
        ...document().roles,
        anyone: {
          issuer: ISSUER,
          conditions: [{ claim: "sub", matches: ".*" }],
          policy: "agent-default",
          ttl: "1h",
        },
      },
    });
    const resolution = resolveIdentity(
      overlapping,
      claims(),
      ISSUER,
    );
    assert.equal(resolution.kind, "ambiguous");
  });

  it("refuses a resolution whose identity claim is absent, or makes a key name that is not usable", () => {
    const missing = resolveIdentity(
      document(),
      claims({ sub: "role/AWSReservedSSO_WorkbenchAccess_abc123" }),
      ISSUER,
    );
    assert.equal(missing.kind, "invalid-key-name");

    const bad = document({
      roles: {
        engineers: {
          issuer: ISSUER,
          conditions: [{ claim: "sub", matches: "role/.*" }],
          identity: "sub",
          policy: "agent-default",
          ttl: "1h",
        },
      },
    });
    assert.equal(
      resolveIdentity(bad, claims({ sub: "role/has spaces" }), ISSUER).kind,
      "invalid-key-name",
    );
  });

  it("reads a nested claim by path and a top-level claim by name", () => {
    const payload = {
      sub: "top",
      "https://sts.amazonaws.com/": { identity_store_user_id: "u-1" },
    };
    assert.equal(claimValue(payload, "sub"), "top");
    assert.equal(
      claimValue(payload, "https://sts.amazonaws.com/identity_store_user_id"),
      "u-1",
    );
    assert.equal(claimValue(payload, "missing"), undefined);
  });

  it("a role owns its name, or its prefix when it derives an identity", () => {
    const doc = document();
    assert.equal(roleOwnsKey(doc, "bugboss-investigator", "bugboss-investigator"), true);
    assert.equal(roleOwnsKey(doc, "bugboss-investigator", "other"), false);
    assert.equal(roleOwnsKey(doc, "engineers", "engineers:abc"), true);
    assert.equal(roleOwnsKey(doc, "engineers", "engineers"), false);
    assert.equal(roleOwnsKey(doc, "gone", "gone"), false);
  });

  it("computes the key expiry from the role's ttl, RFC3339 with no fraction", () => {
    const now = new Date("2026-12-18T12:00:00.000Z");
    const expires = identityExpiry(document().roles["bugboss-investigator"], now);
    assert.equal(expires, "2026-12-19T12:00:00Z");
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
    const altered = decodeJwt(
      `${h}.${Buffer.from(JSON.stringify(claims({ sub: "evil" }))).toString("base64url")}.${s}`,
    )!;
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
      const signer = createSign(alg === "RS384" ? "RSA-SHA384" : "RSA-SHA512");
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
    const hmac = decodeJwt(
      `${Buffer.from(JSON.stringify({ alg: "HS256", kid: "k1" })).toString("base64url")}.${payload}.sig`,
    )!;
    assert.equal(verifyJwtSignature(hmac, jwks), false);
  });

  it("checks issuer, audience, sub, exp and nbf", () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const base = {
      payload: claims({ exp: Math.floor(now.getTime() / 1000) + 60 }),
      issuer: ISSUER,
      audience: MINT_AUDIENCE,
      now,
    };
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
      checkJwtClaims({
        ...base,
        payload: { ...base.payload, exp: Math.floor(now.getTime() / 1000) - 120 },
      }).ok,
      false,
    );
    assert.equal(
      checkJwtClaims({
        ...base,
        payload: { ...base.payload, nbf: Math.floor(now.getTime() / 1000) + 120 },
      }).ok,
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

describe("the committed identity roles", () => {
  const committed = parseInferenceIdentities(
    readInferenceIdentities(),
  ) as InferenceIdentitiesDocument;
  const config = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "config.json"), "utf8"),
  ) as {
    providers?: Record<string, { keys: Array<{ models: string[] }> }>;
  };

  const served = (provider: string): string[] =>
    [...new Set((config.providers?.[provider]?.keys ?? []).flatMap((key) => key.models))];

  it("names only models the gateway actually serves", () => {
    for (const [name, policy] of Object.entries(committed.policies)) {
      for (const entry of policy.provider_configs ?? []) {
        if (typeof entry === "string") continue;
        const available = served(entry.provider);
        assert.ok(
          available.length > 0,
          `policy ${name} names provider ${entry.provider}, which config.json does not serve`,
        );
        for (const model of entry.allowed_models ?? []) {
          assert.ok(
            available.includes(model),
            `policy ${name} allows ${model} on ${entry.provider}, which config.json does not serve`,
          );
        }
      }
    }
  });

  it("gives every role a policy that exists and a ttl", () => {
    for (const [name, role] of Object.entries(committed.roles)) {
      assert.ok(role.policy in committed.policies, `${name} has no policy`);
      assert.ok(role.ttl, `${name} has no ttl`);
    }
  });

  it("keeps the GitHub roles on a pull_request subject", () => {
    const github = Object.entries(committed.roles).filter(
      ([, role]) => role.issuer === "https://token.actions.githubusercontent.com",
    );
    assert.ok(github.length >= 2);
    for (const [name, role] of github) {
      const sub = role.conditions.find((condition) => condition.claim === "sub");
      assert.ok(sub, `${name} has no sub condition`);
      assert.match(
        String(sub.equals),
        /^repo:thegoodparty\/(omni|ops):pull_request$/,
        `${name} does not match a pull_request subject`,
      );
    }
  });

  it("names the infra account's real STS issuer, not a stale literal", () => {
    // The value is assigned by AWS when federation is enabled and is stable, so
    // it is written down in the infra stack as a constant. If the two disagree
    // every agent Lambda token is a 403 unknown-identity with nothing saying why.
    const { INFRASTRUCTURE_STS_ISSUER } = require("../../deploy-infrastructure/outbound-web-identity") as {
      INFRASTRUCTURE_STS_ISSUER: string;
    };
    const role = committed.roles["agent-example"];
    assert.ok(role, "agent-example role is missing");
    assert.equal(role.issuer, INFRASTRUCTURE_STS_ISSUER);
  });

  it("gives every agent Lambda its own infra role, keyed by the role ARN the token names", () => {
    // Each agent Lambda gets an `agent-<id>` role in the infrastructure
    // account, and `sts:GetWebIdentityToken` puts that role's ARN in the token's
    // `sub`. A Lambda with no matching role entry is refused by the proxy as an
    // unknown identity, so deploying an agent directory alone is not enough to
    // run it.
    const { INFRASTRUCTURE_ACCOUNT_ID } = require("../../utils/accounts") as {
      INFRASTRUCTURE_ACCOUNT_ID: string;
    };
    const { INFRASTRUCTURE_STS_ISSUER } = require("../../deploy-infrastructure/outbound-web-identity") as {
      INFRASTRUCTURE_STS_ISSUER: string;
    };
    const agentDirs = fs
      .readdirSync(path.resolve(__dirname, "../../agents"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .filter((entry) => fs.existsSync(path.join(__dirname, "../../agents", entry.name, "agent.ts")))
      .map((entry) => entry.name)
      .sort();
    assert.ok(agentDirs.length > 0, "no agent directories found");
    for (const id of agentDirs) {
      const role = committed.roles[`agent-${id}`];
      assert.ok(role, `agent-${id} has no inference identity role in inference-identities.jsonc`);
      assert.equal(role.issuer, INFRASTRUCTURE_STS_ISSUER);
      const sub = role.conditions.find((condition) => condition.claim === "sub");
      assert.equal(
        sub?.equals,
        `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/agent-${id}`,
      );
    }
  });

  it("does not carry a budget on the workload policy, which is rate-limited instead", () => {
    const policy = committed.policies["workload-default"];
    assert.ok(policy, "workload-default is missing");
    assert.equal(policy.budgets, undefined, "no key-level budget on the workload policy");
    for (const entry of policy.provider_configs ?? []) {
      if (typeof entry === "string") continue;
      assert.equal(entry.budgets, undefined, "no provider budget on the workload policy");
    }
    assert.ok(policy.rate_limit, "the workload policy carries a rate limit");
  });

  it("gives Agent Swarm only its two role aliases and the upstream model they resolve to", () => {
    // The requirement is exact: coordinator-default, worker-default and the
    // served upstream model they resolve to, and nothing else. router-default
    // shares the same family but resolves to the standard router, so it and
    // the standard catalog name are deliberately absent. Bifrost's model check
    // permits a name when the allowed list names it, or when it is a key alias
    // whose model_id is in the allowed list, so the expected set is checked
    // against the gateway's own aliases rather than just against the file.
    const policy = committed.policies["agent-swarm"];
    assert.ok(policy, "agent-swarm policy is missing");
    const providerConfigs = Array.isArray(policy.provider_configs)
      ? policy.provider_configs
      : [];
    assert.equal(providerConfigs.length, 1, "Agent Swarm may reach exactly one provider");
    const entry = providerConfigs[0];
    assert.ok(entry, "agent-swarm has no provider config entry");
    assert.equal(entry.provider, "fireworks");
    assert.deepEqual(entry.key_ids, ["*"]);
    assert.deepEqual([...(entry.allowed_models ?? [])].sort(), [
      "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot",
      "coordinator-default",
      "worker-default",
    ]);
    assert.ok(policy.rate_limit, "the agent-swarm policy carries a rate limit");
    assert.equal(policy.budgets, undefined, "no key-level budget on the agent-swarm policy");
    assert.equal(entry.budgets, undefined, "no provider budget on the agent-swarm policy");

    const gateway = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, "config.json"), "utf8"),
    ) as {
      providers?: Record<
        string,
        { keys: Array<{ models: string[]; aliases?: Record<string, { model_id: string }> }> }
      >;
    };
    const fireworksKey = gateway.providers?.fireworks?.keys?.[0];
    assert.ok(fireworksKey, "config.json has no fireworks key");
    const allowed = new Set(entry.allowed_models ?? []);
    // IsModelAllowedForProvider's two paths (explicitListAllows, then the key
    // alias target check in framework/modelcatalog/models.go).
    const permitted = (name: string): boolean => {
      if (allowed.has(name)) return true;
      const target = fireworksKey.aliases?.[name]?.model_id;
      return target !== undefined && allowed.has(target);
    };
    for (const name of fireworksKey.models) {
      assert.equal(
        permitted(name),
        ["accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot", "coordinator-default", "worker-default"].includes(name),
        `Agent Swarm's allowlist ${permitted(name) ? "permits" : "refuses"} ${name}`,
      );
    }
    assert.equal(permitted("router-default"), false, "router-default must not be reachable");
    assert.equal(
      permitted("accounts/fireworks/models/deepseek-v4p1-flash-1214-us"),
      false,
      "the standard catalog sibling router-default resolves alongside must not be reachable",
    );
    for (const [provider, configured] of Object.entries(gateway.providers ?? {})) {
      if (provider === "fireworks") continue;
      assert.ok(
        !providerConfigs.some((candidate) => candidate.provider === provider),
        `Agent Swarm's policy names ${provider}, which would open its models; only fireworks may be reachable`,
      );
      for (const key of configured.keys) {
        for (const model of key.models) {
          assert.equal(
            allowed.has(model),
            false,
            `Agent Swarm's allowlist names ${model} on ${provider}; only the two role aliases and their upstream fireworks model may be reachable`,
          );
        }
      }
    }
  });

  it("gives Agent Swarm the swarm host's infra STS role and the narrow policy", () => {
    const { INFRASTRUCTURE_ACCOUNT_ID } = require("../../utils/accounts") as {
      INFRASTRUCTURE_ACCOUNT_ID: string;
    };
    const { INFRASTRUCTURE_STS_ISSUER } = require("../../deploy-infrastructure/outbound-web-identity") as {
      INFRASTRUCTURE_STS_ISSUER: string;
    };
    const role = committed.roles["agent-swarm"];
    assert.ok(role, "agent-swarm role is missing");
    assert.equal(role.issuer, INFRASTRUCTURE_STS_ISSUER);
    assert.deepEqual(role.conditions, [
      {
        claim: "sub",
        equals: `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/delegate-swarm-host`,
      },
    ]);
    assert.equal(role.policy, "agent-swarm");
    assert.equal(role.ttl, "24h");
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
