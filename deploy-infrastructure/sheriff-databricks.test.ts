import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { AccessAdapter } from "./sheriff/access";
import {
  lookupDatabricksApprover,
  lookupDatabricksRequester,
} from "./sheriff/access";
import {
  buildApprovalBlocks,
  buildDecisionOutcomeText,
  buildRequestModal,
  buildRevokedBlocks,
  buildRevokeOutcomeText,
} from "./sheriff/blocks";
import {
  ASSUMER_ROLE,
  createDatabricksClient,
  databricksCredentialsFrom,
  withAssumer,
  withoutAssumer,
  type DatabricksClient,
} from "./sheriff/databricks";
import { handleRevoke, handleSweep, readSubmittedValues } from "./sheriff/handler";
import {
  activePk,
  approverErrorMessage,
  eligibilityErrorMessage,
  principalOf,
  reconcileSweep,
  type GrantRecord,
  type RequestRecord,
} from "./sheriff/policy";
import { ROLES, roleConfig, roleOf } from "./sheriff/roles";

const PII_VIEWER = roleConfig("databricks:pii_viewer")!;
const TRANSFORMER = roleConfig("databricks:transformer")!;
const PRINCIPAL = "users/ana@goodparty.org";

const dbGrant = (overrides: Partial<GrantRecord> = {}): GrantRecord => ({
  requestId: "req-db",
  state: "granted",
  role: "databricks:pii_viewer",
  requesterSlackId: "UREQ",
  requesterPrincipal: PRINCIPAL,
  requesterEmail: "ana@goodparty.org",
  approverSlackId: "UAPP",
  groupId: "pii_viewer",
  reason: "debugging a user record",
  ticket: "https://app.clickup.com/t/1",
  durationSeconds: 3600,
  grantedAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-11-01T01:00:00.000Z",
  membershipId: PRINCIPAL,
  ...overrides,
});

const dbRequest = (overrides: Partial<RequestRecord> = {}): RequestRecord => ({
  id: "req-db",
  state: "requested",
  role: "databricks:pii_viewer",
  requesterSlackId: "UREQ",
  requesterPrincipal: PRINCIPAL,
  requesterEmail: "ana@goodparty.org",
  reason: "debugging a user record",
  ticket: "https://app.clickup.com/t/1",
  durationValue: "PT1H",
  durationSeconds: 3600,
  createdAt: "2026-11-01T00:00:00.000Z",
  ...overrides,
});

