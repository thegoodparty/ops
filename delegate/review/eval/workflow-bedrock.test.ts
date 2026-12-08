import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DELEGATE_BEDROCK_EVAL_ROLE_ARN, DELEGATE_EVAL_SESSION_SECONDS } from "../../../deploy/components/ci-roles/policies";
import { DELEGATE_MODEL_NAMES } from "../../../deploy-infrastructure/delegate-bedrock";
import { DELEGATE_BEDROCK_PROD_PROFILES } from "../../../deploy/components/worker";
import { converseUrl, profileFor } from "./bedrock-check";

// delegate-eval.yml carries the eval half of what the worker task definition
// carries for prod. These pin it to the code that defines each piece, so the
// two cannot drift without a test going red.
const workflow = readFileSync(join(__dirname, "..", "..", "..", ".github", "workflows", "delegate-eval.yml"), "utf-8");

const values = (name: string): string[] =>
  [...workflow.matchAll(new RegExp(`^\\s+${name}: (.+)$`, "gm"))].map((m) => m[1].trim());

const evalProfiles = (): Record<string, string> => {
  const [raw] = values("DELEGATE_BEDROCK_PROFILES");
  return JSON.parse(raw.replace(/^'|'$/g, "")) as Record<string, string>;
};

describe("delegate-eval.yml Bedrock and Fireworks wiring", () => {
  it("declares the eval profile map once, for exactly the delegate models", () => {
    assert.equal(values("DELEGATE_BEDROCK_PROFILES").length, 1);
    assert.deepEqual(Object.keys(evalProfiles()).sort(), [...DELEGATE_MODEL_NAMES].sort());
  });

  it("points every model at an application profile in the infrastructure account", () => {
    for (const arn of Object.values(evalProfiles())) {
      assert.match(arn, /^arn:aws:bedrock:us-west-2:394495727159:application-inference-profile\/[a-z0-9]+$/);
    }
  });

  it("never points eval at a prod profile", () => {
    const prod = new Set(Object.values(DELEGATE_BEDROCK_PROD_PROFILES));
    for (const arn of Object.values(evalProfiles())) assert.equal(prod.has(arn), false);
  });

  it("mints from the eval Bedrock role in both replays, the access check and the scoring gate", () => {
    const arns = values("DELEGATE_BEDROCK_ROLE_ARN");
    assert.equal(arns.length, 4);
    for (const arn of arns) assert.equal(arn, DELEGATE_BEDROCK_EVAL_ROLE_ARN);
  });

  it("asks for the session length the eval role allows, in both replay jobs and the scoring job", () => {
    const durations = values("role-duration-seconds");
    assert.equal(durations.length, 3);
    for (const d of durations) assert.equal(Number(d), DELEGATE_EVAL_SESSION_SECONDS);
  });

  it("passes the Fireworks key from a secret to both replays", () => {
    const keys = values("FIREWORKS_API_KEY");
    assert.equal(keys.length, 2);
    for (const k of keys) assert.equal(k, "${{ secrets.FIREWORKS_API_KEY }}");
  });

  it("gives the scoring job no Anthropic key, so its block judge cannot leave Bedrock", () => {
    const start = workflow.indexOf("\n  expected-score:");
    assert.notEqual(start, -1);
    const next = workflow.slice(start + 1).search(/\n  [a-z][a-z-]*:\n/);
    const job = next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
    assert.match(job, /DELEGATE_BEDROCK_ROLE_ARN: /);
    assert.doesNotMatch(job, /^\s+ANTHROPIC_API_KEY:/m);
  });

  it("stores no Bedrock token: each review mints its own", () => {
    assert.equal(workflow.includes("AWS_BEARER_TOKEN_BEDROCK"), false);
  });
});

describe("bedrock-check", () => {
  it("reads the Sonnet profile from the map and builds its converse URL", () => {
    const arn = profileFor(JSON.stringify({ "claude-sonnet-5-5": "arn:aws:bedrock:us-west-2:1:application-inference-profile/x" }), "claude-sonnet-5-5");
    assert.equal(
      converseUrl(arn),
      "https://bedrock-runtime.us-west-2.amazonaws.com/model/arn%3Aaws%3Abedrock%3Aus-west-2%3A1%3Aapplication-inference-profile%2Fx/converse",
    );
  });

  it("names the missing model rather than calling Bedrock with nothing", () => {
    assert.throws(() => profileFor("{}", "claude-sonnet-5-5"), /no profile for claude-sonnet-5-5/);
  });
});
