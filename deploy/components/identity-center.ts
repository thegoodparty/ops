import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import {
  IDENTITY_STORE_ID,
  INFRASTRUCTURE_ACCOUNT_ID,
  MANAGEMENT_ACCOUNT_ID,
  WORKBENCH_ACCOUNT_ID,
} from "../../utils/accounts";
import {
  adminReservedActions,
  engineerAccess,
  productManager,
  readOnlyAccess,
  workbenchAccess,
  type PolicyDocument,
} from "./identity-center/policies";

const INSTANCE_ARN = "arn:aws:sso:::instance/ssoins-790711c2cafff252";
const PS_PREFIX = "arn:aws:sso:::permissionSet/ssoins-790711c2cafff252";

type PermissionSet = {
  /**
   * Identity Center's id for this set, present only when the set already
   * exists in AWS. It is what builds the set's ARN ahead of the apply, and
   * what the `import:` option addresses.
   *
   * Absent on a set this program creates. Its ARN does not exist until the
   * apply, so it arrives as an Output instead of a string, which is why
   * `createIdentityCenter` carries a map of ARNs rather than recomputing the
   * string at each use.
   */
  id?: string;
  name: string;
  sessionDuration: string;
  managedPolicies: string[];
  inlinePolicy?: PolicyDocument;
  /**
   * Whether `adminReservedActions` is composed into this set's inline policy.
   * Defaults to true, so a permission set added later is protected without
   * anyone remembering to opt in. Opting out is a decision that should be
   * visible where the set is defined, not buried in the loop below, which is
   * why this is a field rather than a name check.
   */
  guardrails?: boolean;
};

/**
 * Prepends the admin-reserved denies to a permission set's own policy.
 *
 * Statement order does not affect evaluation, since an explicit Deny beats
 * every Allow regardless of position. Denies come first because they read as
 * the boundary the rest of the document sits inside.
 */
export const withAdminReserved = (policy?: PolicyDocument): PolicyDocument => ({
  Version: "2012-10-17",
  Statement: [...adminReservedActions.Statement, ...(policy?.Statement ?? [])],
});

/**
 * The managed policies on the human `ReadOnlyAccess` set.
 *
 * `ReadOnlyAccess` alone covers what `gp-readonly` needs: the secrets-manager
 * metadata reads a preview makes (`Describe*`, `GetResourcePolicy`, `List*`),
 * plus the `s3`, `ssm`, `acm` and `ecs` reads.
 * `AWSSecretsManagerClientReadOnlyAccess` used to sit beside it; its policy
 * includes `secretsmanager:GetSecretValue`, so the set read secret values.
 * Removed in pr-previews step 10's follow-up, with step 3 having already
 * dropped the preview program's `GetSecretValue` call.
 */
export const readOnlyManagedPolicies = [
  "arn:aws:iam::aws:policy/ReadOnlyAccess",
];

const permissionSets = {
  engineer: {
    id: "ps-209e00e1c6a78a7b",
    name: "EngineerAccess",
    sessionDuration: "PT12H",
    managedPolicies: [
      "arn:aws:iam::aws:policy/AmazonS3FullAccess",
      "arn:aws:iam::aws:policy/ReadOnlyAccess",
    ],
    inlinePolicy: engineerAccess,
  },
  administrator: {
    id: "ps-ab3b34dd2d6db1b8",
    name: "AdministratorAccess",
    sessionDuration: "PT1H",
    managedPolicies: ["arn:aws:iam::aws:policy/AdministratorAccess"],
    // The one set that must never carry the guardrails. This is the
    // break-glass path ci-roles.ts names as the recovery route that does not
    // depend on CI, for precisely the case where a bad trust policy update
    // locks CI out of the account. Denying it the actions it exists to perform
    // would remove the recovery path at the exact moment it is needed.
    //
    // It also has no inline policy at all today, so applying the guardrails
    // here would not edit a document, it would create one consisting purely of
    // denies.
    guardrails: false,
  },
  readOnly: {
    id: "ps-790741c400f38152",
    name: "ReadOnlyAccess",
    sessionDuration: "PT8H",
    managedPolicies: readOnlyManagedPolicies,
    inlinePolicy: readOnlyAccess,
  },
  productManager: {
    id: "ps-f75e5d9826239194",
    name: "ProductManager",
    sessionDuration: "PT8H",
    managedPolicies: [],
    inlinePolicy: productManager,
  },
  billing: {
    id: "ps-7907e6ad83ceef38",
    name: "Billing",
    sessionDuration: "PT8H",
    // Billing is a job-function policy, not a top-level one.
    managedPolicies: ["arn:aws:iam::aws:policy/job-function/Billing"],
    // Excluded pending a check of what job-function/Billing actually grants.
    // Billing administration plausibly touches organizations write actions
    // around consolidated billing, and a deny that collides with a real
    // billing workflow surfaces as an AccessDenied nobody traces back to
    // here. Nothing is lost by waiting: this set grants no writes that the
    // guardrails would catch today. Run
    // `aws iam get-policy-version --policy-arn arn:aws:iam::aws:policy/job-function/Billing`
    // against its default version, then drop this line if it is clean.
    guardrails: false,
  },
  // The only set this program creates rather than adopts, and the only one
  // assigned outside the management account. No `id`: it does not exist in
  // AWS until this applies. Record the id it gets in the Progress section of
  // docs/workbench-account.md, but do not add it here, since adding it would
  // turn the create into an import of a resource Pulumi already owns.
  //
  // No managed policies on purpose. `workbenchAccess` is the entire session;
  // see the reasoning where that document is defined.
  workbench: {
    name: "WorkbenchAccess",
    // Matches EngineerAccess. The inner loop is a working day, and a session
    // that expires mid-task takes an agent's credentials with it.
    sessionDuration: "PT12H",
    managedPolicies: [],
    inlinePolicy: workbenchAccess,
  },
} satisfies Record<string, PermissionSet>;

