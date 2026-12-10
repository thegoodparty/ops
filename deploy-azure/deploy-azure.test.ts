import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { githubActionsAzureDeployTrust } from "../deploy/components/ci-roles/policies";

/**
 * Step 3 of `docs/foundry-backup-provider.md`: the Azure project, its workflow
 * and the credential chain between them.
 *
 * Everything asserted here is a value something outside this repository
 * already pins, and each fails in a way that reads like something else:
 *
 * - the stack name is the key the `azure` Pulumi state paths are built from
 *   (`pulumiBackendStatements("azure")`), so a different one is an apply that
 *   cannot read state, reported as S3 `AccessDenied`;
 * - the workflow filename and the environment name are the two subjects of
 *   the credentials -- `job_workflow_ref` in the AWS trust and `sub` in the
 *   Entra federated credential -- so a rename is a token-exchange failure that
 *   looks like a trust bug;
 * - the AWS role name is created by `deploy/` (step 2) and pinned in
 *   `deploy/ci-roles-azure.test.ts`, so a typo here is a workflow that has
 *   never worked.
 *
 * The workflow is read as text, like `deploy-workbench/deploy-workflow-order.test.ts`:
 * the repo has no YAML dependency and the assertions are about a step's
 * arguments, which are lines.
 */

const REPO_ROOT = path.resolve(__dirname, "..");

const read = (relative: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");

const WORKFLOW = read(".github/workflows/deploy-azure.yml");
const DEPLOY_SH = read("deploy-azure/deploy.sh");
const INDEX = read("deploy-azure/index.ts");
const PULUMI_YAML = read("deploy-azure/Pulumi.yaml");

/** A block with its comment lines removed, so prose is not read as behaviour. */
const codeOnly = (text: string): string =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

const WORKFLOW_CODE = codeOnly(WORKFLOW);
const DEPLOY_SH_CODE = codeOnly(DEPLOY_SH);

/** The Pulumi program with its comments removed, for assertions about code. */
const codeOnlyTs = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !/^\s*\/\//.test(line))
    .join("\n");

const INDEX_CODE = codeOnlyTs(INDEX);

/** The named step's block, comment lines removed. */
const step = (name: string): string => {
  const start = WORKFLOW_CODE.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `deploy-azure.yml has no step named "${name}"`);
  const next = WORKFLOW_CODE.indexOf("\n      - ", start + 1);
  return WORKFLOW_CODE.slice(start, next === -1 ? undefined : next);
};

const asList = (value: unknown): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value as string];

describe("the Azure project is the stack its role and state paths name", () => {
  // `pulumiBackendStatements("azure")` is what github-actions-azure-deploy
  // holds. A project named anything else writes to state paths it cannot
  // read, and the failure is an AccessDenied at `pulumi login`.
  it("is the `azure` project", () => {
    assert.match(PULUMI_YAML, /^name: azure$/m);
  });

  // The stack name is load-bearing twice: it is the state path, and it is what
  // the plan calls `organization/azure/main`.
  it("selects organization/azure/main, creating it only when applying in CI", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ "\$CI" = "true" \] && \[ "\$PREVIEW" != "true" \]; then\s+pulumi stack select "organization\/azure\/main" --create/,
    );
    assert.match(
      DEPLOY_SH_CODE,
      /else\s+pulumi stack select "organization\/azure\/main"\s+fi/,
    );
  });

  // Preview mode must never write: a local `--create` puts a stack in the
  // shared bucket before the preview is reached.
  it("never lets a preview create the stack", () => {
    const create = DEPLOY_SH_CODE.match(/pulumi stack select "organization\/azure\/main" --create/g) ?? [];
    assert.equal(create.length, 1, "--create appears more than once");
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ "\$PREVIEW" = "true" \]; then\n(?:.*\n)*?\s+pulumi preview --diff\n\s+exit \$\?/,
    );
  });
});

