import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { workbenchScp } from "./policies";

/**
 * The workbench SCP's data-store deny, pinned as data. The policy binds every
 * principal in the account, so an action it denies is denied to the deploy
 * role and the preview role too; a service the account is meant to use must
 * not be named here.
 */
describe("the workbench SCP", () => {
  const denyDataStores = workbenchScp.Statement.find(
    (statement) => statement.Sid === "DenyDataStores",
  );

  it("permits DynamoDB for the inference proxy's server-side key table", () => {
    assert.ok(denyDataStores, "no DenyDataStores statement");
    const actions = Array.isArray(denyDataStores.Action)
      ? denyDataStores.Action
      : [denyDataStores.Action];
    assert.ok(
      !actions.some((action) => action?.startsWith("dynamodb:")),
      "dynamodb:* is denied again; the proxy's key table cannot be created or read",
    );
  });

  it("permits RDS for the Bifrost gateway's database", () => {
    assert.ok(denyDataStores, "no DenyDataStores statement");
    const actions = Array.isArray(denyDataStores.Action)
      ? denyDataStores.Action
      : [denyDataStores.Action];
    assert.ok(!actions.some((action) => action?.startsWith("rds:")));
  });

  it("still denies Redshift", () => {
    assert.ok(denyDataStores, "no DenyDataStores statement");
    assert.deepEqual(denyDataStores.Action, ["redshift:*"]);
  });
});
