import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  identityKeyDescription,
  mintIdentityKey,
  type VirtualKey,
} from "./vk-mint-core";
import type { InferenceIdentitiesDocument } from "./inference-identities";
import {
  reconcileGovernance,
  reconcileVirtualKeys,
  type JanitorGateway,
} from "./vk-janitor-core";

/**
 * The reconciler's handling of identity keys: converged to their role's
 * profile while the role is in the document, deactivated when the role leaves,
 * and never confused with a person key.
 */

const NOW = new Date("2026-12-18T12:00:00Z");

const key = (overrides: Partial<VirtualKey> & { name: string }): VirtualKey => ({
  id: `id-${overrides.name}`,
  value: "sk-bf-value",
  is_active: true,
  expires_at: "2026-12-19T12:00:00Z",
  delete_after_expire: null,
  ...overrides,
});

const gateway = (keys: VirtualKey[]) => {
  const updates: Array<{ id: string; body: Record<string, unknown> }> = [];
  const g: JanitorGateway = {
    list: async () => ({ keys, totalCount: keys.length }),
    update: async (id, body) => {
      updates.push({ id, body });
      return key({ name: "updated", id });
    },
  };
  return { g, updates };
};

const directory = () => ({
  getUserId: async () => "user-1",
  listMemberUserIds: async () => ["user-1"],
});

const identities = (
  roles: InferenceIdentitiesDocument["roles"] = {},
  policies: InferenceIdentitiesDocument["policies"] = {},
): InferenceIdentitiesDocument => ({ policies, roles });

const PROFILE = {
  provider_configs: [
    {
      provider: "bedrock",
      allowed_models: ["m"],
      key_ids: ["*"],
      budgets: [{ max_limit: 200, reset_duration: "1M" }],
    },
  ],
};

const template = {
  provider_configs: [{ provider: "bedrock", allowed_models: ["m"], key_ids: ["*"] }],
  calendar_aligned: true,
};

describe("the revocation loop's identity keys", () => {
  it("keeps an active identity key whose role still owns it, without an email lookup", async () => {
    const { g, updates } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
      }),
    ]);
    const lookups: string[] = [];
    const result = await reconcileVirtualKeys({
      directory: {
        ...directory(),
        getUserId: async (email) => {
          lookups.push(email);
          return "user-1";
        },
      },
      gateway: g,
      now: NOW,
      identities: identities({
        "bugboss-investigator": {
          issuer: "https://i",
          conditions: [{ claim: "sub", equals: "s" }],
          policy: "p",
          ttl: "24h",
        },
      }),
    });
    assert.deepEqual(result.kept, ["bugboss-investigator"]);
    assert.deepEqual(result.deactivated, []);
    assert.deepEqual(updates, []);
    assert.deepEqual(lookups, [], "an identity key has no directory owner");
  });

  it("deactivates an identity key whose role left the document, with the retention timer", async () => {
    const { g, updates } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
      }),
    ]);
    const result = await reconcileVirtualKeys({
      directory: directory(),
      gateway: g,
      now: NOW,
      identities: identities({}, { p: PROFILE }),
    });
    assert.deepEqual(result.deactivated, [
      { name: "bugboss-investigator", reason: "role-retired" },
    ]);
    assert.equal(updates.length, 1);
    assert.equal(updates[0].body.is_active, false);
    assert.equal(updates[0].body.delete_after_expire, true);
    assert.equal(updates[0].body.expires_at, "2027-03-18T12:00:00Z");
  });

  it("skips identity keys when the identities document could not be read", async () => {
    const { g, updates } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
      }),
    ]);
    const result = await reconcileVirtualKeys({
      directory: directory(),
      gateway: g,
      now: NOW,
    });
    assert.deepEqual(result.skipped, [
      { name: "bugboss-investigator", reason: "identity-key" },
    ]);
    assert.deepEqual(updates, []);
  });

  it("leaves a person key on the membership path, unchanged", async () => {
    const { g, updates } = gateway([
      key({
        name: "jeff@goodparty.org",
        description: "lambda-managed per-user key, minted from Identity Center membership",
      }),
    ]);
    const result = await reconcileVirtualKeys({
      directory: {
        getUserId: async () => null,
        listMemberUserIds: async () => ["user-1"],
      },
      gateway: g,
      now: NOW,
      identities: identities({}, { p: PROFILE }),
    });
    assert.deepEqual(result.deactivated, [
      { name: "jeff@goodparty.org", reason: "owner-unresolved" },
    ]);
    assert.equal(updates.length, 1);
  });
});

