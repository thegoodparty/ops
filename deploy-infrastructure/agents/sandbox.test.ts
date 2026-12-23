import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_ACTIONS } from "./sandbox";
import { agentLambdaPolicy } from "./index";

// The shape of the sandbox's deployment, not its output. What a deploy gets
// wrong here is invisible until an agent's bash tool is refused at run time.

const repoRoot = join(__dirname, "..", "..");
const source = () => readFileSync(join(__dirname, "sandbox.ts"), "utf8");

describe("the sandbox deployment", () => {
  it("grants only the command and session-stop actions, never InvokeAgentRuntime", () => {
    // Commands arrive through the command API. The container's `/invocations`
    // route exists only to satisfy AgentCore's contract, so a grant that reached
    // it would be permission for a route nothing calls.
    assert.deepEqual(SANDBOX_ACTIONS, [
      "bedrock-agentcore:InvokeAgentRuntimeCommand",
      "bedrock-agentcore:StopRuntimeSession",
    ]);
    assert.doesNotMatch(JSON.stringify(SANDBOX_ACTIONS), /InvokeAgentRuntime"/);
  });

  it("scopes the grant to one runtime ARN, with no wildcard", () => {
    const policy = agentLambdaPolicy(
      "arn:aws:secretsmanager:us-west-2:394495727159:secret:agent-example",
      "arn:aws:bedrock-agentcore:us-west-2:394495727159:runtime/agent-sandbox-abc123",
    );
    const sandbox = policy.Statement.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a: string) =>
        a.startsWith("bedrock-agentcore:"),
      ),
    );
    assert.equal(sandbox.length, 1, "one sandbox statement");
    const resources = sandbox[0].Resource as string[];
    assert.equal(resources.every((r) => !r.endsWith("*") || r.includes("/runtime-session/*")), true);
    assert.match(resources[0], /^arn:aws:bedrock-agentcore:[^:]+:\d+:runtime\/agent-sandbox-abc123$/);
  });

  it("leaves the sandbox statement out when no runtime is deployed", () => {
    // A stack applied before the runtime exists must still evaluate, and an
    // agent with no sandbox must not be told it has one.
    const policy = agentLambdaPolicy(
      "arn:aws:secretsmanager:us-west-2:394495727159:secret:agent-example",
    );
    assert.doesNotMatch(JSON.stringify(policy), /bedrock-agentcore/);
  });

  it("runs the runtime with public egress and an ARM64 image", () => {
    const text = source();
    assert.match(text, /RuntimeNetworkMode\.Public/);
    assert.match(text, /RuntimeCpuArchitecture\.Arm64/);
    // The stock runtime is ARM64. A mismatch is an Exec format error at the
    // first command, not at apply time.
    assert.match(text, /architecture: awsNative\.bedrockagentcore\.RuntimeCpuArchitecture\.Arm64/);
  });

  it("gives the runtime no AWS permissions beyond logging and its own image", () => {
    // Untrusted shell commands run in the box. A role with more than CloudWatch
    // and ECR pull of its own repository is a credential a prompt injection can
    // spend.
    const text = source();
    assert.match(text, /AWSLambdaBasicExecutionRole/);
    assert.match(text, /ecr:BatchGetImage/);
    assert.match(text, /ecr:GetDownloadUrlForLayer/);
    assert.doesNotMatch(text, /secretsmanager|s3:|dynamodb:|bedrock:Invoke/);
  });

  it("pushes the sandbox image before the stack points the runtime at it", () => {
    // A runtime whose repository tag has no image fails its first session, and
    // nothing in the Pulumi program builds the image.
    const workflow = readFileSync(
      join(repoRoot, ".github", "workflows", "deploy-infrastructure.yml"),
      "utf8",
    );
    const push = workflow.indexOf("sandbox:build");
    const deploy = workflow.indexOf("./deploy.sh");
    assert.notEqual(push, -1, "the deploy workflow must push the sandbox image");
    assert.equal(push < deploy, true, "the push must happen before ./deploy.sh");
    assert.match(workflow, /--push/);
  });

  it("caps a session's life so a leaked box is not a bill", () => {
    const text = source();
    assert.match(text, /idleRuntimeSessionTimeout: 900/);
    assert.match(text, /maxLifetime: 3600/);
  });

  it("gives the aws-native resource an aws-native provider", () => {
    // An `aws.Provider` handed to an `aws-native` resource fails the preview
    // with "Resource type 'aws-native:bedrockagentcore:Runtime' not found":
    // the engine resolves the resource's type in the plugin its provider names,
    // and the aws plugin has no bedrockagentcore types. The native provider is
    // its own plugin and repeats the same assume-role hop.
    const text = source();
    assert.match(text, /new awsNative\.Provider\(/);
    assert.match(text, /assumeRole: \{/);
    assert.match(text, /\{ provider: nativeProvider/);
    // Never the aws provider on the runtime resource.
    assert.doesNotMatch(text, /runtime[\s\S]{0,2000}\{ provider: args\.provider/);
  });

  it("is the same Dockerfile the local sandbox runs", () => {
    // One image, two places. If the deploy built a different Dockerfile the
    // local backend would stop being a test of what production runs.
    const dockerfile = readFileSync(join(repoRoot, "agents", "sandbox", "Dockerfile"), "utf8");
    assert.match(dockerfile, /socat/);
    assert.match(dockerfile, /EXPOSE 8080/);
    assert.match(dockerfile, /apk add --no-cache bash git ripgrep/);
    // No language runtime: the box is a shell and a filesystem, nothing more.
    assert.doesNotMatch(dockerfile, /node|python/i);
  });
});
