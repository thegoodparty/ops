import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { INFRASTRUCTURE_ACCOUNT_ID } from "../../utils/accounts";
import { SANDBOX_ACTIONS } from "./sandbox";

// The internal agents, deployed into the infrastructure account.
//
// One Lambda per agent, discovered from `agents/` at deploy time rather than
// listed here. An agent is a directory holding an `agent.ts`, which is the same
// rule `agents/codegen.ts` uses to build the registry, so the deploy and the
// registry cannot disagree about what an agent is. What still brings a person
// here is a new *set of permissions*: a source the account cannot already reach.
//
// The functions run from a zip archive of the bundle `npm run build:agents`
// writes, built into the Pulumi asset the way `sheriff-lambda.ts` builds its
// handler. The shared repo tools are pure JavaScript (`isomorphic-git`, `fs`), so
// the stock Node runtime needs no `git` binary and there is no container image.
//
// Every resource takes `provider` explicitly, like the rest of this tree:
// `deploy.sh` disables the default provider, so a resource that omits it fails
// the apply rather than landing in the management account.

/** The per-agent secret holding whatever that agent alone needs, named `agent-<id>`. */
export const agentSecretName = (agentId: string) => `agent-${agentId}`;

export const agentFunctionName = (agentId: string) => `agent-${agentId}`;

// An agent is a directory holding an `agent.ts`, read from the checkout at deploy
// time. Sorted so two deploys of the same tree create resources in the same order.
export const agentIds = (root: string): string[] => {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => existsSync(join(root, entry.name, "agent.ts")))
    .map((entry) => entry.name)
    .sort();
};

/**
 * The foundation models and inference profiles an agent may invoke.
 *
 * This is the whole allowlist, and it is deliberately narrow: a wildcard over
 * the inference-profile namespace would match Delegate's tagged production
 * profiles (`deploy-infrastructure/delegate-bedrock.ts`), letting an agent spend
 * on them and skip their cost attribution and prod/eval split. Every entry is a
 * `global.` cross-region profile plus the foundation model behind it, because a
 * cross-region profile authorizes against both and a request fails if either is
 * missing.
 */
export const AGENT_BEDROCK_MODELS = [
  { id: "anthropic.claude-opus-5-5", invokeId: "global.anthropic.claude-opus-5-5" },
  { id: "anthropic.claude-sonnet-5-5", invokeId: "global.anthropic.claude-sonnet-5-5" },
] as const;

export const AGENT_BEDROCK_ACTIONS = [
  "bedrock:InvokeModel",
  "bedrock:InvokeModelWithResponseStream",
];

export const agentBedrockResources = (): string[] => [
  ...AGENT_BEDROCK_MODELS.map(
    (m) => `arn:aws:bedrock:*::foundation-model/${m.id}`,
  ),
  ...AGENT_BEDROCK_MODELS.map(
    (m) => `arn:aws:bedrock:*:${INFRASTRUCTURE_ACCOUNT_ID}:inference-profile/${m.invokeId}`,
  ),
];

/**
 * The function role's whole inline policy.
 *
 * Bedrock invoke is scoped to `AGENT_BEDROCK_MODELS` and nothing wider, and the
 * function's own role is the model credential: there is no model-key secret,
 * which is one less thing to fill and rotate. The agent's own secret is deleted
 * by nothing here; a separate `agent-<id>` secret carries whatever that agent's
 * tools alone need, and this role can read that and no other agent's.
 *
 * Deliberately absent: the Bedrock AgentCore browser-session actions a browser
 * tool would need. There is no browser tool, and a grant no caller can exercise
 * is permission for nothing.
 */
export const agentLambdaPolicy = (agentSecretArn: string, sandboxRuntimeArn?: string) => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "InvokeAgentModels",
      Effect: "Allow",
      Action: AGENT_BEDROCK_ACTIONS,
      Resource: agentBedrockResources(),
    },
    {
      // This agent's own secret only: the resource list is one ARN.
      Sid: "ReadAgentSecret",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [agentSecretArn],
    },
    {
      // The inference proxy verifies a JWT against the issuer's JWKS.
      // `sts:GetWebIdentityToken` is how this function obtains one; the
      // token's sub is this role's ARN, which is what the proxy's
      // `agent-<id>` role in `deploy-workbench/bifrost/inference-identities.jsonc`
      // matches. A new agent needs its own role entry there, or every run is a
      // 403 unknown-identity.
      Sid: "MintBifrostKey",
      Effect: "Allow",
      Action: ["sts:GetWebIdentityToken"],
      // The only resource this action evaluates against is the caller's own
      // account: `arn:aws:sts::<account>:self`.
      Resource: [`arn:aws:sts::${INFRASTRUCTURE_ACCOUNT_ID}:self`],
    },
    // The bash tool's box: run a command in a session and end the session.
    // There is deliberately no `bedrock-agentcore:InvokeAgentRuntime`: commands
    // arrive through the command API, and the container's `/invocations` route
    // exists only to satisfy AgentCore's contract. Scoped to the one runtime
    // ARN, because a wildcard would match every runtime in the account.
    ...(sandboxRuntimeArn
      ? [
          {
            Sid: "RunSandboxCommands",
            Effect: "Allow",
            // One list, shared with the deploy test: the constant is what the
            // test asserts on, so the policy cannot drift from it.
            Action: [...SANDBOX_ACTIONS],
            // The runtime ARN and its DEFAULT endpoint: the authorization
            // reference lists `runtime` and `runtime-endpoint` for both actions,
            // and there is no `runtime-session` resource type. The command call
            // sends no qualifier, so it authorizes against .../runtime-endpoint/DEFAULT.
            Resource: [sandboxRuntimeArn, `${sandboxRuntimeArn}/runtime-endpoint/*`],
          },
        ]
      : []),
  ],
});

