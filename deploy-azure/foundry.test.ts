import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  FOUNDRY_DEPLOYMENTS,
  FOUNDRY_GAPS,
  FOUNDRY_PENDING,
  foundryDeploymentNames,
  foundryServedClasses,
  bedrockServedClasses,
} from "../utils/foundry-models";
import { DEPLOYMENT_CAPACITY_TPM_THOUSANDS, foundryOwnerRoleId } from "./foundry";

/**
 * Step 4 of `docs/foundry-backup-provider.md`: the Foundry account and its
 * first deployment.
 *
 * The three lists in `utils/foundry-models.ts` are the contract. §5.5 makes
 * them partition the served classes, and this file is where that is enforced:
 * a class in two lists is a contradiction, and a class in none is an
 * unrecorded loss. The rest pins the properties whose absence is a security
 * or auth fault rather than an error message.
 */

const REPO_ROOT = path.resolve(__dirname, "..");
const read = (relative: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");

/**
 * The model ids the gateway's Fireworks provider serves, aliases excluded.
 *
 * Read from the config rather than imported into the program: a Pulumi program
 * importing the workbench tree to answer a question about one string would be a
 * dependency nobody wants, so the comparison lives in this test instead.
 */
const fireworksClasses = (): string[] => {
  const config = JSON.parse(read("deploy-workbench/bifrost/config.json")) as {
    providers: { fireworks: { keys: { models: string[] }[] } };
  };
  return config.providers.fireworks.keys.flatMap((key) => key.models);
};

const FOUNDRY = read("deploy-azure/foundry.ts");
const INDEX = read("deploy-azure/index.ts");
const DEPLOY_SH = read("deploy-azure/deploy.sh");
const WORKFLOW = read(".github/workflows/deploy-azure.yml");

/** Comment-stripped source, so prose about a property is not read as the property. */
const codeOnly = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");

const FOUNDRY_CODE = codeOnly(FOUNDRY);
const INDEX_CODE = codeOnly(INDEX);
const DEPLOY_SH_CODE = codeOnly(DEPLOY_SH);
const WORKFLOW_CODE = codeOnly(WORKFLOW);

describe("the three Foundry lists partition the served classes", () => {
  // The lists overlap nowhere and cover each class once. A class moving between
  // them must delete the old entry in the same diff, which is what keeps the
  // §5.2 table from going stale without a red suite.
  it("names every served class exactly once", () => {
    const classes = foundryServedClasses();
    assert.deepEqual(
      [...classes].sort(),
      [...new Set(classes)].sort(),
      "a managed class appears in more than one of FOUNDRY_DEPLOYMENTS, FOUNDRY_GAPS and FOUNDRY_PENDING",
    );
  });

  // Coverage, not just uniqueness: every class `utils/bedrock-models.ts` serves
  // has to appear in one of the three lists. The first review of this step found
  // `amazon.ergo-1.0` served on Bedrock and absent here, which the duplicate
  // check above would never have caught.
  it("accounts for every Bedrock-served class", () => {
    const served = bedrockServedClasses().sort();
    const accounted = foundryServedClasses().sort();
    assert.deepEqual(
      accounted.filter((c) => served.includes(c)),
      served,
      `a class Bedrock serves has no Foundry verdict: ` +
        served.filter((c) => !accounted.includes(c)).join(", "),
    );
  });

  // The Fireworks class is served by the gateway but is not a Bedrock model, so
  // it is not in `bedrock-models.ts`. Comparing it against `config.json` rather
  // than waving it through is the gap the third review round found: the earlier
  // version of this file allowed anything under `accounts/fireworks/`.
  it("accounts for the Fireworks class the gateway actually serves", () => {
    const served = fireworksClasses().filter(
      (model) => !model.includes("default"),
    );
    const accounted = foundryServedClasses();
    const missing = served.filter((c) => !accounted.includes(c));
    assert.deepEqual(
      missing,
      [],
      `a Fireworks class has no Foundry verdict: ${missing.join(", ")}`,
    );
  });

  // And nothing is listed that nothing serves: a class invented here would make
  // the partition test pass while describing a model the fleet does not run.
  it("lists no class the fleet does not serve", () => {
    const served = [...bedrockServedClasses(), ...fireworksClasses()];
    const extra = foundryServedClasses().filter((c) => !served.includes(c));
    assert.deepEqual(extra, [], `listed but not served: ${extra.join(", ")}`);
  });

  // Step 4 ships exactly one deployment. A second entry here before its
  // promotion PR is a deployment nobody reviewed the cost or the quota for.
  it("starts with exactly one deployment", () => {
    assert.deepEqual(foundryDeploymentNames(), ["gpt-6.2-sol"]);
  });

  // `covers: null` is for a specialised model reachable only by its own request
  // type. Nothing here sends one yet, so a null today would be dead config.
  it("has no specialised entry yet", () => {
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      assert.notEqual(entry.covers, null, `${entry.deployment} has no served class`);
    }
  });

  // §9: step 7 does not close until this is empty or every remaining entry has
  // moved to the gap list with an accepted reason.
  it("declares the four classes still waiting for a deployment", () => {
    assert.deepEqual(
      FOUNDRY_PENDING.map(({ covers }) => covers).sort(),
      [
        "accounts/fireworks/models/deepseek-v4p1-flash-1017-us",
        "moonshotai.kimi-k3.1",
        "openai.gpt-6.1-terra",
        "xai.grok-4.7",
      ],
    );
  });

  // All three Anthropic classes, and GLM. This is the list the fallback
  // runbook reads at 3am, so it names why rather than only what.
  it("records the four gaps with a reason each", () => {
    assert.deepEqual(
      FOUNDRY_GAPS.map(({ covers }) => covers).sort(),
      [
        "amazon.ergo-1.0",
        "anthropic.claude-haiku-5-5",
        "anthropic.claude-opus-5-5",
        "anthropic.claude-sonnet-5-5",
      ],
    );
    for (const gap of FOUNDRY_GAPS) {
      assert.ok(gap.why.length > 10, `${gap.covers} has no stated reason`);
    }
  });
});

