import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import * as esbuild from "esbuild";
import { join } from "node:path";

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

/** The one secret every agent shares: the Fireworks key the framework's model resolver reads. */
export const AGENT_SHARED_SECRET_NAME = "agent-model-key";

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
 * The function role's whole inline policy.
 *
 * No Bedrock grant. The agents run on Fireworks (`agents/example/agent.ts`), and
 * a wildcard grant over the inference-profile namespace would match Delegate's
 * tagged production profiles, letting any agent — including one added later by
 * dropping in a directory — spend on them and bypass their cost attribution and
 * prod/eval split. A Bedrock agent gets a grant conditioned on its own profiles,
 * the way `deploy-infrastructure/delegate-bedrock.ts` scopes its roles, and that
 * is a change a reviewer sees rather than an Allow sitting in the ceiling.
 *
 * Deliberately absent for the same reason: the Bedrock AgentCore browser-session
 * actions a browser tool would need. There is no browser tool, and a grant no
 * caller can exercise is permission for nothing.
 */
export const agentLambdaPolicy = (
  bucketArn: string,
  sharedSecretArn: string,
  agentSecretArn: string,
) => ({
  Version: "2012-10-17",
  Statement: [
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
      // The shared model key, and this agent's own secret. Not another agent's:
      // the resource list is two ARNs and nothing else.
      Sid: "ReadAgentSecrets",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [sharedSecretArn, agentSecretArn],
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

  // The one secret every agent shares: the model key the framework reads in
  // `agents/providers.ts` before any agent code runs. Filled by hand, the way
  // the swarm's secret is: Pulumi creates the name, a person sets the value.
  const modelKey = new aws.secretsmanager.Secret(
    "agentModelKey",
    {
      name: AGENT_SHARED_SECRET_NAME,
      description:
        "The model key every agent shares: FIREWORKS_API_KEY. Filled by hand.",
    },
    { provider, protect: true },
  );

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
          .all([runs.arn, modelKey.arn, agentSecret.arn])
          .apply(([bucketArn, sharedSecretArn, agentSecretArn]) =>
            JSON.stringify(agentLambdaPolicy(bucketArn, sharedSecretArn, agentSecretArn)),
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
            // The runtime loader reads the shared model key (FIREWORKS_API_KEY),
            // and an agent's own secret if it fetches one in its tools factory.
            AGENT_MODEL_KEY_SECRET_ARN: modelKey.arn,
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

  return { modelKey, runs, lambdas };
};
