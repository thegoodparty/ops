import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { createdGroups } from "./components/identity-center";

const source = fs.readFileSync(
  path.resolve(__dirname, "components/identity-center.ts"),
  "utf8",
);

describe("Identity Center groups created by Pulumi", () => {
  it("creates Data Engineers", () => {
    assert.equal(createdGroups.dataEngineers.displayName, "Data Engineers");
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
    for (const group of Object.values(createdGroups)) {
      assert.match(group.displayName, /^[\w .-]+$/);
      assert.ok(group.description.length <= 1024);
    }
  });
});
