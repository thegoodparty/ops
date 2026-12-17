import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentIds } from "./index";
import { excludePatterns } from "../../agents/agent-function-urns";

// Discovery is the whole contract: a directory under `agents/` holding an
// `agent.ts` is an agent, and it gets a Lambda. A deploy that silently skips one
// is an agent nobody can invoke, and the failure looks like a model problem.

const repoRoot = join(__dirname, "..", "..");

const source = () => readFileSync(join(__dirname, "index.ts"), "utf8");

const treeWith = (agents: Record<string, string[]>) => {
  const root = mkdtempSync(join(tmpdir(), "agents-test-"));
  for (const [id, files] of Object.entries(agents)) {
    mkdirSync(join(root, "agents", id), { recursive: true });
    for (const file of files) writeFileSync(join(root, "agents", id, file), "");
  }
  return root;
};

describe("agent deployment", () => {
  it("discovers agents by the same rule the registry uses", () => {
    // Both sides look for `agent.ts`. If one changed to a different convention,
    // the deploy and the runtime would disagree about what an agent is.
    assert.match(source(), /"agent\.ts"/);
    const codegen = readFileSync(join(repoRoot, "agents", "codegen.ts"), "utf8");
    assert.match(codegen, /'agent\.ts'/);
  });

  it("finds a directory with agent.ts and skips one without", async () => {
    const root = treeWith({
      example: ["agent.ts", "prompt.md"],
      notes: ["README.md"],
    });
    try {
      assert.deepEqual(agentIds(join(root, "agents")), ["example"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns nothing when the agents tree is absent", async () => {
    // A stack applied before any agent exists must still evaluate.
    assert.deepEqual(agentIds(join(tmpdir(), "no-such-agents-tree-xyz")), []);
  });

  it("takes an explicit provider", () => {
    // `deploy.sh` disables the default provider, so a resource that omitted one
    // would fail the apply. Asserting the argument shape keeps the next resource
    // added to this file from being the one that forgets.
    assert.match(source(), /provider: aws\.Provider/);
    assert.match(source(), /\{ provider \}/);
  });

  it("does not retry an invocation", () => {
    // A retry re-runs a verdict that already spent money and may already have
    // reported, so the invoke config pins retries to zero.
    assert.match(source(), /maximumRetryAttempts: 0/);
  });

  it("gives the function the asynchronous ceiling, not the old one", () => {
    // 900 seconds, Lambda's ceiling. A run that approaches it is looping; the
    // number is asserted so a lower one cannot be set silently.
    assert.match(source(), /timeout: 900/);
  });

  it("runs from a container image, because the Node runtime ships no git or gh", () => {
    // The shared repo tools shell out to `git` and `gh`; the zip Node runtime
    // has neither. A function that went back to a zip would deploy green and
    // fail at the first tool call.
    assert.match(source(), /packageType: "Image"/);
    assert.match(source(), /imageUri:/);
    const dockerfile = readFileSync(join(repoRoot, "agents", "Dockerfile"), "utf8");
    assert.match(dockerfile, /\bgit\b/);
    assert.match(dockerfile, /\bgh_\b|cli\/cli/);
  });

  it("tags the image with a digest over its content inputs", () => {
    // A commit hash would redeploy an unchanged image; a fixed tag would make a
    // second edit unpushable. The digest covers the Dockerfile and the bundle,
    // and the workflow computes it in the same order.
    assert.match(source(), /createHash\("sha256"\)/);
    assert.match(source(), /"agents\/Dockerfile"/);
    assert.match(source(), /"dist\/agent-lambda\/handler\.js"/);
  });

  it("passes the secret to the runtime loader by its ARN", () => {
    // `agents/secrets.ts` reads `AGENT_SECRETS_ARN`; without it the loader is a
    // no-op and every tool that needs a credential fails with "not set".
    assert.match(source(), /AGENT_SECRETS_ARN: secret\.arn/);
  });

  it("does not grant the browser permissions", () => {
    // There is no browser tool, and a grant no caller can exercise is permission
    // for nothing.
    assert.doesNotMatch(source(), /bedrock-agentcore|BrowserSession/);
  });
  it('derives one exclude pattern per function and per async config, and none for the repository', async () => {
    // The first pass holds the agent functions back so the push has a
    // repository. A pattern that missed a function leaves an apply naming an
    // image that does not exist; one that caught the repository leaves the push
    // with nowhere to go.
    const patterns = excludePatterns(["example", "other"]);
    assert.deepEqual(patterns, [
      "urn:pulumi:*::*::aws:lambda/function:Function::agent-example",
      "urn:pulumi:*::*::aws:lambda/function:Function::agent-other",
      "urn:pulumi:*::*::aws:lambda/functionEventInvokeConfig:FunctionEventInvokeConfig::agent-example-async",
      "urn:pulumi:*::*::aws:lambda/functionEventInvokeConfig:FunctionEventInvokeConfig::agent-other-async",
    ]);
    assert.equal(
      patterns.some((pattern) => /Repository|ecr/i.test(pattern)),
      false,
      "no exclude may name the ECR repository",
    );
    assert.deepEqual(excludePatterns([]), []);
  });

  it('tags the image with a digest and repository the workflow reads from the stack', () => {
    // One implementation each: the workflow runs `agents/image-digest.ts`, which
    // prints the stack's own `AGENT_IMAGE_REPOSITORY_NAME` and `agentImageDigest`.
    // A second copy of either in the workflow (a literal `internal-agents` or a
    // `cat | sha256sum`) would be the thing that drifts.
    const digestScript = readFileSync(
      join(repoRoot, "agents", "image-digest.ts"),
      "utf8",
    );
    assert.match(digestScript, /AGENT_IMAGE_REPOSITORY_NAME/);
    assert.match(digestScript, /agentImageDigest/);
    assert.match(source(), /export const agentImageDigest/);
    assert.match(source(), /export const AGENT_IMAGE_REPOSITORY_NAME/);
  });
});
