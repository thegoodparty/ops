import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  AZURE_DEPLOY_ROLE_NAME,
  githubActionsAzureDeploy,
  githubActionsAzureDeployTrust,
  githubActionsDelegateEvalTrust,
  githubActionsInfrastructureDeployTrust,
  githubActionsOrgDeployTrust,
  githubActionsWorkbenchDeployTrust,
} from "./components/ci-roles/policies";

const SUBJECT_KEY = "token.actions.githubusercontent.com:sub";
const WORKFLOW_KEY = "token.actions.githubusercontent.com:job_workflow_ref";
const MAIN_SUBJECT = "repo:thegoodparty/ops:ref:refs/heads/main";
const ENVIRONMENT_SUBJECT = "repo:thegoodparty/ops:environment:azure-deploy";

const asList = (value: unknown): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value as string];

const actions = () =>
  githubActionsAzureDeploy.Statement.flatMap((s) => asList(s.Action));

const resources = () =>
  githubActionsAzureDeploy.Statement.flatMap((s) => asList(s.Resource));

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

describe("githubActionsAzureDeployTrust", () => {
  // Step 2 of docs/foundry-backup-provider.md: `opsWorkflowTrust` extended to
  // admit the environment subject *beside* the ref subject. One statement, so
  // the two subjects are an OR under one StringEquals rather than two grants
  // that can drift apart.
  it("has exactly one statement", () => {
    assert.equal(githubActionsAzureDeployTrust.Statement.length, 1);
  });

  it("trusts both the main ref and the azure-deploy environment", () => {
    const [statement] = githubActionsAzureDeployTrust.Statement;
    assert.deepEqual(statement.Condition.StringEquals?.[SUBJECT_KEY], [
      MAIN_SUBJECT,
      ENVIRONMENT_SUBJECT,
    ]);
  });

  // A job in a called reusable workflow presents the called file, so the pin
  // has to be compared against the job's own file. Step 3 must create the
  // workflow under exactly this name and this environment: both are credential
  // values, and either one changing fails at the assume.
  it("pins deploy-azure.yml on main", () => {
    const [statement] = githubActionsAzureDeployTrust.Statement;
    assert.equal(
      statement.Condition.StringEquals?.[WORKFLOW_KEY],
      "thegoodparty/ops/.github/workflows/deploy-azure.yml@refs/heads/main",
    );
  });

  it("requires the sts audience and no other condition operator", () => {
    const [statement] = githubActionsAzureDeployTrust.Statement;
    assert.deepEqual(Object.keys(statement.Condition), ["StringEquals"]);
    assert.equal(
      statement.Condition.StringEquals?.[
        "token.actions.githubusercontent.com:aud"
      ],
      "sts.amazonaws.com",
    );
    assert.equal(statement.Action, "sts:AssumeRoleWithWebIdentity");
  });

  // The environment subject is the one weakness in this trust: it is not
  // pinned to a ref, so only `azure-deploy`'s own deployment branch policy
  // (main only, step 3 of the plan) keeps another branch out. Assert the
  // shapes that must never appear here regardless.
  it("uses no wildcard and no pull_request subject", () => {
    for (const subject of asList(
      githubActionsAzureDeployTrust.Statement[0].Condition.StringEquals?.[
        SUBJECT_KEY
      ],
    )) {
      assert.equal(subject.includes("*"), false, subject);
      assert.equal(subject.endsWith(":pull_request"), false, subject);
      assert.ok(subject.startsWith("repo:thegoodparty/ops:"), subject);
    }
  });
});

describe("the environment subject is opt-in", () => {
  // Every role that predates this change renders one `sub` as a string, so
  // the widening is visible in the diff and cannot leak into a role that did
  // not ask for it. Named individually rather than looped, so dropping one
  // from this list is a deliberate act.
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
});

