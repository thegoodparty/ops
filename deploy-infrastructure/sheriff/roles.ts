/**
 * The roles `/breakglass` can grant, and who may request and approve each.
 *
 * `aws:admin` is the original grant: membership in the `Admins` Identity Store
 * group. The two Databricks roles grant Assume (`roles/group.assumer`) on a
 * Unity Catalog role group, so the person can switch to the role for a session
 * rather than holding its privileges alongside their own. See
 * `docs/sheriff-databricks.md`.
 *
 * Every role keeps the same duration options (`DURATION_OPTIONS`), the same
 * per-user daily request cap, the same two-person rule and a requester gate.
 * `aws:admin` is gated on the `Engineers` Identity Center group;
 * `databricks:transformer` is gated on `Data Engineers`;
 * `databricks:pii_viewer` is open to any Databricks user whose
 * user name matches the requester's Slack email. The group gates are Identity
 * Center groups: Databricks does not show group members to a principal that is
 * not an admin, so its own groups cannot be the gate. The active-grant lock is
 * per person and role, so someone can hold `aws:admin` and
 * `databricks:pii_viewer` at once, but not two `pii_viewer` grants.
 *
 * `databricks:admin` is retired for now: the `data-engineers` Databricks group
 * always holds Assume on `admin`, in gp-terraform-dataplatform (`roles.tf`),
 * which owns that group's rule set. Everyone eligible to request it already
 * has it, and a per-person grant written here would be removed by the next
 * apply. sheriff stays a manager of `admin` there, so data engineers can later
 * be moved to elevating through `/breakglass` by moving it back into `ROLES`.
 */
import {
  APPROVERS_GROUP_ID,
  DATA_ENGINEERS_GROUP_ID,
  ENGINEERS_GROUP_ID,
} from "./config";

export type RoleSystem = "aws" | "databricks";

export type RoleId =
  | "aws:admin"
  | "databricks:pii_viewer"
  | "databricks:transformer"
  | "databricks:admin";

export type GroupConfig = { id: string; name: string; howToJoin: string };

/**
 * Who may request a role: a group in Identity Center, or any Databricks user
 * whose user name matches the requester's Slack email.
 */
export type RequesterGate =
  | { kind: "databricks-user" }
  | { kind: "group"; group: GroupConfig };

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
  approvers: GroupConfig;
  /** Who may submit a request for this role. */
  requester: RequesterGate;
};

const APPROVERS = {
  id: APPROVERS_GROUP_ID,
  name: "Approvers",
  howToJoin: "Ask an engineer to add you to eng-admin@goodparty.org.",
};

const ENGINEERS = {
  id: ENGINEERS_GROUP_ID,
  name: "Engineers",
  howToJoin: "Ask an engineer to add you to engineering@goodparty.org.",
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
    requester: { kind: "group", group: ENGINEERS },
  },
  {
    id: "databricks:pii_viewer",
    system: "databricks",
    label: "Databricks pii_viewer",
    group: "pii_viewer",
    approvers: DATA_ENGINEERS,
    requester: { kind: "databricks-user" },
  },
  {
    id: "databricks:transformer",
    system: "databricks",
    label: "Databricks transformer",
    group: "transformer",
    approvers: DATA_ENGINEERS,
    requester: { kind: "group", group: DATA_ENGINEERS },
  },
];

/**
 * Roles no longer offered, granted or swept, kept so a record written while
 * they were live still renders and revokes by its own role.
 */
export const RETIRED_ROLES: readonly RoleConfig[] = [
  {
    id: "databricks:admin",
    system: "databricks",
    label: "Databricks admin",
    group: "admin",
    approvers: DATA_ENGINEERS,
    requester: { kind: "group", group: DATA_ENGINEERS },
  },
];

/** The role a record written before roles existed was for. */
export const LEGACY_ROLE: RoleId = "aws:admin";

/** An offered role, or null. A retired role is not offered, so it is null here. */
export const roleConfig = (id: string | undefined): RoleConfig | null =>
  ROLES.find((role) => role.id === id) ?? null;

/** The role of a request or grant record, defaulting records that predate roles. */
export const roleOf = (record: { role?: RoleId }): RoleId =>
  record.role ?? LEGACY_ROLE;

/** True for a record whose role is retired: it renders and revokes, but is never granted. */
export const isRetiredRole = (record: { role?: RoleId }): boolean =>
  roleConfig(roleOf(record)) === null;

/** Why a retired role's request cannot be approved, for the approver. */
export const RETIRED_ROLE_MESSAGE =
  "This role is no longer granted through /breakglass: the data-engineers group always holds Assume on Databricks admin. Deny this request instead.";

export const roleConfigOf = (record: { role?: RoleId }): RoleConfig => {
  const id = roleOf(record);
  return (
    roleConfig(id) ?? RETIRED_ROLES.find((role) => role.id === id)!
  );
};
