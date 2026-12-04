import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { managedGroups } from "./components/identity-center";

const source = fs.readFileSync(
  path.resolve(__dirname, "components/identity-center.ts"),
  "utf8",
);

describe("Identity Center groups managed by Pulumi", () => {
  it("creates Data Engineers", () => {
    assert.equal(managedGroups.dataEngineers.displayName, "Data Engineers");
    assert.equal("existingId" in managedGroups.dataEngineers, false);
  });

  // Approvers was made in the console. It is adopted under its existing id,
  // the same id sheriff and group sync already name, and its console
  // description is left alone so the import neither fails nor rewrites it.
  it("adopts the existing Approvers group by its id", () => {
    assert.equal(managedGroups.approvers.displayName, "Approvers");
    assert.equal(
      managedGroups.approvers.existingId,
      "e841e310-0051-7062-2ea4-9905d12f345e",
    );
    assert.equal("description" in managedGroups.approvers, false);
    const groupSync = fs.readFileSync(
      path.resolve(__dirname, "../deploy-infrastructure/group-sync/config.ts"),
      "utf8",
    );
    assert.match(
      groupSync,
      new RegExp(`APPROVERS_GROUP_ID = "${managedGroups.approvers.existingId}"`),
    );
    assert.match(source, /import: `\$\{IDENTITY_STORE_ID\}\/\$\{group\.existingId\}`/);
    assert.match(source, /ignoreChanges: \["description"\]/);
  });

  // Membership belongs to whatever fills the group (group sync). Declaring a
  // membership here would make Pulumi fight it on every apply.
  it("declares no group memberships", () => {
    assert.doesNotMatch(source, /identitystore\.GroupMembership/);
  });

  // Dropping a group from the map must not delete it, and a replace or delete
  // must fail the apply rather than remove a group people are gated on.
  it("protects and retains every created group", () => {
    const block = source.match(/new aws\.identitystore\.Group\([\s\S]*?\);/);
    assert.ok(block, "no identitystore.Group resource");
    assert.match(block[0], /protect: true/);
    assert.match(block[0], /retainOnDelete: true/);
  });

  // Keep names plain and descriptions within Identity Center's 1024 limit.
  it("uses plain names and descriptions", () => {
    for (const group of Object.values(managedGroups)) {
      assert.match(group.displayName, /^[\w .-]+$/);
      const description = (group as { description?: string }).description ?? "";
      assert.ok(description.length <= 1024);
    }
  });
});