export interface CreateAgentsArgs {
  provider: aws.Provider;
  // The bundled handler `npm run build:agents` writes. A zip the Lambda runs from.
  code?: pulumi.asset.Archive;
  // The repo root, for the bundle when `code` is not supplied. A test passes its own.
  root?: string;
  // The ARN of the AgentCore Runtime the bash tool runs in. When set, each
  // agent's role may run commands in it and end its sessions, and
  // AGENT_SANDBOX_RUNTIME_ARN reaches the function so `prepare` picks the
  // AgentCore backend over docker. Unset is the docker backend, which is what a
  // developer and the eval job use.
  sandboxRuntimeArn?: pulumi.Input<string>;
}

// The agents' Lambda bundle, built from `dist/agent-lambda/handler.js` the way
// `sheriff-lambda.ts` builds its handler into a Pulumi asset: no separate upload
// step, and no container image. The file is what `npm run build:agents` writes.
export const buildAgentsCode = (
  root: string = join(__dirname, "..", ".."),
): pulumi.asset.FileArchive => {
  const bundle = join(root, "dist", "agent-lambda");
  if (!existsSync(join(bundle, "handler.js"))) {
    throw new Error(
      "dist/agent-lambda/handler.js is missing; run `npm run build:agents` before evaluating this stack",
    );
  }
  return new pulumi.asset.FileArchive(bundle);
};

export const createAgents = (args: CreateAgentsArgs) => {
  const { provider } = args;
  const root = args.root ?? join(__dirname, "..", "..");
  const ids = agentIds(join(root, "agents"));
  const code = args.code ?? buildAgentsCode(root);

  const lambdas = ids.map((agentId) => {
    const logGroup = new aws.cloudwatch.LogGroup(
      `agent-${agentId}-logs`,
      {
        name: `/aws/lambda/${agentFunctionName(agentId)}`,
        retentionInDays: 30,
      },
      { provider },
    );

    const role = new aws.iam.Role(
      `agent-${agentId}-role`,
      {
        name: agentFunctionName(agentId),
        assumeRolePolicy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Action: "sts:AssumeRole",
              Effect: "Allow",
              Principal: { Service: "lambda.amazonaws.com" },
            },
          ],
        }),
        managedPolicyArns: [
          "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
        ],
      },
      { provider },
    );

    // Removed from the program when an agent directory is removed, and that is a
    // normal edit. `protect` would make `pulumi up` refuse to delete it and so
    // fail every deploy of this shared stack (DNS, sheriff, group sync, swarm);
    // `retainOnDelete` keeps the hand-filled value in AWS without blocking it,
    // the same trade `agent-swarm.ts` makes for its data volume.
    const agentSecret = new aws.secretsmanager.Secret(
      `agent-${agentId}-secret`,
      {
        name: agentSecretName(agentId),
        description: `Secret only the ${agentId} agent reads. Filled by hand.`,
      },
      { provider, retainOnDelete: true },
    );

    const rolePolicy = new aws.iam.RolePolicy(
      `agent-${agentId}-policy`,
      {
        name: agentFunctionName(agentId),
        role: role.name,
        policy: pulumi
          .all([agentSecret.arn, args.sandboxRuntimeArn])
          .apply(([agentSecretArn, sandboxRuntimeArn]) =>
            JSON.stringify(agentLambdaPolicy(agentSecretArn, sandboxRuntimeArn)),
          ),
      },
      { provider },
    );

    const fn = new aws.lambda.Function(
      `agent-${agentId}`,
      {
        name: agentFunctionName(agentId),
        role: role.arn,
        runtime: aws.lambda.Runtime.NodeJS22dX,
        handler: "handler.handler",
        code,
        // Lambda's maximum, fifteen minutes, and not a target: a run approaching
        // it is a run whose tools are looping.
        timeout: 900,
        memorySize: 1024,
        // The repository checkout lives in /tmp, and a monorepo at one commit is
        // a few hundred megabytes.
        ephemeralStorage: { size: 2048 },
        environment: {
          variables: {
            // Which agent this function may run. The bundle holds every agent,
            // so without this a payload could name another one and run under
            // this function's role and secret.
            AGENT_ID: agentId,
            // The container filesystem is read-only except /tmp.
            HOME: "/tmp",
            // The agent's own secret, read into the environment before the run.
            AGENT_SECRET_ARN: agentSecret.arn,
            // Set when the sandbox runtime exists. `prepare` reads it to pick the
            // backend; unset means docker, which is only correct off Lambda.
            ...(args.sandboxRuntimeArn
              ? { AGENT_SANDBOX_RUNTIME_ARN: args.sandboxRuntimeArn }
              : {}),
          },
        },
      },
      // The log group and the inline policy must exist before the first
      // invocation, or the first run logs to an implicit group and its
      // permission error is invisible until someone reads a failed run.
      { provider, dependsOn: [logGroup, rolePolicy] },
    );

    new aws.lambda.FunctionEventInvokeConfig(
      `agent-${agentId}-async`,
      {
        // The literal name, not `fn.name`: a name read from the resource is an
        // unknown to anything that excludes the function.
        functionName: agentFunctionName(agentId),
        // A retry would re-run a verdict that already spent money and may already
        // have reported. A failed invocation is a failed invocation.
        maximumRetryAttempts: 0,
        maximumEventAgeInSeconds: 3600,
      },
      // The literal name gives Pulumi no dependency on the function, so
      // `dependsOn` orders it. The name is still the literal so anything that
      // excludes the function can resolve it.
      { provider, dependsOn: [fn] },
    );

    return { agentId, fn, role, logGroup };
  });

  return { lambdas };
};
