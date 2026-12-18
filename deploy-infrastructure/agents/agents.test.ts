import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentIds } from "./index";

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

  it("runs as a zip Lambda from the built bundle, with no container image", () => {
    // The shared repo tools are pure JavaScript now, so the stock Node runtime
    // runs the agent: no container image, no ECR repository, no Dockerfile.
    assert.match(source(), /runtime: aws\.lambda\.Runtime\.NodeJS22dX/);
    assert.match(source(), /handler: "handler\.handler"/);
    assert.match(source(), /code,/);
    assert.doesNotMatch(source(), /packageType: "Image"/);
    assert.doesNotMatch(source(), /imageUri:/);
    assert.doesNotMatch(source(), /ecr\.Repository/);
  });

  it("builds the function code from the bundle, and fails when it is missing", () => {
    // A missing bundle is an error with the command that makes it, not an empty
    // zip that deploys an agent that cannot start.
    assert.match(source(), /buildAgentsCode/);
    assert.match(source(), /dist", "agent-lambda"/);
    assert.match(source(), /npm run build:agents/);
  });

  it("gives each agent its own secret, readable only by that agent", () => {
    // One agent's credentials must not be readable by another: the role's read
    // grant names that agent's own secret and nothing else.
    assert.match(source(), /agentSecretName = \(agentId: string\) => `agent-\$\{agentId\}`/);
    assert.match(source(), /AGENT_SECRET_ARN: agentSecret\.arn/);
    assert.match(source(), /Resource: \[agentSecretArn\]/);
    assert.doesNotMatch(source(), /sharedSecretArn|AGENT_SHARED_SECRET/);
  });

  it("grants Bedrock only on the agent models, and no browser actions", () => {
    // The function's own role is the model credential, so the grant is the
    // whole allowlist. A wildcard would match Delegate's tagged production
    // profiles; the browser actions have no browser tool to call them.
    assert.match(source(), /AGENT_BEDROCK_MODELS/);
    assert.match(source(), /global\.anthropic\.claude-opus-5-5/);
    assert.match(source(), /global\.anthropic\.claude-sonnet-5-5/);
    assert.match(source(), /InferenceProfileArn|inference-profile\/\$\{m\.invokeId\}/);
    assert.doesNotMatch(source(), /bedrock-agentcore|BrowserSession/);
    assert.doesNotMatch(source(), /foundation-model\/\*/);
  });
});
