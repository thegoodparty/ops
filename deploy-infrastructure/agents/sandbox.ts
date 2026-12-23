import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as awsNative from "@pulumi/aws-native";
import { INFRASTRUCTURE_ACCOUNT_ID } from "../../utils/accounts";

// The box the agents' bash tool runs in, in production.
//
// One container image, one AgentCore Runtime, shared by every agent. The image
// is `agents/tools/bash.Dockerfile`: alpine with bash, git and ripgrep and an HTTP
// responder for the AgentCore contract. Nothing in it is agent-specific — the
// checkout is cloned into the session at run time — so a new agent that needs a
// shell needs no change here.
//
// This is the only new infrastructure the bash tool adds: the runtime that serves
// the image and the role it runs as. The ECR repository is made by the deploy
// workflow before this stack runs — AgentCore refuses a runtime whose container
// URI has no image behind it, so the image has to exist first, and a repository a
// stack created in the same apply could never satisfy that. The agent Lambdas
// reach the runtime with two IAM actions, granted in `agentLambdaPolicy`.

/** The runtime name. Also the ECR repository name. */
export const SANDBOX_RUNTIME_NAME = "agent_sandbox";

/**
 * The sandbox's IAM actions, and nothing more.
 *
 * InvokeAgentRuntimeCommand runs a command in a session; StopRuntimeSession
 * ends it. There is no Bedrock AgentCore invoke-runtime grant: agents run
 * commands, never the container's `/invocations` route, which exists only to
 * satisfy the contract.
 *
 * Scoped to the runtime ARN by the caller. No wildcard: `bedrock-agentcore:*`
 * would match the workbench's web-search tool and every other runtime in the
 * account.
 */
export const SANDBOX_ACTIONS = [
  "bedrock-agentcore:InvokeAgentRuntimeCommand",
  "bedrock-agentcore:StopRuntimeSession",
];

export interface CreateSandboxArgs {
  provider: aws.Provider;
  // The role the provider assumes, so the aws-native provider assumes the same
  // one. deploy.sh disables the default aws provider and each stack's provider
  // does one assume-role hop; the native provider is a separate plugin and
  // cannot reuse the aws one, so it repeats the hop.
  providerRoleName: string;
  // The image tag. A new code artifact is a new image, and the runtime version
  // follows it. The deploy passes the commit sha: with a fixed `latest` the
  // runtime's containerUri never changes, so a Dockerfile edit would push a new
  // image the runtime never picks up.
  imageTag: string;
}

export const createSandbox = (args: CreateSandboxArgs) => {
  const { provider } = args;
  const tag = args.imageTag ?? "latest";

  // The execution role: what AgentCore assumes to run the container. CloudWatch
  // logs to report, and ECR pull for the image itself. Nothing else — the box
  // runs untrusted shell commands, so a credential it holds is a credential a
  // prompt injection can spend.
  const executionRole = new aws.iam.Role(
    `${SANDBOX_RUNTIME_NAME}-role`,
    {
      name: `${SANDBOX_RUNTIME_NAME}-execution`,
      // The SourceAccount/SourceArn conditions are what keep another account
      // from driving this role through the shared service principal: without
      // them any caller of AgentCore could ask it to assume this role.
      assumeRolePolicy: JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Action: "sts:AssumeRole",
            Effect: "Allow",
            Principal: { Service: "bedrock-agentcore.amazonaws.com" },
            Condition: {
              StringEquals: { "aws:SourceAccount": INFRASTRUCTURE_ACCOUNT_ID },
              ArnLike: {
                "aws:SourceArn": `arn:aws:bedrock-agentcore:us-west-2:${INFRASTRUCTURE_ACCOUNT_ID}:runtime/*`,
              },
            },
          },
        ],
      }),
      managedPolicyArns: [
        "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
      ],
    },
    { provider },
  );

  // ECR pull. `GetAuthorizationToken` is account-scoped and ignores a resource
  // ARN; the two layer reads are scoped to this repository.
  const repositoryArn = pulumi.interpolate`arn:aws:ecr:us-west-2:${INFRASTRUCTURE_ACCOUNT_ID}:repository/${SANDBOX_RUNTIME_NAME}`;
  new aws.iam.RolePolicy(
    `${SANDBOX_RUNTIME_NAME}-ecr-pull`,
    {
      name: `${SANDBOX_RUNTIME_NAME}-ecr-pull`,
      role: executionRole.name,
      policy: pulumi
        .all([repositoryArn])
        .apply(([arn]) =>
          JSON.stringify({
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Action: ["ecr:GetAuthorizationToken"],
                Resource: "*",
              },
              {
                Effect: "Allow",
                Action: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
                Resource: [arn],
              },
            ],
          }),
        ),
    },
    { provider },
  );

  // AgentCore Runtime is an AWS Cloud Control resource: the classic `aws`
  // provider has no resource for it, so this one is an `aws-native` resource
  // and needs the aws-native provider. That provider is a different plugin and
  // an `aws.Provider` cannot be handed to it — the engine looks the resource
  // type up in whichever plugin the provider names, and an aws provider has no
  // `bedrockagentcore` types at all.
  const nativeProvider = new awsNative.Provider(`${SANDBOX_RUNTIME_NAME}-native`, {
    region: "us-west-2",
    assumeRole: {
      roleArn: `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/${args.providerRoleName}`,
      sessionName: "pulumi-deploy-infrastructure-native",
    },
    allowedAccountIds: [INFRASTRUCTURE_ACCOUNT_ID],
  });

  const runtime = new awsNative.bedrockagentcore.Runtime(
    SANDBOX_RUNTIME_NAME,
    {
      agentRuntimeName: SANDBOX_RUNTIME_NAME,
      description:
        "The shell an internal agent's bash tool runs in. One session per run, commands through InvokeAgentRuntimeCommand.",
      agentRuntimeArtifact: {
        containerConfiguration: {
          containerUri: pulumi.interpolate`${INFRASTRUCTURE_ACCOUNT_ID}.dkr.ecr.us-west-2.amazonaws.com/${SANDBOX_RUNTIME_NAME}:${tag}`,
        },
      },
      // The stock runtime is ARM64. The sandbox image is built for it.
      cpuConfigurations: [{ architecture: awsNative.bedrockagentcore.RuntimeCpuArchitecture.Arm64 }],
      networkConfiguration: {
        // Public egress: the box clones the repository over GitHub and needs
        // nothing from our VPC. The alternative is a NAT and a security group
        // pinned to GitHub, which is a cost this tool has not earned yet.
        networkMode: awsNative.bedrockagentcore.RuntimeNetworkMode.Public,
      },
      lifecycleConfiguration: {
        // A session is one run. Long enough for the longest agent run (Lambda's
        // 15-minute ceiling is the real cap), short enough that a leaked session
        // is not a bill.
        idleRuntimeSessionTimeout: 900,
        maxLifetime: 3600,
      },
      roleArn: executionRole.arn,
    },
    { provider: nativeProvider },
  );

  return { executionRole, runtime };
};
