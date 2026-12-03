import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  BEDROCK_INVOKE_ACTIONS,
  DELEGATE_MODEL_NAMES,
  EVAL_CI_ROLE_ARN,
  EVAL_ROLE_NAME,
  REVIEWER_ROLE_NAME,
  WORKER_TASK_ROLE_ARN,
  delegateBedrockPolicy,
  evalRoleTrust,
  foundationModelArn,
  profileDescription,
  profileName,
  reviewerRoleTrust,
  systemProfileArn,
} from "./delegate-bedrock";
import {
  DELEGATE_BEDROCK_REVIEWER_ROLE_ARN,
  DELEGATE_BEDROCK_REVIEWER_ROLE_NAME,
} from "../deploy/components/worker";
import {
  DELEGATE_BEDROCK_EVAL_ROLE_ARN,
  DELEGATE_BEDROCK_EVAL_ROLE_NAME,
} from "../deploy/components/ci-roles/policies";

const ACCOUNT = "394495727159";
const profileArn = (env: string, model: string) =>
  `arn:aws:bedrock:us-west-2:${ACCOUNT}:application-inference-profile/${env}-${model}-id`;
const arnsFor = (env: string) =>
  Object.fromEntries(
    DELEGATE_MODEL_NAMES.map((m) => [m, profileArn(env, m)]),
  ) as Record<(typeof DELEGATE_MODEL_NAMES)[number], string>;

const asList = (v: string | string[]) => (Array.isArray(v) ? v : [v]);

describe("delegate bedrock role trust", () => {
  it("reviewer trusts exactly the worker task role", () => {
    assert.deepEqual(reviewerRoleTrust.Statement, [
      {
        Effect: "Allow",
        Principal: { AWS: "arn:aws:iam::333022194791:role/delegate-task-role" },
        Action: "sts:AssumeRole",
      },
    ]);
  });

  it("eval trusts exactly github-actions-delegate-eval", () => {
    assert.deepEqual(evalRoleTrust.Statement, [
      {
        Effect: "Allow",
        Principal: {
          AWS: "arn:aws:iam::333022194791:role/github-actions-delegate-eval",
        },
        Action: "sts:AssumeRole",
      },
    ]);
  });

  it("names one principal each, with no wildcard", () => {
    for (const trust of [reviewerRoleTrust, evalRoleTrust]) {
      assert.equal(trust.Statement.length, 1);
      assert.equal(typeof trust.Statement[0].Principal.AWS, "string");
      assert.equal(JSON.stringify(trust).includes("*"), false);
      assert.equal(JSON.stringify(trust).includes(":root"), false);
    }
  });

  // The ARNs are spelled in three places: here, the worker's task role (a real
  // role name in worker.ts) and the eval CI role (ci-roles.ts).
  it("names the roles that exist in the management account", () => {
    const worker = fs.readFileSync(
      path.resolve(__dirname, "../deploy/components/worker.ts"),
      "utf8",
    );
    assert.ok(worker.includes('name: "delegate-task-role"'));
    assert.equal(
      WORKER_TASK_ROLE_ARN,
      "arn:aws:iam::333022194791:role/delegate-task-role",
    );
    const ciRoles = fs.readFileSync(
      path.resolve(__dirname, "../deploy/components/ci-roles.ts"),
      "utf8",
    );
    assert.ok(ciRoles.includes('name: "github-actions-delegate-eval",'));
    assert.equal(
      EVAL_CI_ROLE_ARN,
      "arn:aws:iam::333022194791:role/github-actions-delegate-eval",
    );
  });
});

