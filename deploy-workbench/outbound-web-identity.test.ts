import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import { WORKBENCH_ACCOUNT_ID } from "../utils/accounts";
import { OUTBOUND_WEB_IDENTITY_IMPORT_ID } from "./outbound-web-identity";

/**
 * The workbench account's outbound identity federation, pinned without Pulumi.
 *
 * It was enabled by hand while checking what a token's claims look like, so
 * the resource must import the existing federation rather than try to create
 * it: a create against an account that already has it fails with
 * `FeatureEnabled` on every apply.
 */

const SOURCE = fs.readFileSync(
  path.resolve(__dirname, "outbound-web-identity.ts"),
  "utf8",
);
const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");

describe("workbench outbound identity federation", () => {
  it("imports the existing federation by account id rather than creating it", () => {
    assert.equal(OUTBOUND_WEB_IDENTITY_IMPORT_ID, WORKBENCH_ACCOUNT_ID);
    assert.match(SOURCE, /import:\s*OUTBOUND_WEB_IDENTITY_IMPORT_ID/);
    assert.match(SOURCE, /new aws\.iam\.OutboundWebIdentityFederation\(/);
  });

  it("takes the explicit provider and is wired into the stack, exporting its issuer", () => {
    assert.match(SOURCE, /provider: aws\.Provider/);
    assert.match(INDEX_SOURCE, /createWorkbenchOutboundWebIdentity\(\{ provider \}\)/);
    assert.match(INDEX_SOURCE, /workbenchOutboundWebIdentity\.issuerIdentifier/);
  });
});