// Identity store group ids, keyed by display name.
//
// An id exists here only so the assignments below can name a principal, and so
// the `import:` option can address an assignment that already exists in AWS.
// It is deliberately not part of any Pulumi resource name, so it can be
// dropped for a `getGroup` lookup on the display name once the import has run,
// without renaming anything.
const groups = {
  Engineers: "383193a0-7001-70d9-a321-ffe6d8af7378",
  Admins: "88c1b330-a001-707a-06ca-94e289013bf5",
  Research: "a8011350-50b1-701c-5b41-c0e4c9b30976",
  Product: "2841e390-5011-7007-ad5d-c906acf4807d",
  "Billing Admins": "88313300-9031-70ed-ec00-bb80ba0e94e1",
} satisfies Record<string, string>;

type Account = {
  id: string;
  /**
   * Prefixed to every assignment's Pulumi resource name in this account.
   *
   * Empty for the management account, and it has to stay empty. Its
   * assignments were named before there was more than one account, a resource
   * name is part of the URN, and changing one reads as a delete plus a create
   * that `protect: true` then refuses. Carrying the asymmetry is cheaper than
   * an `aliases` entry on each of the eight, which would have to be right the
   * first time or produce exactly the failure it was added to avoid.
   */
  namePrefix: string;
  /**
   * Whether these assignments already exist in AWS and are being adopted
   * rather than created.
   *
   * A wart, and worth knowing about before trusting it: this is really a fact
   * about each assignment, not about the account. It happens to be uniform
   * today because every assignment in the management account predates Pulumi
   * and none in the workbench account exist at all. Add a sixth group to the
   * management account and this flag will claim its assignment is importable,
   * and the apply will fail somewhere that does not point back here. Split it
   * per assignment at that point rather than working around it.
   */
  adopted: boolean;
  /**
   * Which permission sets each group may assume in this account. A group can
   * hold more than one: they are separate roles a member picks between at
   * sign-in, not an additive union, so holding both EngineerAccess and
   * ReadOnlyAccess just offers a lower-privilege session to choose.
   */
  assignments: Partial<
    Record<keyof typeof groups, (keyof typeof permissionSets)[]>
  >;
};

const accounts = {
  main: {
    id: MANAGEMENT_ACCOUNT_ID,
    namePrefix: "",
    adopted: true,
    assignments: {
      Engineers: ["engineer", "readOnly"],
      Admins: ["administrator", "readOnly"],
      Research: ["readOnly"],
      Product: ["productManager"],
      "Billing Admins": ["billing"],
    },
  },
  // The workbench account, 024901689212. Step 8 of docs/workbench-account.md.
  //
  // Engineers get WorkbenchAccess and nothing else here. No ReadOnlyAccess:
  // the account is meant to hold Bedrock traffic and nothing worth reading,
  // and adding a broad read set the moment it is created gives that up before
  // it has been tested.
  //
  // Admins get AdministratorAccess, which is a real grant of full admin in
  // this account and not a formality. The alternative is that the only human
  // way in is assuming `OrganizationAccountAccessRole` from the management
  // account by hand: a shared role, attributable to a person only by
  // correlating CloudTrail, and the exact thing step 10 exists to retire —
  // which it since has: the grant moved to the in-account `pulumi-deploy`
  // role at cutover, and the bootstrap role itself leaves the account as the
  // step's final act. Break-glass through Identity Center is the same
  // privilege with a named session attached to it.
  workbench: {
    id: WORKBENCH_ACCOUNT_ID,
    namePrefix: "workbench-",
    adopted: false,
    assignments: {
      Engineers: ["workbench"],
      Admins: ["administrator"],
    },
  },
  // The infrastructure account, 394495727159. Step 8 of
  // docs/infrastructure-account.md.
  //
  // Admins get AdministratorAccess. This is the human admin path and, since
  // step 7's cutover, the break-glass route: the stack is self-referential
  // there, the apply running as the `pulumi-deploy` role the apply manages, so
  // this assignment is what recovers the account if a bad edit locks CI out.
  //
  // Engineers get the same Identity Center sign-in here that they have in the
  // main account.
  infrastructure: {
    id: INFRASTRUCTURE_ACCOUNT_ID,
    namePrefix: "infrastructure-",
    adopted: false,
    assignments: {
      Engineers: ["engineer", "readOnly"],
      Admins: ["administrator"],
    },
  },
} satisfies Record<string, Account>;