describe("the convergence loop's identity keys", () => {
  it("converges an identity key to its role's profile, with no directory lookup", async () => {
    const { g, updates } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
        provider_configs: [
          { provider: "bedrock", allowed_models: ["other"], key_ids: ["*"] },
        ],
      }),
    ]);
    const lookups: string[] = [];
    const result = await reconcileGovernance({
      gateway: g,
      directory: {
        ...directory(),
        getUserId: async (email) => {
          lookups.push(email);
          return "user-1";
        },
      },
      template,
      overrides: {},
      identities: identities(
        {
          "bugboss-investigator": {
            issuer: "https://i",
            conditions: [{ claim: "sub", equals: "s" }],
            policy: "p",
            ttl: "24h",
          },
        },
        { p: PROFILE },
      ),
    });
    assert.equal(result.changed, 1);
    assert.deepEqual(result.applied[0].fields, [
      "provider_configs",
      "calendar_aligned",
    ]);
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].body.provider_configs, [
      {
        provider: "bedrock",
        allowed_models: ["m"],
        key_ids: ["*"],
        budgets: [{ max_limit: 200, reset_duration: "1M" }],
      },
    ]);
    assert.deepEqual(lookups, []);
  });

  it("skips an identity key whose role left the document: revocation owns it", async () => {
    const { g, updates } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
      }),
    ]);
    const result = await reconcileGovernance({
      gateway: g,
      directory: directory(),
      template,
      overrides: {},
      identities: identities({}, { p: PROFILE }),
    });
    assert.deepEqual(result.skipped, [
      { name: "bugboss-investigator", reason: "role-retired" },
    ]);
    assert.deepEqual(updates, []);
  });

  it("skips identity keys when the identities document is absent", async () => {
    const { g } = gateway([
      key({
        name: "bugboss-investigator",
        description: identityKeyDescription("bugboss-investigator"),
      }),
    ]);
    const result = await reconcileGovernance({
      gateway: g,
      directory: directory(),
      template,
      overrides: {},
    });
    assert.deepEqual(result.skipped, [
      { name: "bugboss-investigator", reason: "identity-key" },
    ]);
  });
});

describe("deleteOnExpire on identity keys", () => {
  it("creates a run-scoped key with delete_after_expire, and keeps it on a re-mint", async () => {
    const creates: Record<string, unknown>[] = [];
    const updates: Record<string, unknown>[] = [];
    const policy = { provider_configs: [{ provider: "bedrock", allowed_models: ["m"], key_ids: ["*"] }] };
    let stored: VirtualKey | undefined;

    const gateway = {
      list: async () => ({ keys: stored ? [stored] : [], totalCount: stored ? 1 : 0 }),
      create: async (body: Record<string, unknown>) => {
        creates.push(body);
        stored = {
          id: "k1",
          name: String(body.name),
          value: "sk-bf-value",
          is_active: true,
          expires_at: String(body.expires_at),
          delete_after_expire: body.delete_after_expire as boolean | undefined,
          description: String(body.description),
        };
        return stored;
      },
      update: async (_id: string, body: Record<string, unknown>) => {
        updates.push(body);
        stored = { ...(stored as VirtualKey), ...body, value: "sk-bf-value" } as VirtualKey;
        return stored as VirtualKey;
      },
    };

    await mintIdentityKey({
      gateway,
      roleName: "github-omni-pr",
      keyName: "github-omni-pr:12345",
      policy: policy as never,
      expiresAt: "2026-12-19T12:00:00Z",
      deleteOnExpire: true,
    });
    assert.equal(creates[0].delete_after_expire, true);

    // A second job of the same run re-mints: the flag must survive.
    await mintIdentityKey({
      gateway,
      roleName: "github-omni-pr",
      keyName: "github-omni-pr:12345",
      policy: policy as never,
      expiresAt: "2026-12-19T13:00:00Z",
      deleteOnExpire: true,
    });
    assert.equal(updates.length, 1);
    assert.equal(updates[0].delete_after_expire, true);
  });

  it("clears the flag on a role that does not delete on expiry", async () => {
    const updates: Record<string, unknown>[] = [];
    const policy = { provider_configs: [{ provider: "bedrock", allowed_models: ["m"], key_ids: ["*"] }] };
    const existing: VirtualKey = {
      id: "k1",
      name: "bugboss-investigator",
      value: "sk-bf-value",
      is_active: false,
      expires_at: "2027-03-18T12:00:00Z",
      delete_after_expire: true,
      description: identityKeyDescription("bugboss-investigator"),
    };
    const gateway = {
      list: async () => ({ keys: [existing], totalCount: 1 }),
      create: async () => existing,
      update: async (_id: string, body: Record<string, unknown>) => {
        updates.push(body);
        return { ...existing, ...body } as VirtualKey;
      },
    };
    await mintIdentityKey({
      gateway,
      roleName: "bugboss-investigator",
      keyName: "bugboss-investigator",
      policy: policy as never,
      expiresAt: "2026-12-19T12:00:00Z",
    });
    assert.equal(updates[0].delete_after_expire, null);
  });
});
