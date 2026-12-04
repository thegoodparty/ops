import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  GCP_DEPLOY_ROLE_NAME,
  githubActionsAzureDeployTrust,
  githubActionsDelegateEvalTrust,
  githubActionsGcpDeploy,
  githubActionsGcpDeployTrust,
  githubActionsInfrastructureDeployTrust,
  githubActionsOrgDeployTrust,
  githubActionsWorkbenchDeployTrust,
} from "./components/ci-roles/policies";

const SUBJECT_KEY = "token.actions.githubusercontent.com:sub";
const WORKFLOW_KEY = "token.actions.githubusercontent.com:job_workflow_ref";
const MAIN_SUBJECT = "repo:thegoodparty/ops:ref:refs/heads/main";
const ENVIRONMENT_SUBJECT = "repo:thegoodparty/ops:environment:gcp-deploy";

const asList = (value: unknown): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value as string];

const actions = () =>
  githubActionsGcpDeploy.Statement.flatMap((s) => asList(s.Action));

const resources = () =>
  githubActionsGcpDeploy.Statement.flatMap((s) => asList(s.Resource));

const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "components/ci-roles.ts"),
  "utf8",
);

/** The block from `start` up to `end`, both literal substrings of the source. */
const block = (start: string, end: string) => {
  const from = SOURCE.indexOf(start);
  assert.notEqual(from, -1, `ci-roles.ts has no ${start}`);
  const to = SOURCE.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `ci-roles.ts has no ${end} after ${start}`);
  return SOURCE.slice(from, to);
};

describe("githubActionsGcpDeployTrust", () => {
  // Step 1 of docs/gcp-pulumi.md: `opsWorkflowTrust` with the environment
  // subject *beside* the ref subject. One statement, so the two are an OR under
  // one StringEquals rather than two grants that can drift apart.
  it("has exactly one statement", () => {
    assert.equal(githubActionsGcpDeployTrust.Statement.length, 1);
  });

  it("trusts both the main ref and the gcp-deploy environment", () => {
    const [statement] = githubActionsGcpDeployTrust.Statement;
    assert.deepEqual(statement.Condition.StringEquals?.[SUBJECT_KEY], [
      MAIN_SUBJECT,
      ENVIRONMENT_SUBJECT,
    ]);
  });

  // Both names are credential values: the workflow file and the environment.
  // Either one changing fails at the assume, with a message that does not
  // obviously point back here.
  it("pins deploy-gcp.yml on main", () => {
    const [statement] = githubActionsGcpDeployTrust.Statement;
    assert.equal(
      statement.Condition.StringEquals?.[WORKFLOW_KEY],
      "thegoodparty/ops/.github/workflows/deploy-gcp.yml@refs/heads/main",
    );
  });

  it("requires the sts audience and no other condition operator", () => {
    const [statement] = githubActionsGcpDeployTrust.Statement;
    assert.deepEqual(Object.keys(statement.Condition), ["StringEquals"]);
    assert.equal(
      statement.Condition.StringEquals?.[
        "token.actions.githubusercontent.com:aud"
      ],
      "sts.amazonaws.com",
    );
    assert.equal(statement.Action, "sts:AssumeRoleWithWebIdentity");
  });

  // The environment subject is not pinned to a ref, so only `gcp-deploy`'s own
  // deployment branch policy keeps another branch out. Assert the shapes that
  // must never appear regardless: no wildcard, no pull-request subject, and
  // nothing outside this repository.
  it("uses no wildcard and no pull_request subject", () => {
    for (const subject of asList(
      githubActionsGcpDeployTrust.Statement[0].Condition.StringEquals?.[
        SUBJECT_KEY
      ],
    )) {
      assert.equal(subject.includes("*"), false, subject);
      assert.equal(subject.endsWith(":pull_request"), false, subject);
      assert.ok(subject.startsWith("repo:thegoodparty/ops:"), subject);
    }
  });
});

describe("the gcp trust does not widen anyone else's", () => {
  // Registering a second environment-subject role is exactly the kind of change
  // that could leak into a role that did not ask for it, so the four that
  // predate the option are pinned to the string form. Named rather than looped,
  // so dropping one is deliberate.
  const unchanged: [string, { Statement: unknown[] }][] = [
    ["org", githubActionsOrgDeployTrust],
    ["workbench", githubActionsWorkbenchDeployTrust],
    ["infrastructure", githubActionsInfrastructureDeployTrust],
    ["delegate eval", githubActionsDelegateEvalTrust],
  ];

  for (const [name, trust] of unchanged) {
    it(`leaves ${name} with only the main ref subject`, () => {
      const [statement] = trust.Statement as {
        Condition: { StringEquals: Record<string, unknown> };
      }[];
      assert.equal(statement.Condition.StringEquals[SUBJECT_KEY], MAIN_SUBJECT);
    });
  }

  it("leaves the azure role's trust byte-identical", () => {
    // Azure and GCP are the two environment-subject roles. A change to the
    // shared helper lands on both, so this pins the one that is already
    // deployed rather than letting a GCP edit move it.
    const [statement] = githubActionsAzureDeployTrust.Statement;
    assert.deepEqual(statement.Condition.StringEquals?.[SUBJECT_KEY], [
      MAIN_SUBJECT,
      "repo:thegoodparty/ops:environment:azure-deploy",
    ]);
  });
});

