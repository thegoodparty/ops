import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentIds, agentLambdaPolicy, AGENT_BEDROCK_MODELS } from "./index";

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
    // Read the policy itself, not a regex over the source: a second statement
    // allowing `secretsmanager:GetSecretValue` on `*` would leave a source grep
    // green and let one agent read every other agent's secret.
    const policy = agentLambdaPolicy("arn:aws:secretsmanager:us-west-2:394151827159:secret:agent-example");
    const secretStatements = policy.Statement.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a: string) =>
        a.startsWith("secretsmanager:"),
      ),
    );
    assert.equal(secretStatements.length, 1, "one secrets statement, no other");
    assert.deepEqual(secretStatements[0].Resource, [
      "arn:aws:secretsmanager:us-west-2:394151827159:secret:agent-example",
    ]);
    assert.match(source(), /AGENT_SECRET_ARN: agentSecret\.arn/);
  });

  it("grants Bedrock only on the agent models, and no browser actions", () => {
    // The function's own role is the model credential, so the grant is the whole
    // allowlist. A wildcard would match Delegate's tagged production profiles.
    const policy = agentLambdaPolicy("arn:aws:secretsmanager:us-west-2:394495727159:secret:agent-example");
    const bedrock = policy.Statement.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a: string) => a.startsWith("bedrock:")),
    );
    assert.equal(bedrock.length, 1);
    const resources = Array.isArray(bedrock[0].Resource)
      ? bedrock[0].Resource
      : [bedrock[0].Resource];
    assert.equal(resources.length, AGENT_BEDROCK_MODELS.length * 2);
    for (const resource of resources) {
      assert.doesNotMatch(resource, /\*$|:\*$/);
      assert.match(resource, /^(arn:aws:bedrock:\*::foundation-model\/|arn:aws:bedrock:\*:\d+:inference-profile\/global\.)/);
    }
    assert.doesNotMatch(JSON.stringify(policy), /bedrock-agentcore|BrowserSession/);
  });
});
