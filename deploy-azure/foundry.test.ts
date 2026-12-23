import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as foundryModels from "../utils/foundry-models";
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
  return config.providers.fireworks.keys.flatMap((key) => key.models).map((model) => {
    // The Spot catalog name is the same model class as its standard US sibling,
    // just at Spot pricing; the Foundry verdict is per class, not per tier.
    if (model === "accounts/fireworks/models/deepseek-v4p1-flash-1214-us-spot") {
      return "accounts/fireworks/models/deepseek-v4p1-flash-1214-us";
    }
    return model;
  });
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

  // Two deployments, both specialised decision models rather than chat
  // classes: Microsoft-Decision-1.1 since 2026-12-15, under the valid Azure
  // resource name `decision-1-1` because Azure rejects "Microsoft" as a
  // reserved word in a deployment name; and GPT-6 Luna (`gpt-6-luna`, version
  // `2026-09-22`, format `OpenAI`), the only model Microsoft's Decisions API
  // supports, added 2026-12-16. An entry here before its own reviewed PR is a
  // deployment nobody reviewed the cost or the quota for.
  it("ships the two specialised decision deployments, ungated", () => {
    assert.deepEqual(foundryDeploymentNames(), ["decision-1-1", "gpt-6-luna"]);
    const [decision, luna] = FOUNDRY_DEPLOYMENTS;
    assert.equal(decision?.model, "Microsoft-Decision-1.1");
    assert.equal(decision?.version, "1");
    assert.equal(decision?.format, "Microsoft");
    assert.equal(luna?.model, "gpt-6-luna");
    assert.equal(luna?.version, "2026-09-22");
    assert.equal(luna?.format, "OpenAI");
    assert.equal(FOUNDRY_DEPLOYMENTS.length, 2);
    // Every entry is ungated: there is no per-deployment gate field and no
    // gated-name helper. The quota prerequisite is assumed for standard-tier
    // deployments (250,000 TPM confirmed for gpt-6-luna on 2026-12-16).
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      assert.equal("gate" in entry, false, `${entry.deployment} still carries a gate field`);
    }
    assert.equal("foundryGatedDeploymentNames" in foundryModels, false);
  });

  // `covers: null` is for a specialised model reachable only by its own request
  // type. Both deployments are that: Decision 1.1 answers the System One shape
  // on `/v1/decisions`, and GPT-6 Luna answers OpenAI's Decisions API on
  // `/openai/v1/decisions`, not chat. Only a `covers: null` entry may carry the
  // `specialised` verdict, and vice versa.
  it("marks the deployment specialised with covers: null", () => {
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      assert.equal(entry.covers, null, `${entry.deployment} has a served class`);
      assert.equal(entry.verdict, "specialised", `${entry.deployment} is not specialised`);
    }
  });

  // §9: step 7 does not close until this is empty or every remaining entry has
  // moved to the gap list with an accepted reason. `openai.gpt-6.2-sol` joined
  // on 2026-12-15 when its deployment was deprovisioned for Decision 1.1.
  it("declares the five classes still waiting for a deployment", () => {
    assert.deepEqual(
      FOUNDRY_PENDING.map(({ covers }) => covers).sort(),
      [
        "accounts/fireworks/models/deepseek-v4p1-flash-1214-us",
        "moonshotai.kimi-k3.1",
        "openai.gpt-6.1-terra",
        "openai.gpt-6.2-sol",
        "xai.grok-4.7",
      ],
    );
  });

  // All three Anthropic classes, and GLM. This is the list the fallback
  // runbook reads at 3am, so it names why rather than only what.
  it("records the five gaps with a reason each", () => {
    assert.deepEqual(
      FOUNDRY_GAPS.map(({ covers }) => covers).sort(),
      [
        "amazon.ergo-1.0",
        "anthropic.claude-haiku-5-5",
        "anthropic.claude-opus-5-5",
        "anthropic.claude-opus-5-6",
        "anthropic.claude-sonnet-5-6",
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
  //
  // Capacity is counted in units of 1,000 TPM, so the constant is not the TPM
  // figure the quota blade shows. The assertions go through that conversion and
  // check the two facts the comment above the constant claims: the figure is
  // the model's whole allocation, and it clears the measured peak with room to
  // spare. A bare `250` could be checked against nothing.
  it("uses GlobalStandard with the shared 250k TPM capacity", () => {
    assert.match(FOUNDRY_CODE, /name:\s*"GlobalStandard"/);
    assert.match(
      FOUNDRY_CODE,
      /capacity:\s*DEPLOYMENT_CAPACITY_TPM_THOUSANDS/,
      "the deployment does not take its capacity from the constant",
    );

    const tpm = DEPLOYMENT_CAPACITY_TPM_THOUSANDS * 1_000;
    assert.ok(tpm > 0, "capacity 0 is rejected by Azure");
    assert.equal(tpm, 250_000, "the 250k TPM capacity kept from the Sol deployment");

    // ~220 tokens/second measured, so 220 * 60 = 13,200 TPM. Below twice that,
    // the fallback throttles at the load it exists to absorb. The 250k is the
    // shared constant every deployment asks for, and its per-model allocation
    // is confirmed for gpt-6-luna (2026-12-16) and assumed for new
    // standard-tier models going forward (plan §10 item 7).
    const measuredPeakTpm = 220 * 60;
    assert.ok(
      tpm >= measuredPeakTpm * 2,
      `capacity ${tpm} TPM leaves no headroom over the measured ${measuredPeakTpm} TPM peak`,
    );

    // And the comment states the unit, because the number alone does not carry
    // it and this is the one place the two sides meet.
    assert.match(FOUNDRY, /units? of \*\*1,000 TPM\*\*|1 unit = 1,000 TPM/);
  });

  // §5.3's lesson: a model name is not a release. Letting Azure pick the
  // version is a behaviour change nobody reviewed.
  it("pins the model version and refuses auto-upgrade", () => {
    assert.match(FOUNDRY_CODE, /versionUpgradeOption:\s*DeploymentModelVersionUpgradeOption\.NoAutoUpgrade/);
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      // A dated snapshot for a chat model or `gpt-6-luna` (`2026-09-22`);
      // `Microsoft-Decision-1.1`'s catalogue version is the bare `1`. All are a
      // pinned literal rather than omitted.
      assert.match(entry.version, /^\d+(\.\d+)*$|^\d{4}-\d{2}-\d{2}$/, `${entry.deployment} has no pinned version`);
    }
  });

  // The deployment `format` is part of the model identity: Azure rejects
  // a Microsoft-Decision deployment declared as `OpenAI`, and rejects an
  // OpenAI model such as gpt-6-luna declared as `Microsoft`.
  it("takes the format from the entry, not a hard-coded OpenAI", () => {
    assert.match(FOUNDRY_CODE, /format:\s*entry\.format/);
    assert.equal(
      /format:\s*"OpenAI"/.test(FOUNDRY_CODE),
      false,
      "the deployment format is per-model now; Decision 1.1 is format Microsoft and gpt-6-luna is format OpenAI",
    );
    for (const entry of FOUNDRY_DEPLOYMENTS) {
      assert.ok(
        entry.format === "OpenAI" || entry.format === "Microsoft",
        `${entry.deployment} has an unexpected format ${String(entry.format)}`,
      );
    }
  });

  // Off unless somebody says otherwise, as stack config, and the account half
  // is independent of it. `deploy-azure.yml` applies on every push to main and
  // passes `1` since the tier moved, so this is the default a *local* run or a
  // preview with no quota gets — and the one that cannot leave main red when a
  // fact outside the repository changes.
  it("defaults to creating no deployments", () => {
    assert.match(INDEX_CODE, /config\.getBoolean\(createDeploymentsConfigKey\) \?\? false/);
    assert.match(FOUNDRY_CODE, /const deployments = createDeployments\s*\?/);
  });

  // §9's gate is checkable rather than prose: the flag exists, it defaults off,
  // and the list is the module's rather than a second copy. There is no
  // per-deployment quota gate: `createDeployments` creates every entry.
  it("leaves FOUNDRY_DEPLOYMENTS intact regardless of the flag", () => {
    assert.equal(foundryDeploymentNames().length, 2);
    assert.deepEqual(foundryDeploymentNames(), [
      ...FOUNDRY_DEPLOYMENTS.map(({ deployment }) => deployment),
    ]);
  });

  // The quota gate is removed entirely, not merely flipped off: no config key,
  // no deploy.sh plumbing, no workflow variable, and no filter in the program.
  it("has no createGpt6Luna gate left anywhere", () => {
    for (const [name, source] of [
      ["foundry.ts", FOUNDRY_CODE],
      ["index.ts", INDEX_CODE],
      ["deploy.sh", DEPLOY_SH_CODE],
      ["deploy-azure.yml", WORKFLOW_CODE],
    ] as const) {
      assert.equal(/createGpt6Luna/.test(source), false, `${name} still names createGpt6Luna`);
      assert.equal(/AZURE_CREATE_GPT6_LUNA/.test(source), false, `${name} still plumbs AZURE_CREATE_GPT6_LUNA`);
    }
    assert.equal(/foundryGatedDeployments/.test(INDEX_CODE), false);
    assert.equal(/\.filter\(\s*\(entry\)/.test(FOUNDRY_CODE), false);
    assert.match(FOUNDRY_CODE, /FOUNDRY_DEPLOYMENTS\.map\(/);
  });

  // The workflow is what turns the flag on in the deployed state, and it is the
  // half a reader of the Pulumi program cannot see. Asserted here so a revert of
  // one without the other is a red test rather than a silent no-op apply.
  it("has the workflow turn the flag on", () => {
    assert.match(WORKFLOW_CODE, /AZURE_CREATE_DEPLOYMENTS: "1"/);
    assert.match(DEPLOY_SH_CODE, /if \[ "\$AZURE_CREATE_DEPLOYMENTS" = "1" \]; then/);
    assert.match(DEPLOY_SH_CODE, /pulumi config set azure-native:createDeployments true/);
  });

  // The deployment is created by this program when the flag is on, not by hand
  // and not by a portal flow. That is the answer to "do I need to create it".
  // Every entry is created, including `gpt-6-luna`.
  it("creates one deployment per entry, from the module", () => {
    assert.match(FOUNDRY_CODE, /FOUNDRY_DEPLOYMENTS\.map\(/);
    assert.match(FOUNDRY_CODE, /new azure\.cognitiveservices\.Deployment\(/);
    assert.match(FOUNDRY_CODE, /deploymentName:\s*entry\.deployment/);
    assert.match(INDEX_CODE, /createDeployments: config\.getBoolean\(createDeploymentsConfigKey\) \?\? false/);
  });

  // Azure rejects concurrent write operations on one Cognitive Services account
  // with `409 RequestConflict`, so the deployments are chained with `dependsOn`
  // rather than registered as independent siblings: an apply that creates or
  // updates both at once can otherwise fail and leave a deployment missing.
  it("serialises the deployments with dependsOn", () => {
    assert.match(FOUNDRY_CODE, /dependsOn:\s*\[previousDeployment\]/);
    assert.match(FOUNDRY_CODE, /previousDeployment\s*=\s*deployment/);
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
