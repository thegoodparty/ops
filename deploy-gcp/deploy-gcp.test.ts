import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import {
  githubActionsGcpDeploy,
  githubActionsGcpDeployTrust,
  GCP_DEPLOY_ROLE_NAME,
} from "../deploy/components/ci-roles/policies";
import { PROJECTS, isGcpStack } from "./projects";

/**
 * Step 3 of `docs/gcp-pulumi.md`: the project, its workflow and the credential
 * chain between them, with no Google Cloud resource.
 *
 * Everything asserted here is a value something outside this directory already
 * pins, and each fails in a way that reads like something else:
 *
 * - the Pulumi project name is the key the `gcp` state paths are built from
 *   (`pulumiBackendStatements("gcp")`), so a different one is an apply that
 *   cannot read state, reported as S3 `AccessDenied`;
 * - the workflow filename and the environment name are the two GitHub-side
 *   subjects -- `job_workflow_ref` in the AWS trust, and the provider's
 *   attribute condition -- so a rename is a token-exchange failure that looks
 *   like a trust bug;
 * - the service account and pool path are console state
 *   (`docs/gcp-phase-0-runbook.md`), and the workflow reads them from
 *   repository variables that nothing in this repository can create.
 *
 * The workflow and the shell script are read as text, like
 * `deploy-azure/deploy-azure.test.ts` and
 * `deploy-workbench/deploy-workflow-order.test.ts`: the repo has no YAML
 * dependency and the assertions are about a step's arguments, which are lines.
 */

const REPO_ROOT = path.resolve(__dirname, "..");

const read = (relative: string): string =>
  fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");

const WORKFLOW = read(".github/workflows/deploy-gcp.yml");
const DEPLOY_SH = read("deploy-gcp/deploy.sh");
const INDEX = read("deploy-gcp/index.ts");
const PULUMI_YAML = read("deploy-gcp/Pulumi.yaml");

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
  assert.notEqual(start, -1, `deploy-gcp.yml has no step named "${name}"`);
  const next = WORKFLOW_CODE.indexOf("\n      - ", start + 1);
  return WORKFLOW_CODE.slice(start, next === -1 ? undefined : next);
};

const asList = (value: unknown): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value as string];

describe("the GCP project is the stack its role and state paths name", () => {
  // `pulumiBackendStatements("gcp")` is what github-actions-gcp-deploy holds. A
  // project named anything else writes to state paths it cannot read, and the
  // failure is an AccessDenied at `pulumi login`.
  it("is the `gcp` project", () => {
    assert.match(PULUMI_YAML, /^name: gcp$/m);
  });

  // §2.2's "a second Google Cloud project is a second stack" rests on that grant
  // being a project-level prefix rather than a single stack. A narrowing to
  // `.../gcp/main/*` looks like a reasonable tightening and turns the second
  // stack into an S3 AccessDenied at `pulumi login`, so it is asserted here as
  // well as in deploy/ci-roles-gcp.test.ts -- read from the policy the workflow
  // actually assumes rather than from a copy.
  it("keeps the state grant a project-level prefix, not one stack", () => {
    const resources = githubActionsGcpDeploy.Statement.flatMap((s) =>
      asList(s.Resource),
    );
    const statePaths = resources.filter((r) => r.includes("/gcp/"));
    assert.ok(statePaths.length > 0, "the role grants no state path");
    for (const resource of statePaths) {
      assert.ok(
        resource.endsWith("/gcp/*"),
        `state path is not a project-level prefix: ${resource}`,
      );
    }
  });

  // The stack name is the backend's path segment and the key `projects.ts` uses,
  // so a rename is both an S3 path and a table entry.
  it("selects organization/gcp/$GCP_STACK, creating it only when applying in CI", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ "\$CI" = "true" \] && \[ "\$PREVIEW" != "true" \]; then\s+pulumi stack select "organization\/gcp\/\$GCP_STACK" --create/,
    );
    assert.match(
      DEPLOY_SH_CODE,
      /else\s+pulumi stack select "organization\/gcp\/\$GCP_STACK"\s+fi/,
    );
  });

  it("never lets a preview create the stack", () => {
    const create = DEPLOY_SH_CODE.match(/--create/g) ?? [];
    assert.equal(create.length, 1, "--create appears more than once");
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ "\$PREVIEW" = "true" \]; then\n(?:.*\n)*?\s+pulumi preview --diff\n\s+exit \$\?/,
    );
  });
});

