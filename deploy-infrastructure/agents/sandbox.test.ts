import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_ACTIONS, SANDBOX_RUNTIME_NAME } from "./sandbox";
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
      "arn:aws:bedrock-agentcore:us-west-2:394495727159:runtime/agent_sandbox-abc123",
    );
    const sandbox = policy.Statement.filter((s) =>
      (Array.isArray(s.Action) ? s.Action : [s.Action]).some((a: string) =>
        a.startsWith("bedrock-agentcore:"),
      ),
    );
    assert.equal(sandbox.length, 1, "one sandbox statement");
    assert.deepEqual(sandbox[0].Action, SANDBOX_ACTIONS, "the deployed action list is the constant, not a copy");
    const resources = sandbox[0].Resource as string[];
    // The endpoint qualifier, not a `runtime-session` type: the authorization
    // reference lists only `runtime` and `runtime-endpoint` for these actions.
    assert.equal(resources.every((r) => !r.endsWith("*") || r.includes("/runtime-endpoint/*")), true);
    assert.match(resources[0], /^arn:aws:bedrock-agentcore:[^:]+:\d+:runtime\/agent_sandbox-abc123$/);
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

  it("scopes the runtime's trust policy to our account and our runtimes", () => {
    // Without the conditions any caller of the shared AgentCore service
    // principal could have it assume this role.
    const text = source();
    assert.match(text, /aws:SourceAccount/);
    assert.match(text, /aws:SourceArn/);
    assert.match(text, /bedrock-agentcore:us-west-2:/);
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

  it("creates and fills the image repository before the runtime names it", () => {
    // AgentCore refuses a runtime whose container URI has no image behind it, so
    // the repository cannot be a Pulumi resource created in the same apply that
    // creates the runtime. The workflow makes it, pushes, then deploys.
    const workflow = readFileSync(
      join(repoRoot, ".github", "workflows", "deploy-infrastructure.yml"),
      "utf8",
    );
    const create = workflow.indexOf("create-repository");
    const push = workflow.indexOf("docker push");
    const deploy = workflow.indexOf("./deploy.sh");
    assert.notEqual(create, -1, "the workflow must make the repository if it is missing");
    assert.notEqual(push, -1, "the workflow must push the image");
    assert.equal(create < push && push < deploy, true, "create, then push, then deploy");
    // ARM64 on an x86 runner needs emulation for the Dockerfile's apk steps.
    assert.match(workflow, /setup-qemu-action/);
    assert.match(workflow, /--platform linux\/arm64/);
    // The build happens before the credentials: it pulls an unpinned base image
    // and runs third-party actions, and nothing that does not need the admin
    // role should run with it.
    assert.equal(workflow.indexOf("Build the bash image") < workflow.indexOf("Configure AWS Credentials"), true);
    // The tag is the commit, not `latest`: a fixed tag leaves the runtime's
    // containerUri unchanged when the Dockerfile changes, so the new image never
    // reaches a session.
    assert.match(workflow, /\$\{GITHUB_SHA\}|\$GITHUB_SHA/);
    const deploySh = readFileSync(join(repoRoot, "deploy-infrastructure", "deploy.sh"), "utf8");
    assert.match(deploySh, /pulumi config set sandboxImageTag/);
    // A preview has no IMAGE_TAG and must not plan a move to a placeholder: it
    // reads back the tag the deployed stack holds.
    assert.match(deploySh, /pulumi stack output sandboxImageTag/);
    // The runtime is the only thing the stack creates for the box: no ECR repo,
    // which would be an empty repository a runtime cannot use.
    const text = source();
    assert.doesNotMatch(text, /ecr\.Repository/);
    assert.match(text, new RegExp(`repository/(\\$\\{SANDBOX_RUNTIME_NAME\\}|${SANDBOX_RUNTIME_NAME})`));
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
    const dockerfile = readFileSync(join(repoRoot, "agents", "tools", "bash.Dockerfile"), "utf8");
    assert.match(dockerfile, /socat/);
    assert.match(dockerfile, /EXPOSE 8080/);
    assert.match(dockerfile, /apk add --no-cache bash git ripgrep/);
    // No language runtime: the box is a shell and a filesystem, nothing more.
    assert.doesNotMatch(dockerfile, /node|python/i);
  });
});
