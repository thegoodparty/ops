import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DELEGATE_BEDROCK_PROD_PROFILES,
  DELEGATE_BEDROCK_REVIEWER_ROLE_ARN,
  delegateBedrockEnvironment,
  DELEGATE_BEDROCK_REPOS,
  workerTaskRolePolicy,
} from "./components/worker";

const asList = (v: unknown) => (Array.isArray(v) ? v : [v]) as string[];

describe("worker task role policy", () => {
  const actions = workerTaskRolePolicy.Statement.flatMap((s) => asList(s.Action));

  it("has no bedrock action", () => {
    assert.deepEqual(actions.filter((a) => a.startsWith("bedrock:")), []);
  });

  it("gains exactly one sts:AssumeRole, on the reviewer role", () => {
    const assumes = workerTaskRolePolicy.Statement.filter((s) =>
      asList(s.Action).some((a) => a.startsWith("sts:")),
    );
    assert.deepEqual(assumes, [
      {
        Sid: "AssumeDelegateBedrockReviewer",
        Effect: "Allow",
        Action: "sts:AssumeRole",
        Resource: "arn:aws:iam::394495727159:role/delegate-bedrock-reviewer",
      },
    ]);
  });

  it("keeps the earlier statements as they were", () => {
    assert.equal(workerTaskRolePolicy.Statement.length, 4);
    assert.deepEqual(
      actions.filter((a) => !a.startsWith("sts:")).sort(),
      [
        "s3:DeleteObject",
        "s3:GetObject",
        "s3:GetObjectVersion",
        "s3:ListBucket",
        "s3:PutObject",
        "ssmmessages:CreateControlChannel",
        "ssmmessages:CreateDataChannel",
        "ssmmessages:OpenControlChannel",
        "ssmmessages:OpenDataChannel",
      ],
    );
  });
});

describe("delegateBedrockEnvironment", () => {
  const profiles = {
    "claude-opus-5-5":
      "arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/abc",
    "claude-sonnet-5-5":
      "arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/def",
  };

  it("sets every entry, plain, when profiles are known", () => {
    assert.deepEqual(delegateBedrockEnvironment(profiles, "thegoodparty/ops"), [
      { name: "DELEGATE_BEDROCK_ROLE_ARN", value: DELEGATE_BEDROCK_REVIEWER_ROLE_ARN },
      { name: "DELEGATE_BEDROCK_PROFILES", value: JSON.stringify(profiles) },
      { name: "DELEGATE_BEDROCK_REPOS", value: "thegoodparty/ops" },
    ]);
  });

  it("routes only ops to Bedrock in prod", () => {
    assert.equal(DELEGATE_BEDROCK_REPOS, "thegoodparty/ops");
  });

  it("sets neither until the profile ARNs are filled in", () => {
    assert.deepEqual(delegateBedrockEnvironment({}), []);
  });

  it("holds exactly the two prod keys", () => {
    assert.deepEqual(Object.keys(DELEGATE_BEDROCK_PROD_PROFILES).sort(), ["claude-opus-5-5", "claude-sonnet-5-5"]);
    for (const arn of Object.values(DELEGATE_BEDROCK_PROD_PROFILES)) {
      assert.match(arn, /^arn:aws:bedrock:us-west-2:394495727159:application-inference-profile\/.+/);
    }
  });
});
