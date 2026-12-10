import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  FOUNDRY_USER_ROLE_GUID,
  foundryUserRoleId,
  RUNTIME_APP_NAME_CONFIG_KEY,
  RUNTIME_APP_NAME_DEFAULT,
} from "./runtime";

/**
 * Step 4c of `docs/foundry-backup-provider.md`: Bifrost's runtime identity is a
 * Pulumi resource rather than a portal act (§7.1 item 14), and its client
 * secret is not (§7.2).
 *
 * The two halves of that sentence fail in opposite directions, so both are
 * pinned: a stack that forgot the app registration puts the manual step back,
 * and a stack that declared the secret puts a credential in state — where
 * §7.1 item 9's preview identity can read it, and §7.3's rotation plan becomes
 * something an apply can undo.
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

/** The same for YAML, whose comments start with `#`. */
const yamlOnly = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

const RUNTIME = read("deploy-azure/runtime.ts");
const INDEX = read("deploy-azure/index.ts");
const DEPLOY_SH = read("deploy-azure/deploy.sh");
const WORKFLOW = read(".github/workflows/deploy-azure.yml");
const PACKAGE = read("package.json");

const RUNTIME_CODE = codeOnly(RUNTIME);
const INDEX_CODE = codeOnly(INDEX);
const DEPLOY_SH_CODE = codeOnly(DEPLOY_SH);
const WORKFLOW_CODE = yamlOnly(WORKFLOW);

