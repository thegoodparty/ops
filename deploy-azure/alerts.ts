import * as pulumi from "@pulumi/pulumi";
import * as azure from "@pulumi/azure-native";

/**
 * The compensating control for the deploy service principal's unpinned
 * `roleAssignments/write`: an Activity Log alert, and the action group its
 * email goes to.
 *
 * ## What it is compensating for, stated once and precisely
 *
 * The deploy SP holds `Role Based Access Control Administrator` at `rg-foundry`,
 * ABAC-conditioned to two role definitions (**Foundry Owner**, **Foundry
 * User**) and to `ServicePrincipal` recipients — and **not pinned to principal
 * ids**. §5.0 of [`docs/foundry-backup-provider.md`](../docs/foundry-backup-provider.md)
 * states the residual; §10 item 5a is the `PrincipalId` re-run that would close
 * it, and the engineer has decided to defer that re-run for now (2026-12-10).
 *
 * Combined with the admin-consented Graph permission
 * `Application.ReadWrite.OwnedBy` (§7.1), which is enough to create an app
 * registration and its service principal — directory objects that appear in no
 * Pulumi state — an apply that has gone wrong can mint a principal, grant it
 * Foundry Owner at `rg-foundry`, and leave both behind. Reverting the commit
 * that did it reverts the reviewed diff, not the directory object and not the
 * grant.
 *
 * **This module detects that. It prevents nothing.** An alert that fires after
 * the assignment landed is a report that the thing happened, not a refusal to
 * let it happen; the assignment is already written by the time Activity Log
 * has an event to match. The control that prevents is the `PrincipalId` clause
 * §10 item 5a defers, and this is not equivalent to it: a pinned condition
 * refuses the write, an alert tells somebody about it afterwards. Do not let a
 * later sentence — here, in the runbook, or in a review summary — describe this
 * as closing the residual.
 *
 * What it does buy, and why it is worth being a declared resource rather than a
 * portal act: the one write this stack should never make becomes visible within
 * the alert's evaluation window without anyone watching a dashboard, and the
 * alert itself is in the reviewed diff, so deleting it is a diff somebody can
 * see.
 *
 * ## Why `azure-native:monitor` rather than `azure-native:insights`
 *
 * The ARM resource type is `Microsoft.Insights/activityLogAlerts` and the
 * provider's namespace for it is `monitor`: `ActionGroup` and
 * `ActivityLogAlert` in `@pulumi/azure-native/monitor` carry
 * `azure-native:insights:*` as aliases, which is the type string an older
 * generation of this provider emitted. New resources are written against
 * `monitor`, so this file names that, and there is no third namespace.
 *
 * ## What is deliberately not created
 *
 * - **The `Monitoring Contributor` grant.** The deploy SP was given
 *   `Monitoring Contributor` at `rg-foundry` in the portal on 2026-12-10 so this
 *   module can be applied; that grant is the bootstrap's, like every other
 *   `rg-foundry` role in §7.1's table, and a stack that could grant itself the
 *   authority to write alerts could also write the alert away.
 * - **Receivers other than email**, and **the verification itself.** A
 *   pipeline-created action group sends Microsoft's one-time passcode to the
 *   receiver's mailbox and the passcode expires in 30 minutes; nobody is
 *   reading the group mailbox at the moment an apply creates this. That is why
 *   [`docs/runbooks.md`](../docs/runbooks.md) puts verification before the
 *   first apply rather than after it, and why the resource below is only half
 *   of the wire.
 *
 * ## The failure this module is built to make loud
 *
 * Everything below is assembled from values the stack already holds, and the
 * one value it cannot hold is the deploy SP's **object id**. An alert whose
 * `caller` filter was silently dropped matches every principal in the resource
 * group: it still looks like an alert, it still fires, and it stops being the
 * control described above. So `createRoleAssignmentAlert` **throws when the
 * caller is unset** rather than falling back to an unfiltered rule. A stack
 * that cannot name the caller cannot create this control, and an apply that
 * fails on a named error is the honest outcome.
 */

/**
 * The workbench alert address, **mirrored** rather than imported.
 *
 * `aws-workbench@goodparty.org` is the value of `WORKBENCH_ALERT_EMAIL` in
 * [`deploy-workbench/alert-email.ts`](../deploy-workbench/alert-email.ts), and
 * this file cannot import it: `deploy-workbench/` and `deploy-azure/` are two
 * Pulumi projects with two stacks, two credential chains and two deployment
 * workflows, and a module-level import across them would be a compile-time
 * dependency between programs that are applied independently — the same reason
 * `foundry.test.ts` reads the workbench stack's `config.json` as a test
 * artefact rather than importing it into a program. The alternative to a
 * literal here is a `StackReference` to `organization/workbench/main`, which is
 * worse for a constant: [`workbench-account.md`](../docs/workbench-account.md)
 * "Cross-project dependencies" rules that out, and it would make this stack
 * unable to plan at all against a workbench stack that has never been applied.
 *
 * So it is a **stack-config value with this default**
 * (`ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY`), which is the shape every other
 * name in this project already takes: `index.ts` reads it with the default and
 * `alerts.test.ts` pins the default, so a typo in an override is a failing
 * test at the merge rather than an alert nobody receives after it.
 *
 * A mirrored literal is the failure this constant is shaped around, so it is
 * written once, in one place, and both `index.ts` and the test read it from
 * here. There is no copy of it in the Pulumi program.
 */