/** Captures the structured audit lines a call writes. */
const captureAudit = async (fn: () => Promise<unknown>) => {
  const lines: Record<string, unknown>[] = [];
  const original = console.log;
  console.log = (line: unknown) => {
    if (typeof line === "string" && line.startsWith('{"audit"')) {
      lines.push(JSON.parse(line));
    }
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
};

describe("roles", () => {
  it("offers AWS admin and the three Databricks roles", () => {
    assert.deepEqual(
      ROLES.map((role) => role.id),
      [
        "aws:admin",
        "databricks:pii_viewer",
        "databricks:transformer",
        "databricks:admin",
      ],
    );
  });

  it("gates Databricks approval on data-engineers", () => {
    for (const role of ROLES.filter((r) => r.system === "databricks")) {
      assert.equal(role.approverGroup, "data-engineers");
    }
  });

  it("lets dbt-users request pii_viewer but only data-engineers the others", () => {
    assert.deepEqual(PII_VIEWER.requesterGroups, ["data-engineers", "dbt-users"]);
    assert.deepEqual(TRANSFORMER.requesterGroups, ["data-engineers"]);
    assert.deepEqual(roleConfig("databricks:admin")!.requesterGroups, [
      "data-engineers",
    ]);
  });

  it("reads a record written before roles existed as aws:admin", () => {
    assert.equal(roleOf({}), "aws:admin");
    assert.equal(roleOf({ role: "databricks:admin" }), "databricks:admin");
  });
});

describe("modal role picker", () => {
  const modal = buildRequestModal();
  const roleBlock = (modal.blocks as Record<string, unknown>[])[0];
  const element = roleBlock.element as Record<string, unknown>;

  it("lists every role, eligible or not", () => {
    const options = element.options as { value: string }[];
    assert.deepEqual(
      options.map((o) => o.value),
      ROLES.map((role) => role.id),
    );
  });

  it("has no default, so nobody requests a role by accident", () => {
    assert.equal(element.initial_option, undefined);
  });
});

describe("readSubmittedValues role", () => {
  const submission = (role: string | undefined) => ({
    view: {
      state: {
        values: {
          ...(role
            ? { role_block: { role: { selected_option: { value: role } } } }
            : {}),
          duration_block: { duration: { selected_option: { value: "PT1H" } } },
          reason_block: { reason: { value: "why" } },
          ticket_block: { ticket: { value: "https://app.clickup.com/t/1" } },
        },
      },
    },
  });

  it("reads the chosen role", () => {
    assert.equal(
      readSubmittedValues(submission("databricks:transformer")).values?.role,
      TRANSFORMER,
    );
  });

  it("errors on a missing or unknown role", () => {
    assert.ok(readSubmittedValues(submission(undefined)).errors?.role_block);
    assert.ok(
      readSubmittedValues(submission("databricks:owner")).errors?.role_block,
    );
  });
});

describe("active-grant lock", () => {
  it("keeps the pre-roles key for aws:admin", () => {
    assert.equal(activePk("u-1"), "ACTIVE#u-1");
    assert.equal(activePk("u-1", "aws:admin"), "ACTIVE#u-1");
  });

  it("is per person and role for Databricks", () => {
    assert.equal(
      activePk(PRINCIPAL, "databricks:pii_viewer"),
      `ACTIVE#databricks:pii_viewer#${PRINCIPAL}`,
    );
    assert.notEqual(
      activePk(PRINCIPAL, "databricks:pii_viewer"),
      activePk(PRINCIPAL, "databricks:transformer"),
    );
  });

  it("names the principal a grant lands on", () => {
    assert.equal(principalOf(dbGrant()), PRINCIPAL);
    assert.equal(principalOf({ requesterIdentityStoreId: "u-1" }), "u-1");
  });
});

describe("assumer rule edits", () => {
  const managers = { role: "roles/group.manager", principals: ["servicePrincipals/sp"] };

  it("adds the principal and keeps every other rule", () => {
    assert.deepEqual(withAssumer([managers], PRINCIPAL), [
      managers,
      { role: ASSUMER_ROLE, principals: [PRINCIPAL] },
    ]);
    assert.deepEqual(
      withAssumer([managers, { role: ASSUMER_ROLE, principals: ["users/b"] }], PRINCIPAL),
      [managers, { role: ASSUMER_ROLE, principals: ["users/b", PRINCIPAL] }],
    );
  });

  it("is a no-op when the principal already holds Assume", () => {
    assert.equal(
      withAssumer([{ role: ASSUMER_ROLE, principals: [PRINCIPAL] }], PRINCIPAL),
      null,
    );
  });

  it("removes only the principal, and drops an emptied rule", () => {
    assert.deepEqual(
      withoutAssumer(
        [managers, { role: ASSUMER_ROLE, principals: ["users/b", PRINCIPAL] }],
        PRINCIPAL,
      ),
      [managers, { role: ASSUMER_ROLE, principals: ["users/b"] }],
    );
    assert.deepEqual(
      withoutAssumer([managers, { role: ASSUMER_ROLE, principals: [PRINCIPAL] }], PRINCIPAL),
      [managers],
    );
    assert.equal(withoutAssumer([managers], PRINCIPAL), null);
  });
});

describe("databricks credentials", () => {
  it("needs the account id, client id and secret", () => {
    assert.equal(databricksCredentialsFrom({}), null);
    assert.equal(
      databricksCredentialsFrom({ DATABRICKS_CLIENT_ID: "a", DATABRICKS_CLIENT_SECRET: "b" }),
      null,
    );
    assert.deepEqual(
      databricksCredentialsFrom({
        DATABRICKS_ACCOUNT_ID: "acct",
        DATABRICKS_CLIENT_ID: "a",
        DATABRICKS_CLIENT_SECRET: "b",
      }),
      { accountId: "acct", clientId: "a", clientSecret: "b" },
    );
  });
});

/** A fake Databricks: tokens, SCIM and one rule set with an etag. */
const fakeDatabricks = (opts: {
  rules?: { role: string; principals?: string[] }[];
  users?: Record<string, string[]>;
  conflictsBeforeSuccess?: number;
}) => {
  const state = {
    rules: opts.rules ?? [],
    etag: "e1",
    puts: [] as unknown[],
    requests: [] as string[],
    tokenScopes: [] as string[],
    conflicts: opts.conflictsBeforeSuccess ?? 0,
  };
  const respond = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status });
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    state.requests.push(`${method} ${url.host}${url.pathname}`);
    if (url.pathname.endsWith("/token")) {
      state.tokenScopes.push(`${url.host} ${new URLSearchParams(String(init?.body)).get("scope")}`);
      return respond(200, { access_token: `tok-${url.host}`, expires_in: 3600 });
    }
    if (url.pathname.endsWith("/scim/v2/Groups")) {
      return respond(200, { Resources: [{ id: "g-123" }] });
    }
    if (url.pathname.endsWith("/scim/v2/Users")) {
      const filter = url.searchParams.get("filter") ?? "";
      const email = /"(.+)"/.exec(filter)?.[1] ?? "";
      const groups = opts.users?.[email];
      return respond(200, {
        Resources: groups
          ? [{ userName: email, groups: groups.map((display) => ({ display })) }]
          : [],
      });
    }
    if (url.pathname.endsWith("/rule-sets") && method === "GET") {
      return respond(200, {
        name: url.searchParams.get("name"),
        etag: state.etag,
        grant_rules: state.rules,
      });
    }
    if (url.pathname.endsWith("/rule-sets") && method === "PUT") {
      const body = JSON.parse(String(init?.body));
      if (state.conflicts > 0) {
        state.conflicts -= 1;
        state.etag = `${state.etag}x`;
        return respond(409, { error_code: "RESOURCE_CONFLICT" });
      }
      assert.equal(body.rule_set.etag, state.etag);
      state.puts.push(body);
      state.rules = body.rule_set.grant_rules;
      state.etag = `${state.etag}+`;
      return respond(200, body.rule_set);
    }
    return respond(404, {});
  }) as typeof fetch;
  const client = createDatabricksClient(
    { accountId: "acct", clientId: "id", clientSecret: "secret" },
    fetchImpl,
  );
  return { client, state };
};