describe("the stack name is validated before anything is selected", () => {
  // The trap this exists for: `stack select --create` before the name is
  // checked writes a stray stack into the shared state bucket.
  it("resolves the project from projects.ts before selecting the stack", () => {
    const validate = DEPLOY_SH_CODE.indexOf("GCP_PROJECT=$(gcp_project_id");
    const select = DEPLOY_SH_CODE.indexOf("pulumi stack select");
    assert.notEqual(validate, -1, "deploy.sh never calls gcp_project_id");
    assert.notEqual(select, -1, "deploy.sh never selects a stack");
    assert.ok(validate < select, "gcp_project_id runs after stack select");
  });

  // `pulumi config set x "$(helper)"` does not stop the script when the helper
  // fails: the `exit 1` inside `$(...)` exits only the subshell, and `set -e`
  // sees `pulumi config set` succeed with an empty value.
  it("assigns the helper's output and tests it explicitly", () => {
    assert.match(DEPLOY_SH_CODE, /GCP_PROJECT=\$\(gcp_project_id "\$GCP_STACK"\) \|\| exit 1/);
    assert.match(DEPLOY_SH_CODE, /if \[ -z "\$GCP_PROJECT" \]; then/);
    assert.equal(
      /pulumi config set gcpProject "\$\(/.test(DEPLOY_SH_CODE),
      false,
      "gcpProject is set from a command substitution, which cannot fail the script",
    );
    assert.match(DEPLOY_SH_CODE, /pulumi config set gcpProject "\$GCP_PROJECT"/);
  });

  // A CI job whose matrix entry lost GCP_STACK would otherwise apply `main`
  // while authenticated as another project's account.
  it("requires GCP_STACK in CI and defaults it only locally", () => {
    assert.match(
      DEPLOY_SH_CODE,
      /if \[ "\$CI" = "true" \] && \[ -z "\$GCP_STACK" \]; then\n\s+echo "[^"]*GCP_STACK[^"]*" >&2\n\s+exit 1\nfi\nGCP_STACK=\$\{GCP_STACK:-main\}/,
    );
  });

  // The shell asks the TypeScript table through the repository's own tsx, and
  // the module is CommonJS (`"type": "commonjs"`), so `require` is the form that
  // resolves to the exports rather than `{ default: exports }`.
  it("reads the one table through tsx, not a second copy of the ids", () => {
    const helper = DEPLOY_SH_CODE.slice(
      DEPLOY_SH_CODE.indexOf("gcp_project_id()"),
      DEPLOY_SH_CODE.indexOf("\nGCP_PROJECT="),
    );
    assert.match(helper, /node_modules\/\.bin\/tsx/);
    assert.match(helper, /require\('[^']*projects'\)/);
    assert.match(helper, /isGcpStack/);
    assert.equal(/PROJECTS\[.*main/.test(helper), false, "the helper hardcodes a stack");
  });
});

describe("the project id is config from the table, not a literal", () => {
  // Section 3.1: the project is a precondition of the stack, so the provider
  // names it explicitly and the program refuses to run without it. A default
  // would be a stack that silently plans against whatever the ambient
  // credentials resolve to.
  it("requires gcpProject in the program", () => {
    assert.match(INDEX_CODE, /config\.require\("gcpProject"\)/);
    assert.equal(/config\.get\("gcpProject"\)/.test(INDEX_CODE), false);
  });

  // The program-level assertion in place of `allowedAccountIds`, which the
  // Google provider does not have (§6.2).
  it("asserts the configured project against projects.ts", () => {
    assert.match(INDEX_CODE, /project !== PROJECTS\[stack\]/);
    assert.match(INDEX_CODE, /throw new Error\(/);
  });

  it("refuses an unknown stack before reading any config", () => {
    const guard = INDEX_CODE.indexOf("isGcpStack(stack)");
    const require = INDEX_CODE.indexOf('config.require("gcpProject")');
    assert.notEqual(guard, -1, "index.ts does not check the stack name");
    assert.ok(guard < require, "the stack-name guard runs after the config read");
  });

  // The matrix carries the stack and the service-account variable, and the
  // project id is not duplicated there -- deploy.sh reads it from projects.ts.
  it("does not duplicate the project id in the workflow", () => {
    assert.equal(/gcpProject:/.test(WORKFLOW_CODE), false);
    assert.equal(/data-engineering-516720/.test(WORKFLOW_CODE), false);
  });

  it("maps every stack to a distinct project", () => {
    const ids = Object.values(PROJECTS);
    assert.equal(new Set(ids).size, ids.length, "two stacks map to one project");
    assert.ok(isGcpStack("main"));
    assert.equal(isGcpStack("bogus"), false);
    assert.throws(() => {
      // The type guard's runtime half is what deploy.sh relies on.
      if (!isGcpStack("bogus")) throw new Error("unknown GCP stack: bogus");
    }, /unknown GCP stack/);
  });
});

describe("the deploy identity is one Google account, reached without a key", () => {
  // Decision 2: no key material, so nothing to leak or rotate. The action
  // performs the exchange and the provider reads ambient ADC.
  it("exchanges the OIDC token for an access token", () => {
    const auth = step("Authenticate to Google Cloud");
    assert.match(auth, /google-github-actions\/auth@[0-9a-f]{40}/);
    assert.match(auth, /token_format: access_token/);
    assert.match(auth, /workload_identity_provider: \$\{\{ vars\.GCP_WIF_PROVIDER \}\}/);
    assert.match(auth, /service_account: \$\{\{ matrix\.service_account \}\}/);
    // No custom audience: the provider is created without --allowed-audiences.
    assert.equal(/^\s+audience:/m.test(auth), false);
  });

  // §5.1: `impersonateServiceAccount` would ask the deploy account to
  // impersonate itself, which needs serviceAccountTokenCreator on itself -- a
  // grant neither §3.3 nor the binding makes.
  it("does not ask the provider to impersonate the account it already is", () => {
    assert.equal(/impersonateServiceAccount/.test(INDEX_CODE), false);
    assert.equal(/externalCredentials/.test(INDEX_CODE), false);
  });

  // The matrix is the seam that makes a second project two lines; one entry
  // per Google Cloud project, with the stack name and its variable together.
  it("has one matrix entry per stack, with its own service account", () => {
    assert.match(WORKFLOW_CODE, /include:\n\s+- stack: main\n\s+service_account: \$\{\{ vars\.GCP_DEPLOY_SA_MAIN \}\}/);
    assert.equal(/matrix\.service_account/.test(WORKFLOW_CODE), true);
  });
});

describe("deploy-gcp.yml is the workflow both credentials name", () => {
  it("exists under the pinned filename", () => {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, ".github/workflows/deploy-gcp.yml")));
  });

  // The loop between the two halves, closed in one place: the environment this
  // workflow declares has to be the environment subject the AWS role trusts,
  // and the file has to be the file that trust's job_workflow_ref names.
  it("declares the environment and file the AWS trust names", () => {
    const declarations = [...WORKFLOW_CODE.matchAll(/^ {4}environment: (\S+)$/gm)].map(
      (match) => match[1],
    );
    assert.equal(declarations.length, 1, "expected one job-level environment");
    const environment = declarations[0];
    assert.equal(environment, "gcp-deploy");

    const [statement] = githubActionsGcpDeployTrust.Statement;
    const subjects = statement.Condition.StringEquals?.[
      "token.actions.githubusercontent.com:sub"
    ];
    assert.ok(
      asList(subjects).includes(`repo:thegoodparty/ops:environment:${environment}`),
      `the role does not trust repo:thegoodparty/ops:environment:${environment}`,
    );
    assert.ok(
      asList(subjects).includes("repo:thegoodparty/ops:ref:refs/heads/main"),
      "the role does not trust the main ref",
    );
    assert.equal(
      statement.Condition.StringEquals?.[
        "token.actions.githubusercontent.com:job_workflow_ref"
      ],
      "thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main",
    );
  });

  // The AWS side: the role exists and holds only the gcp state paths.
  it("assumes the GCP role and no other", () => {
    assert.match(
      WORKFLOW_CODE,
      new RegExp(
        `role-to-assume: arn:aws:iam::333022194791:role/${GCP_DEPLOY_ROLE_NAME}`,
      ),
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

  // A pull_request run presents a pull_request ref and both exchanges fail;
  // reviewing it in CI would be a run that can never be green.
  it("has no pull_request trigger", () => {
    const triggers = WORKFLOW_CODE.slice(
      WORKFLOW_CODE.indexOf("\non:"),
      WORKFLOW_CODE.indexOf("\nconcurrency:"),
    );
    assert.equal(/pull_request/.test(triggers), false);
  });

  // Step 3's first run comes from its own merge, so the push filter has to
  // match what the step changes; everything after that is dispatched.
  it("triggers on the project, the workflow and workflow_dispatch", () => {
    assert.match(WORKFLOW_CODE, /- "deploy-gcp\/\*\*"/);
    assert.match(WORKFLOW_CODE, /- "\.github\/workflows\/deploy-gcp\.yml"/);
    assert.match(WORKFLOW_CODE, /\n\s+workflow_dispatch:/);
  });

  // §8.1's paths filter is deploy-gcp/ and the workflow only. `utils/accounts.ts`
  // is copied from the AWS workflows and nothing here imports it, so it is not
  // in the filter.
  it("does not trigger on utils/accounts.ts, which this project does not read", () => {
    assert.equal(/utils\/accounts\.ts/.test(WORKFLOW_CODE), false);
  });

  // §8.1's ordering: install before either credential is assumed, and the
  // Pulumi action before them too, because a third-party action must not run
  // while a Google token and an AWS role are both live.
  it("installs npm and Pulumi before any credential", () => {
    const npm = WORKFLOW_CODE.indexOf("run: npm ci");
    const pulumi = WORKFLOW_CODE.indexOf("pulumi/actions@");
    const google = WORKFLOW_CODE.indexOf("google-github-actions/auth@");
    const aws = WORKFLOW_CODE.indexOf("configure-aws-credentials@");
    for (const [name, at] of [
      ["npm ci", npm],
      ["pulumi/actions", pulumi],
      ["google auth", google],
      ["aws credentials", aws],
    ] as const) {
      assert.notEqual(at, -1, `${name} is missing`);
    }
    assert.ok(npm < google, "npm ci runs after the Google credential");
    assert.ok(npm < aws, "npm ci runs after the AWS credential");
    assert.ok(pulumi < google, "the Pulumi action runs after the Google credential");
    assert.ok(pulumi < aws, "the Pulumi action runs after the AWS credential");
  });

  // Both third-party credential-holding actions are pinned by commit SHA.
  it("pins the credential-holding actions by commit SHA", () => {
    assert.match(WORKFLOW_CODE, /pulumi\/actions@[0-9a-f]{40}/);
    assert.match(WORKFLOW_CODE, /google-github-actions\/auth@[0-9a-f]{40}/);
    assert.match(WORKFLOW_CODE, /aws-actions\/configure-aws-credentials@[0-9a-f]{40}/);
  });

  it("passes the matrix's stack to deploy.sh", () => {
    const deploy = step("Deploy");
    assert.match(deploy, /working-directory: deploy-gcp/);
    assert.match(deploy, /GCP_STACK: \$\{\{ matrix\.stack \}\}/);
    assert.match(deploy, /run: \.\/deploy\.sh/);
  });
});

describe("the ingest identities are service accounts and nothing more", () => {
  const DDHQ_CODE = codeOnlyTs(read("deploy-gcp/databricks-ddhq.ts"));

  // Resources live in component files; index.ts wires them through the one
  // provider, so the only `new gcp.*` there is still the provider.
  it("declares only the provider in index.ts", () => {
    const resources = INDEX_CODE.match(/new\s+gcp\s*\.\s*(\w+)/g) ?? [];
    assert.deepEqual(resources, ["new gcp.Provider"]);
  });

  it("exports the provider and the ingest account emails", () => {
    const exports = [...INDEX_CODE.matchAll(/^export const (\w+)/gm)].map((m) => m[1]);
    assert.deepEqual(exports, [
      "provider",
      "databricksDdhqIngestEmail",
      "databricksTechspeedIngestEmail",
    ]);
  });

  it("creates the Drive API enablement and one service account", () => {
    const resources = DDHQ_CODE.match(/new\s+gcp\s*\.\s*[\w.]+/g) ?? [];
    assert.deepEqual(resources, [
      "new gcp.projects.Service",
      "new gcp.serviceaccount.Account",
    ]);
    assert.match(DDHQ_CODE, /service: "drive\.googleapis\.com"/);
    assert.match(DDHQ_CODE, /accountId: DATABRICKS_DDHQ_ACCOUNT_ID/);
    assert.match(DDHQ_CODE, /DATABRICKS_DDHQ_ACCOUNT_ID = "databricks-ddhq-ingest"/);
  });

  // Removing the resource from code must not turn the API off for the rest of
  // the project (§9 step 4: `disableOnDestroy: false`).
  it("never disables the Drive API on destroy", () => {
    assert.match(DDHQ_CODE, /disableOnDestroy: false/);
    assert.match(DDHQ_CODE, /disableDependentServices: false/);
  });

  // The private key would land in state under the shared passphrase; it is
  // minted by hand and goes straight into Databricks.
  it("does not create a key for the account", () => {
    assert.equal(/serviceaccount\s*\.\s*Key\b/.test(DDHQ_CODE), false);
    assert.equal(/serviceaccount\s*\.\s*Key\b/.test(INDEX_CODE), false);
  });

  // Its reach is what is shared with it in Drive. A project or account IAM
  // grant here would widen that to Google Cloud, which it has no use for.
  it("grants the account no IAM role", () => {
    assert.equal(/IAM(Member|Binding|Policy)/.test(DDHQ_CODE), false);
    assert.equal(/roles\//.test(DDHQ_CODE), false);
  });

  it("puts every resource on the stack's provider", () => {
    const declarations = DDHQ_CODE.match(/new\s+gcp\s*\.[\s\S]*?\{ provider[ ,}]/g) ?? [];
    assert.equal(declarations.length, 2, "a resource does not pass { provider }");
  });
});

describe("a resource naming another project is refused", () => {
  // §6.2's third guard, which step 4 adds: the default provider is disabled,
  // but a resource can still pass its own `project:`.
  it("registers a resource transform that checks project against projects.ts", () => {
    const transform = INDEX_CODE.slice(
      INDEX_CODE.indexOf("registerResourceTransform"),
      INDEX_CODE.indexOf("new gcp.Provider"),
    );
    assert.notEqual(INDEX_CODE.indexOf("registerResourceTransform"), -1);
    assert.match(transform, /args\.props\.project/);
    assert.match(transform, /!== PROJECTS\[stack\]/);
    assert.match(transform, /throw new Error\(/);
  });

  // A transform registered after a resource does not see it.
  it("is registered before any resource is declared", () => {
    const transform = INDEX_CODE.indexOf("registerResourceTransform");
    const provider = INDEX_CODE.indexOf("new gcp.Provider");
    const ddhq = INDEX_CODE.indexOf("databricksDdhq({");
    assert.ok(transform < provider, "the transform is registered after the provider");
    assert.ok(transform < ddhq, "the transform is registered after the DDHQ resources");
  });
});

describe("the workflow is reachable from npm test and tsc", () => {
  // Nothing configures a runner for this project, so the only check that it
  // type-checks and behaves is `npm test` plus `tsc --noEmit`. A test file that
  // nothing runs is worse than none, because it reads as coverage.
  it("includes deploy-gcp tests in the root test script", () => {
    const pkg = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
    };
    assert.match(pkg.scripts.test, /'deploy-gcp\/\*\.test\.ts'/);
  });

  it("is in the root tsconfig's include list", () => {
    const tsconfig = JSON.parse(read("tsconfig.json")) as {
      include: string[];
    };
    assert.ok(tsconfig.include.includes("deploy-gcp/**/*.ts"));
  });

  // The root tsconfig above is not the config Pulumi uses. `pulumi up` runs
  // ts-node from `deploy-gcp/` and reads a tsconfig *there*
  // (`@pulumi/pulumi/cmd/run/run.js:240-244`); with none it skips project
  // options and imposes `target: ES2020` with no `lib`, so `lib` falls back to
  // ES2020 and any ES2022 library API stops compiling. That is exactly how
  // `main` broke at run 48108599683: `projects.ts` uses `Object.hasOwn`, the
  // root check passed on its implied ES2022 `lib`, and the apply failed with
  // TS2550 before Pulumi planned anything.
  //
  // So this asserts the outcome rather than the JSON: it compiles the program
  // under Pulumi's fallback with this project's config merged over it, and
  // requires a clean result. Deleting the file, or drifting it off a library
  // that carries ES2022, fails here in the unit suite every PR runs, instead of
  // on `main` after merge.
  it("compiles under Pulumi's loader, not just the root check", () => {
    const configPath = path.join("deploy-gcp", "tsconfig.json");
    assert.ok(
      fs.existsSync(path.join(REPO_ROOT, configPath)),
      "deploy-gcp/tsconfig.json is missing, so Pulumi will not use one",
    );

    const config = ts.readConfigFile(path.join(REPO_ROOT, configPath), ts.sys.readFile);
    assert.equal(
      config.error,
      undefined,
      config.error && ts.flattenDiagnosticMessageText(config.error.messageText, " "),
    );
    const parsed = ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      path.join(REPO_ROOT, "deploy-gcp"),
    );

    // `readConfigFile` above only reports syntax: a well-formed file with a
    // value TypeScript does not recognise parses fine, and the bad value is
    // then *dropped* from `parsed.options` with the problem recorded here.
    // Compiling with the surviving options can therefore be clean while the
    // config is not, which is the silent pass this catches. ts-node treats
    // these as fatal before compiling anything: it filters `config.errors` by
    // `ignoreDiagnostics` (vendored `ts-node@7.0.1`, `index.js:2851`) and
    // throws `TSError` if any survive (`:2881-2882`). Option-parse errors are
    // diagnostic 6046, which is not in its ignore list (`:2822-2827`), so
    // Pulumi would fail the apply rather than quietly compile without the
    // option. Asserted here so that failure lands in the unit suite instead.
    assert.deepEqual(
      parsed.errors.map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      ),
      [],
      "deploy-gcp/tsconfig.json has options ts-node will reject",
    );

    // Pulumi's defaults when a project has no tsconfig of its own, then this
    // project's options over them, which is the order `run.js:353-358` uses.
    const program = ts.createProgram([
      path.join(REPO_ROOT, "deploy-gcp", "index.ts"),
    ], { target: ts.ScriptTarget.ES2020, ...parsed.options });

    const errors = ts
      .getPreEmitDiagnostics(program)
      .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error);
    assert.deepEqual(
      errors.map((diagnostic) =>
        ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
      ),
      [],
      "deploy-gcp does not compile the way Pulumi will load it",
    );
  });

  // §7.3: a devDependency, so `npm ci --omit=dev` in the worker image does not
  // install it. A dependency would add the Google provider to every image.
  it("has @pulumi/gcp as a devDependency, not a dependency", () => {
    const pkg = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    assert.ok(pkg.devDependencies?.["@pulumi/gcp"], "@pulumi/gcp is not a devDependency");
    assert.equal(pkg.dependencies?.["@pulumi/gcp"], undefined);
  });
});

describe("the PR preview workflow covers gcp without widening it", () => {
  const PREVIEW = read(".github/workflows/pulumi-preview.yml");
  const PREVIEW_CODE = codeOnly(PREVIEW);

  /** The matrix builder's `script:` block, dedented, so it can be executed. */
  const matrixScript = (): string => {
    const lines = PREVIEW.split("\n");
    const idLine = lines.findIndex((line) => /^\s+id: matrix\s*$/.test(line));
    assert.notEqual(idLine, -1, "pulumi-preview.yml has no matrix step");
    let scriptLine = idLine;
    while (scriptLine < lines.length && !/^\s+script: \|\s*$/.test(lines[scriptLine])) {
      scriptLine++;
    }
    assert.ok(scriptLine < lines.length, "the matrix step has no script block");
    const indent = lines[scriptLine].match(/^(\s*)/)?.[1].length ?? 0;
    const body: string[] = [];
    for (let i = scriptLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") {
        body.push("");
        continue;
      }
      if ((line.match(/^(\s*)/)?.[1].length ?? 0) <= indent) break;
      body.push(line.slice(indent + 2));
    }
    return body.join("\n");
  };

  /**
   * Run the matrix builder against a changed-file list, the way the workflow's
   * `github-script` step does: `context`, `github` and `core` are the only
   * globals it reads. `github.paginate` returns the files as page items, so no
   * page mechanics are needed for the assertions below.
   */
  const matrixFor = async (
    paths: string[],
  ): Promise<Array<{ project: string; dir: string; build: boolean }>> => {
    let output = "";
    const context = {
      repo: { owner: "thegoodparty", repo: "ops" },
      payload: { pull_request: { number: 1 } },
    };
    const github = {
      paginate: async () => paths.map((filename) => ({ filename })),
      rest: {
        pulls: {
          listFiles: async () => ({}),
          get: async () => ({ data: {} }),
        },
      },
    };
    const core = {
      setOutput: (name: string, value: string) => {
        if (name === "value") output = value;
      },
    };
    const runner = new Function(
      "context",
      "github",
      "core",
      `return (async () => {\n${matrixScript()}\n})();`,
    ) as (
      context: unknown,
      github: unknown,
      core: unknown,
    ) => Promise<void>;
    await runner(context, github, core);
    assert.notEqual(output, "", "the matrix builder set no `value` output");
    return JSON.parse(output) as Array<{ project: string; dir: string; build: boolean }>;
  };

  // `deploy/**` does not match `deploy-gcp/**` (the trailing slash is
  // literal), so the project needs its own path-filter entry.
  it("lists deploy-gcp in the path filter beside deploy/**", () => {
    assert.match(PREVIEW_CODE, /- "deploy-gcp\/\*\*"/);
    assert.match(PREVIEW_CODE, /- "deploy\/\*\*"/);
  });

  // `deploy-gcp/` imports nothing from `utils/` at program time, so
  // `utils/accounts.ts` must not trigger a gcp preview; the rest of `shared`
  // must. This is the reason the matrix builder tests inputs against changed
  // paths rather than only asserting the predicate's text.
  it("emits gcp for deploy-gcp and the shared inputs, not for account ids", async () => {
    const projectsFor = async (paths: string[]) =>
      (await matrixFor(paths)).map((entry) => entry.project);

    assert.deepEqual(await projectsFor(["deploy-gcp/index.ts"]), ["gcp"]);
    assert.ok(
      (await projectsFor(["deploy-gcp/deploy-gcp.test.ts"])).includes("gcp"),
      "a test-only deploy-gcp edit must preview gcp",
    );
    for (const shared of [
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      ".nvmrc",
      ".github/workflows/pulumi-preview.yml",
    ]) {
      const projects = await projectsFor([shared]);
      assert.ok(projects.includes("gcp"), `${shared} must preview gcp`);
    }
    // An account-id edit is the AWS projects' (and azure's) input and not
    // gcp's: a gcp preview for it would be a job whose plan cannot change.
    const accountEdit = await projectsFor(["utils/accounts.ts"]);
    assert.equal(accountEdit.includes("gcp"), false);
    assert.deepEqual(accountEdit.sort(), [
      "azure",
      "infrastructure",
      "ops",
      "org",
      "workbench",
    ]);
    // An unrelated path previews nothing.
    assert.deepEqual(await projectsFor(["README.md"]), []);
    assert.deepEqual(await projectsFor(["utils/foundry-models.ts"]), ["azure"]);
  });

  it("emits the gcp entry with the project's own dir and no build", async () => {
    const entries = (await matrixFor(["deploy-gcp/index.ts"])).filter(
      (entry) => entry.project === "gcp",
    );
    assert.deepEqual(entries, [{ project: "gcp", dir: "deploy-gcp", build: false }]);
  });

  // The preview identity is a second Google credential, separate from the
  // deploy pool, and only the gcp matrix entry mints it.
  it("authenticates to Google Cloud through the preview pool for gcp only", () => {
    const authStart = PREVIEW_CODE.indexOf("name: Authenticate to Google Cloud");
    assert.notEqual(authStart, -1, "no Google auth step in pulumi-preview.yml");
    const next = PREVIEW_CODE.indexOf("\n      - ", authStart + 1);
    const auth = PREVIEW_CODE.slice(authStart, next === -1 ? undefined : next);
    assert.match(auth, /google-github-actions\/auth@[0-9a-f]{40}/);
    assert.match(auth, /if: matrix\.project == 'gcp'/);
    assert.match(
      auth,
      /workload_identity_provider: \$\{\{ vars\.GCP_PREVIEW_WIF_PROVIDER \}\}/,
    );
    assert.match(auth, /service_account: \$\{\{ vars\.GCP_PREVIEW_SA_MAIN \}\}/);
    assert.match(auth, /token_format: access_token/);
    // No custom audience: the preview provider is the default-audience shape,
    // same as the deploy one.
    assert.equal(/^\s+audience:/m.test(auth), false);
  });

  // The env the preview step passes for the gcp entry, verified against
  // deploy-gcp/deploy.sh and deploy-gcp/index.ts. GCP_STACK is required in CI
  // (deploy.sh exits when it is unset); the project id is deliberately not an
  // env input (`deploy.sh` reads it from projects.ts), and PREVIEW is derived
  // from PULUMI_MODE, which the preview step already sets for every project.
  it("passes GCP_STACK to deploy.sh and no duplicate project id", () => {
    const previewStart = PREVIEW_CODE.indexOf("name: Preview");
    assert.notEqual(previewStart, -1);
    const previewBlock = PREVIEW_CODE.slice(previewStart);
    assert.match(previewBlock, /^\s+GCP_STACK: main$/m);
    assert.match(previewBlock, /PULUMI_MODE=preview/);
    // The project id is read from projects.ts by deploy.sh, never passed in
    // the workflow (the same rule deploy-gcp.yml pins).
    assert.equal(/GCP_PROJECT:/.test(PREVIEW_CODE), false);
    assert.equal(/data-engineering-516720/.test(PREVIEW_CODE), false);
    // `PREVIEW` is a shell variable inside deploy.sh, not an env input.
    assert.equal(/^\s+PREVIEW:/m.test(PREVIEW_CODE), false);
  });

  // A pull_request run cannot present the `gcp-deploy` environment subject and
  // must not add a gcloud login: google-github-actions/auth leaves the
  // credentials file in ADC, which is the only Google credential the provider
  // reads.
  it("runs no gcloud login and declares no environment", () => {
    assert.equal(/gcloud\s+auth\s+login/.test(PREVIEW_CODE), false);
    assert.equal(/^\s+environment:/m.test(PREVIEW_CODE), false);
    assert.match(
      PREVIEW_CODE,
      /permissions:\n\s+contents: read\n\s+id-token: write\n\s+pull-requests: write/,
    );
  });
});