/**
 * Identity Center groups whose existence Pulumi owns: ones it created, and
 * console-made ones it has adopted with `import`. The groups in `groups` above
 * are only referenced by id.
 *
 * Not authoritative over membership: Pulumi owns the group's existence, name
 * and description, and nothing else. No `GroupMembership` is declared here, so
 * members are left to whatever fills the group (the group-sync job, from a
 * Google group). `retainOnDelete` means dropping an entry from this map stops
 * Pulumi managing the group without deleting it; `protect` means a change that
 * would replace or delete it fails the apply instead.
 *
 * An entry with `existingId` is adopted rather than created. Its description
 * was set in the console and is left as it is (`ignoreChanges`), so the import
 * cannot fail on, or rewrite, text nobody here has read.
 *
 * - `Approvers`: approves `aws:admin` in sheriff, filled from
 *   `eng-admin@goodparty.org` by the `approvers-google` pair. Made in the
 *   console, adopted here.
 * - `Data Engineers`: approves the Databricks break-glass roles in sheriff,
 *   filled from `data_engineers@goodparty.org` by the `data-engineers-google`
 *   pair in `deploy-infrastructure/group-sync/config.ts`.
 */
type ManagedGroup = {
  displayName: string;
  /** Set for a group made in the console, which is imported, not created. */
  existingId?: string;
  /** Only for a created group; an adopted one keeps its console description. */
  description?: string;
};

export const managedGroups = {
  approvers: {
    displayName: "Approvers",
    existingId: "e841e310-0051-7062-2ea4-9905d12f345e",
  },
  dataEngineers: {
    displayName: "Data Engineers",
    description:
      "Approves Databricks break-glass requests. Mirrored from data_engineers@goodparty.org by group sync.",
  },
} satisfies Record<string, ManagedGroup>;