describe("the account is created with the properties that make it safe", () => {
  // The API-key path, off. The plan's credential is an Entra service principal
  // (§7.2), so an account-wide key should not exist to be leaked.
  it("sets disableLocalAuth", () => {
    assert.match(FOUNDRY_CODE, /disableLocalAuth:\s*true/);
  });

  // Token-based auth validates against this subdomain; without it the account
  // has no OpenAI-shaped endpoint to call at all.
  it("sets customSubDomainName", () => {
    assert.match(FOUNDRY_CODE, /customSubDomainName:\s*accountName/);
  });

  // The network posture: public endpoint, deny by default, one IP allowed.
  // A missing `defaultAction` would leave Azure's default, which is Allow.
  it("denies by default and allows exactly one IP", () => {
    assert.match(FOUNDRY_CODE, /defaultAction:\s*NetworkRuleAction\.Deny/);
    assert.match(FOUNDRY_CODE, /ipRules:\s*\[\s*\{\s*value:\s*resolvedIp\s*\}\s*,?\s*\]/);
    assert.equal(/defaultAction:\s*NetworkRuleAction\.Allow/.test(FOUNDRY_CODE), false);
  });

  // The upgrade. An `OpenAI` account deploys only the Azure OpenAI family, so
  // every non-OpenAI model in §5.2's mapping is undeployable on it no matter
  // what the catalogue lists — which is why the kind is a served-class decision
  // and not a cosmetic one. Asserted as an absence too, because re-adding
  // `kind: "OpenAI"` would silently restore the restriction.
  it("is a Foundry (AIServices) account, not classic Azure OpenAI", () => {
    assert.match(FOUNDRY_CODE, /kind:\s*"AIServices"/);
    assert.equal(
      /kind:\s*"OpenAI"/.test(FOUNDRY_CODE),
      false,
      "kind: OpenAI restricts deployments to the Azure OpenAI family",
    );
  });

  // The upgrade's own prerequisites: a managed identity on the resource, and
  // project management enabled. Both are what the portal's banner would have
  // set outside Pulumi if somebody clicked it, which is the drift this pins.
  it("declares the system-assigned identity the upgrade requires", () => {
    assert.match(FOUNDRY_CODE, /identity:\s*\{\s*type:\s*"SystemAssigned"\s*\}/);
  });

  it("enables project management", () => {
    assert.match(FOUNDRY_CODE, /allowProjectManagement:\s*true/);
  });

  // Exported, because the role assignment names this principal and it is
  // the one value nothing else can derive.
  it("exports the identity principal for the role grants", () => {
    assert.match(FOUNDRY_CODE, /principalId/);
    assert.match(INDEX_CODE, /foundryIdentityPrincipalId/);
  });

  // §12.4, settled 2026-12-04: the identity's role assignment is the pipeline's.
  // A runbook step is one a rebuild does not reproduce and Azure drift does not
  // correct, and the identity that manages Foundry projects is the account's
  // own - so the assignment is a property of the account, not a deploy-time
  // decision.
  //
  // It is declared and gated, not deleted, after 2026-12-07. `main` applied it
  // unconditionally and failed with `AuthorizationFailed`: §7.1's bootstrap
  // grant had not been made, and it is a human act in Azure that no code change
  // can substitute. Deleting the resource would reverse the decision above, so
  // the gate is the answer - and it has to stay visible, which is what the
  // warning assertion pins.
  it("declares the identity's role assignment rather than documenting it", () => {
    assert.match(FOUNDRY_CODE, /new azure\.authorization\.RoleAssignment/);
    assert.match(FOUNDRY_CODE, /roleDefinitionId:\s*foundryOwnerRoleId\(subscriptionId\)/);
    assert.match(FOUNDRY_CODE, /principalType:\s*"ServicePrincipal"/);
    // Scoped to the resource group the account lives in, never the subscription:
    // `WorkBench` is shared (§3.2a).
    assert.match(FOUNDRY_CODE, /scope:\s*resourceGroupId/);
    assert.equal(
      /scope:\s*pulumi\.interpolate`\/subscriptions\/\$\{subscriptionId\}`/.test(FOUNDRY_CODE),
      false,
      "the assignment must not be subscription-scoped",
    );
  });

  // The gate, and the reason it exists rather than a deletion. `0` in the
  // workflow and `false` in the program until §7.1's grant is made: an apply
  // that plans a write the deploy SP cannot perform leaves `main` red for a
  // reason no code change fixes, which is the failure run 47875998173 recorded.
  it("gates creation on a flag that defaults off", () => {
    assert.match(FOUNDRY_CODE, /createRoleAssignmentConfigKey = "createRoleAssignment"/);
    assert.match(FOUNDRY_CODE, /const identityRoleAssignment = createRoleAssignment\s*\?/);
    assert.match(
      INDEX_CODE,
      /config\.getBoolean\(createRoleAssignmentConfigKey\) \?\? false/
    );
    assert.match(WORKFLOW_CODE, /AZURE_CREATE_ROLE_ASSIGNMENT: "0"/);
    assert.match(
      DEPLOY_SH_CODE,
      /pulumi config set azure-native:createRoleAssignment false/,
    );
  });

  // A skipped resource has to say so in the run, or a green apply reads as "the
  // assignment exists". The warning names the grant and the plan section.
  it("warns on every apply that skips the assignment", () => {
    assert.match(FOUNDRY_CODE, /pulumi\.log\.warn\(/);
    assert.match(FOUNDRY_CODE, /Role Based Access Control/);
    assert.match(FOUNDRY_CODE, /docs\/foundry-backup-provider\.md/);
  });

  // The role id, not the name. Microsoft's Foundry RBAC page says so explicitly:
  // the roles were recently renamed (Foundry Owner was Azure AI Owner) and "use
  // the role definition ID (GUID) instead of the role name in your code". The
  // earlier draft named `Azure AI Developer`, which the same page says is an
  // Azure Machine Learning role.
  it("names Foundry Owner by role definition id, not by name", () => {
    assert.match(FOUNDRY_CODE, /FOUNDRY_OWNER_ROLE_GUID = "c883944f-8b7b-4483-af10-35834be79c4a"/);
    assert.equal(/Azure AI Developer/.test(FOUNDRY_CODE), false);
    assert.equal(/roleDefinitionName/.test(FOUNDRY_CODE), false);
  });

  // The id Azure reads back for a built-in role assignment is
  // subscription-scoped, so the tenant-root form never matches and Pulumi
  // plans a delete-and-create on every later apply. Pinned as source text here
  // because the build is an `interpolate`, and as a resolved value below.
  it("builds the role definition id in subscription scope", () => {
    assert.match(
      FOUNDRY_CODE,
      /foundryOwnerRoleId = \(subscriptionId: pulumi\.Input<string>\) =>\s*pulumi\.interpolate`\/subscriptions\/\$\{subscriptionId\}\/providers\/Microsoft\.Authorization\/roleDefinitions\/\$\{FOUNDRY_OWNER_ROLE_GUID\}`/,
    );
    // The tenant-root literal must not survive anywhere as the value handed to
    // the resource.
    assert.equal(
      /"\/providers\/Microsoft\.Authorization\/roleDefinitions\//.test(FOUNDRY_CODE),
      false,
      "the tenant-root role definition id is the form Azure does not read back",
    );
  });

  it("resolves the role definition id against the subscription", async () => {
    // Resolved rather than asserted as source, because the scope is what breaks
    // the read-back and a source match would pass for any interpolated form.
    const resolved = await new Promise<string>((resolve) => {
      foundryOwnerRoleId("5a6b3a19-c607-4789-86ea-3c07d751956d").apply(resolve);
    });
    assert.equal(
      resolved,
      "/subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/providers/Microsoft.Authorization/roleDefinitions/c883944f-8b7b-4483-af10-35834be79c4a",
    );
  });

  // The subscription reaches the role id the same way it reaches everything
  // else: from stack config, threaded through `index.ts`. A copy in this file
  // would be a second authority.
  it("takes the subscription from the stack rather than a literal", () => {
    assert.match(FOUNDRY_CODE, /subscriptionId: pulumi\.Input<string>/);
    assert.match(INDEX_CODE, /subscriptionId,\n\s+resourceGroupId,/);
    assert.equal(
      /5a6b3a19-c607-4789-86ea-3c07d751956d/.test(FOUNDRY_CODE),
      false,
      "the subscription id belongs in config, not in the program",
    );
    assert.equal(/5a6b3a19-c607-4789-86ea-3c07d751956d/.test(INDEX_CODE), false);
  });

  // Standard, not Free. An F0 account holds no deployable quota and cannot be
  // upgraded in place, so it is a resource that can never serve.
  it("asks for S0, never F0", () => {
    assert.match(FOUNDRY_CODE, /sku:\s*\{\s*name:\s*"S0"\s*\}/);
    assert.equal(/"F0"/.test(FOUNDRY_CODE), false);
  });

  // The address is resolved from the workbench stack at apply time, so a
  // recreated NAT updates the ACL on the next run instead of leaving a pin
  // nobody re-reads. `requireOutput` rather than `getOutput`: a missing output
  // is an unapplied producer, which should name itself.
  it("reads the egress IP from the workbench stack", () => {
    assert.match(INDEX_CODE, /new pulumi\.StackReference\(WORKBENCH_STACK\)/);
    assert.match(INDEX_CODE, /requireOutput\(WORKBENCH_EGRESS_OUTPUT\)/);
    assert.match(INDEX_CODE, /allowedIp: egressIp/);
    assert.match(FOUNDRY_CODE, /WORKBENCH_STACK = "organization\/workbench\/main"/);
    assert.match(FOUNDRY_CODE, /WORKBENCH_EGRESS_OUTPUT = "natEgressIp"/);
    // And no config path survives as a second way to supply it. The workflow's
    // header names the old variable when explaining why it went, so this checks
    // for use (an env entry or a config set) rather than for the string.
    assert.equal(/egressIpConfigKey/.test(INDEX_CODE), false);
    assert.equal(/azure-native:egressIp/.test(DEPLOY_SH_CODE), false);
    assert.equal(/AZURE_NAT_EGRESS_IPs*:/.test(WORKFLOW_CODE), false);
    assert.equal(/vars\.AZURE_NAT_EGRESS_IP/.test(WORKFLOW_CODE), false);
  });

  // The ACL is only meaningful if something fills it. A source-text assertion
  // here was not enough on its own — the comment it matched sat above a guard
  // that could never run — so this test exercises the check rather than
  // grepping for it, and the source assertions only pin that the check is on the
  // resolved value.
  it("refuses an empty egress IP on the resolved value, not before it", () => {
    // The check must be inside an `apply`, because an `Output` is always
    // truthy and a guard on the wrapper never fires.
    assert.match(FOUNDRY_CODE, /pulumi\.output\(allowedIp\)\.apply\(/);
    assert.equal(
      /if \(!allowedIp\) \{/.test(FOUNDRY_CODE),
      false,
      "a guard on the Output itself is dead code: an Output is always truthy",
    );
    // And the ACL must use the resolved value.
    assert.match(FOUNDRY_CODE, /ipRules: \[\{ value: resolvedIp \}\]/);
  });

  // A StackReference is read at apply time and never again, so a moved NAT EIP
  // leaves the ACL stale until this workflow runs. Nothing here triggers it on
  // a workbench change, so the manual re-pin path has to exist.
  it("can be re-run by hand, for the re-pin the StackReference cannot do", () => {
    const workflow = read(".github/workflows/deploy-azure.yml");
    assert.match(workflow, /^ {2}workflow_dispatch:$/m);
    // And the header says the limitation out loud, so nobody reads the
    // StackReference as a watch.
    assert.match(workflow, /resolved, not watched/);
  });

  // The address is published as a workbench stack output, which is what the
  // StackReference consumes. Without the output the reference resolves nothing.
  it("publishes the address as a workbench stack output and keeps no literal here", () => {
    const network = read("deploy-workbench/network.ts");
    const index = read("deploy-workbench/index.ts");
    assert.match(network, /natEipPublicIp:\s*natEip\.publicIp/);
    assert.match(index, /export const natEgressIp = network\.natEipPublicIp/);
    assert.equal(
      /"\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}"/.test(FOUNDRY_CODE),
      false,
      "deploy-azure/foundry.ts holds a hard-coded IP literal",
    );
  });
});

describe("the deployment is the plan's decision of record", () => {
  // §4: Global Standard. The SKU also carries the TPM, so the deployment type
  // and the quota are one field and cannot disagree.
  it("uses GlobalStandard with a small first capacity", () => {
    assert.match(FOUNDRY_CODE, /name:\s*"GlobalStandard"/);
    assert.ok(DEPLOYMENT_CAPACITY_TPM_THOUSANDS > 0, "capacity 0 is rejected by Azure");
    assert.ok(
      DEPLOYMENT_CAPACITY_TPM_THOUSANDS <= 10,
      "a first capacity above 10K TPM assumes quota the subscription may not hold",
    );
  });

  // §5.3's lesson: a model name is not a release. Letting Azure pick the
  // version is a behaviour change nobody reviewed.
  it("pins the model version and refuses auto-upgrade", () => {
    assert.match(FOUNDRY_CODE, /versionUpgradeOption:\s*DeploymentModelVersionUpgradeOption\.NoAutoUpgrade/);
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      assert.match(entry.version, /^\d{4}-\d{2}-\d{2}$/, `${entry.deployment} has no pinned version`);
    }
  });

  // Off unless somebody says otherwise, as stack config, and the account half
  // is independent of it. `deploy-azure.yml` applies on every push to main, so
  // a default of `true` would leave main red on a Tier 0 subscription.
  it("defaults to creating no deployments", () => {
    assert.match(INDEX_CODE, /config\.getBoolean\(createDeploymentsConfigKey\) \?\? false/);
    assert.match(FOUNDRY_CODE, /const deployments = createDeployments\s*\?/);
  });

  // §9's gate is checkable rather than prose, so the flag exists even while it
  // is false.
  it("leaves FOUNDRY_DEPLOYMENTS intact regardless of the flag", () => {
    assert.equal(foundryDeploymentNames().length, 1);
  });

  // The deployment is created by this program when the flag is on, not by hand
  // and not by a portal flow. That is the answer to "do I need to create it".
  it("creates one deployment per entry, from the module", () => {
    assert.match(FOUNDRY_CODE, /FOUNDRY_DEPLOYMENTS\.map\(/);
    assert.match(FOUNDRY_CODE, /new azure\.cognitiveservices\.Deployment\(/);
    assert.match(FOUNDRY_CODE, /deploymentName:\s*entry\.deployment/);
  });
});

describe("what this step deliberately does not create", () => {
  // The deploy SP cannot create a resource group, so a stack that tried would
  // fail authorization; §7.1 item 3 is the human act.
  it("does not create the resource group", () => {
    assert.equal(/new azure\.resources\.ResourceGroup/.test(FOUNDRY_CODE), false);
    assert.equal(/new azure\.resources\.ResourceGroup/.test(INDEX_CODE), false);
  });

  // Deferred (§12). The subscription is shared, so a subscription-scope
  // location Deny would bind unrelated workloads; at resource-group scope the
  // only writer is this deploy SP, which RBAC already bounds.
  it("does not create Policy assignments", () => {
    assert.equal(/policyAssignments/i.test(FOUNDRY_CODE), false);
    assert.equal(/policyAssignments/i.test(INDEX_CODE), false);
  });

  // Quota has no Pulumi resource. Capacity is set, quota is not requested.
  it("does not pretend to request quota", () => {
    assert.equal(/new azure\.quota\./.test(FOUNDRY_CODE), false);
    assert.equal(/\brequestQuota\b/.test(FOUNDRY_CODE), false);
  });
});
