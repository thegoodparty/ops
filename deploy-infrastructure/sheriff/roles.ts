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
 * per-user daily request cap, the same two-person rule and the same requester
 * gate, the `Engineers` Identity Center group. The
 * `Approvers` group approves `aws:admin` and `Data Engineers` approves the
 * Databricks roles. Both are Identity Center groups: Databricks does not show
 * group members to a principal that is not an admin, so its own groups cannot
 * be the gate. The active-grant
 * lock is per person and role, so someone can hold `aws:admin` and
 * `databricks:pii_viewer` at once, but not two `pii_viewer` grants.
 */
import { APPROVERS_GROUP_ID, DATA_ENGINEERS_GROUP_ID } from "./config";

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
  /** The Identity Center group whose members may approve this role. */
  approvers: { id: string; name: string; howToJoin: string };
};

const APPROVERS = {
  id: APPROVERS_GROUP_ID,
  name: "Approvers",
  howToJoin: "Ask an engineer to add you to eng-admin@goodparty.org.",
};

const DATA_ENGINEERS = {
  id: DATA_ENGINEERS_GROUP_ID,
  name: "Data Engineers",
  howToJoin:
    "Ask to be added to data_engineers@goodparty.org; group sync copies it into Data Engineers.",
};

export const ROLES: readonly RoleConfig[] = [
  {
    id: "aws:admin",
    system: "aws",
    label: "AWS admin (AdministratorAccess)",
    group: "Admins",
    approvers: APPROVERS,
  },
  {
    id: "databricks:pii_viewer",
    system: "databricks",
    label: "Databricks pii_viewer",
    group: "pii_viewer",
    approvers: DATA_ENGINEERS,
  },
  {
    id: "databricks:transformer",
    system: "databricks",
    label: "Databricks transformer",
    group: "transformer",
    approvers: DATA_ENGINEERS,
  },
  {
    id: "databricks:admin",
    system: "databricks",
    label: "Databricks admin",
    group: "admin",
    approvers: DATA_ENGINEERS,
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