export const WORKBENCH_ALERT_EMAIL = "aws-workbench@goodparty.org";

/**
 * The stack-config key for the receiver address.
 *
 * `azure-native`'s namespace, like `resourceGroupName` and `createDeployments`,
 * because that is the config object `index.ts` reads. In the deployed state
 * nothing sets it and the default applies.
 */
export const ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY = "roleAssignmentAlertEmail";

/**
 * The stack-config key carrying the deploy service principal's **object id**.
 *
 * The value is the deploy app registration's service principal object id —
 * the enterprise application's Object ID on the app registration's
 * **Enterprise applications** blade (or `az ad sp show --id <client-id> --query
 * id -o tsv`, §7.1's own command) — and **not** the application (client) id.
 * The two are different directory objects with different ids, and an alert
 * filtered on the client id never fires: Activity Log records `caller` as the
 * service principal's object id when the caller is an app
 * ([Microsoft's RBAC change-history page](https://learn.microsoft.com/en-us/azure/role-based-access-control/change-history-report):
 * "If you are using a service principal to create role assignments, the Caller
 * property will be a service principal object ID"), so a client-id filter
 * matches nothing and looks correctly configured — the exact silent failure
 * this module is written to avoid. `alerts.test.ts` says so in its own words,
 * because it is the assertion that has to survive a future edit.
 *
 * **Why config and not a resource.** The deploy app registration is the
 * bootstrap identity [`foundry-backup-provider.md`](../docs/foundry-backup-provider.md)
 * §7.1 keeps out of Pulumi on purpose: a stack cannot create or read the
 * identity it authenticates as, and reading it here would need a Graph
 * authority this stack does not want for one string that never moves. There is
 * no `azuread.getServicePrincipal` call below, deliberately.
 */
export const DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY =
  "deployServicePrincipalObjectId";

/**
 * The operation the alert watches: a role assignment being **written** at
 * `rg-foundry`.
 *
 * Not `/delete`, and the asymmetry is the control's shape rather than an
 * omission. Removing an assignment reduces authority, so an unexpected delete
 * is not the failure this module exists for; a write is what mints the wider
 * grant the residual describes. `Microsoft.Authorization/roleAssignments/write`
 * is also the action every "create" and "update" of a grant records, which is
 * why one entry covers both.
 */
export const ROLE_ASSIGNMENT_WRITE_OPERATION =
  "Microsoft.Authorization/roleAssignments/write";

/**
 * `Succeeded` only.
 *
 * A failed write already fails the apply closed: RBAC refuses it, the
 * `AuthorizationFailed` surfaces in the run, and the write that would have been
 * the problem did not happen. The event worth waking somebody for is the write
 * that **worked**. Watching `Failed` as well would double the noise for the
 * case that needs no control, and an alert whose filter matches the routine
 * failures is an alert people learn to ignore.
 */
export const ROLE_ASSIGNMENT_WRITE_STATUS = "Succeeded";

/** The Activity Log category that carries ARM control-plane writes. */
export const ROLE_ASSIGNMENT_ALERT_CATEGORY = "Administrative";

/**
 * The alert's name at `rg-foundry`, and the action group's.
 *
 * Named for what they watch and where, because these two are the strings an
 * operator types into the portal at 3am and the ones `docs/runbooks.md` names.
 * `foundry-` rather than `rg-foundry-`, matching the account's
 * `goodparty-foundry` naming; the scope already says which resource group, and
 * a name that repeats it reads like a second one exists.
 */
export const ROLE_ASSIGNMENT_ALERT_NAME = "foundry-role-assignment-write";

/** The action group's name, which is also its Pulumi resource name. */
export const ROLE_ASSIGNMENT_ACTION_GROUP_NAME =
  "foundry-role-assignment-action-group";

/**
 * The receiver's short name inside the action group.
 *
 * Unique across the action group's receivers, per the ARM schema, and next to
 * nothing else it is the workbench alias. It is not the email address: a
 * receiver's `name` is an identifier, and putting the address here would put it
 * in a second place for no reason.
 */
