/**
 * The roles `/breakglass` can grant, and who may request and approve each.
 *
 * `aws:admin` is the original grant: membership in the `Admins` Identity Store
 * group. The three Databricks roles grant Assume (`roles/group.assumer`) on a
 * Unity Catalog role group, so the person can switch to the role for a session
 * rather than holding its privileges alongside their own. See
 * `docs/sheriff-databricks.md`.
 *
 * Every role keeps the same duration options (`DURATION_OPTIONS`), the same
 * per-user daily request cap, the same two-person rule and, for now, the same
 * gates: requesters are the `Engineers` Identity Center group and approvers
 * the `Approvers` group. Databricks does not show group members to a principal
 * that is not an admin, so its own groups cannot be the gate. The active-grant
 * lock is per person and role, so someone can hold `aws:admin` and
 * `databricks:pii_viewer` at once, but not two `pii_viewer` grants.
 */
export type RoleSystem = "aws" | "databricks";

export type RoleId =
  | "aws:admin"
  | "databricks:pii_viewer"
  | "databricks:transformer"
  | "databricks:admin";

export type RoleConfig = {
  id: RoleId;
  system: RoleSystem;
  /** The modal option label. */
  label: string;
  /**
   * What is granted, for the approval post and the audit line: the
   * Identity Store group for AWS, the Unity Catalog role group for Databricks.
   */
  group: string;
};

export const ROLES: readonly RoleConfig[] = [
  {
    id: "aws:admin",
    system: "aws",
    label: "AWS admin (AdministratorAccess)",
    group: "Admins",
  },
  {
    id: "databricks:pii_viewer",
    system: "databricks",
    label: "Databricks pii_viewer",
    group: "pii_viewer",
  },
  {
    id: "databricks:transformer",
    system: "databricks",
    label: "Databricks transformer",
    group: "transformer",
  },
  {
    id: "databricks:admin",
    system: "databricks",
    label: "Databricks admin",
    group: "admin",
  },
];

/** The role a record written before roles existed was for. */
export const LEGACY_ROLE: RoleId = "aws:admin";

export const roleConfig = (id: string | undefined): RoleConfig | null =>
  ROLES.find((role) => role.id === id) ?? null;

/** The role of a request or grant record, defaulting records that predate roles. */
export const roleOf = (record: { role?: RoleId }): RoleId =>
  record.role ?? LEGACY_ROLE;

export const roleConfigOf = (record: { role?: RoleId }): RoleConfig =>
  roleConfig(roleOf(record))!;
