/**
 * One shape for every system `/breakglass` grants into, so the approve,
 * revoke and sweep paths are written once.
 *
 * - `grant` makes the access and returns the id `revoke` takes: the
 *   `MembershipId` for AWS, the assumer principal for Databricks. Already
 *   holding the access is a success.
 * - `revoke` removes it and returns false when it was already gone.
 * - `find` returns the id of a live grant for a principal, or null.
 * - `list` returns everyone who currently holds the access, for the sweeper.
 *   `userId` is the same principal a grant record carries (`principalOf`).
 */
import type { IdentitystoreClient } from "@aws-sdk/client-identitystore";

import {
  createDatabricksClient,
  databricksCredentialsFrom,
  userPrincipal,
  type DatabricksClient,
} from "./databricks";
import {
  createAdminsMembership,
  deleteAdminsMembership,
  listAdminsMemberships,
  resolveAdminsMembershipId,
} from "./identity";
import { ROLES, type RoleConfig } from "./roles";
import { getSecrets } from "./secrets";

export type AccessAdapter = {
  role: RoleConfig;
  grant: (principal: string) => Promise<string>;
  revoke: (membershipId: string) => Promise<boolean>;
  find: (principal: string) => Promise<string | null>;
  list: () => Promise<{ userId: string; membershipId: string }[]>;
};

export type AwsAccessFns = {
  createAdminsMembership: typeof createAdminsMembership;
  deleteAdminsMembership: typeof deleteAdminsMembership;
  listAdminsMemberships: typeof listAdminsMemberships;
  resolveAdminsMembershipId: typeof resolveAdminsMembershipId;
};

const AWS_ROLE = ROLES.find((role) => role.id === "aws:admin")!;

export const awsAccessAdapter = (
  client: IdentitystoreClient,
  fns: Partial<AwsAccessFns> = {},
): AccessAdapter => ({
  role: AWS_ROLE,
  grant: (principal) =>
    (fns.createAdminsMembership ?? createAdminsMembership)(client, principal),
  revoke: (membershipId) =>
    (fns.deleteAdminsMembership ?? deleteAdminsMembership)(client, membershipId),
  find: (principal) =>
    (fns.resolveAdminsMembershipId ?? resolveAdminsMembershipId)(
      client,
      principal,
    ),
  list: () => (fns.listAdminsMemberships ?? listAdminsMemberships)(client),
});

export const databricksAccessAdapter = (
  client: DatabricksClient,
  role: RoleConfig,
): AccessAdapter => ({
  role,
  grant: (principal) => client.grantAssume(role.group, principal),
  revoke: (principal) => client.revokeAssume(role.group, principal),
  find: async (principal) =>
    (await client.listAssumers(role.group)).includes(principal)
      ? principal
      : null,
  list: async () =>
    (await client.listAssumers(role.group)).map((principal) => ({
      userId: principal,
      membershipId: principal,
    })),
});

let cachedClient: DatabricksClient | null = null;

/**
 * The Databricks client built from the sheriff secret, or null when the
 * service principal's credentials have not been added yet. A failure to read
 * the secret at all propagates.
 */
export const loadDatabricksClient =
  async (): Promise<DatabricksClient | null> => {
    if (cachedClient) return cachedClient;
    const credentials = databricksCredentialsFrom(await getSecrets());
    if (!credentials) return null;
    cachedClient = createDatabricksClient(credentials);
    return cachedClient;
  };

/**
 * The requester's Databricks principal, `users/<userName>`, or null when no
 * Databricks user has this email. Eligibility is checked in Identity Center
 * before this runs.
 */
export const findDatabricksPrincipal = async (
  client: DatabricksClient,
  email: string,
): Promise<string | null> => {
  const user = await client.findUser(email);
  return user ? userPrincipal(user.userName) : null;
};
