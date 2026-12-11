import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ACTION_GROUP_LOCATION,
  ACTIVITY_LOG_ALERT_LOCATION,
  createRoleAssignmentAlert,
  DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY,
  ROLE_ASSIGNMENT_ACTION_GROUP_NAME,
  ROLE_ASSIGNMENT_ALERT_CATEGORY,
  ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY,
  ROLE_ASSIGNMENT_ALERT_NAME,
  ROLE_ASSIGNMENT_EMAIL_RECEIVER_NAME,
  ROLE_ASSIGNMENT_WRITE_OPERATION,
  ROLE_ASSIGNMENT_WRITE_STATUS,
  WORKBENCH_ALERT_EMAIL,
} from "./alerts";

/**
 * The compensating control for the deploy service principal's unpinned
 * `roleAssignments/write` (§5.0, §10 item 5a of
 * `docs/foundry-backup-provider.md`).
 *
 * Every assertion here fails in the same direction if it is dropped: the alert
 * is created, the plan output shows it, and the mail either never arrives or
 * arrives for the wrong event. A reader cannot tell those apart from a diff, so
 * the four conditions, the action group reference and the receiver address are
 * pinned here rather than left to review.
 *
 * The other half is the guard. An alert whose `caller` filter is absent matches
 * every principal in the resource group and is *not* the control this module's
 * header describes — so the failure path is exercised, not just described.
 */