export const ROLE_ASSIGNMENT_EMAIL_RECEIVER_NAME = "workbench";

/**
 * The alert's `location`.
 *
 * Activity Log alert rules live in `Global`, `West Europe` or `North Europe`
 * and **not** in the resource group's region: they are a subscription-wide
 * evaluation over the control-plane log, so `location: resourceGroup.location`
 * would be rejected. `Global` is the default and the right one here — the
 * subscription is `WorkBench`, the resources are in `westus3`, and nothing
 * about this deployment has an EU Data Boundary obligation (§4 is about prompt
 * processing, not alert metadata).
 */
export const ACTIVITY_LOG_ALERT_LOCATION = "Global";

/**
 * The action group's `location`.
 *
 * **`global`, not the stack's region, and that is a correction — 2026-12-11.**
 * An earlier draft passed the stack's `westus3` here on the reasoning that an
 * action group is a "regional resource". That reasoning is half right and the
 * conclusion was wrong: Azure accepts only a **fixed list** of regions for a
 * regionally-processed action group, and `westus3` is not on it. Microsoft's
 * "Global and regional action group processing" table lists East US, West US,
 * East US 2, West US 2, South Central US, North Central US, Sweden Central,
 * Germany West Central, India Central and India South, and says the list is
 * being extended — so a region that is not on it today could be tomorrow, but
 * `westus3` is not on it now, and this stack applies on every push to `main`.
 *
 * The failure that avoids is worse than a red apply. ARM rejects the resource
 * with `LocationNotAvailableForResourceType` *mid-apply*, after the resources
 * earlier in `index.ts` are registered, and the alert is never created because
 * it depends on this action group's id — so the only compensating control for
 * the deferred `PrincipalId` pin (plan §5.0) would be missing, and `main` would
 * be red on every merge until somebody noticed the region was the cause.
 *
 * `global` is the option that does not depend on the list: the action group
 * service decides where to store it, persists it in at least two regions for
 * resiliency, and processes it in any geographic region. Nothing here has a
 * data-residency obligation that wants regional processing — §4 is about
 * prompt processing, not where an alert notification is stored — and Microsoft's
 * own ARM samples use `location: 'global'` for this resource type.
 *
 * **This is not the same argument as the alert's.** An Activity Log alert rule
 * is `Global` (see `ACTIVITY_LOG_ALERT_LOCATION`) because the rule is a
 * subscription-wide evaluation over the control-plane log and a regional
 * location is rejected. An action group is genuinely regional-capable; it is
 * `global` here because the region this stack deploys to is not one of the
 * regions Azure offers for that.
 */
export const ACTION_GROUP_LOCATION = "global";

/**
 * The action group: one email receiver, and nothing that can fail quietly.
 *
 * `groupShortName` is required by ARM and is what an SMS notification would
 * carry. The address is a group mailbox, so the short name is the project, not
 * a person, and it is short because ARM caps it at 12 characters.
 *
 * `useCommonAlertSchema` is on. Without it the mail carries the legacy
 * per-alert-type payload, which for an Activity Log alert is a different shape
 * from the common one; the common schema is what every current Azure Monitor
 * notification and every documented example of an Activity Log alert payload
 * assumes, and it is the shape the runbook tells you to read.
 */
export type ActionGroupArgs = {
  /** The resource group the action group is created in. Not the alert's scope. */
  resourceGroupName: pulumi.Input<string>;
  /** The receiver's address. See `WORKBENCH_ALERT_EMAIL` for why it is config. */
  emailAddress: string;
  /** The region the action group lives in. See `ACTION_GROUP_LOCATION`. */
  location: string;
  tags?: Record<string, string>;
};

/**
 * Creates the action group the alert notifies through.
 */
export const createRoleAssignmentActionGroup = ({
  resourceGroupName,
  emailAddress,
  location,
  tags,
}: ActionGroupArgs) => {
  return new azure.monitor.ActionGroup(ROLE_ASSIGNMENT_ACTION_GROUP_NAME, {
    actionGroupName: ROLE_ASSIGNMENT_ACTION_GROUP_NAME,
    resourceGroupName,
    location,
    // Seven characters, and ARM caps it at 12. It is what an SMS receiver
    // would show, so it names the project rather than a person.
    groupShortName: "foundry",
    enabled: true,
    emailReceivers: [
      {
        name: ROLE_ASSIGNMENT_EMAIL_RECEIVER_NAME,
        emailAddress,
        // See the header on the action group type: the common schema is what
        // the runbook's payload examples assume.
        useCommonAlertSchema: true,
      },
    ],
    tags,
  });
};

