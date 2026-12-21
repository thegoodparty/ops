/**
 * The Databricks adapter for the break-glass tool.
 *
 * A Databricks grant is Assume on a Unity Catalog role group: the requester's
 * `users/<userName>` principal is added to the `roles/group.assumer` rule of
 * the group's account rule set, and removed again at expiry. Membership would
 * give standing privileges that mix with the person's own and would not show
 * up as `run_as` in the audit log, so the tool never adds a member.
 *
 * Two tokens, one service principal (`sheriff-databricks`), and a secret
 * scoped to `access-management` and `scim:read`:
 *
 * - an account-level OAuth M2M token for the rule sets. The principal holds
 *   `roles/group.manager` on the three role groups, which is what lets it
 *   rewrite their rule sets. It writes only `pii_viewer` and `transformer`
 *   while `databricks:admin` is retired.
 * - a workspace-level token from the same client id and secret, for SCIM
 *   reads: resolving a Slack email to a Databricks user. The principal is a
 *   plain workspace user, which can find users but cannot see group members,
 *   so group-gated roles are checked in Identity Center, not here.
 *
 * The client id, the client secret and the account id live in the `sheriff`
 * secret as `DATABRICKS_CLIENT_ID`, `DATABRICKS_CLIENT_SECRET` and
 * `DATABRICKS_ACCOUNT_ID`. The account id is not a credential, but the data
 * platform Terraform treats it as sensitive, so it is not committed here.
 *
 * Rule sets are replaced whole, so every write is a read-modify-write with the
 * etag the read returned. Rules this tool did not write (another group's
 * assumers, the managers) are carried through untouched. A concurrent writer
 * makes the PUT fail on a stale etag; the write is retried from a fresh read.
 *
 * `fetch` is injectable so the tests drive every request without a network.
 */
import { DATABRICKS_WORKSPACE_HOST } from "./config";

export const ACCOUNTS_HOST = "https://accounts.cloud.databricks.com";
export const ASSUMER_ROLE = "roles/group.assumer";

/**
 * The OAuth scopes each token asks for. The secret is generated with exactly
 * these two, so a token can never exceed them: rule sets need read and write,
 * SCIM only read. A token request outside the secret's scopes fails.
 */
export const ACCOUNT_SCOPE = "access-management";
export const WORKSPACE_SCOPE = "scim:read";
const RULE_SET_WRITE_ATTEMPTS = 3;

export type DatabricksCredentials = {
  accountId: string;
  clientId: string;
  clientSecret: string;
};

type Fetch = typeof fetch;

export type GrantRule = { role: string; principals?: string[] };
export type RuleSet = { name: string; etag: string; grant_rules?: GrantRule[] };

/** The principal string Databricks rule sets use for a user. */
export const userPrincipal = (userName: string): string => `users/${userName}`;

export const ruleSetName = (accountId: string, groupId: string): string =>
  `accounts/${accountId}/groups/${groupId}/ruleSets/default`;

/** Adds the principal to the assumer rule. Returns null when already present. */
export const withAssumer = (
  rules: GrantRule[],
  principal: string,
): GrantRule[] | null => {
  const existing = rules.find((rule) => rule.role === ASSUMER_ROLE);
  if (existing?.principals?.includes(principal)) return null;
  if (!existing) {
    return [...rules, { role: ASSUMER_ROLE, principals: [principal] }];
  }
  return rules.map((rule) =>
    rule === existing
      ? { ...rule, principals: [...(rule.principals ?? []), principal] }
      : rule,
  );
};

/**
 * Removes the principal from the assumer rule, dropping the rule if it empties.
 * Returns null when the principal was not there.
 */
export const withoutAssumer = (
  rules: GrantRule[],
  principal: string,
): GrantRule[] | null => {
  const existing = rules.find((rule) => rule.role === ASSUMER_ROLE);
  if (!existing?.principals?.includes(principal)) return null;
  const principals = existing.principals.filter((p) => p !== principal);
  return principals.length === 0
    ? rules.filter((rule) => rule !== existing)
    : rules.map((rule) => (rule === existing ? { ...rule, principals } : rule));
};

export const assumersOf = (rules: GrantRule[] | undefined): string[] =>
  (rules ?? []).find((rule) => rule.role === ASSUMER_ROLE)?.principals ?? [];

export class DatabricksError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** A user resolved from workspace SCIM. */
export type DatabricksUser = { id: string; userName: string };

