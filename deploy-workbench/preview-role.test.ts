import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WORKBENCH_ACCOUNT_ID } from "../utils/accounts";
import { workbenchPreviewRolePolicy, workbenchPreviewRoleTrust } from "./preview-role";

const MANAGEMENT_ACCOUNT_ID = "333022194791";

describe("workbenchPreviewRoleTrust", () => {
  it("admits the PR preview role and the human ReadOnlyAccess session only", () => {
    assert.equal(workbenchPreviewRoleTrust.Statement.length, 2);

    const [ci, human] = workbenchPreviewRoleTrust.Statement;
    assert.equal(ci.Effect, "Allow");
    assert.equal(ci.Action, "sts:AssumeRole");
    assert.equal(
      ci.Principal.AWS,
      `arn:aws:iam::${MANAGEMENT_ACCOUNT_ID}:role/github-actions-pulumi-preview`
    );

    assert.equal(human.Effect, "Allow");
    assert.equal(human.Action, "sts:AssumeRole");
    // The principal is the account root, not a literal role ARN: the SSO role
    // name carries a random suffix. The condition is what pins it to the
    // ReadOnlyAccess permission set.
    assert.equal(
      human.Principal.AWS,
      `arn:aws:iam::${MANAGEMENT_ACCOUNT_ID}:root`
    );
    assert.equal(
      human.Condition?.ArnLike["aws:PrincipalArn"],
      `arn:aws:iam::${MANAGEMENT_ACCOUNT_ID}:role/aws-reserved/sso.amazonaws.com/*AWSReservedSSO_ReadOnlyAccess_*`
    );
  });
});

describe("workbenchPreviewRolePolicy", () => {
  const statements = workbenchPreviewRolePolicy.Statement as ReadonlyArray<{
    Sid: string;
    Action: readonly string[];
    Resource: string;
  }>;
  const actions = statements.flatMap((s) => [...s.Action]);

  it("grants exactly the metadata reads the provider makes on a table read", () => {
    const tableRead = statements.filter((s) => s.Sid === "DynamoDbTableRead");
    assert.equal(tableRead.length, 1);
    assert.deepEqual([...tableRead[0].Action].sort(), [
      "dynamodb:DescribeContinuousBackups",
      "dynamodb:DescribeTable",
      "dynamodb:DescribeTimeToLive",
      "dynamodb:ListTagsOfResource",
    ]);
  });

  it("grants no data reads and no writes", () => {
    for (const action of actions) {
      assert.doesNotMatch(
        action,
        /:(Get|Put|Update|Delete|Query|Scan|Batch|Transact)/,
        action,
      );
    }
  });

  it("scopes the grant to this account and region, never a bare wildcard", () => {
    for (const statement of statements) {
      assert.match(
        statement.Resource,
        new RegExp(`^arn:aws:dynamodb:us-west-2:${WORKBENCH_ACCOUNT_ID}:table/\\*$`),
      );
    }
  });
});