describe("githubActionsAzureDeploy", () => {
  // Read-write on the `azure` project, read-only on `workbench`. Four write
  // statements: bucket, objects, meta.yaml and the passphrase. The single
  // read-only statement after them is the `StackReference` this workflow makes
  // to `organization/workbench/main` for the NAT egress address, and it must
  // never carry a write action - a `StackReference` only reads.
  //
  // No `sts:AssumeRole` - unlike workbench and infrastructure, this workflow
  // reaches no second account - and no managed policy alongside.
  it("is the four write statements, the workbench read, and the Azure role grant", () => {
    assert.deepEqual(
      githubActionsAzureDeploy.Statement.map((s) => s.Sid),
      [
        "PulumiStateBucket",
        "PulumiStateObjects",
        "PulumiStateMeta",
        "PulumiStatePassphrase",
        "PulumiWorkbenchStateRead",
        "FoundryIdentityRoleAssignments",
      ],
    );
  });

  // The extra statement is the read a `StackReference` makes, scoped to the
  // workbench stack file alone. Anything wider would reach state this workflow
  // has no business reading.
  it("reads the workbench stack file and nothing more of it", () => {
    const read = githubActionsAzureDeploy.Statement.find(
      (s) => s.Sid === "PulumiWorkbenchStateRead",
    );
    assert.ok(read, "the workbench read is gone");
    assert.deepEqual(read!.Action, ["s3:GetObject"]);
    assert.equal(read!.Resource, "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/workbench/*");
  });

  // §12.4, settled 2026-12-04. Two actions on one resource group: a
  // `roleAssignment` writes one assignment and deletes it on replacement. Not
  // `Microsoft.Authorization/*`, which would carry policy assignments - those
  // stay deferred and human (§7.1 item 4) - and not the role by name.
  it("grants role-assignment write on rg-foundry, and nothing wider", () => {
    const grant = githubActionsAzureDeploy.Statement.find(
      (s) => s.Sid === "FoundryIdentityRoleAssignments",
    );
    assert.ok(grant, "the Foundry role grant is gone");
    assert.deepEqual(asList(grant!.Action).sort(), [
      "Microsoft.Authorization/roleAssignments/delete",
      "Microsoft.Authorization/roleAssignments/write",
    ]);
    // Resource group, never the subscription: `WorkBench` is shared (§3.2a), so
    // a subscription-scope grant would reach other people's resources.
    assert.equal(
      grant!.Resource,
      "/subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/resourceGroups/rg-foundry",
    );
    for (const action of asList(grant!.Action)) {
      assert.equal(
        /policyAssignments|\*/.test(action),
        false,
        `${action} reaches beyond role assignments`,
      );
    }
  });

  // The write statements stay scoped to `azure`. `workbench` paths would
  // collide on the stack lock and every other project's paths would be a
  // widening the plan did not ask for.
  it("writes only to the azure project, not the bucket", () => {
    const written = githubActionsAzureDeploy.Statement.filter((s) =>
      asList(s.Action).some((a) => /PutObject|DeleteObject/.test(a)),
    ).flatMap((s) => asList(s.Resource));
    assert.deepEqual(written.sort(), [
      "arn:aws:s3:::goodparty-iac-state/.pulumi/backups/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/history/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/locks/organization/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/azure/*",
    ]);
  });

  it("writes to no other project's state paths", () => {
    for (const project of ["ops", "org", "workbench", "infrastructure"]) {
      const writable = githubActionsAzureDeploy.Statement.filter((s) =>
        asList(s.Action).some((a) => /PutObject|DeleteObject/.test(a)),
      ).flatMap((s) => asList(s.Resource));
      assert.equal(
        writable.some((r) => r.includes(`${project}/`)),
        false,
        `${project} state paths are writable by this role`,
      );
    }
  });

  it("grants nothing beyond the Pulumi backend and the one Azure grant", () => {
    const allowed =
      /^(s3:(ListBucket|GetBucketLocation|GetObject|PutObject|DeleteObject)$|ssm:GetParameter$|Microsoft\.Authorization\/roleAssignments\/(write|delete)$)/;
    for (const s of githubActionsAzureDeploy.Statement) {
      assert.equal(s.Effect, "Allow");
      for (const action of asList(s.Action)) {
        assert.match(action, allowed, `${action} is outside the role's scope`);
      }
    }
    assert.equal(actions().includes("sts:AssumeRole"), false);
  });

  it("names only this bucket, the passphrase, the workbench stack it reads, and rg-foundry", () => {
    assert.deepEqual(resources().sort(), [
      "/subscriptions/5a6b3a19-c607-4789-86ea-3c07d751956d/resourceGroups/rg-foundry",
      "arn:aws:s3:::goodparty-iac-state",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/backups/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/history/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/locks/organization/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/meta.yaml",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/azure/*",
      "arn:aws:s3:::goodparty-iac-state/.pulumi/stacks/workbench/*",
      "arn:aws:ssm:us-west-2:333022194791:parameter/pulumi-state-config-passphrase",
    ]);
  });
});

describe("the azure role is registered in ci-roles.ts", () => {
  // Step 2's acceptance is `aws iam get-role --role-name <the new role>` after
  // `deploy.yml` applies it, so the role has to be in the component at all.
  it("creates the role under the name step 3's workflow will assume", () => {
    assert.equal(AZURE_DEPLOY_ROLE_NAME, "github-actions-azure-deploy");
    const role = block(
      'new aws.iam.Role("githubActionsAzureDeploy"',
      "new aws.iam.RolePolicy(\"githubActionsAzureDeployPolicy\"",
    );
    assert.match(role, /name: AZURE_DEPLOY_ROLE_NAME/);
    assert.match(role, /assumeRolePolicy: JSON\.stringify\(githubActionsAzureDeployTrust\)/);
    // Nothing can assume it until step 3, so it stays easy to correct, like
    // the other scoped roles while their steps are in flight.
    assert.equal(/\bprotect\b/.test(role), false);
  });

  it("attaches the azure backend policy to it, inline", () => {
    const policy = block(
      'new aws.iam.RolePolicy("githubActionsAzureDeployPolicy"',
      "// The PR preview role.",
    );
    assert.match(policy, /role: azureDeployRole\.id/);
    assert.match(policy, /policy: JSON\.stringify\(githubActionsAzureDeploy\)/);
    assert.equal(policy.includes("RolePolicyAttachment"), false);
  });

  it("returns the role, so `deploy.yml` applies it", () => {
    // `createCiRoles()` is called unconditionally from deploy/index.ts, which
    // is the only wiring there is, so a returned role is an applied role.
    assert.match(SOURCE, /\n\s+azureDeployRole,/);
    // And nothing has put the role behind a condition in the component.
    assert.equal(/if \(.*\) \{\s*const azureDeployRole/.test(SOURCE), false);
  });
});
