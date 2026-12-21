import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  MINT_HOSTNAME_PATHS,
  MINT_RULE_PRIORITY,
  MINT_TARGET_GROUP_NAME,
} from "./mint-ingress";
import { HEALTH_RULE_PRIORITY, INFERENCE_RULE_PRIORITY, HTTPS_LISTENER_RULES } from "./ingress";

/**
 * The token door's public route, pinned without Pulumi: `/mint` on the
 * gateway's hostname, one Lambda target group, one invoke permission scoped to
 * that group, one rule. The Function URL stays as it was.
 */

const SOURCE = fs.readFileSync(path.resolve(__dirname, "mint-ingress.ts"), "utf8");
const INDEX_SOURCE = fs.readFileSync(path.resolve(__dirname, "index.ts"), "utf8");

describe("the mint's ALB route", () => {
  it("serves only /mint, at a priority no existing rule takes", () => {
    assert.deepEqual([...MINT_HOSTNAME_PATHS], ["/mint"]);
    assert.equal(MINT_RULE_PRIORITY, 25);
    const existing = HTTPS_LISTENER_RULES.map((rule) => rule.priority);
    assert.ok(
      !existing.includes(MINT_RULE_PRIORITY),
      "the mint rule's priority collides with an existing listener rule",
    );
    assert.ok(MINT_RULE_PRIORITY < INFERENCE_RULE_PRIORITY);
    assert.ok(MINT_RULE_PRIORITY < HEALTH_RULE_PRIORITY);
  });

  it("is a lambda target group with the name inside AWS's 32-character limit", () => {
    assert.equal(MINT_TARGET_GROUP_NAME, "bifrost-vk-mint");
    assert.ok(MINT_TARGET_GROUP_NAME.length <= 32);
    assert.match(SOURCE, /targetType:\s*"lambda"/);
    // A lambda target group has no port and no VPC.
    assert.doesNotMatch(SOURCE, /port:\s*\d/);
    assert.doesNotMatch(SOURCE, /vpcId:/);
  });

  it("scopes the invoke permission to the target group's own ARN", () => {
    assert.match(SOURCE, /principal:\s*"elasticloadbalancing\.amazonaws\.com"/);
    assert.match(SOURCE, /sourceArn:\s*targetGroup\.arn/);
    assert.match(SOURCE, /action:\s*"lambda:InvokeFunction"/);
  });

  it("grants the invoke permission before registering the target, not after", () => {
    // RegisterTargets on a lambda target group fails with AccessDenied until
    // elasticloadbalancing.amazonaws.com may invoke the function, so the
    // attachment depends on the permission and not the reverse.
    assert.match(SOURCE, /dependsOn:\s*\[permission\]/);
    assert.doesNotMatch(SOURCE, /dependsOn:\s*\[attachment\]/);
  });

  it("forwards /mint from the existing HTTPS listener", () => {
    assert.match(SOURCE, /listenerArn:\s*ingress\.httpsListener\.arn/);
    assert.match(SOURCE, /values:\s*\[\.\.\.MINT_HOSTNAME_PATHS\]/);
  });

  it("is wired into the stack with the mint function", () => {
    assert.match(INDEX_SOURCE, /createBifrostMintIngress\(\{/);
    assert.match(INDEX_SOURCE, /functionArn:\s*vkMint\.tokenFunction\.arn/);
    assert.match(INDEX_SOURCE, /functionName:\s*vkMint\.tokenFunction\.name/);
    assert.match(INDEX_SOURCE, /identitiesParameter:\s*governance\.identities/);
    assert.equal(
      /\bexport const bifrostMintUrl = `https:\/\/\$\{BIFROST_HOSTNAME\}\/mint`/.test(
        INDEX_SOURCE,
      ),
      true,
    );
  });

  it("leaves the Function URL untouched: AWS_IAM and no resource policy for it", () => {
    const MINT = fs.readFileSync(path.resolve(__dirname, "bifrost-vk-mint.ts"), "utf8");
    assert.match(MINT, /authorizationType:\s*"AWS_IAM"/);
    // The one new permission is the ALB invoke; it names the ALB principal only.
    assert.doesNotMatch(MINT, /elasticloadbalancing/);
  });
});

describe("the token door's own function", () => {
  const MINT = fs.readFileSync(
    path.resolve(__dirname, "bifrost-vk-mint.ts"),
    "utf8",
  );

  it("is a second function with its own cap, so a flood cannot 429 the person door", () => {
    // Lambda concurrency caps are per function. Sharing one function between
    // the Function URL and the public ALB route would let a flood of junk
    // bearer values hold every slot while engineers' mints get 429.
    assert.match(MINT, /name:\s*VK_MINT_TOKEN_FUNCTION_NAME/);
    assert.match(MINT, /reservedConcurrentExecutions:\s*VK_MINT_TOKEN_RESERVED_CONCURRENCY/);
    assert.equal(MINT.includes("reservedConcurrentExecutions: VK_MINT_RESERVED_CONCURRENCY"), false);
    assert.match(INDEX_SOURCE, /functionArn:\s*vkMint\.tokenFunction\.arn/);
  });

  it("has its own log group, and shares the execution role and environment", () => {
    assert.match(MINT, /name:\s*VK_MINT_TOKEN_LOG_GROUP_NAME/);
    assert.match(MINT, /role:\s*role\.arn/);
    assert.match(MINT, /environment:\s*\{\s*variables:\s*vkMintEnvironment\(\)\s*\}/);
  });
});