describe("githubActionsGcpDeploy", () => {
  // The whole policy is `pulumiBackendStatements("gcp")` and nothing else.
  it("is exactly the four Pulumi backend statements", () => {
    assert.deepEqual(
      githubActionsGcpDeploy.Statement.map((s) => s.Sid),
      [
        "PulumiStateBucket",
        "PulumiStateObjects",
        "PulumiStateMeta",
        "PulumiStatePassphrase",
      ],
    );
  });

  // §2.2 of the plan: a new Google Cloud project is a new *stack*, and that is
  // only cheap because the grant is scoped by Pulumi project rather than by
  // stack. A later "tightening" to a single stack name is a plausible-looking
  // change that would silently turn the second stack into an AccessDenied at
  // `pulumi login`, so the wildcard is asserted here.
  it("scopes state objects to the gcp project, and to every stack in it", () => {
    const objects = resources().filter((r) =>
      r.startsWith("arn:aws:s3:::goodparty-iac-state/.pulumi/"),
    );
    assert.deepEqual(objects.sort(), [
      "arn:aws:s3:::goodparty-iac-state/.pulumi/backups/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/history/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/locks/organization/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/meta.yaml",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/gcp/*",
    ]);
    for (const object of objects) {
      if (object.endsWith("/meta.yaml")) continue;
      assert.ok(
        object.endsWith("/gcp/*"),
        `${object} must cover every stack, not one`,
      );
    }
  });

  it("names no other project's state paths", () => {
    for (const project of ["ops", "org", "workbench", "infrastructure", "azure"]) {
      assert.equal(
        resources().some((r) => r.includes(`/${project}/*`)),
        false,
        `${project} state paths are not part of this role`,
      );
    }
  });

  it("grants nothing beyond the Pulumi backend", () => {
    const allowed =
      /^(s3:(ListBucket|GetBucketLocation|GetObject|PutObject|DeleteObject)$|ssm:GetParameter$)/;
    for (const s of githubActionsGcpDeploy.Statement) {
      assert.equal(s.Effect, "Allow");
      for (const action of asList(s.Action)) {
        assert.match(action, allowed, `${action} is outside the role's scope`);
      }
    }
    // No second AWS account to reach, so no assume.
    assert.equal(actions().includes("sts:AssumeRole"), false);
  });

  it("names only this bucket, the passphrase parameter and nothing else", () => {
    assert.deepEqual(resources().sort(), [
      "arn:aws:s3:::goodparty-iac-state",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/backups/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/history/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/locks/organization/gcp/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/meta.yaml",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/gcp/*",
      "arn:aws:ssm:us-west-2:333022194791:parameter/pulumi-state-config-passphrase",
    ]);
  });
});

describe("the gcp role is registered in ci-roles.ts", () => {
  // Step 1's acceptance is `aws iam get-role --role-name <the new role>` after
  // `deploy.yml` applies it, so the role has to be in the component at all.
  it("creates the role under the name step 3's workflow will assume", () => {
    assert.equal(GCP_DEPLOY_ROLE_NAME, "github-actions-gcp-deploy");
    const role = block(
      'new aws.iam.Role("githubActionsGcpDeploy"',
      'new aws.iam.RolePolicy("githubActionsGcpDeployPolicy"',
    );
    assert.match(role, /name: GCP_DEPLOY_ROLE_NAME/);
    assert.match(
      role,
      /assumeRolePolicy: JSON\.stringify\(githubActionsGcpDeployTrust\)/,
    );
    // Nothing can assume it until the workflow lands, so it stays easy to
    // correct, like the other scoped roles while their steps are in flight.
    assert.equal(/\bprotect\b/.test(role), false);
  });

  it("attaches the gcp backend policy to it, inline", () => {
    const policy = block(
      'new aws.iam.RolePolicy("githubActionsGcpDeployPolicy"',
      "// The PR preview role.",
    );
    assert.match(policy, /role: gcpDeployRole\.id/);
    assert.match(policy, /policy: JSON\.stringify\(githubActionsGcpDeploy\)/);
    assert.equal(policy.includes("RolePolicyAttachment"), false);
  });

  it("returns the role, so `deploy.yml` applies it", () => {
    // `createCiRoles()` is called unconditionally from deploy/index.ts, which is
    // the only wiring there is, so a returned role is an applied role.
    assert.match(SOURCE, /\n\s+gcpDeployRole,/);
    // And nothing has put the role behind a condition in the component.
    assert.equal(/if \(.*\) \{\s*const gcpDeployRole/.test(SOURCE), false);
  });
});
