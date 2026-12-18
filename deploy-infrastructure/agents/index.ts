import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as esbuild from "esbuild";
import { join } from "node:path";
import { INFRASTRUCTURE_ACCOUNT_ID } from "../../utils/accounts";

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

export const AGENT_RUNS_BUCKET = "goodparty-agent-runs";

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
export const agentLambdaPolicy = (bucketArn: string, agentSecretArn: string) => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "InvokeAgentModels",
      Effect: "Allow",
      Action: AGENT_BEDROCK_ACTIONS,
      Resource: agentBedrockResources(),
    },
    {
      Sid: "ReadWriteRunRecords",
      Effect: "Allow",
      Action: ["s3:PutObject", "s3:GetObject"],
      Resource: [`${bucketArn}/*`],
    },
    {
      Sid: "ListRunRecords",
      Effect: "Allow",
      Action: ["s3:ListBucket"],
      Resource: [bucketArn],
    },
    {
      // This agent's own secret only: the resource list is one ARN.
      Sid: "ReadAgentSecret",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [agentSecretArn],
    },
  ],
});

export interface CreateAgentsArgs {
  provider: aws.Provider;
  // The bundled handler `npm run build:agents` writes. A zip the Lambda runs from.
  code?: pulumi.asset.Archive;
  // The repo root, for the bundle when `code` is not supplied. A test passes its own.
  root?: string;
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

  // One bucket for every agent's run record, keyed by agent and run, so a verdict
  // and its transcript are found together. This account has no other S3 usage, so
  // the name does not need a stack suffix to be unique.
  const runs = new aws.s3.Bucket(
    "agent-runs",
    {
      bucket: AGENT_RUNS_BUCKET,
      forceDestroy: false,
    },
    { provider },
  );

  new aws.s3.BucketPublicAccessBlock(
    "agent-runs-pab",
    {
      bucket: runs.id,
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    },
    { provider },
  );

  new aws.s3.BucketLifecycleConfiguration(
    "agent-runs-lifecycle",
    {
      bucket: runs.id,
      rules: [
        {
          id: "expire-run-records",
          status: "Enabled",
          filter: {},
          // A quarter is long enough for a bug rotation's memory and short enough
          // that the bucket does not become an archive nobody owns.
          expiration: { days: 90 },
          abortIncompleteMultipartUpload: { daysAfterInitiation: 1 },
        },
      ],
    },
    { provider },
  );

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

    const agentSecret = new aws.secretsmanager.Secret(
      `agent-${agentId}-secret`,
      {
        name: agentSecretName(agentId),
        description: `Secret only the ${agentId} agent reads. Filled by hand.`,
      },
      { provider, protect: true },
    );

    const rolePolicy = new aws.iam.RolePolicy(
      `agent-${agentId}-policy`,
      {
        name: agentFunctionName(agentId),
        role: role.name,
        policy: pulumi
          .all([runs.arn, agentSecret.arn])
          .apply(([bucketArn, agentSecretArn]) =>
            JSON.stringify(agentLambdaPolicy(bucketArn, agentSecretArn)),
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
            // The container filesystem is read-only except /tmp.
            HOME: "/tmp",
            AGENT_RUN_RECORD_DIR: "/tmp/agent-runs",
            AGENT_RUN_RECORD_BUCKET: runs.bucket,
            // The agent's own secret, read into the environment before the run.
            AGENT_SECRET_ARN: agentSecret.arn,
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

  return { runs, lambdas };
};