describe("databricks client", () => {
  it("grants Assume with a read-modify-write on the group's rule set", async () => {
    const managers = { role: "roles/group.manager", principals: ["servicePrincipals/sp"] };
    const { client, state } = fakeDatabricks({ rules: [managers] });
    assert.equal(await client.grantAssume("pii_viewer", PRINCIPAL), PRINCIPAL);
    assert.equal(state.puts.length, 1);
    const put = state.puts[0] as { name: string; rule_set: { grant_rules: unknown } };
    assert.equal(put.name, "accounts/acct/groups/g-123/ruleSets/default");
    assert.deepEqual(put.rule_set.grant_rules, [
      managers,
      { role: ASSUMER_ROLE, principals: [PRINCIPAL] },
    ]);
    // Rule sets are account-level; SCIM is workspace-level.
    assert.ok(state.requests.some((r) => r.startsWith("PUT accounts.cloud.databricks.com")));
    assert.ok(state.requests.some((r) => r.includes("cloud.databricks.com/api/2.0/preview/scim/v2/Groups")));
  });

  it("asks for only the scopes the secret is bound to", async () => {
    const { client, state } = fakeDatabricks({});
    await client.grantAssume("pii_viewer", PRINCIPAL);
    assert.deepEqual(state.tokenScopes.sort(), [
      "accounts.cloud.databricks.com access-management",
      "dbc-3d8ca484-79f3.cloud.databricks.com scim:read",
    ]);
  });

  it("does not write when the principal already holds Assume", async () => {
    const { client, state } = fakeDatabricks({
      rules: [{ role: ASSUMER_ROLE, principals: [PRINCIPAL] }],
    });
    await client.grantAssume("pii_viewer", PRINCIPAL);
    assert.equal(state.puts.length, 0);
  });

  it("retries a stale etag from a fresh read", async () => {
    const { client, state } = fakeDatabricks({ conflictsBeforeSuccess: 1 });
    await client.grantAssume("pii_viewer", PRINCIPAL);
    assert.equal(state.puts.length, 1);
  });

  it("gives up after repeated conflicts", async () => {
    const { client } = fakeDatabricks({ conflictsBeforeSuccess: 5 });
    await assert.rejects(() => client.grantAssume("pii_viewer", PRINCIPAL));
  });

  it("revokes, and reports an already-gone grant as false", async () => {
    const { client, state } = fakeDatabricks({
      rules: [{ role: ASSUMER_ROLE, principals: [PRINCIPAL, "users/b"] }],
    });
    assert.equal(await client.revokeAssume("pii_viewer", PRINCIPAL), true);
    assert.deepEqual(state.rules, [{ role: ASSUMER_ROLE, principals: ["users/b"] }]);
    assert.equal(await client.revokeAssume("pii_viewer", PRINCIPAL), false);
  });

  it("resolves a user and their direct groups from SCIM", async () => {
    const { client } = fakeDatabricks({
      users: { "ana@goodparty.org": ["data-engineers"] },
    });
    assert.deepEqual(await client.findUser("ana@goodparty.org"), {
      userName: "ana@goodparty.org",
      groups: ["data-engineers"],
    });
    assert.equal(await client.findUser("nobody@goodparty.org"), null);
  });
});

