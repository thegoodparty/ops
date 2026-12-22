import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The workbench account's outbound identity federation, pinned without Pulumi.
 *
 * Created by this stack, not imported: the preview role holds no IAM read, so
 * an import would make a preview call `GetOutboundWebIdentityFederationInfo`
 * and fail. The feature was disabled in the account by hand so the apply owns
 * it from creation.
 */

const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "outbound-web-identity.ts"),
  "utf8",
);
const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");

describe("workbench outbound identity federation", () => {
  it("creates the federation with the explicit provider and no import", () => {
    assert.match(SOURCE, /new aws\.iam\.OutboundWebIdentityFederation\(/);
    assert.doesNotMatch(SOURCE, /import:/);
  });

  it("takes the explicit provider and is wired into the stack, exporting its issuer", () => {
    assert.match(SOURCE, /provider: aws\.Provider/);
    assert.match(INDEX_SOURCE, /createWorkbenchOutboundWebIdentity\(\{ provider \}\)/);
    assert.match(INDEX_SOURCE, /workbenchOutboundWebIdentity\.issuerIdentifier/);
  });
});