export type RoleAssignmentAlertArgs = {
  /** The resource group the alert resource is written into. */
  resourceGroupName: pulumi.Input<string>;
  /**
   * `rg-foundry`'s ARM id, which is the alert's **scope**.
   *
   * The scope decides which Activity Log events the rule can match; the
   * `resourceGroupName` above decides where the rule resource itself lives. They
   * are the same resource group here and they are different ARM concepts, which
   * is why both are passed rather than derived from one another: `index.ts`
   * assembles the id from stack config, as it does for the role assignments.
   */
  resourceGroupId: pulumi.Input<string>;
  /** The action group to notify, by ARM id. */
  actionGroupId: pulumi.Input<string>;
  /**
   * The deploy service principal's **object id**.
   *
   * `undefined` is a hard failure, not an unfiltered alert: see
   * `DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY`.
   */
  deployServicePrincipalObjectId?: string;
  tags?: Record<string, string>;
};

/**
 * Returns the deploy SP's object id, or throws with the blade to read it from.
 *
 * Exported and called by `index.ts` **before the action group is constructed**,
 * not only inside `createRoleAssignmentAlert` below. Pulumi applies resources
 * as the program registers them rather than in one batch after it finishes, so
 * a throw at the alert would happen with the action group already created: an
 * apply that failed would still have left half of the wire behind. The guard at
 * the front of the program is what makes "nothing is created without the
 * caller" true; the one inside the alert factory stays so a direct caller (a
 * test, or a future module) cannot skip it.
 */
export const requireDeployServicePrincipalObjectId = (
  value: string | undefined,
): string => {
  if (!value) {
    throw new Error(
      "The role-assignment alert needs the deploy service principal's object " +
        "id, and none is configured. Set " +
        `\`azure-native:${DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY}\` ` +
        "(or the DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID environment variable " +
        "deploy-azure/deploy.sh reads) to the deploy app registration's " +
        "**service principal object id**: Entra admin center > App " +
        "registrations > the deploy app > Enterprise applications > its " +
        "Object ID — not the application (client) id on the Overview blade, " +
        "and not the app registration's own object id. `az ad sp show --id " +
        "<client-id> --query id -o tsv` prints the same value. An alert " +
        "without this filter matches every caller and is not this control.",
    );
  }
  return value;
};

/**
 * Creates the Activity Log alert for `roleAssignments/write` by the deploy SP.
 *
 * Four conditions, all of them required: they are ANDed inside one `allOf`, and
 * dropping any one of them widens the alert to something other than the control
 * the module's header describes (every category, every operation, every status,
 * every caller — in that order of seriousness).
 *
 * `deployServicePrincipalObjectId` is checked **before** the resource is
 * constructed, through `requireDeployServicePrincipalObjectId`, so an unset
 * value never produces a registered, unfiltered alert that plan output would
 * show as correct.
 */
export const createRoleAssignmentAlert = ({
  resourceGroupName,
  resourceGroupId,
  actionGroupId,
  deployServicePrincipalObjectId,
  tags,
}: RoleAssignmentAlertArgs) => {
  const caller = requireDeployServicePrincipalObjectId(
    deployServicePrincipalObjectId,
  );

  return new azure.monitor.ActivityLogAlert(ROLE_ASSIGNMENT_ALERT_NAME, {
    activityLogAlertName: ROLE_ASSIGNMENT_ALERT_NAME,
    resourceGroupName,
    // `Global`, not the stack's region: see ACTIVITY_LOG_ALERT_LOCATION.
    location: ACTIVITY_LOG_ALERT_LOCATION,
    enabled: true,
    description:
      "A role assignment was written at rg-foundry by the deploy service " +
      "principal. This detects the unpinned PrincipalId residual in " +
      "docs/foundry-backup-provider.md §5.0 (deferred by decision " +
      "2026-12-10); it does not prevent it. Runbook: docs/runbooks.md, " +
      "\"A role assignment was written by the deploy service principal\".",
    // The resource group's ARM id: every event under it is in scope, and
    // nothing outside it is. Assembled in `index.ts` from the subscription and
    // the group name, never read with a `get`.
    scopes: [resourceGroupId],
    condition: {
      allOf: [
        { field: "category", equals: ROLE_ASSIGNMENT_ALERT_CATEGORY },
        { field: "operationName", equals: ROLE_ASSIGNMENT_WRITE_OPERATION },
        { field: "status", equals: ROLE_ASSIGNMENT_WRITE_STATUS },
        // The one condition that is a value from outside this repository. The
        // guard above is what keeps it from being absent; this is what keeps it
        // from being wrong, since a typo here is an alert that never matches
        // and cannot be told apart from one that does.
        { field: "caller", equals: caller },
      ],
    },
    actions: {
      actionGroups: [
        {
          actionGroupId,
          // No `webhookProperties`: this is a plain action group, and adding
          // custom properties would put text in the mail nobody maintains.
        },
      ],
    },
    tags,
  });
};
