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

  it("pins the account's STS issuer as a constant the identity role is checked against", () => {
    // AWS assigns the URL at enable time and it is stable across disable/enable,
    // so it is written down once here. deploy-workbench's identity-role test
    // compares the role's literal against this constant, so a drift fails the
    // build rather than every agent token being refused.
    assert.match(SOURCE, /INFRASTRUCTURE_STS_ISSUER/);
    assert.match(SOURCE, /tokens\.sts\.global\.api\.aws/);
  });
});
