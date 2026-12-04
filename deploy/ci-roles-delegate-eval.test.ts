import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DELEGATE_EVAL_SESSION_SECONDS,
  githubActionsDelegateEvalTrust,
  githubActionsDelegateEval,
  githubActionsDelegateEvalCachePushTrust,
  githubActionsDelegateEvalCachePush,
} from "./components/ci-roles/policies";

const SUBJECT_KEY = "token.actions.githubusercontent.com:sub";
const WORKFLOW_KEY = "token.actions.githubusercontent.com:job_workflow_ref";

describe("githubActionsDelegateEvalTrust", () => {
  it("has exactly one statement", () => {
    assert.equal(githubActionsDelegateEvalTrust.Statement.length, 1);
  });

  it("is pinned to ops main", () => {
    const [statement] = githubActionsDelegateEvalTrust.Statement;
    assert.equal(
      statement.Condition.StringEquals?.[SUBJECT_KEY],
      "repo:thegoodparty/ops:ref:refs/heads/main",
    );
  });

  it("is pinned to the PR eval workflow file on main, and no others", () => {
    const [statement] = githubActionsDelegateEvalTrust.Statement;
    assert.equal(
      statement.Condition.StringEquals?.[WORKFLOW_KEY],
      "thegoodparty/ops/.github/workflows/delegate-eval.yml@refs/heads/main",
    );
  });

  it("requires the sts audience", () => {
    const [statement] = githubActionsDelegateEvalTrust.Statement;
    assert.equal(
      statement.Condition.StringEquals?.["token.actions.githubusercontent.com:aud"],
      "sts.amazonaws.com",
    );
  });

  it("uses no wildcard subject", () => {
    const [statement] = githubActionsDelegateEvalTrust.Statement;
    const sub = statement.Condition.StringEquals?.[SUBJECT_KEY];
    assert.equal(typeof sub === "string" && sub.includes("*"), false);
  });
});

describe("DELEGATE_EVAL_SESSION_SECONDS", () => {
  // Every replay mints a Bedrock token from this session, so it has to outlive
  // the 90-minute replay jobs; IAM caps a role's session at 12 hours.
  it("outlives a 90-minute replay job and stays within IAM's cap", () => {
    assert.ok(DELEGATE_EVAL_SESSION_SECONDS > 90 * 60);
    assert.ok(DELEGATE_EVAL_SESSION_SECONDS <= 12 * 3600);
  });
});

describe("githubActionsDelegateEval", () => {
  const actions = () =>
    githubActionsDelegateEval.Statement.flatMap((s) =>
      Array.isArray(s.Action) ? s.Action : [s.Action],
    ).filter((a): a is string => typeof a === "string");

  const s3Statements = () =>
    githubActionsDelegateEval.Statement.filter((s) => s.Sid !== "AssumeDelegateBedrockEval");
  const s3Actions = () =>
    s3Statements()
      .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]))
      .filter((a): a is string => typeof a === "string");

  it("gains exactly one sts:AssumeRole, on the delegate-bedrock-eval role", () => {
    const extra = githubActionsDelegateEval.Statement.filter(
      (s) => s.Sid === "AssumeDelegateBedrockEval",
    );
    assert.deepEqual(extra, [
      {
        Sid: "AssumeDelegateBedrockEval",
        Effect: "Allow",
        Action: "sts:AssumeRole",
        Resource: "arn:aws:iam::394495727159:role/delegate-bedrock-eval",
      },
    ]);
    assert.equal(githubActionsDelegateEval.Statement.length, 3);
    assert.equal(actions().some((a) => a.startsWith("bedrock:")), false);
  });

  it("allows only S3 read and list actions, besides the assume", () => {
    const allowed = new Set(["s3:GetObject", "s3:GetObjectVersion", "s3:ListBucket"]);
    for (const action of s3Actions()) {
      assert.ok(allowed.has(action), `unexpected action: ${action}`);
    }
  });

  it("scopes object reads to the delegate-reviews bucket objects", () => {
    const objectStatement = githubActionsDelegateEval.Statement.find(
      (s) =>
        (Array.isArray(s.Action) ? s.Action : [s.Action]).includes("s3:GetObject") &&
        s.Effect === "Allow",
    );
    assert.ok(objectStatement, "missing GetObject statement");
    const resource = objectStatement.Resource;
    assert.equal(resource, "arn:aws:s3:::delegate-reviews/*");
  });

  it("grants no write action, so every job that can assume it is read-only", () => {
    assert.deepEqual(
      s3Actions().filter((a) => /Put|Delete|Replicate|Restore|Abort/.test(a)),
      [],
    );
  });

  it("scopes list to the delegate-reviews bucket itself", () => {
    const listStatement = githubActionsDelegateEval.Statement.find(
      (s) =>
        (Array.isArray(s.Action) ? s.Action : [s.Action]).includes("s3:ListBucket") &&
        s.Effect === "Allow",
    );
    assert.ok(listStatement, "missing ListBucket statement");
    const resource = listStatement.Resource;
    assert.equal(resource, "arn:aws:s3:::delegate-reviews");
  });

  it("grants no IAM, no EC2, no Secrets, and no other AWS service", () => {
    for (const action of s3Actions()) {
      assert.match(action, /^s3:/, `unexpected service in action: ${action}`);
    }
  });

  it("touches no resources outside the delegate-reviews bucket, besides the assume", () => {
    for (const resource of s3Statements().flatMap((s) =>
      Array.isArray(s.Resource) ? s.Resource : [s.Resource as string],
    )) {
      assert.ok(
        resource.includes("delegate-reviews"),
        `resource outside delegate-reviews: ${resource}`,
      );
    }
  });
});

describe("githubActionsDelegateEvalCachePushTrust", () => {
  const [statement] = githubActionsDelegateEvalCachePushTrust.Statement;

  it("has exactly one statement", () => {
    assert.equal(githubActionsDelegateEvalCachePushTrust.Statement.length, 1);
  });

  it("is pinned to the push workflow on ops main, not to delegate-eval.yml", () => {
    assert.equal(
      statement.Condition.StringEquals?.[WORKFLOW_KEY],
      "thegoodparty/ops/.github/workflows/delegate-eval-cache-push.yml@refs/heads/main",
    );
    assert.equal(
      statement.Condition.StringEquals?.[SUBJECT_KEY],
      "repo:thegoodparty/ops:ref:refs/heads/main",
    );
    assert.notEqual(
      statement.Condition.StringEquals?.[WORKFLOW_KEY],
      githubActionsDelegateEvalTrust.Statement[0].Condition.StringEquals?.[WORKFLOW_KEY],
    );
  });
});

describe("githubActionsDelegateEvalCachePush", () => {
  it("is exactly a conditional PutObject on eval-cache/*", () => {
    assert.deepEqual(githubActionsDelegateEvalCachePush.Statement, [
      {
        Sid: "DelegateEvalCacheWrite",
        Effect: "Allow",
        Action: "s3:PutObject",
        Resource: "arn:aws:s3:::delegate-reviews/eval-cache/*",
        Condition: { Null: { "s3:if-none-match": "false" } },
      },
    ]);
  });
});

describe("the read-only eval role cannot carry a write", () => {
  it("its trust excludes the cache writer", () => {
    const [statement] = githubActionsDelegateEvalTrust.Statement;
    const pinned = JSON.stringify(statement.Condition.StringEquals?.[WORKFLOW_KEY]);
    assert.doesNotMatch(pinned, /cache-push/);
  });
});