export const createIdentityCenter = () => {
  for (const [key, group] of Object.entries(managedGroups) as [
    string,
    ManagedGroup,
  ][]) {
    new aws.identitystore.Group(
      key,
      {
        identityStoreId: IDENTITY_STORE_ID,
        displayName: group.displayName,
        ...(group.description ? { description: group.description } : {}),
      },
      {
        protect: true,
        retainOnDelete: true,
        ...(group.existingId
          ? {
              import: `${IDENTITY_STORE_ID}/${group.existingId}`,
              ignoreChanges: ["description"],
            }
          : {}),
      },
    );
  }


  const entries = Object.entries(permissionSets) as [string, PermissionSet][];

  // Each set's ARN, by key, for the assignments below to read.
  //
  // It is a map rather than a recomputed `${PS_PREFIX}/${id}` because one set
  // has no id until it is created. A created set's ARN is an Output, so the
  // type widens to Input and the assignment that references it picks up a
  // dependency on the set automatically, which is what orders the two.
  const permissionSetArns: Record<string, pulumi.Input<string>> = {};

  // The same ARNs, but only for sets that already exist, and as plain
  // strings. Import strings are built before the apply and cannot hold an
  // Output, so the adopt paths below read this map rather than the one above.
  const existingPermissionSetArns: Record<string, string | undefined> = {};

  // Every resource that attaches policy to a set, by key, so the assignments
  // below can wait for them.
  //
  // Creating a `ManagedPolicyAttachment` or a `PermissionSetInlinePolicy`
  // calls `ProvisionPermissionSet`, and creating an `AccountAssignment`
  // provisions the set into its target account with whatever is attached at
  // that moment. Nothing in the Output graph orders those against each other:
  // all three take only `permissionSetArn`, so they are siblings and Pulumi
  // runs them in parallel. Raised by Bugbot on PR #69.
  //
  // The end state converges either way, since the policy resources
  // re-provision to every assigned account, so this is not a set that ends up
  // permanently empty. What it avoids is two provisioning operations in
  // flight on one permission set, which Identity Center answers with a
  // ConflictException and which surfaces as a deploy that fails for reasons
  // that do not reproduce.
  const permissionSetPolicies: Record<string, pulumi.Resource[]> = {};

  for (const [key, set] of entries) {
    // Present only for a set that already exists in AWS. Everything that
    // adopts rather than creates is gated on this, since an import string
    // cannot contain an Output, and nothing importable lacks a literal id.
    const existingArn = set.id ? `${PS_PREFIX}/${set.id}` : undefined;

    // `protect` is not conditional on `import`, though it used to read that
    // way when every resource here was adopted. They answer different
    // questions: import is "does this already exist in AWS", protect is "is
    // destroying this something that should need its own pull request".
    // Deleting a permission set or an assignment revokes real access, and
    // renaming one is a replacement, so the answer is yes whether Pulumi
    // created it or inherited it. Inline policies stay unprotected; those are
    // the ones we deliberately edit.
    const adopt = existingArn
      ? { import: `${existingArn},${INSTANCE_ARN}` }
      : {};

    const permissionSet = new aws.ssoadmin.PermissionSet(
      `permissionSet-${key}`,
      {
        name: set.name,
        instanceArn: INSTANCE_ARN,
        sessionDuration: set.sessionDuration,
      },
      { ...adopt, protect: true },
    );

    const permissionSetArn: pulumi.Input<string> =
      existingArn ?? permissionSet.arn;
    permissionSetArns[key] = permissionSetArn;
    existingPermissionSetArns[key] = existingArn;

    const policyResources: pulumi.Resource[] = [];

    for (const managedPolicyArn of set.managedPolicies) {
      policyResources.push(
        new aws.ssoadmin.ManagedPolicyAttachment(
        `managedPolicy-${key}-${managedPolicyArn.split("/").pop()}`,
          { instanceArn: INSTANCE_ARN, managedPolicyArn, permissionSetArn },
          {
            ...(existingArn
              ? { import: `${managedPolicyArn},${existingArn},${INSTANCE_ARN}` }
              : {}),
            protect: true,
          },
        ),
      );
    }

    const inlinePolicy =
      (set.guardrails ?? true)
        ? withAdminReserved(set.inlinePolicy)
        : set.inlinePolicy;

    if (inlinePolicy) {
      policyResources.push(
        // No protect: inline policies are the ones we deliberately edit
        // in-repo.
        new aws.ssoadmin.PermissionSetInlinePolicy(
          `inlinePolicy-${key}`,
          {
            instanceArn: INSTANCE_ARN,
            permissionSetArn,
            inlinePolicy: JSON.stringify(inlinePolicy),
          },
          existingArn
            ? { import: `${existingArn},${INSTANCE_ARN}` }
            : undefined,
        ),
      );
    }

    permissionSetPolicies[key] = policyResources;
  }

  for (const account of Object.values(accounts) as Account[]) {
    for (const [groupName, keys] of Object.entries(account.assignments) as [
      keyof typeof groups,
      (keyof typeof permissionSets)[],
    ][]) {
      const principalId = groups[groupName];

      for (const key of keys) {
        const name = `assignment-${account.namePrefix}${groupName.replace(/\s+/g, "")}-${key}`;

        // Adopting an assignment needs the set's ARN as a literal, not as the
        // Input the create path uses, because an import string is built
        // before the apply. The two cannot disagree: an assignment can only
        // pre-exist in AWS if its permission set does too, so a set without
        // an id in an adopted account is a contradiction rather than a case
        // to handle. Fail here, where the cause is visible, instead of
        // letting Pulumi try to import `undefined`.
        const existingArn = existingPermissionSetArns[key];
        if (account.adopted && !existingArn) {
          throw new Error(
            `Assignment ${name} is marked adopted, but permission set "${key}" has no id, so it does not exist in AWS yet. Either the set's id is missing or the account's \`adopted\` flag is wrong; see the flag's comment.`,
          );
        }

        new aws.ssoadmin.AccountAssignment(
          name,
          {
            instanceArn: INSTANCE_ARN,
            permissionSetArn: permissionSetArns[key],
            principalId,
            principalType: "GROUP",
            targetId: account.id,
            targetType: "AWS_ACCOUNT",
          },
          {
            ...(existingArn && account.adopted
              ? {
                  import: `${principalId},GROUP,${account.id},AWS_ACCOUNT,${existingArn},${INSTANCE_ARN}`,
                }
              : {}),
            // Attach policy before provisioning the set into an account. See
            // where this map is built for why the Output graph does not
            // already order these.
            dependsOn: permissionSetPolicies[key] ?? [],
            protect: true,
          },
        );
      }
    }
  }
};
