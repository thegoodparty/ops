import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type { AccessAdapter } from "./sheriff/access";
import { findDatabricksPrincipal } from "./sheriff/access";
import {
  buildApprovalBlocks,
  buildDecidedBlocks,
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
} from "./sheriff/databricks";
import {
  handleApprove,
  handleBlockActions,
  handleRevoke,
  handleSweep,
  handleViewSubmission,
  readSubmittedValues,
} from "./sheriff/handler";
import {
  activePk,
  approverErrorMessage,
  eligibilityErrorMessage,
  parseRole,
  principalOf,
  reconcileSweep,
  type GrantRecord,
  type RequestRecord,
} from "./sheriff/policy";
import { ROLES, roleConfig, roleConfigOf, roleOf } from "./sheriff/roles";
import {
  APPROVERS_GROUP_ID,
  DATA_ENGINEERS_GROUP_ID,
  ENGINEERS_GROUP_ID,
} from "./sheriff/config";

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
  it("offers AWS admin and the two Databricks roles", () => {
    assert.deepEqual(
      ROLES.map((role) => role.id),
      ["aws:admin", "databricks:pii_viewer", "databricks:transformer"],
    );
  });

  it("no longer offers databricks:admin, but still reads a record for it", () => {
    assert.equal(roleConfig("databricks:admin"), null);
    assert.equal(parseRole("databricks:admin"), null);
    const config = roleConfigOf({ role: "databricks:admin" });
    assert.equal(config.id, "databricks:admin");
    assert.equal(config.group, "admin");
  });

  it("is approved by Approvers for AWS admin and Data Engineers for Databricks", () => {
    for (const role of ROLES) {
      assert.equal(
        role.approvers.id,
        role.system === "aws" ? APPROVERS_GROUP_ID : DATA_ENGINEERS_GROUP_ID,
      );
    }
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
      const group = /"(.+)"/.exec(url.searchParams.get("filter") ?? "")?.[1] ?? "";
      const members = Object.entries(opts.users ?? {})
        .filter(([, groups]) => groups.includes(group))
        .map(([email]) => ({ value: `id-${email}` }));
      return respond(200, { Resources: [{ id: "g-123", members }] });
    }
    if (url.pathname.endsWith("/scim/v2/Users")) {
      const filter = url.searchParams.get("filter") ?? "";
      const email = /"(.+)"/.exec(filter)?.[1] ?? "";
      return respond(200, {
        Resources: opts.users?.[email] ? [{ id: `id-${email}`, userName: email }] : [],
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

  it("resolves a Slack email to a Databricks principal", async () => {
    const { client } = fakeDatabricks({ users: { "ana@goodparty.org": [] } });
    assert.equal(
      await findDatabricksPrincipal(client, "ana@goodparty.org"),
      "users/ana@goodparty.org",
    );
    assert.equal(await findDatabricksPrincipal(client, "nobody@goodparty.org"), null);
  });
});

describe("gates", () => {
  it("names the role and its group in the requester error", () => {
    assert.match(
      eligibilityErrorMessage("not-group-member", TRANSFORMER, "a@b"),
      /Data Engineers group.*Databricks transformer/,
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

  it("warns a pii_viewer grantee that things they create while switched in belong to pii_viewer", () => {
    const blocks = buildDecidedBlocks(
      dbRequest(),
      "approved",
      "UAPP",
      dbGrant(),
    );
    const text = JSON.stringify(blocks);
    assert.match(text, /belongs to `pii_viewer`/);
    const transformerText = JSON.stringify(
      buildDecidedBlocks(
        dbRequest({ role: "databricks:transformer" }),
        "approved",
        "UAPP",
        dbGrant({ role: "databricks:transformer", groupId: "transformer" }),
      ),
    );
    assert.doesNotMatch(transformerText, /belongs to `transformer`/);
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

/** A recording fake of the store functions the request and approve paths use. */
const recordingStore = (opts: {
  request?: RequestRecord | null;
  active?: { requestId?: string; state?: string } | null;
  claim?: boolean;
} = {}) => {
  const calls: unknown[][] = [];
  const rec =
    (name: string, result: unknown = undefined) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return result;
    };
  const store = {
    incrementRateCount: rec("incrementRateCount", 1),
    putRequest: rec("putRequest"),
    claimRequestPost: rec("claimRequestPost", true),
    setRequestMessageRef: rec("setRequestMessageRef"),
    getRequest: rec("getRequest", opts.request ?? null),
    getActiveGrant: rec("getActiveGrant", opts.active ?? null),
    beginActiveGrant: rec("beginActiveGrant", opts.claim ?? true),
    releaseActiveGrant: rec("releaseActiveGrant"),
    decideRequest: rec("decideRequest", true),
    putGrant: rec("putGrant"),
    setRequestState: rec("setRequestState", true),
    setGrantState: rec("setGrantState", true),
  };
  return { store: store as never, calls, named: (n: string) => calls.filter((c) => c[0] === n) };
};

const fakeSlackClient = (email: string | undefined) => {
  const ephemerals: unknown[] = [];
  const posts: unknown[] = [];
  return {
    ephemerals,
    posts,
    slack: {
      users: { info: async () => ({ user: { profile: { email } } }) },
      chat: {
        postEphemeral: async (m: unknown) => ephemerals.push(m),
        postMessage: async (m: unknown) => {
          posts.push(m);
          return { ts: "1.1" };
        },
        update: async () => ({}),
      },
    } as never,
  };
};

const submission = (role: string) => ({
  type: "view_submission",
  user: { id: "UREQ" },
  view: {
    state: {
      values: {
        role_block: { role: { selected_option: { value: role } } },
        duration_block: { duration: { selected_option: { value: "PT1H" } } },
        reason_block: { reason: { value: "debugging a user record" } },
        ticket_block: { ticket: { value: "https://app.clickup.com/t/1" } },
      },
    },
  },
});

const identity = (groupIds: string[] = [], identityStoreUserId: string | null = "isid-ana") => ({
  assumeGrantRole: (async () => ({})) as never,
  lookupIdentityStoreUserId: (async () => identityStoreUserId) as never,
  isGroupMember: (async (_c: unknown, _u: string, groupId: string) =>
    groupIds.includes(groupId)) as never,
});

const identityCenterThrows = () => ({
  assumeGrantRole: (async () => {
    throw new Error("Identity Center must not be called for pii_viewer");
  }) as never,
  lookupIdentityStoreUserId: (async () => {
    throw new Error("Identity Center must not be called for pii_viewer");
  }) as never,
  isGroupMember: (async () => {
    throw new Error("Identity Center must not be called for pii_viewer");
  }) as never,
});

const databricksUser = (principal: string | null) => ({
  loadDatabricksClient: (async () => ({})) as never,
  findDatabricksPrincipal: (async () => principal) as never,
});

describe("handleViewSubmission for a Databricks role", () => {
  it("accepts a non-engineer with no Identity Center user for pii_viewer", async () => {
    const { store, named } = recordingStore();
    const invoked: unknown[] = [];
    const response = await handleViewSubmission(
      submission("databricks:pii_viewer"),
      fakeSlackClient("staff@goodparty.org").slack,
      {
        store,
        ...identityCenterThrows(),
        ...databricksUser("users/staff@goodparty.org"),
        invokeSelf: async (payload) => {
          invoked.push(payload);
        },
      },
    );
    assert.deepEqual(JSON.parse(response.body), { response_action: "clear" });
    const [[, request]] = named("putRequest") as [string, RequestRecord][];
    assert.equal(request.role, "databricks:pii_viewer");
    assert.equal(request.requesterPrincipal, "users/staff@goodparty.org");
    assert.equal("requesterIdentityStoreId" in request, false);
    assert.equal((invoked[0] as { action: string }).action, "post-request");
  });

  it("refuses a requester with no Identity Center user for transformer and AWS admin with role-specific messages", async () => {
    for (const role of ["databricks:transformer", "aws:admin"]) {
      const { store, named } = recordingStore();
      const response = await handleViewSubmission(
        submission(role),
        fakeSlackClient("staff@goodparty.org").slack,
        {
          store,
          ...identity([], null),
          ...databricksUser("users/staff@goodparty.org"),
        },
      );
      assert.match(response.body, /No AWS Identity Center user matches staff@goodparty\.org/);
      assert.match(response.body, new RegExp(roleConfig(role)!.label.replace(/[()]/g, "\\$&")));
      assert.equal(named("putRequest").length, 0, role);
    }
  });

  it("refuses a pii_viewer request whose Slack email has no Databricks user", async () => {
    const { store, named } = recordingStore();
    const response = await handleViewSubmission(
      submission("databricks:pii_viewer"),
      fakeSlackClient("staff@goodparty.org").slack,
      { store, ...identityCenterThrows(), ...databricksUser(null) },
    );
    assert.match(
      response.body,
      /No Databricks user matches staff@goodparty\.org.*Databricks pii_viewer/,
    );
    assert.equal(named("putRequest").length, 0);
  });

  it("refuses an Engineers member outside Data Engineers for transformer", async () => {
    for (const role of ["databricks:transformer"]) {
      const { store, named } = recordingStore();
      const response = await handleViewSubmission(
        submission(role),
        fakeSlackClient("eng@goodparty.org").slack,
        {
          store,
          ...identity([ENGINEERS_GROUP_ID]),
          ...databricksUser("users/eng@goodparty.org"),
        },
      );
      assert.match(response.body, /Data Engineers group/);
      assert.equal(named("putRequest").length, 0, role);
    }
  });

  it("accepts an Engineers member for AWS admin", async () => {
    const { store, named } = recordingStore();
    const response = await handleViewSubmission(
      submission("aws:admin"),
      fakeSlackClient("eng@goodparty.org").slack,
      { store, ...identity([ENGINEERS_GROUP_ID]) },
    );
    assert.deepEqual(JSON.parse(response.body), { response_action: "clear" });
    const [[, request]] = named("putRequest") as [string, RequestRecord][];
    assert.equal(request.role, "aws:admin");
    assert.equal(request.requesterIdentityStoreId, "isid-ana");
  });

  it("accepts a Data Engineer for transformer", async () => {
    for (const role of ["databricks:transformer"]) {
      const { store, named } = recordingStore();
      const response = await handleViewSubmission(
        submission(role),
        fakeSlackClient("de@goodparty.org").slack,
        {
          store,
          ...identity([DATA_ENGINEERS_GROUP_ID]),
          ...databricksUser("users/de@goodparty.org"),
        },
      );
      assert.deepEqual(JSON.parse(response.body), { response_action: "clear" }, role);
      const [[, request]] = named("putRequest") as [string, RequestRecord][];
      assert.equal(request.role, role);
      assert.equal(request.requesterPrincipal, "users/de@goodparty.org");
      assert.equal(request.requesterIdentityStoreId, "isid-ana");
    }
  });

  it("says Databricks is not set up when the credentials are missing", async () => {
    const { store, named } = recordingStore();
    const response = await handleViewSubmission(
      submission("databricks:transformer"),
      fakeSlackClient("de@goodparty.org").slack,
      {
        store,
        ...identity([DATA_ENGINEERS_GROUP_ID]),
        loadDatabricksClient: (async () => null) as never,
      },
    );
    assert.match(response.body, /not set up yet/);
    assert.equal(named("putRequest").length, 0);
  });
});

describe("handleBlockActions for a Databricks request", () => {
  const click = {
    type: "block_actions",
    actions: [{ action_id: "breakglass_approve", value: "req-db" }],
    user: { id: "UAPP" },
    channel: { id: "C1" },
    message: { ts: "1.1" },
  };

  it("checks the clicker against Data Engineers in Identity Center", async () => {
    const { store } = recordingStore({ request: dbRequest() });
    const invoked: unknown[] = [];
    let looked = "";
    let group = "";
    await handleBlockActions(click, fakeSlackClient("bo@goodparty.org").slack, {
      store,
      assumeGrantRole: (async () => ({})) as never,
      lookupApprover: (async (_c: unknown, email: string, groupId: string) => {
        looked = email;
        group = groupId;
        return { status: "member", identityStoreUserId: "isid-bo" };
      }) as never,
      invokeSelf: async (payload) => {
        invoked.push(payload);
      },
    });
    assert.equal(looked, "bo@goodparty.org");
    assert.equal(group, DATA_ENGINEERS_GROUP_ID);
    assert.equal((invoked[0] as { action: string; decision: string }).decision, "approved");
  });

  it("keeps Approvers for an AWS admin request", async () => {
    const { store } = recordingStore({
      request: dbRequest({
        role: "aws:admin",
        requesterPrincipal: undefined,
        requesterIdentityStoreId: "isid-ana",
      }),
    });
    let group = "";
    await handleBlockActions(click, fakeSlackClient("bo@goodparty.org").slack, {
      store,
      assumeGrantRole: (async () => ({})) as never,
      lookupApprover: (async (_c: unknown, _e: string, groupId: string) => {
        group = groupId;
        return { status: "member", identityStoreUserId: "isid-bo" };
      }) as never,
      invokeSelf: async () => undefined,
    });
    assert.equal(group, APPROVERS_GROUP_ID);
  });

  it("refuses to approve a pending databricks:admin request, and still denies it", async () => {
    const request = dbRequest({ role: "databricks:admin" });
    const approve = recordingStore({ request });
    const invoked: unknown[] = [];
    const { slack, ephemerals } = fakeSlackClient("bo@goodparty.org");
    const deps = {
      assumeGrantRole: (async () => ({})) as never,
      lookupApprover: (async () => ({ status: "member", identityStoreUserId: "isid-bo" })) as never,
      invokeSelf: async (payload: unknown) => {
        invoked.push(payload);
      },
    };
    await handleBlockActions(click, slack, { store: approve.store, ...deps });
    assert.equal(invoked.length, 0);
    assert.match(JSON.stringify(ephemerals), /no longer granted through \/breakglass/);

    const deny = {
      ...click,
      actions: [{ action_id: "breakglass_deny", value: "req-db" }],
    };
    await handleBlockActions(deny, fakeSlackClient("bo@goodparty.org").slack, {
      store: recordingStore({ request }).store,
      ...deps,
    });
    assert.equal((invoked[0] as { decision: string }).decision, "denied");
  });

  it("refuses a clicker outside Data Engineers and decides nothing", async () => {
    const { store } = recordingStore({ request: dbRequest() });
    const invoked: unknown[] = [];
    const { slack, ephemerals } = fakeSlackClient("bo@goodparty.org");
    await handleBlockActions(click, slack, {
      store,
      assumeGrantRole: (async () => ({})) as never,
      lookupApprover: (async () => ({ status: "not-member", identityStoreUserId: "isid-bo" })) as never,
      invokeSelf: async (payload) => {
        invoked.push(payload);
      },
    });
    assert.equal(invoked.length, 0);
    assert.match(JSON.stringify(ephemerals), /Data Engineers group/);
  });
});

describe("handleApprove for a Databricks request", () => {
  const args = {
    request: dbRequest(),
    requestId: "req-db",
    approverSlackId: "UAPP",
    channel: "C1",
    messageTs: "1.1",
  };

  it("claims the lock for this person and role, grants Assume and schedules expiry", async () => {
    const { store, named } = recordingStore();
    const grantCalls: string[] = [];
    const scheduled: GrantRecord[] = [];
    const audits = await captureAudit(() =>
      handleApprove(args, fakeSlackClient(undefined).slack, {
        store,
        accessAdapterFor: async (role) => {
          assert.equal(role.id, "databricks:pii_viewer");
          return fakeAdapter(PII_VIEWER, [], grantCalls);
        },
        createExpirySchedule: (async (grant: GrantRecord) => {
          scheduled.push(grant);
          return "s";
        }) as never,
      }),
    );
    assert.deepEqual(named("beginActiveGrant")[0].slice(1), [PRINCIPAL, "req-db", "databricks:pii_viewer"]);
    assert.deepEqual(grantCalls, [`grant:${PRINCIPAL}`]);
    const [[, grant]] = named("putGrant") as [string, GrantRecord][];
    assert.equal(grant.role, "databricks:pii_viewer");
    assert.equal(grant.requesterPrincipal, PRINCIPAL);
    assert.equal(grant.groupId, "pii_viewer");
    assert.equal(scheduled[0].membershipId, PRINCIPAL);
    assert.deepEqual(
      audits.map((a) => [a.audit, a.role]),
      [
        ["request.approved", "databricks:pii_viewer"],
        ["grant.created", "databricks:pii_viewer"],
      ],
    );
    assert.equal(named("releaseActiveGrant").length, 0);
  });

  it("never grants a databricks:admin request already in flight", async () => {
    const { store, named } = recordingStore();
    let adapterCalls = 0;
    const { slack, ephemerals } = fakeSlackClient(undefined);
    await handleApprove(
      { ...args, request: dbRequest({ role: "databricks:admin" }) },
      slack,
      {
        store,
        accessAdapterFor: async (role) => {
          adapterCalls += 1;
          return fakeAdapter(role, [], []);
        },
      },
    );
    assert.equal(adapterCalls, 0);
    assert.equal(named("beginActiveGrant").length, 0);
    assert.equal(named("putGrant").length, 0);
    assert.match(JSON.stringify(ephemerals), /no longer granted through \/breakglass/);
  });

  it("fails closed and releases this role's lock when the grant fails", async () => {
    const { store, named } = recordingStore();
    const audits = await captureAudit(() =>
      handleApprove(args, fakeSlackClient(undefined).slack, {
        store,
        accessAdapterFor: async () => ({
          ...fakeAdapter(),
          grant: async () => {
            throw new Error("403 from Databricks");
          },
        }),
      }),
    );
    assert.deepEqual(
      named("setGrantState").map((c) => (c[1] as { state: string }).state),
      ["failed"],
    );
    assert.deepEqual(named("releaseActiveGrant")[0].slice(1), [PRINCIPAL, "databricks:pii_viewer"]);
    assert.ok(audits.some((a) => a.audit === "grant.failed" && a.role === "databricks:pii_viewer"));
  });

  it("does not grant while another grant of the same role is active", async () => {
    const { store, named } = recordingStore({ active: { state: "active", requestId: "other" } });
    let granted = false;
    await handleApprove(args, fakeSlackClient(undefined).slack, {
      store,
      accessAdapterFor: async () => ({
        ...fakeAdapter(),
        grant: async (p) => {
          granted = true;
          return p;
        },
      }),
    });
    assert.equal(granted, false);
    assert.deepEqual(named("getActiveGrant")[0].slice(1), [PRINCIPAL, "databricks:pii_viewer"]);
    assert.equal(named("beginActiveGrant").length, 0);
  });
});

describe("pii_viewer request with no Identity Center id", () => {
  it("approves, grants and revokes through the fakes", async () => {
    const calls: string[] = [];
    const { store: submitStore, named } = recordingStore();
    const response = await handleViewSubmission(
      submission("databricks:pii_viewer"),
      fakeSlackClient("staff@goodparty.org").slack,
      {
        store: submitStore,
        ...identityCenterThrows(),
        ...databricksUser("users/staff@goodparty.org"),
        invokeSelf: async () => undefined,
      },
    );
    assert.deepEqual(JSON.parse(response.body), { response_action: "clear" });
    const [[, request]] = named("putRequest") as [string, RequestRecord][];
    assert.equal("requesterIdentityStoreId" in request, false);

    const { store: approveStore, named: approveNamed } = recordingStore({
      request,
    });
    const approveResponse = await handleApprove(
      {
        request,
        requestId: request.id,
        approverSlackId: "UAPP",
        channel: "C1",
        messageTs: "1.1",
      },
      fakeSlackClient(undefined).slack,
      {
        store: approveStore,
        accessAdapterFor: async (role) => fakeAdapter(role, [], calls),
        createExpirySchedule: (async () => "s") as never,
      },
    );
    assert.equal(approveResponse.statusCode, 200);
    const [[, grant]] = approveNamed("putGrant") as [string, GrantRecord][];
    assert.equal("requesterIdentityStoreId" in grant, false);
    assert.ok(calls.includes("grant:users/staff@goodparty.org"));

    const revoked = await handleRevoke(
      { action: "revoke", requestId: request.id, rawPath: "" },
      fakeSlackClient(undefined).slack,
      {
        store: {
          getGrant: async () => ({ ...grant, state: "granted", membershipId: "users/staff@goodparty.org" }),
          getRequest: async () => request,
          claimRevokePost: async () => true,
          releaseRevokePost: async () => undefined,
          setGrantState: async () => true,
          setRequestState: async () => true,
          releaseActiveGrant: async (principal: string, role?: string) => {
            calls.push(`release:${role}:${principal}`);
          },
        } as never,
        deleteExpirySchedule: (async () => undefined) as never,
        databricksAdapterFor: async (role) => fakeAdapter(role, [], calls),
      },
    );
    assert.equal(revoked.statusCode, 200);
    assert.ok(calls.includes("revoke:pii_viewer:users/staff@goodparty.org"));
    assert.ok(calls.includes("release:databricks:pii_viewer:users/staff@goodparty.org"));
  });
});