export const createDatabricksClient = (
  credentials: DatabricksCredentials,
  fetchImpl: Fetch = fetch,
) => {
  const tokens = new Map<string, { value: string; expiresAt: number }>();

  const token = async (tokenUrl: string, scope: string): Promise<string> => {
    const cached = tokens.get(tokenUrl);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
    const basic = Buffer.from(
      `${credentials.clientId}:${credentials.clientSecret}`,
    ).toString("base64");
    const response = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new DatabricksError(
        `Databricks token request to ${new URL(tokenUrl).host} failed (${response.status}): ${text.slice(0, 300)}`,
        response.status,
      );
    }
    const body = (await response.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!body.access_token) {
      throw new DatabricksError("Databricks token response had no token", 500);
    }
    tokens.set(tokenUrl, {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    });
    return body.access_token;
  };

  const accountToken = () =>
    token(
      `${ACCOUNTS_HOST}/oidc/accounts/${credentials.accountId}/v1/token`,
      ACCOUNT_SCOPE,
    );
  const workspaceToken = () =>
    token(`${DATABRICKS_WORKSPACE_HOST}/oidc/v1/token`, WORKSPACE_SCOPE);

  const call = async <T>(
    url: string,
    bearer: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> => {
    const response = await fetchImpl(url, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new DatabricksError(
        `Databricks ${init.method ?? "GET"} ${new URL(url).pathname} failed (${response.status}): ${text.slice(0, 300)}`,
        response.status,
      );
    }
    return (await response.json()) as T;
  };

  const scim = async <T>(path: string): Promise<T> =>
    call<T>(
      `${DATABRICKS_WORKSPACE_HOST}/api/2.0/preview/scim/v2/${path}`,
      await workspaceToken(),
    );

  const scimFilter = (attribute: string, value: string) =>
    encodeURIComponent(`${attribute} eq "${value.replace(/"/g, "")}"`);

  /**
   * The user whose `userName` is this email, or null when there is none.
   * Databricks user names are email addresses and SCIM matches them
   * case-insensitively.
   */
  const findUser = async (email: string): Promise<DatabricksUser | null> => {
    const result = await scim<{
      Resources?: { id?: string; userName?: string }[];
    }>(`Users?filter=${scimFilter("userName", email)}&attributes=id,userName`);
    const user = result.Resources?.[0];
    if (!user?.userName || !user.id) return null;
    return { id: user.id, userName: user.userName };
  };


  const groupIds = new Map<string, string>();

  /** A group's id by display name. Cached for the life of the container. */
  const groupId = async (displayName: string): Promise<string> => {
    const cached = groupIds.get(displayName);
    if (cached) return cached;
    const result = await scim<{ Resources?: { id?: string }[] }>(
      `Groups?filter=${scimFilter("displayName", displayName)}&attributes=id`,
    );
    const id = result.Resources?.[0]?.id;
    if (!id) {
      throw new DatabricksError(`No Databricks group named ${displayName}`, 404);
    }
    groupIds.set(displayName, id);
    return id;
  };

  const ruleSetsUrl = `${ACCOUNTS_HOST}/api/2.0/preview/accounts/${credentials.accountId}/access-control/rule-sets`;

  const getRuleSet = async (groupDisplayName: string): Promise<RuleSet> => {
    const name = ruleSetName(
      credentials.accountId,
      await groupId(groupDisplayName),
    );
    return call<RuleSet>(
      `${ruleSetsUrl}?name=${encodeURIComponent(name)}&etag=`,
      await accountToken(),
    );
  };

  /**
   * Read, modify, write. `modify` returns null for "nothing to change", which
   * skips the write and returns false. A stale etag (409) retries from a fresh
   * read.
   */
  const updateRuleSet = async (
    groupDisplayName: string,
    modify: (rules: GrantRule[]) => GrantRule[] | null,
  ): Promise<boolean> => {
    for (let attempt = 1; ; attempt += 1) {
      const current = await getRuleSet(groupDisplayName);
      const next = modify(current.grant_rules ?? []);
      if (!next) return false;
      try {
        await call(ruleSetsUrl, await accountToken(), {
          method: "PUT",
          body: {
            name: current.name,
            rule_set: {
              name: current.name,
              etag: current.etag,
              grant_rules: next,
            },
          },
        });
        return true;
      } catch (err) {
        if (
          err instanceof DatabricksError &&
          err.status === 409 &&
          attempt < RULE_SET_WRITE_ATTEMPTS
        ) {
          continue;
        }
        throw err;
      }
    }
  };

  /** Grants Assume. Already holding it is a success, like `ConflictException`. */
  const grantAssume = async (
    groupDisplayName: string,
    principal: string,
  ): Promise<string> => {
    await updateRuleSet(groupDisplayName, (rules) =>
      withAssumer(rules, principal),
    );
    return principal;
  };

  /** Removes Assume. Returns false when it was already gone. */
  const revokeAssume = (groupDisplayName: string, principal: string) =>
    updateRuleSet(groupDisplayName, (rules) =>
      withoutAssumer(rules, principal),
    );

  const listAssumers = async (groupDisplayName: string): Promise<string[]> =>
    assumersOf((await getRuleSet(groupDisplayName)).grant_rules);

  return {
    findUser,
    groupId,
    getRuleSet,
    grantAssume,
    revokeAssume,
    listAssumers,
  };
};

export type DatabricksClient = ReturnType<typeof createDatabricksClient>;

/**
 * Reads the client credentials out of the sheriff secret. Null when they are
 * not there yet, which is how the tool runs before the service principal's
 * secret has been added: the Databricks roles refuse requests and the sweeper
 * skips them.
 */
export const databricksCredentialsFrom = (
  secrets: Record<string, string>,
): DatabricksCredentials | null => {
  const accountId = secrets["DATABRICKS_ACCOUNT_ID"];
  const clientId = secrets["DATABRICKS_CLIENT_ID"];
  const clientSecret = secrets["DATABRICKS_CLIENT_SECRET"];
  return accountId && clientId && clientSecret
    ? { accountId, clientId, clientSecret }
    : null;
};