describe("the runtime identity is declared, not portal-made", () => {
  // §7.1 item 14, as amended: the app registration, its service principal and
  // its role on the account are resources. "IaC is significantly less useful if
  // manual steps are required."
  it("creates the app registration and its service principal", () => {
    assert.match(RUNTIME_CODE, /new azuread\.Application\(/);
    assert.match(RUNTIME_CODE, /new azuread\.ServicePrincipal\(/);
    // The service principal is built from the app's client id, which is the
    // only thing that ties the two objects together.
    assert.match(RUNTIME_CODE, /clientId:\s*application\.clientId/);
  });

  // The reason a second provider exists at all. App registrations are Graph
  // objects and `azure-native` is the ARM API, so this is not a style choice.
  it("uses the directory provider for the directory objects", () => {
    assert.match(RUNTIME_CODE, /import \* as azuread from "@pulumi\/azuread"/);
    assert.match(PACKAGE, /"@pulumi\/azuread"/);
  });

  // §7.1 item 14's scope: the account, not the resource group. The difference
  // matters because the grant is what a dormant fallback holds for years.
  it("grants Foundry User on the account", () => {
    assert.match(RUNTIME_CODE, /new azure\.authorization\.RoleAssignment\(/);
    assert.match(RUNTIME_CODE, /scope:\s*accountId/);
    assert.match(INDEX_CODE, /accountId:\s*foundry\.account\.id/);
    // And the grant names the service principal, never the app registration:
    // they are different directory objects with different object ids, which is
    // the confusion §7.1's bootstrap command warns about.
    assert.match(RUNTIME_CODE, /principalId:\s*servicePrincipal\.objectId/);
    assert.equal(
      /principalId:\s*application\.objectId/.test(RUNTIME_CODE),
      false,
      "a role assignment names the service principal, not the app registration",
    );
  });

  // The guid is Microsoft's, not a guess: verified against the built-in-roles
  // page for AI + machine learning (read 2026-12-10). Pinned as a literal
  // because a typo here is a grant that never applies.
  //
  // Foundry User rather than Cognitive Services OpenAI User, and the reason is
  // pinned in the code rather than only here: the account is `AIServices`, so
  // the OpenAI-only role would leave every non-OpenAI deployment §5.2 maps onto
  // it unreachable. The old guid must not come back as a quiet "narrowing".
  it("names Foundry User by definition id, verified against Microsoft's page", () => {
    assert.equal(
      FOUNDRY_USER_ROLE_GUID,
      "53ca6127-db72-4b80-b1b0-d745d6d5456d",
    );
    assert.equal(/roleDefinitionName/.test(RUNTIME_CODE), false);
    assert.equal(
      /5e0bd9bd-7b93-4f28-af87-19fc36ad61bd/.test(RUNTIME_CODE),
      false,
      "the OpenAI-only role reaches the OpenAI surface only; the account is AIServices",
    );
  });

  // Same correction `foundry.ts` carries: a built-in assignment is stored
  // subscription-scoped, so the tenant-root form never matches what Azure reads
  // back and `roleDefinitionId` is not updatable — every later apply would plan
  // a delete-and-create.
  it("builds the role definition id in subscription scope", async () => {
    assert.match(
      RUNTIME_CODE,
      /foundryUserRoleId = \(subscriptionId: pulumi\.Input<string>\) =>\s*pulumi\.interpolate`\/subscriptions\/\$\{subscriptionId\}\/providers\/Microsoft\.Authorization\/roleDefinitions\/\$\{FOUNDRY_USER_ROLE_GUID\}`/,
    );
    const resolved = await new Promise<string>((resolve) => {
      foundryUserRoleId("5a6b3a19-c607-4789-86ea-3c07d751956d").apply(resolve);
    });
    assert.equal(
      resolved,
      "/subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/providers/Microsoft.Authorization/roleDefinitions/53ca6127-db72-4b80-b1b0-d745d6d5456d",
    );
  });

  // The deploy SP holds `Application.ReadWrite.OwnedBy`, which reaches only
  // objects it owns; the provider's own docs require the running principal to
  // be in `owners` on both resources. An ownerless object is one the next apply
  // may not be allowed to read.
  it("declares the deploy principal as an owner of both objects", () => {
    assert.match(RUNTIME_CODE, /azuread\.getClientConfigOutput\(\)/);
    const owners = RUNTIME_CODE.match(/owners:\s*\[current\.objectId\]/g) ?? [];
    assert.equal(owners.length, 2, "both the app and the service principal");
  });
});

describe("the client secret is not Pulumi's", () => {
  // §7.2: the engineer mints it in Entra. A secret the stack creates is a
  // secret in `organization/azure/main`'s state, and §7.1 item 9's preview
  // identity reads that prefix.
  it("creates no credential material", () => {
    assert.equal(
      /password:\s*\{/.test(RUNTIME_CODE),
      false,
      "a `password` block mints a client secret into state",
    );
    assert.equal(
      /ApplicationPassword|ServicePrincipalPassword/.test(RUNTIME_CODE),
      false,
      "the password resources exist to mint credentials; this stack must not",
    );
    assert.equal(
      /clientSecret/.test(RUNTIME_CODE),
      false,
      "no secret material belongs in the program",
    );
  });

  // The other half of that: because the block is unconfigured, a plain program
  // would plan to *remove* a credential minted in the portal. The ignore is what
  // makes a hand-minted secret survive an apply, and §7.3 says why deleting it
  // is an outage with no deploy to blame.
  it("ignores the password property so an apply cannot revert a hand-minted secret", () => {
    assert.match(
      RUNTIME_CODE,
      /ignoreChanges:\s*\["password"\]/,
      "without this, an apply plans to remove the runtime credential",
    );
    // The ignore has to be a property of the resource that owns the block, and
    // there is exactly one such resource.
    const ignores = RUNTIME_CODE.match(/ignoreChanges:/g) ?? [];
    assert.equal(ignores.length, 1);
  });
});

describe("the stack exports what an operator needs and nothing secret", () => {
  // The three values §7.2's secret carries, minus the secret itself. The
  // engineer reads these to populate three secrets by hand — the state of the
  // world in this PR, with the machinery that replaces it being built elsewhere
  // and deliberately not here.
  it("exports the client id, the tenant id and the service principal's id", () => {
    assert.match(INDEX_CODE, /export const foundryRuntimeClientId = runtime\.application\.clientId/);
    assert.match(INDEX_CODE, /export const foundryRuntimeTenantId = runtime\.tenantId/);
    assert.match(
      INDEX_CODE,
      /export const foundryRuntimeServicePrincipalObjectId =\s*runtime\.servicePrincipal\.objectId/,
    );
  });

  // The tenant comes from the directory provider's own view rather than from
  // stack config: a run that authenticated against the wrong tenant must not be
  // able to export a tenant id that disagrees with the resources it created.
  it("takes the tenant from the provider, not from config", () => {
    assert.match(RUNTIME_CODE, /tenantId:\s*current\.tenantId/);
    assert.match(INDEX_CODE, /runtime\.tenantId/);
  });

  // A secret in an output is the same mistake as one in a resource: outputs
  // land in state, in a preview comment and in `pulumi stack output` history.
  it("exports nothing secret", () => {
    assert.equal(/foundryRuntimeClientSecret|clientSecret/.test(INDEX_CODE), false);
    assert.equal(/pulumi\.secret\(/.test(INDEX_CODE), false);
  });
});

describe("the second provider reuses the one credential", () => {
  // The decision of record: one app registration, one federated credential,
  // every Azure provider this deploy needs. A second credential is what this
  // assertion exists to prevent.
  it("configures azuread from the deploy app's ids", () => {
    assert.match(DEPLOY_SH_CODE, /pulumi config set azuread:clientId "\$AZURE_CLIENT_ID"/);
    assert.match(DEPLOY_SH_CODE, /pulumi config set azuread:tenantId "\$AZURE_TENANT_ID"/);
    // OIDC on, so the provider exchanges the GitHub token itself with the
    // audience the existing federated credential pins; CLI on, so it can fall
    // back to the session `azure/login` established. Both were checked against
    // the provider's own source, not assumed.
    assert.match(DEPLOY_SH_CODE, /pulumi config set azuread:useOidc true/);
    assert.match(DEPLOY_SH_CODE, /pulumi config set azuread:useCli true/);
  });

  // The workflow has to hand the client id to the script. It is the same
  // repository variable the Azure login step reads, not a new one.
  it("passes the same client id the Azure login uses", () => {
    assert.match(
      WORKFLOW_CODE,
      /AZURE_CLIENT_ID: \$\{\{ vars\.AZURE_CLIENT_ID \}\}/,
    );
    const vars = WORKFLOW_CODE.match(/vars\.AZURE_CLIENT_ID/g) ?? [];
    assert.equal(vars.length, 2, "the login and the deploy step, one variable");
    assert.equal(/secrets\.AZURE_CLIENT_ID/.test(WORKFLOW_CODE), false);
  });

  // One federated credential, and this PR adds none: a second subject would be
  // a second credential for the same pipeline.
  it("introduces no second subject or app registration", () => {
    assert.equal(/environment:\s*azure-runtime/.test(WORKFLOW_CODE), false);
    assert.equal(/federated/i.test(WORKFLOW_CODE), false);
    assert.equal(/AZURE_RUNTIME_CLIENT_ID|AZURE_AD_CLIENT_ID/.test(WORKFLOW_CODE), false);
    assert.equal(/AZURE_RUNTIME_CLIENT_ID|AZURE_AD_CLIENT_ID/.test(DEPLOY_SH_CODE), false);
  });
});

describe("the program keeps the project's shape", () => {
  // stack config with a default rather than a bare constant, like the account
  // name and the resource group before it.
  it("takes the app name from config with a default", () => {
    assert.match(RUNTIME_CODE, /RUNTIME_APP_NAME_CONFIG_KEY = "runtimeAppName"/);
    assert.match(RUNTIME_CODE, /RUNTIME_APP_NAME_DEFAULT = "goodparty-foundry-bifrost"/);
    assert.match(
      INDEX_CODE,
      /config\.get\(RUNTIME_APP_NAME_CONFIG_KEY\) \?\? RUNTIME_APP_NAME_DEFAULT/,
    );
  });

  // `pulumi.interpolate` over values the stack already has, never a `get` that
  // would add an authority for something already in hand.
  it("assembles the account scope from the stack, not a read", () => {
    assert.match(INDEX_CODE, /accountId:\s*foundry\.account\.id/);
    assert.equal(/azure\.cognitiveservices\.getAccount/.test(INDEX_CODE), false);
    assert.equal(/azure\.cognitiveservices\.getAccount/.test(RUNTIME_CODE), false);
  });

  // Module split, not a second component tree.
  it("lives in its own module beside the account component", () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, "deploy-azure/runtime.ts")));
    assert.match(INDEX_CODE, /from "\.\/runtime"/);
  });
});