describe("databricks gates", () => {
  const { client } = fakeDatabricks({
    users: {
      "de@goodparty.org": ["data-engineers"],
      "dbt@goodparty.org": ["dbt-users"],
      "other@goodparty.org": ["data users"],
    },
  });

  it("lets a dbt user request pii_viewer but not transformer", async () => {
    assert.deepEqual(
      await lookupDatabricksRequester(client, PII_VIEWER, "dbt@goodparty.org"),
      { status: "eligible", principal: "users/dbt@goodparty.org" },
    );
    assert.equal(
      (await lookupDatabricksRequester(client, TRANSFORMER, "dbt@goodparty.org")).status,
      "not-eligible",
    );
    assert.equal(
      (await lookupDatabricksRequester(client, PII_VIEWER, "x@goodparty.org")).status,
      "no-user",
    );
  });

  it("approves only data-engineers", async () => {
    assert.equal(
      (await lookupDatabricksApprover(client, PII_VIEWER, "de@goodparty.org")).status,
      "member",
    );
    assert.equal(
      (await lookupDatabricksApprover(client, PII_VIEWER, "other@goodparty.org")).status,
      "not-member",
    );
  });

  it("fails closed when Databricks cannot answer", async () => {
    const broken = {
      findUser: async () => {
        throw new Error("503");
      },
    } as unknown as DatabricksClient;
    assert.deepEqual(
      await lookupDatabricksApprover(broken, PII_VIEWER, "de@goodparty.org"),
      { status: "error" },
    );
  });

  it("names Databricks and the group in its messages", () => {
    assert.match(
      eligibilityErrorMessage("not-engineer", "a@b", TRANSFORMER),
      /data-engineers.*Databricks transformer/,
    );
    assert.match(
      approverErrorMessage("not-approver", "a@b", PII_VIEWER),
      /data-engineers/,
    );
    assert.match(approverErrorMessage("not-approver", "a@b"), /Approvers group/);
  });
});

describe("databricks copy", () => {
  it("names the role in the approval post", () => {
    const text = JSON.stringify(buildApprovalBlocks(dbRequest()));
    assert.match(text, /Databricks pii_viewer/);
    assert.match(text, /Assume on the Databricks `pii_viewer` role/);
    assert.doesNotMatch(text, /AdministratorAccess/);
  });

  it("tells the requester how to switch to the role", () => {
    const text = buildDecisionOutcomeText(dbRequest(), "approved", "UAPP", dbGrant());
    assert.match(text, /role switcher/);
    assert.doesNotMatch(text, /AdministratorAccess/);
  });

  it("says what was revoked", () => {
    const grant = dbGrant({ state: "revoked" });
    assert.match(buildRevokeOutcomeText(grant, "t"), /`pii_viewer` role is removed/);
    assert.match(JSON.stringify(buildRevokedBlocks(grant, "t")), /token minted/);
  });
});

describe("reconcileSweep with Databricks principals", () => {
  it("revokes an expired grant and reports a standing assumer as unmanaged", () => {
    const plan = reconcileSweep({
      now: Date.parse("2026-11-01T02:00:00.000Z"),
      grants: [dbGrant()],
      memberships: [
        { userId: PRINCIPAL, membershipId: PRINCIPAL },
        { userId: "groups/data users", membershipId: "groups/data users" },
      ],
      grantingGraceMs: 0,
    });
    assert.deepEqual(plan.revoke.map((r) => r.membershipId), [PRINCIPAL]);
    assert.deepEqual(plan.unmanaged.map((m) => m.userId), ["groups/data users"]);
  });
});

/** A Databricks adapter backed by a set of assumers. */
const fakeAdapter = (
  role = PII_VIEWER,
  assumers: string[] = [PRINCIPAL],
  calls: string[] = [],
): AccessAdapter => ({
  role,
  grant: async (p) => {
    calls.push(`grant:${p}`);
    return p;
  },
  revoke: async (p) => {
    calls.push(`revoke:${role.group}:${p}`);
    return assumers.includes(p);
  },
  find: async (p) => (assumers.includes(p) ? p : null),
  list: async () => assumers.map((p) => ({ userId: p, membershipId: p })),
});

const fakeStore = (grants: GrantRecord[], calls: string[]) =>
  ({
    listGrants: async () => grants,
    getGrant: async (id: string) => grants.find((g) => g.requestId === id) ?? null,
    getRequest: async () => null,
    setGrantState: async (args: { state: string }) => {
      calls.push(`setGrantState:${args.state}`);
      return true;
    },
    setRequestState: async (_id: string, state: string) => {
      calls.push(`setRequestState:${state}`);
      return true;
    },
    releaseActiveGrant: async (principal: string, role?: string) => {
      calls.push(`release:${role}:${principal}`);
    },
    claimRevokePost: async () => true,
    releaseRevokePost: async () => undefined,
  }) as never;

