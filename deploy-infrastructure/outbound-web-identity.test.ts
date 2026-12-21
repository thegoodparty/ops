import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Outbound identity federation, pinned without Pulumi.
 *
 * The resource has no arguments: enabling the feature is the whole effect, and
 * the account's issuer URL is the output the mint's identity roles name. What
 * a test can usefully hold is that the resource is wired into the stack with
 * the explicit provider every resource here takes, and that its issuer is
 * exported.
 */

const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");
const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "outbound-web-identity.ts"),
  "utf8",
);

describe("infrastructure outbound identity federation", () => {
  it("creates the account-level federation resource with the explicit provider", () => {
    assert.match(SOURCE, /new aws\.iam\.OutboundWebIdentityFederation\(/);
    assert.match(SOURCE, /\{ provider: args\.provider \}/);
    assert.match(SOURCE, /provider: aws\.Provider/);
  });

  it("is wired into the stack, and its issuer is exported", () => {
    assert.match(INDEX_SOURCE, /createOutboundWebIdentity\(\{ provider \}\)/);
    assert.match(INDEX_SOURCE, /outboundWebIdentity\.issuerIdentifier/);
    assert.match(INDEX_SOURCE, /export const outboundWebIdentityIssuer/);
  });

  it("does not name the issuer anywhere as a literal: it is assigned by AWS", () => {
    // The issuer URL is generated when the feature is enabled and is unique to
    // the account, so it cannot be written down here. The role that uses it
    // reads the stack output.
    assert.doesNotMatch(SOURCE, /tokens\.sts\.global\.api\.aws/);
  });
});