describe("the subscription is config, not a resource", () => {
  // Section 3.2: quota and RBAC are scoped to a subscription and the billing
  // role that creates one is not authority this pipeline should hold, so the
  // id arrives as configuration. A default here would be a stack that silently
  // plans against whatever ARM resolved.
  it("requires the subscription in the program", () => {
    assert.match(INDEX, /config\.require\("subscriptionId"\)/);
    assert.equal(/config\.get\("subscriptionId"\)/.test(INDEX), false);
  });

  // The workflow's own environment is what the script reads, so a run missing
  // the repository variable fails here rather than at the first write.
  it("fails the apply when the subscription is not supplied", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ -z "\$AZURE_SUBSCRIPTION_ID" \]; then\s+echo "[^"]*AZURE_SUBSCRIPTION_ID[^"]*" >&2\s+exit 1/,
    );
  });

  // The provider reads `azure-native:` config, and this is where it is set.
  it("sets the provider's subscription from that variable", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /pulumi config set azure-native:subscriptionId "\$AZURE_SUBSCRIPTION_ID"/,
    );
  });

  // Step 3's point: nothing in *index.ts* is constructed directly, and the
  // resources that exist arrive through the component modules (`foundry.ts`,
  // `runtime.ts`) rather than as bare `new azure.*` calls in the wiring. The
  // import check below is what keeps that true: `index.ts` names no provider
  // namespace, so a resource added here would have to import one.
  it("declares no Azure resource directly", () => {
    assert.equal(
      /new\s+(azure|azureNative|native|azuread)\s*\./.test(INDEX_CODE),
      false,
      "deploy-azure/index.ts constructs a resource; components own them",
    );
    // Without the import there is nothing to construct with, which keeps the
    // wiring free of provider details even if the regex above is defeated by an
    // alias. `azuread` is constructed in `runtime.ts` for the same reason.
    assert.equal(/@pulumi\/azure-native/.test(INDEX_CODE), false);
    assert.equal(/@pulumi\/azuread/.test(INDEX_CODE), false);
  });
});

describe("deploy-azure.yml is the workflow both credentials name", () => {
  // The file is pinned in githubActionsAzureDeployTrust
  // (deploy/components/ci-roles/policies.ts) and asserted by
  // deploy/ci-roles-azure.test.ts. This test is the other half: the workflow
  // that exists has to be the one that trust names.
  it("exists under the pinned filename", () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ".github/workflows/deploy-azure.yml")));
  });

  // The loop between the two halves, closed in one place: the environment this
  // workflow declares has to be the environment subject the AWS role trusts,
  // and the file has to be the file that trust's job_workflow_ref names. Each
  // is checked on its own side too; this is the assertion that the two agree.
  it("declares the environment and file the AWS trust names", () => {
    const declarations = [...WORKFLOW_CODE.matchAll(/^ {4}environment: (\S+)$/gm)].map(
      (match) => match[1],
    );
    assert.equal(declarations.length, 1, "expected one job-level environment");
    const environment = declarations[0];

    const [statement] = githubActionsAzureDeployTrust.Statement;
    const subjects = statement.Condition.StringEquals?.[
      "token.actions.githubusercontent.com:sub"
    ];
    assert.ok(
      asList(subjects).includes(`repo:thegoodparty/ops:environment:${environment}`),
      `the role does not trust repo:thegoodparty/ops:environment:${environment}`,
    );
    assert.equal(
      statement.Condition.StringEquals?.[
        "token.actions.githubusercontent.com:job_workflow_ref"
      ],
      "thegoodparty/ops/.github/workflows/deploy-azure.yml@refs/heads/main",
    );
  });

  // The Entra federated credential's subject. A job without the environment
  // presents the ref instead and the Azure login fails at the exchange.
  it("declares the azure-deploy environment at job level", () => {
    assert.match(WORKFLOW_CODE, /^ {4}environment: azure-deploy$/m);
    assert.equal(/^ {6}environment:/m.test(WORKFLOW_CODE), false);
  });

  // The AWS side: the role exists and holds only the azure state paths.
  it("assumes github-actions-azure-deploy and no other role", () => {
    assert.match(
      WORKFLOW_CODE,
      /role-to-assume: arn:aws:iam::333022194791:role\/github-actions-azure-deploy/,
    );
    const assumes = WORKFLOW_CODE.match(/role-to-assume:/g) ?? [];
    assert.equal(assumes.length, 1, "the job assumes more than one role");
  });

  // Both credentials need an OIDC token, and nothing else here does.
  it("grants id-token: write and nothing beyond a checkout", () => {
    assert.match(
      WORKFLOW_CODE,
      /permissions:\n\s+contents: read\n\s+id-token: write/,
    );
  });

  // A pull_request run presents a pull_request ref and the exchange fails;
  // reviewing it in CI would be a run that can never be green.
  it("has no pull_request trigger", () => {
    const triggers = WORKFLOW_CODE.slice(
      WORKFLOW_CODE.indexOf("\non:"),
      WORKFLOW_CODE.indexOf("\nconcurrency:"),
    );
    assert.equal(/pull_request/.test(triggers), false);
  });

  // An edit to the model list has to re-apply the stack, which is how step 4
  // says a deployment is added.
  it("triggers on the model list as well as the project", () => {
    assert.match(WORKFLOW_CODE, /- "deploy-azure\/\*\*"/);
    assert.match(WORKFLOW_CODE, /- "utils\/foundry-models\.ts"/);
  });
});

