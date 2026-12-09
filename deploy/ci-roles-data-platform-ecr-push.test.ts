import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DATA_PLATFORM_ECR_PUSH_ROLE_NAME,
  DATA_PLATFORM_ECR_REPOSITORY_ARN,
  githubActionsDataPlatformEcrPush,
  githubActionsDataPlatformEcrPushTrust,
} from "./components/ci-roles/policies";

const SUBJECT_KEY = "token.actions.githubusercontent.com:sub";
const WORKFLOW_KEY = "token.actions.githubusercontent.com:job_workflow_ref";
const AUDIENCE_KEY = "token.actions.githubusercontent.com:aud";

const asList = (value: unknown): string[] =>
  Array.isArray(value) ? value : [value as string];

describe("githubActionsDataPlatformEcrPushTrust", () => {
  it("trusts exactly gp-data-platform's main ref and container workflow", () => {
    assert.equal(githubActionsDataPlatformEcrPushTrust.Statement.length, 1);
    const [statement] = githubActionsDataPlatformEcrPushTrust.Statement;
    assert.equal(statement.Action, "sts:AssumeRoleWithWebIdentity");
    const equals = statement.Condition.StringEquals;
    assert.equal(equals?.[SUBJECT_KEY], "repo:thegoodparty/gp-data-platform:ref:refs/heads/main");
    assert.equal(
      equals?.[WORKFLOW_KEY],
      "thegoodparty/gp-data-platform/.github/workflows/vpc-jobs-container.yml@refs/heads/main",
    );
    assert.equal(equals?.[AUDIENCE_KEY], "sts.amazonaws.com");
  });

  // A wildcard, or StringLike, would admit pull_request refs and every other
  // workflow in the repository.
  it("uses no wildcard subject and no StringLike", () => {
    for (const s of githubActionsDataPlatformEcrPushTrust.Statement) {
      assert.equal(s.Condition.StringLike, undefined);
      for (const value of Object.values(s.Condition)) {
        for (const key of [SUBJECT_KEY, WORKFLOW_KEY]) {
          const v = value[key];
          if (v === undefined) continue;
          for (const one of asList(v)) assert.equal(one.includes("*"), false, `wildcard: ${one}`);
        }
      }
    }
  });
});

describe("githubActionsDataPlatformEcrPush", () => {
  it("is named for what it does", () => {
    assert.equal(DATA_PLATFORM_ECR_PUSH_ROLE_NAME, "github-actions-data-platform-ecr-push");
  });

  it("grants push on the one repository and nothing else", () => {
    for (const s of githubActionsDataPlatformEcrPush.Statement) {
      assert.equal(s.Effect, "Allow");
      const actions = asList(s.Action);
      if (actions.length === 1 && actions[0] === "ecr:GetAuthorizationToken") {
        // Account-level by AWS design; it authorizes nothing on its own.
        assert.deepEqual(asList(s.Resource), ["*"]);
        continue;
      }
      assert.deepEqual(asList(s.Resource), [DATA_PLATFORM_ECR_REPOSITORY_ARN]);
    }
    assert.equal(
      DATA_PLATFORM_ECR_REPOSITORY_ARN,
      "arn:aws:ecr:us-west-2:333022194791:repository/data-platform-jobs",
    );
  });

  it("can push an image", () => {
    const actions = githubActionsDataPlatformEcrPush.Statement.flatMap((s) => asList(s.Action));
    for (const needed of [
      "ecr:GetAuthorizationToken",
      "ecr:BatchCheckLayerAvailability",
      "ecr:InitiateLayerUpload",
      "ecr:UploadLayerPart",
      "ecr:CompleteLayerUpload",
      "ecr:PutImage",
    ]) {
      assert.ok(actions.includes(needed), `missing ${needed}`);
    }
  });

  it("does not allow deleting images or repositories, or wildcard actions", () => {
    const actions = githubActionsDataPlatformEcrPush.Statement.flatMap((s) => asList(s.Action));
    for (const a of actions) {
      assert.equal(a.includes("*"), false, a);
      assert.equal(/Delete|SetRepositoryPolicy|PutLifecyclePolicy|PutImageTagMutability/.test(a), false, a);
    }
  });
});