describe("handleSweep with Databricks roles", () => {
  const awsDeps = {
    assumeGrantRole: (async () => ({})) as never,
    listAdminsMemberships: (async () => []) as never,
    deleteAdminsMembership: (async () => {
      throw new Error("AWS must not be touched for a Databricks grant");
    }) as never,
    createExpirySchedule: (async () => "s") as never,
    deleteExpirySchedule: (async () => undefined) as never,
  };

  it("revokes an expired Databricks grant through its own role's adapter", async () => {
    const calls: string[] = [];
    const audits = await captureAudit(() =>
      handleSweep({
        ...awsDeps,
        store: fakeStore([dbGrant()], calls),
        databricksAdapters: async () => [
          fakeAdapter(PII_VIEWER, [PRINCIPAL], calls),
          fakeAdapter(TRANSFORMER, [], calls),
        ],
      }),
    );
    assert.deepEqual(
      calls.filter((c) => c.startsWith("revoke:")),
      [`revoke:pii_viewer:${PRINCIPAL}`],
    );
    assert.ok(calls.includes(`release:databricks:pii_viewer:${PRINCIPAL}`));
    const revoked = audits.find((a) => a.audit === "grant.revoked");
    assert.equal(revoked?.role, "databricks:pii_viewer");
  });

  it("still sweeps Databricks when AWS fails, then reports the failure", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        handleSweep({
          ...awsDeps,
          assumeGrantRole: (async () => {
            throw new Error("sts down");
          }) as never,
          store: fakeStore([dbGrant()], calls),
          databricksAdapters: async () => [fakeAdapter(PII_VIEWER, [PRINCIPAL], calls)],
        }),
      /sts down/,
    );
    assert.ok(calls.includes(`revoke:pii_viewer:${PRINCIPAL}`));
  });

  it("sweeps the other roles when one fails, then reports the failure", async () => {
    const calls: string[] = [];
    const broken: AccessAdapter = {
      ...fakeAdapter(TRANSFORMER),
      list: async () => {
        throw new Error("databricks down");
      },
    };
    await assert.rejects(() =>
      handleSweep({
        ...awsDeps,
        store: fakeStore([dbGrant()], calls),
        databricksAdapters: async () => [broken, fakeAdapter(PII_VIEWER, [PRINCIPAL], calls)],
      }),
    );
    assert.ok(calls.includes(`revoke:pii_viewer:${PRINCIPAL}`));
  });
});

describe("handleRevoke for a Databricks grant", () => {
  it("removes Assume, audits the role and posts the outcome", async () => {
    const calls: string[] = [];
    const posts: unknown[] = [];
    const slack = {
      chat: { postMessage: async (m: unknown) => posts.push(m) },
    } as never;
    const audits = await captureAudit(() =>
      handleRevoke({ action: "revoke", requestId: "req-db", rawPath: "" }, slack, {
        store: fakeStore([dbGrant()], calls),
        assumeGrantRole: (async () => {
          throw new Error("AWS must not be assumed for a Databricks grant");
        }) as never,
        deleteExpirySchedule: (async () => undefined) as never,
        databricksAdapterFor: async () => fakeAdapter(PII_VIEWER, [PRINCIPAL], calls),
      }),
    );
    assert.ok(calls.includes(`revoke:pii_viewer:${PRINCIPAL}`));
    assert.equal(posts.length, 1);
    const revoked = audits.find((a) => a.audit === "grant.revoked");
    assert.equal(revoked?.role, "databricks:pii_viewer");
    assert.equal(revoked?.group, "pii_viewer");
    assert.equal(revoked?.source, "schedule");
  });

  it("fails a granting record with no Assume and releases the role's lock", async () => {
    const calls: string[] = [];
    await handleRevoke(
      { action: "revoke", requestId: "req-db", rawPath: "" },
      {} as never,
      {
        store: fakeStore(
          [dbGrant({ state: "granting", membershipId: undefined })],
          calls,
        ),
        deleteExpirySchedule: (async () => undefined) as never,
        databricksAdapterFor: async () => fakeAdapter(PII_VIEWER, [], calls),
      },
    );
    assert.ok(calls.includes("setGrantState:failed"));
    assert.ok(calls.includes(`release:databricks:pii_viewer:${PRINCIPAL}`));
  });
});