describe("the Azure login is tenant-level until step 4 grants a role", () => {
  // The deploy SP holds no RBAC assignment in step 3, and `az login` with a
  // subscription id and no role returns "No subscriptions found". A
  // tenant-level login returns a token, and the subscription reaches Pulumi
  // through stack config instead.
  it("sets allow-no-subscriptions and passes no subscription-id", () => {
    const login = step("Azure login");
    assert.match(login, /allow-no-subscriptions: true/);
    assert.equal(/^\s+subscription-id:/m.test(login), false);
  });

  // The client and tenant ids identify the app; the subscription id reaches
  // the script as an environment variable. None of the three is a secret.
  it("reads the ids from repository variables, not secrets", () => {
    const login = step("Azure login");
    assert.match(WORKFLOW_CODE, /client-id: \$\{\{ vars\.AZURE_CLIENT_ID \}\}/);
    assert.match(WORKFLOW_CODE, /tenant-id: \$\{\{ vars\.AZURE_TENANT_ID \}\}/);
    assert.match(
      WORKFLOW_CODE,
      /AZURE_SUBSCRIPTION_ID: \$\{\{ vars\.AZURE_SUBSCRIPTION_ID \}\}/,
    );
    assert.equal(/secrets\.AZURE_/.test(WORKFLOW_CODE), false);
  });

  // The deploy step is the only one that reads the subscription, so it is
  // where the variable is passed to the script.
  it("hands the subscription to deploy.sh from the deploy step", () => {
    const deploy = step("Deploy");
    assert.match(deploy, /working-directory: deploy-azure/);
    assert.match(deploy, /AZURE_SUBSCRIPTION_ID: \$\{\{ vars\.AZURE_SUBSCRIPTION_ID \}\}/);
    assert.match(deploy, /run: \.\/deploy\.sh/);
  });
});

describe("the workflow is reachable from npm test", () => {
  // Nothing configures a runner for this project, so the only check that it
  // type-checks and behaves is `npm test` plus `tsc --noEmit` (the workflow's
  // and deploy.yml's gates). The test file has to be in the glob to run.
  it("includes deploy-azure tests in the root test script", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
    };
    assert.match(pkg.scripts.test, /'deploy-azure\/\*\.test\.ts'/);
  });

  // `tsc --noEmit` only compiles what tsconfig includes, and the Pulumi
  // program is the only TypeScript here.
  it("is in the root tsconfig's include list", () => {
    const tsconfig = JSON.parse(read("tsconfig.json")) as {
      include: string[];
    };
    assert.ok(tsconfig.include.includes("deploy-azure/**/*.ts"));
  });
});