describe("delegate bedrock policy", () => {
  for (const env of ["prod", "eval"]) {
    describe(`${env} role`, () => {
      const policy = delegateBedrockPolicy(arnsFor(env));
      const invoke = policy.Statement.find((s) => s.Sid === "InvokeOwnProfiles");
      const behind = policy.Statement.find(
        (s) => s.Sid === "InvokeBehindOwnProfiles",
      );
      assert.ok(invoke);
      assert.ok(behind);

      it("has exactly two invoke statements and the bearer-token statement", () => {
        assert.equal(policy.Statement.length, 3);
        assert.ok(policy.Statement.every((s) => s.Effect === "Allow"));
      });

      it("allows exactly InvokeModel and InvokeModelWithResponseStream", () => {
        for (const statement of [invoke, behind]) {
          assert.deepEqual(asList(statement.Action).sort(), [
            "bedrock:InvokeModel",
            "bedrock:InvokeModelWithResponseStream",
          ]);
        }
        assert.deepEqual(BEDROCK_INVOKE_ACTIONS.sort(), asList(invoke.Action).sort());
      });

      it("allows CallWithBearerToken on * and nothing else on *", () => {
        const bearer = policy.Statement.find((s) => s.Sid === "CallWithBearerToken");
        assert.deepEqual(bearer, {
          Sid: "CallWithBearerToken",
          Effect: "Allow",
          Action: "bedrock:CallWithBearerToken",
          Resource: "*",
        });
        assert.equal(asList(invoke.Resource).includes("*"), false);
        assert.equal(asList(behind.Resource).includes("*"), false);
      });

      it("statement A covers only the role's own application profiles, unconditionally", () => {
        assert.deepEqual(
          asList(invoke.Resource),
          DELEGATE_MODEL_NAMES.map((m) => profileArn(env, m)),
        );
        assert.equal("Condition" in invoke, false);
      });

      it("statement B covers the system profiles and models only under this role's profiles", () => {
        assert.deepEqual(asList(behind.Resource), [
          ...DELEGATE_MODEL_NAMES.map(systemProfileArn),
          ...DELEGATE_MODEL_NAMES.map(foundationModelArn),
        ]);
        assert.deepEqual(behind.Condition, {
          StringEquals: {
            "bedrock:InferenceProfileArn": DELEGATE_MODEL_NAMES.map((m) =>
              profileArn(env, m),
            ),
          },
        });
      });

      it("never lets the shared system profiles or models be invoked unconditionally", () => {
        const unconditional = policy.Statement.filter(
          (s) => !("Condition" in s) && asList(s.Action).some((a) => a.startsWith("bedrock:Invoke")),
        ).flatMap((s) => asList(s.Resource));
        for (const arn of unconditional) {
          assert.match(arn, /:application-inference-profile\//);
        }
      });

      it("names no other environment's profile and no workbench account", () => {
        const other = env === "prod" ? "eval" : "prod";
        const text = JSON.stringify(policy);
        assert.equal(text.includes(`${other}-`), false);
        assert.equal(text.includes("024901689212"), false);
      });

      it("has no bedrock wildcard action and no other service", () => {
        for (const s of policy.Statement) {
          for (const action of asList(s.Action)) {
            assert.match(action, /^bedrock:(InvokeModel|InvokeModelWithResponseStream|CallWithBearerToken)$/);
          }
        }
      });
    });
  }

  it("pins the system profiles and models to the 5.5 global profiles", () => {
    assert.deepEqual(DELEGATE_MODEL_NAMES, ["claude-opus-5-5", "claude-sonnet-5-5"]);
    assert.equal(
      systemProfileArn("claude-opus-5-5"),
      `arn:aws:bedrock:us-west-2:${ACCOUNT}:inference-profile/global.anthropic.claude-opus-5-5`,
    );
    assert.equal(
      foundationModelArn("claude-sonnet-5-5"),
      "arn:aws:bedrock:*::foundation-model/anthropic.claude-sonnet-5-5",
    );
  });

  it("names the four profiles", () => {
    assert.deepEqual(
      (["prod", "eval"] as const).flatMap((env) =>
        DELEGATE_MODEL_NAMES.map((m) => profileName(env, m)),
      ),
      [
        "delegate-prod-opus",
        "delegate-prod-sonnet",
        "delegate-eval-opus",
        "delegate-eval-sonnet",
      ],
    );
  });
});

describe("the component source", () => {
  const source = fs.readFileSync(path.join(__dirname, "delegate-bedrock.ts"), "utf8");

  it("passes an explicit provider on every resource and creates no IAM user or key", () => {
    const resources = source.match(/new aws\.[a-z]+\.[A-Za-z]+\(/g) ?? [];
    // profile, role and role policy, each built once and reused per env or role
    assert.equal(resources.length, 3);
    assert.equal((source.match(/\{ provider \},/g) ?? []).length, 3);
    assert.equal(/iam\.(User|AccessKey)/.test(source), false);
  });

  it("tags every profile service=delegate and env", () => {
    assert.match(source, /tags: \{ service: "delegate", env \}/);
  });

  it("does not reuse the workbench model list", () => {
    assert.equal(/from ".*bedrock-models"/.test(source), false);
  });
});

describe("agreement with the management-account side", () => {
  it("spells the role names and ARNs the same in deploy/", () => {
    assert.equal(DELEGATE_BEDROCK_REVIEWER_ROLE_NAME, REVIEWER_ROLE_NAME);
    assert.equal(DELEGATE_BEDROCK_EVAL_ROLE_NAME, EVAL_ROLE_NAME);
    assert.equal(
      DELEGATE_BEDROCK_REVIEWER_ROLE_ARN,
      `arn:aws:iam::${ACCOUNT}:role/delegate-bedrock-reviewer`,
    );
    assert.equal(
      DELEGATE_BEDROCK_EVAL_ROLE_ARN,
      `arn:aws:iam::${ACCOUNT}:role/delegate-bedrock-eval`,
    );
  });
});

describe("inference profile description", () => {
  it("matches the pattern Bedrock enforces on CreateInferenceProfile", () => {
    const bedrockPattern = /^([0-9a-zA-Z:.][ _-]?)+$/;
    for (const env of ["prod", "eval"] as const) {
      for (const model of DELEGATE_MODEL_NAMES) {
        assert.match(profileDescription(env, model), bedrockPattern);
      }
    }
  });
});