const REPO_ROOT = path.resolve(__dirname, "..");
const read = (relative: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");

/** Comment-stripped source, so prose about a property is not read as the property. */
const codeOnly = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");

const ALERTS = read("deploy-azure/alerts.ts");
const INDEX = read("deploy-azure/index.ts");
const DEPLOY_SH = read("deploy-azure/deploy.sh");
const WORKFLOW = read(".github/workflows/deploy-azure.yml");

const ALERTS_CODE = codeOnly(ALERTS);
const INDEX_CODE = codeOnly(INDEX);
const DEPLOY_SH_CODE = codeOnly(DEPLOY_SH);
const WORKFLOW_CODE = WORKFLOW.split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");

describe("the alert watches the write the residual is about", () => {
  // The operation, exactly as Activity Log spells it. A near miss
  // (`roleAssignments/create`, a missing `Microsoft.Authorization/`) is a rule
  // that never matches and cannot be told from one that does.
  it("matches Microsoft.Authorization/roleAssignments/write", () => {
    assert.equal(
      ROLE_ASSIGNMENT_WRITE_OPERATION,
      "Microsoft.Authorization/roleAssignments/write",
    );
    assert.match(
      ALERTS_CODE,
      /operationName",\s*equals:\s*ROLE_ASSIGNMENT_WRITE_OPERATION/,
    );
  });

  // A failed write already fails the apply closed; the event worth a mail is
  // the write that worked. Watching `Failed` as well would page on the case
  // that needs no control.
  it("watches Succeeded only, because a failed write fails the apply closed", () => {
    assert.equal(ROLE_ASSIGNMENT_WRITE_STATUS, "Succeeded");
    assert.match(ALERTS_CODE, /status",\s*equals:\s*ROLE_ASSIGNMENT_WRITE_STATUS/);
    assert.equal(
      /"Failed"/.test(ALERTS_CODE),
      false,
      "a Failed filter pages on writes that never happened",
    );
  });

  // `Administrative` is the category ARM control-plane writes land in. Any
  // other value is a rule over a different log.
  it("is scoped to the Administrative category", () => {
    assert.equal(ROLE_ASSIGNMENT_ALERT_CATEGORY, "Administrative");
    assert.match(
      ALERTS_CODE,
      /category",\s*equals:\s*ROLE_ASSIGNMENT_ALERT_CATEGORY/,
    );
  });

  // The four conditions are ANDed inside one `allOf`. Dropping any one of them
  // widens the alert into something that is not this control.
  it("ANDs all four conditions in one allOf", () => {
    assert.match(ALERTS_CODE, /allOf:\s*\[/);
    for (const field of ["category", "operationName", "status", "caller"]) {
      assert.match(
        ALERTS_CODE,
        new RegExp(`\\{\\s*field:\\s*"${field}"`),
        `the ${field} condition is missing`,
      );
    }
    assert.equal(/anyOf:/.test(ALERTS_CODE), false, "anyOf would OR the conditions");
  });
});

describe("the caller filter is the deploy SP's object id, and never a literal", () => {
  // The value the filter must carry is the *service principal* object id. The
  // client id is the mistake that produces a rule which never matches and looks
  // right: Activity Log records `caller` as the service principal's object id
  // when the writer is an app (Microsoft's RBAC change-history page).
  it("wires caller to the config value, not to a literal", () => {
    assert.match(
      ALERTS_CODE,
      /\{\s*field:\s*"caller",\s*equals:\s*caller\s*\}/,
    );
    // And nothing that looks like an object id is committed: the value is
    // stack config at deploy time, so the repository must contain none.
    assert.equal(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(ALERTS_CODE),
      false,
      "alerts.ts holds a GUID literal; the caller is config",
    );
  });

  // The id reaches the program from stack config, through `index.ts`, and is
  // resolved **before the action group is constructed**: Pulumi applies
  // resources as they are registered, so a throw at the alert would otherwise
  // leave half the wire behind on a failed apply. A copy in the module would be
  // a second authority, and the one that goes stale.
  it("takes the object id from stack config, before any resource exists", () => {
    assert.equal(
      DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY,
      "deployServicePrincipalObjectId",
    );
    assert.match(
      INDEX_CODE,
      /requireDeployServicePrincipalObjectId\(\s*config\.get\(DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID_CONFIG_KEY\),?\s*\)/,
    );
    assert.match(INDEX_CODE, /deployServicePrincipalObjectId,\n/);
    // The resolution precedes the first `new`-reachable call in the wiring.
    const resolved = INDEX_CODE.indexOf("requireDeployServicePrincipalObjectId(");
    const actionGroup = INDEX_CODE.indexOf("createRoleAssignmentActionGroup(");
    assert.ok(resolved !== -1 && actionGroup !== -1);
    assert.ok(
      resolved < actionGroup,
      "the caller is resolved after the action group is created",
    );
  });

  // The client id is a different value on a different blade, and swapping it in
  // is the failure this whole module is arranged around. The wiring must not
  // reach for it, and the workflow must not hand it over twice.
  it("never takes the alert's caller from the client id", () => {
    assert.equal(
      /deployServicePrincipalObjectId:\s*\$\{\{\s*vars\.AZURE_CLIENT_ID/.test(
        WORKFLOW_CODE,
      ),
      false,
    );
    assert.match(
      WORKFLOW_CODE,
      /DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID: \$\{\{ vars\.DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID \}\}/,
    );
    // The name differs from AZURE_CLIENT_ID on purpose, so the two cannot be
    // swapped without the names disagreeing.
    assert.equal(
      /DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID: \$\{\{ vars\.AZURE_CLIENT_ID \}\}/.test(
        WORKFLOW_CODE,
      ),
      false,
    );
  });

  // **The failure path.** An unset value must throw rather than produce an
  // unfiltered alert: an alert that matches every caller is not the control
  // described, and dumbing it down silently is the failure this PR exists to
  // avoid. Exercised, not grepped — the guard could be moved inside an `apply`
  // and still match a source pattern while rarely running.
  it("throws when the caller is unset, instead of creating an unfiltered alert", () => {
    assert.throws(
      () =>
        createRoleAssignmentAlert({
          resourceGroupName: "rg-foundry",
          resourceGroupId:
            "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-foundry",
          actionGroupId:
            "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-foundry/providers/microsoft.insights/actionGroups/x",
          deployServicePrincipalObjectId: undefined,
        }),
      (error: Error) => {
        // The message has to say which blade the value comes from, because the
        // person reading it is mid-apply and cannot go and read the module.
        assert.match(error.message, /object id/i);
        assert.match(error.message, /Enterprise applications/i);
        assert.match(error.message, /client\) id/i);
        assert.match(error.message, /deployServicePrincipalObjectId/);
        assert.match(error.message, /matches every caller/);
        return true;
      },
    );
    // The empty string is the shape a `pulumi config set` with an empty
    // variable produces, and it is not a value either.
    let emptyThrew = false;
    try {
      createRoleAssignmentAlert({
        resourceGroupName: "rg-foundry",
        resourceGroupId: "scope",
        actionGroupId: "group",
        deployServicePrincipalObjectId: "",
      });
    } catch {
      emptyThrew = true;
    }
    assert.equal(emptyThrew, true, "an empty caller is not a filter");
  });

  // The guard has to run before the resource is constructed, on the plain
  // string: an `Output` is always truthy, and a check inside an `apply` would
  // fire after the resource exists.
  it("guards on the plain value, before constructing the resource", () => {
    const guard = ALERTS_CODE.split("new azure.monitor.ActivityLogAlert")[0];
    assert.match(guard, /if \(!value\)\s*\{/);
    assert.match(
      guard,
      /const caller = requireDeployServicePrincipalObjectId\(/,
      "the alert factory does not call the shared guard",
    );
    assert.equal(
      /if \(!pulumi\.output\(deployServicePrincipalObjectId\)\)/.test(ALERTS_CODE),
      false,
      "a guard on an Output never fires; the value is config, not a resource field",
    );
    assert.equal(
      /pulumi\.output\(deployServicePrincipalObjectId\)\.apply/.test(ALERTS_CODE),
      false,
      "the guard must run at evaluation, not inside an apply",
    );
    // And it is a named export, so `index.ts` can run it before registering
    // anything: Pulumi applies resources as the program registers them.
    assert.match(
      ALERTS_CODE,
      /export const requireDeployServicePrincipalObjectId = \(/,
    );
  });

  // The deploy app registration stays a human bootstrap (§7.1's self-reference
  // rule), so nothing here reads it from the directory. A `get` would be the
  // second authority, and a Graph one this stack does not hold.
  it("reads no service principal from the directory", () => {
    assert.equal(/azuread\.getServicePrincipal/.test(ALERTS_CODE), false);
    assert.equal(/azuread/.test(ALERTS_CODE), false);
  });
});

describe("the alert is scoped to the resource group and reaches the action group", () => {
  // The scope is `rg-foundry`'s ARM id — the same value the role assignments are
  // scoped to, assembled in `index.ts`. The subscription is shared (§3.2a), so a
  // subscription-scoped rule would watch unrelated workloads as well.
  it("scopes the rule to the resource group's ARM id", () => {
    assert.match(ALERTS_CODE, /scopes:\s*\[resourceGroupId\]/);
    assert.match(INDEX_CODE, /resourceGroupId,\n\s+actionGroupId:/);
    assert.equal(
      /scopes:\s*\[`\/subscriptions\/\$\{subscriptionId\}`\]/.test(ALERTS_CODE),
      false,
      "a subscription-scoped alert watches workloads that are not Foundry's",
    );
    // Assembled, never read with a `get`: the group is the human's (§7.1 item 3).
    assert.equal(/azure\.resources\.getResourceGroup/.test(INDEX_CODE), false);
  });

  // The action the alert takes is the action group it points at. A rule with
  // no action group fires into nothing and reads as configured.
  it("references the action group's id", () => {
    assert.match(
      ALERTS_CODE,
      /actions:\s*\{\s*actionGroups:\s*\[\s*\{\s*actionGroupId,?/,
    );
    assert.match(INDEX_CODE, /actionGroupId: roleAssignmentActionGroup\.id/);
  });

  // `Global`, not the stack's region: Activity Log alert rules live in Global,
  // West Europe or North Europe, and a resource-group region is rejected.
  it("lives in Global, because an activity log rule is not a regional resource", () => {
    assert.equal(ACTIVITY_LOG_ALERT_LOCATION, "Global");
    assert.match(ALERTS_CODE, /location: ACTIVITY_LOG_ALERT_LOCATION/);
  });

  // **`global`, not the stack's region — corrected 2026-12-11.** An action group
  // is regional-capable, but only in the regions Microsoft lists for regional
  // processing (East US, West US, East US 2, West US 2, South Central US, North
  // Central US, Sweden Central, Germany West Central, India Central, India
  // South). `westus3` is not one of them, and a rejected action group takes the
  // alert with it — mid-apply, after the account is registered — which would
  // leave the only compensating control for the deferred `PrincipalId` pin
  // missing on every `main` apply.
  it("creates the action group in a region Azure accepts for it", () => {
    // The constant, and its value. `Global` would be accepted too, but the
    // lowercase form is what the ARM samples and the CLI use.
    assert.equal(ACTION_GROUP_LOCATION, "global");
    assert.match(ALERTS_CODE, /export const ACTION_GROUP_LOCATION = "global"/);
    // The resource uses it...
    assert.match(ALERTS_CODE, /location,\n\s+groupShortName:/);
    // ...and `index.ts` passes the constant, never the stack's region. This is
    // the assertion that would have caught the bug: `location,` on its own
    // matched either, and `westus3` is what the stack-level `location` holds.
    assert.match(INDEX_CODE, /location: ACTION_GROUP_LOCATION,/);
    assert.equal(
      /\n\s+location,\n\s+tags: \{\n\s+Project: "foundry-backup"/.test(INDEX_CODE),
      false,
      "the action group takes ACTION_GROUP_LOCATION, not the stack's westus3",
    );
  });

  // One alert and one action group: a second of either is a second mail nobody
  // named, and the resource names are what the runbook types into the portal.
  it("creates exactly one alert and one action group, with the documented names", () => {
    assert.equal(ROLE_ASSIGNMENT_ALERT_NAME, "foundry-role-assignment-write");
    assert.equal(
      ROLE_ASSIGNMENT_ACTION_GROUP_NAME,
      "foundry-role-assignment-action-group",
    );
    assert.equal((ALERTS_CODE.match(/new azure\.monitor\.ActivityLogAlert/g) ?? []).length, 1);
    assert.equal((ALERTS_CODE.match(/new azure\.monitor\.ActionGroup/g) ?? []).length, 1);
    assert.match(ALERTS_CODE, /activityLogAlertName: ROLE_ASSIGNMENT_ALERT_NAME/);
    assert.match(ALERTS_CODE, /actionGroupName: ROLE_ASSIGNMENT_ACTION_GROUP_NAME/);
  });

  // `Azure Monitor`'s namespace is `monitor`; `insights` is the alias an older
  // provider generation emitted. Naming `insights` in a new resource is the
  // thing that reads right and drifts at the next provider upgrade.
  it("names the monitor namespace rather than its insights alias", () => {
    assert.match(ALERTS_CODE, /new azure\.monitor\.ActivityLogAlert/);
    assert.match(ALERTS_CODE, /new azure\.monitor\.ActionGroup/);
    assert.equal(/azure\.insights\./.test(ALERTS_CODE), false);
  });
});

describe("the receiver is the workbench address, pinned in one place", () => {
  // The value itself. A typo here is a page nobody receives, which is why it is
  // asserted as a literal rather than read from config in the test.
  it("is aws-workbench@goodparty.org", () => {
    assert.equal(WORKBENCH_ALERT_EMAIL, "aws-workbench@goodparty.org");
    assert.match(
      ALERTS_CODE,
      /export const WORKBENCH_ALERT_EMAIL = "aws-workbench@goodparty\.org"/,
    );
  });

  // The mirror is the risk this constant carries: `deploy-azure/` cannot import
  // `deploy-workbench/alert-email.ts` (two projects, two stacks), so the two
  // copies are compared here, as a test artefact rather than an import. A
  // workbench alias change turns this red instead of leaving the Azure alert
  // pointed at an address nobody reads.
  //
  // Read as source and matched, rather than imported: the two trees are separate
  // Pulumi projects, and a runtime import between them in a test is the same
  // coupling the program is written to avoid. `deploy-workbench/`'s own
  // `alarms.test.ts` asserts the constant's value on its side.
  it("agrees with the workbench stack's constant", () => {
    const workbench = read("deploy-workbench/alert-email.ts");
    assert.match(
      workbench,
      /export const WORKBENCH_ALERT_EMAIL = "aws-workbench@goodparty\.org"/,
      "the workbench alias moved; the Azure alert still points at the old one",
    );
  });

  // And the mirror is named as a mirror: a later edit that adds an import from
  // `deploy-workbench/` into the program would tie two independently applied
  // stacks together at compile time. Tests may read that tree; the program may
  // not.
  it("does not import the workbench tree into the Pulumi program", () => {
    for (const [file, source] of [
      ["alerts.ts", ALERTS_CODE],
      ["index.ts", INDEX_CODE],
    ] as const) {
      assert.equal(
        /from "\.\.\/deploy-workbench/.test(source),
        false,
        `${file} imports across Pulumi projects`,
      );
    }
    // The reason is written down where the constant is, rather than implied.
    assert.match(ALERTS, /cannot import it/);
    assert.match(ALERTS, /StackReference/);
  });

  // Config with a default, like every other name in this project: an override
  // is possible, and the default is the address the rest of the account alerts
  // already use.
  it("is stack config with that default", () => {
    assert.equal(
      ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY,
      "roleAssignmentAlertEmail",
    );
    assert.match(
      INDEX_CODE,
      /config\.get\(ROLE_ASSIGNMENT_ALERT_EMAIL_CONFIG_KEY\) \?\? WORKBENCH_ALERT_EMAIL/,
    );
  });

  // One receiver, email, common alert schema. Anything else is a channel this
  // deployment has no answer for, and `alarms.ts` records the account's "email
  // only" decision.
  it("has one email receiver and no other channel", () => {
    const receivers = ALERTS_CODE.match(/emailReceivers:\s*\[/g) ?? [];
    assert.equal(receivers.length, 1);
    assert.match(ALERTS_CODE, /emailAddress,/);
    assert.match(ALERTS_CODE, /name: ROLE_ASSIGNMENT_EMAIL_RECEIVER_NAME/);
    assert.equal(ROLE_ASSIGNMENT_EMAIL_RECEIVER_NAME, "workbench");
    assert.match(ALERTS_CODE, /useCommonAlertSchema: true/);
    for (const channel of [
      "smsReceivers",
      "voiceReceivers",
      "webhookReceivers",
      "armRoleReceivers",
      "azureFunctionReceivers",
      "logicAppReceivers",
      "eventHubReceivers",
    ]) {
      assert.equal(
        new RegExp(channel).test(ALERTS_CODE),
        false,
        `${channel} is a second notification channel`,
      );
    }
    assert.match(ALERTS_CODE, /enabled: true/);
  });

  // ARM requires a short name for SMS and caps it at 12 characters.
  it("carries a short name ARM accepts", () => {
    const shortName = /groupShortName:\s*"([^"]+)"/.exec(ALERTS_CODE)?.[1];
    assert.ok(shortName, "no groupShortName");
    assert.ok(shortName.length <= 12, `${shortName} is longer than ARM allows`);
  });
});

describe("the config reaches the program in CI", () => {
  // A repository variable the workflow never passes is a value the deploy does
  // not see, and the apply fails on the guard with no clue why.
  it("passes the object id from the deploy step", () => {
    const deploy = WORKFLOW_CODE.slice(WORKFLOW_CODE.indexOf("- name: Deploy"));
    assert.match(
      deploy,
      /DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID: \$\{\{ vars\.DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID \}\}/,
    );
    assert.match(deploy, /run: \.\/deploy\.sh/);
  });

  // And `deploy.sh` sets it in the provider's namespace. Optional here, because
  // a local run may already have it in stack config; the program is what
  // refuses to run without it.
  it("sets the config from that variable, unset included", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ -n "\$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID" \]; then\s+pulumi config set azure-native:deployServicePrincipalObjectId/,
    );
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ -n "\$AZURE_ROLE_ASSIGNMENT_ALERT_EMAIL" \]; then\s+pulumi config set azure-native:roleAssignmentAlertEmail/,
    );
  });

  // The OTP ordering is a prerequisite of the first apply, and the script says
  // so where somebody running it will read it — not only in the runbook.
  it("tells the person running it to verify the receiver first", () => {
    assert.match(DEPLOY_SH, /one-time passcode/i);
    assert.match(DEPLOY_SH, /30 minutes/);
    assert.match(DEPLOY_SH, /docs\/runbooks\.md/);
  });
});

describe("the design is recorded outside the code", () => {
  const PLAN = read("docs/foundry-backup-provider.md");
  const RUNBOOKS = read("docs/runbooks.md");

  // §5.0's residual paragraph has to name this control concretely, and has to
  // say it detects rather than prevents. Both halves are what stop a later
  // reader treating the alert as the pinned condition.
  it("is named in the plan's residual section as a compensating control", () => {
    assert.match(PLAN, /deploy-azure\/alerts\.ts/);
    assert.match(PLAN, /roleAssignments\/write/);
    assert.match(PLAN, /detects?[\s\S]{0,120}does not prevent|does not prevent/i);
  });

  // The deferral is a decision of record with a date, and the row it belongs to
  // survives: a deferral recorded by deleting the item is a decision nobody can
  // find.
  it("records the deferral in §10 item 5a without deleting the row", () => {
    assert.match(PLAN, /^\| 5a \|/m);
    assert.match(PLAN, /deferred/i);
    assert.match(PLAN, /2026-12-10/);
  });

  // §7.1's RBAC table gains the one grant the alert needs, with the breadth
  // stated rather than glossed.
  it("records Monitoring Contributor in §7.1's RBAC table", () => {
    assert.match(
      PLAN,
      /\| Deploy SP \| `Monitoring Contributor`[\s\S]{0,600}broader than/,
    );
  });

  // The runbook is what a person reads at 3am, and the OTP constraint is the
  // step that has to come before the first apply rather than after it.
  it("has a runbook section with the OTP ordering and the real-trigger check", () => {
    assert.match(RUNBOOKS, /deploy service principal/i);
    assert.match(RUNBOOKS, /one-time passcode/i);
    assert.match(RUNBOOKS, /within 30 minutes|30 minutes/);
    assert.match(RUNBOOKS, /Resend/);
    assert.match(RUNBOOKS, /caller/i);
    // The cheap test: point the filter at a throwaway service principal's id,
    // make a throwaway assignment as it, confirm the mail, restore. Reading the
    // JSON proves nothing.
    assert.match(RUNBOOKS, /temporarily/i);
    assert.match(RUNBOOKS, /restore/i);
  });

  // Comment 1 on PR #681: the test's first command queried `clientId`, which
  // `az ad sp create-for-rbac` does not print, so the id it built was empty and
  // every command after it failed. The keys are pinned here because the whole
  // runbook test is worthless if its setup cannot produce an object id.
  it("builds the test principal's object id from the keys create-for-rbac prints", () => {
    const setup = RUNBOOKS.slice(
      RUNBOOKS.indexOf("### 3. Verify the filter with a real trigger"),
      RUNBOOKS.indexOf("**Status:** written 2026-12-10"),
    );
    assert.ok(setup.length > 0, "the real-trigger section is missing");
    // `appId` is the key; `clientId` is the one that does not exist. The comment
    // above the command may name the wrong key, which is why this looks for a
    // command that *queries* it rather than for the word.
    assert.match(setup, /--query appId -o tsv/);
    assert.equal(
      /clientId[^\n]*-o tsv/.test(setup),
      false,
      "create-for-rbac has no clientId key; querying one yields an empty id",
    );
    assert.match(setup, /az ad sp show --id "\$TEST_WRITER_APP_ID" --query id -o tsv/);
  });

  // Review of 818fd9b: the setup used `--create-password`, which exists (Azure
  // CLI 2.72) but ties this page to a CLI version for no benefit, and which
  // cannot do what the recipient needs anyway -- `create-for-rbac` mints a
  // password every time. The writer takes the default secret and the recipient
  // is an app registration plus a service principal, so no credential is minted
  // for a principal that only has to receive one assignment.
  it("creates the writer with the default secret and the recipient without one", () => {
    const setup = RUNBOOKS.slice(
      RUNBOOKS.indexOf("### 3. Verify the filter with a real trigger"),
      RUNBOOKS.indexOf("**Status:** written 2026-12-10"),
    );
    assert.equal(
      /^\s*[^#\n]*--create-password/m.test(setup),
      false,
      "the page should not depend on a CLI flag added in 2.72",
    );
    assert.match(
      setup,
      /az ad sp create-for-rbac --name foundry-alert-filter-test -o json/,
    );
    // The recipient is built without `create-for-rbac`, which cannot mint
    // nothing: an app registration plus a service principal, no credential.
    assert.match(
      setup,
      /az ad app create --display-name foundry-alert-test-recipient[\s\S]{0,80}--query appId -o tsv/,
    );
    assert.match(setup, /az ad sp create --id "\$TEST_RECIPIENT_APP_ID"/);
  });

  // Review of a451513: bypassing deploy.sh means bypassing the stack config it
  // writes, not just the login. `Pulumi.*.yaml` is gitignored, so a local
  // checkout has none of it, and `createDeployments` defaults to false -- which
  // plans to delete the live model deployments. The keys, their CI values and
  // the reviewed-apply shape are pinned here because the failure is silent until
  // the plan is read.
  it("writes deploy.sh's stack config before it applies, and never applies unreviewed", () => {
    const section = RUNBOOKS.slice(
      RUNBOOKS.indexOf("### 3. Verify the filter with a real trigger"),
      RUNBOOKS.indexOf("**Status:** written 2026-12-10"),
    );
    // Every key deploy.sh sets for the program to read. deploy.sh is the source
    // of truth; this list is what a reviewer checks it against.
    for (const key of [
      "azure-native:subscriptionId",
      "azure-native:createDeployments true",
      "azure-native:location",
      "azure-native:tenantId",
      "azuread:useOidc",
      "azuread:useCli",
      "azuread:clientId",
      "azuread:tenantId",
    ]) {
      assert.ok(section.includes(key), `the setup does not set ${key}`);
    }
    // `createDeployments` must be true, not the program's `false` default: false
    // plans to delete the deployments the stack owns.
    assert.equal(
      /createDeployments false/.test(section),
      false,
      "createDeployments false plans to delete the live model deployments",
    );
    // Login and stack select come before the first *command* that writes config.
    // Matched at line start so the prose above (which names `pulumi config set`)
    // is not what is measured.
    const loginAt = section.indexOf("pulumi stack select organization/azure/main");
    const firstConfigAt = section.search(/^pulumi config set/m);
    assert.ok(loginAt > 0, "no stack select");
    assert.ok(firstConfigAt > 0, "no config set");
    assert.ok(
      loginAt < firstConfigAt,
      "the stack has to be selected before any config is written",
    );
    // No unprompted apply anywhere in the section, and no `--diff --yes`
    // combination that collapses review and apply into one step.
    assert.equal(
      /pulumi up[^\n]*--yes[^\n]*--diff|pulumi up --diff --yes/.test(section),
      false,
      "a --diff --yes apply cannot be reviewed before it runs",
    );
    assert.match(section, /pulumi up --diff\n/);
    assert.match(section, /pulumi up --yes/);
  });

  // Comment 2 on PR #681: a test principal with no role gets `AuthorizationFailed`
  // at rg-foundry, the alert only matches `Succeeded`, so no mail ever arrives and
  // the procedure then blames the filter. The grant and its removal are both
  // asserted, because a grant that is never removed is a standing administrator
  // at rg-foundry left behind by a runbook.
  it("grants the test principal the conditioned role and removes it again", () => {
    const section = RUNBOOKS.slice(
      RUNBOOKS.indexOf("### 3. Verify the filter with a real trigger"),
      RUNBOOKS.indexOf("**Status:** written 2026-12-10"),
    );
    // The grant, with the same condition the deploy SP holds -- both role
    // definition ids and the ServicePrincipal clause, not a looser condition.
    assert.match(section, /az role assignment create[\s\S]{0,400}Role Based Access Control Administrator/);
    assert.match(section, /--condition-version "2\.0"/);
    assert.match(section, /FOUNDRY_OWNER_ID=c883944f-8b7b-4483-af10-35834be79c4a/);
    assert.match(section, /FOUNDRY_USER_ID=53ca6127-db72-4b80-b1b0-d745d6d5456d/);
    assert.match(section, /PrincipalType\] ForAnyOfAnyValues:StringEqualsIgnoreCase \{'ServicePrincipal'\}/);
    // The removal, so the test leaves no authority behind.
    assert.match(
      section,
      /az role assignment delete --assignee-object-id "\$TEST_SP_OBJECT_ID"[\s\S]{0,120}Role Based Access Control Administrator/,
    );
  });

  // Comment 3 on PR #681: a cross-reference that names the wrong step is read
  // exactly when the alert is unverified, which is when a responder depends on
  // it. The Activity Log query lives in step 1 item 1, and every "read the step"
  // sentence has to point there rather than at the incident or the test.
  it("points its cross-references at the step that has the Activity Log query", () => {
    // Scoped to this section: the rest of runbooks.md has its own numbered steps.
    const start = RUNBOOKS.indexOf(
      "## A role assignment was written by the deploy service principal",
    );
    assert.ok(start >= 0, "the alert's runbook section is missing");
    const section = RUNBOOKS.slice(start);
    // Step 2 is the live-incident procedure and step 3 is the test; neither is
    // where the Activity Log query lives, and a reference to either is a responder
    // sent to the wrong place.
    assert.equal(/Activity Log query (in|there|at) step [23]/.test(section), false);
    assert.equal(/step 2's Activity Log/.test(section), false);
    assert.equal(/step 3's Activity Log/.test(section), false);
    assert.match(section, /step 1 item 1's Activity Log query/);
    assert.match(section, /read step 1 item 1 instead/);
    // And item 1 exists, with the query in it: `activity-log list` is the string
    // that makes the reference true rather than merely plausible.
    const stepOne = section.slice(
      section.indexOf("### 1. Read the event, and decide whether it is the stack's own"),
      section.indexOf("### 2. If it is not the stack's own"),
    );
    assert.match(stepOne, /az monitor activity-log list/);
    assert.match(stepOne, /roleAssignments\/write/);
  });
});

describe("the documents' tables survive an edit", () => {
  // Review of 92dd740: a merge joined §10's row 5a and row 6 onto one line, so
  // `||` became an empty cell and row 6 -- a Blocking prerequisite -- was
  // silently dropped when GitHub rendered it. A trailing-pipe check does not
  // catch that (the merged line ends in a pipe), so this compares each row's
  // cell count against its own table's header.
  const TABLES = [
    "docs/foundry-backup-provider.md",
    "docs/runbooks.md",
  ] as const;

  const problems = (text: string): string[] => {
    const lines = text.split("\n");
    const found: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      // A header row is `|`-delimited and followed by the `|---|` separator.
      const isHeader =
        lines[i].startsWith("|") &&
        i + 1 < lines.length &&
        /^\|[\s:|-]+\|$/.test(lines[i + 1].trim());
      if (!isHeader) continue;
      const headerCells = lines[i].split("|").length - 2;
      let j = i + 2;
      while (j < lines.length && lines[j].startsWith("|")) {
        const cells = lines[j].split("|").length - 2;
        if (cells !== headerCells) {
          found.push(
            `line ${j + 1}: ${cells} cells, header has ${headerCells}: ` +
              `${lines[j].slice(0, 60)}`,
          );
        }
        j += 1;
      }
      i = j;
    }
    return found;
  };

  for (const file of TABLES) {
    // Two joined rows are the failure; a table that was already ragged is not
    // this PR's to fix, so the assertion is that the count does not grow.
    it(`${file} has no row with more cells than its header`, () => {
      const text = read(file);
      const actual = problems(text);
      assert.deepEqual(actual, [], actual.join("\n"));
      // And the detector is not vacuous: these documents do contain tables.
      assert.ok(text.includes("|---"), `${file} has no table to check`);
    });
  }

  // Review of b2c6063, concluding side note: the runbook's assignment check
  // said "two entries ... and nothing else", but the deploy SP's own
  // Role Based Access Control Administrator grant is at rg-foundry scope too
  // (deploy-azure/foundry.ts writes the other two there), so the listing shows
  // three. A responder told "any third principal is the incident" would have
  // investigated the pipeline's own bootstrap grant.
  it("expects the deploy SP's own grant in the assignment list", () => {
    const RUNBOOKS = read("docs/runbooks.md");
    const section = RUNBOOKS.slice(
      RUNBOOKS.indexOf("### 1. Read the event"),
      RUNBOOKS.indexOf("### 2. If it is not the stack's own"),
    );
    // The grant is named as expected...
    assert.match(
      section,
      /\*\*`Role Based Access Control Administrator` for the deploy service\s+principal/,
    );
    // ...and the old absolute is gone, in this section and in the cleanup check.
    assert.equal(
      /Expected, and nothing else/.test(RUNBOOKS),
      false,
      "the deploy SP's own grant is also at this scope",
    );
    assert.equal(
      /back to the two entries/.test(RUNBOOKS),
      false,
      "the cleanup check has to expect three rows, not two",
    );
  });

  // The specific row this caught, pinned by name: §10's prerequisite table is
  // where a dropped row silently loses a Blocking item.
  it("keeps every §10 Tier 1 prerequisite on its own row", () => {
    const plan = read("docs/foundry-backup-provider.md");
    const start = plan.indexOf("| # | Item | Blocking? | Blocks |");
    assert.ok(start > 0, "the Tier 1 table is missing");
    const table = plan.slice(start, plan.indexOf("\n\n", start));
    for (const row of ["| 1 |", "| 2 |", "| 3 |", "| 4 |", "| 5 |", "| 5a |", "| 6 |", "| 7 |"]) {
      assert.match(table, new RegExp(`^\\${row}`, "m"), `${row} is missing from the table`);
    }
  });
});
