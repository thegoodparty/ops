import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import * as crypto from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
// The functions run from a container image rather than a zip archive. The shared
// repo tools (`agents/tools/repo.ts`) shell out to `git` and `gh`, and the zip
// Node runtime ships neither: `docker run --rm --entrypoint sh
// public.ecr.aws/lambda/nodejs:22 -c 'git --version'` is command not found. An
// image can install them, and `agents/Dockerfile` is what does.
//
// Every resource takes `provider` explicitly, like the rest of this tree:
// `deploy.sh` disables the default provider, so a resource that omits it fails
// the apply rather than landing in the management account.

/** The ECR repository the agent image is pushed into, in this account. */
export const AGENT_IMAGE_REPOSITORY_NAME = "internal-agents";

/** The secret the runtime loader reads, filled by hand. */
export const AGENT_SECRET_NAME = "AGENT_SECRETS";

export const AGENT_RUNS_BUCKET = "goodparty-agent-runs";

export const agentFunctionName = (agentId: string) => `agent-${agentId}`;

/**
 * The image's content inputs, in hash order: the Dockerfile and the bundle
 * `npm run build:agents` writes.
 *
 * The image tag is a digest over these, the same scheme the three Bifrost
 * images use (`deploy-workbench/*-image.ts`): a tag names content rather than a
 * commit, so a deploy of an unchanged image is no change and a `pulumi preview`
 * of a PR that does not change the agent code shows no diff on the functions.
 * The workflow computes the same digest with `cat` and `sha256sum` in the same
 * order. Two places, so a change to this list is a change to the workflow too;
 * the order is the contract and a mismatch tags an image the stack does not
 * resolve.
 */
export const AGENT_IMAGE_CONTENT_INPUTS = [
  "agents/Dockerfile",
  "dist/agent-lambda/handler.js",
] as const;

/**
 * The digest CI tags and pushes, and the tag the functions resolve.
 *
 * Read at deploy time rather than committed, so the build the workflow made
 * before the apply is the content this program hashes. A missing bundle is an
 * error with the command that makes it, not a different tag: an image that was
 * never built must not look like an unchanged deploy.
 */
export const agentImageDigest = (
  root: string = join(__dirname, "..", ".."),
): string => {
  const hash = crypto.createHash("sha256");
  for (const relativePath of AGENT_IMAGE_CONTENT_INPUTS) {
    const full = join(root, relativePath);
    if (!existsSync(full)) {
      throw new Error(
        `${relativePath} is missing; run \`npm run build:agents\` before evaluating this stack`,
      );
    }
    hash.update(readFileSync(full));
  }
  return hash.digest("hex").slice(0, 12);
};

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
 * The Bedrock invoke grant is the inference-profile namespace rather than a
 * model list, because an agent names its own model in its own file and the
 * `global.` profiles it resolves to are account-owned and change with each
 * release. The profiles are scoped to this account; the foundation models are
 * not, because a cross-region profile routes to whichever region the model
 * lives in and AWS may add regions. No agent invokes Bedrock today, so this is
 * the ceiling for a Bedrock agent to be reviewed against, not a grant anything
 * exercises.
 *
 * Deliberately absent: the Bedrock AgentCore browser-session actions a browser
 * tool would need. There is no browser tool, and a grant no caller can exercise
 * is permission for nothing (`docs/internal-agent-framework.md`, "Deliberately
 * not in this plan").
 */
export const agentLambdaPolicy = (bucketArn: string, secretArn: string) => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "InvokeBedrockModels",
      Effect: "Allow",
      Action: [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
      ],
      Resource: [
        "arn:aws:bedrock:*::foundation-model/*",
        `arn:aws:bedrock:*:${INFRASTRUCTURE_ACCOUNT_ID}:inference-profile/*`,
        `arn:aws:bedrock:*:${INFRASTRUCTURE_ACCOUNT_ID}:application-inference-profile/*`,
      ],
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
      Sid: "ReadAgentSecrets",
      Effect: "Allow",
      Action: ["secretsmanager:GetSecretValue"],
      Resource: [secretArn],
    },
  ],
});

export interface CreateAgentsArgs {
  provider: aws.Provider;
  // The repo root: the agents tree is `agents/` under it and the image digest
  // is over files under it. A test passes its own tree.
  root?: string;
}

export const createAgents = (args: CreateAgentsArgs) => {
  const { provider } = args;
  const root = args.root ?? join(__dirname, "..", "..");
  const ids = agentIds(join(root, "agents"));
  const imageTag = agentImageDigest(root);

  const repository = new aws.ecr.Repository(
    "agentImages",
    {
      name: AGENT_IMAGE_REPOSITORY_NAME,
      // Mutable because CI pushes the image unconditionally: the tag is a
      // content digest, so the same content pushed twice is the same image, and
      // a skip path that read "already there" would be a push that did not
      // happen on a run that still went on to apply.
      imageTagMutability: "MUTABLE",
      forceDelete: false,
    },
    { provider },
  );

  // The third-party credentials an agent needs, created here and filled by hand
  // the way the swarm's secret is: Pulumi creates the name, a person sets the
  // value. A require() on a stack config would make every preview of this stack
  // fail until someone set it, which is not a state a shared stack should be in.
  // Protected because the value is set out of band and a replace would lose it.
  const secret = new aws.secretsmanager.Secret(
    "agentSecrets",
    {
      name: AGENT_SECRET_NAME,
      description:
        "Internal agent credentials: Grafana, Databricks, GitHub and ClickUp. Filled by hand as a JSON object of env var name to value.",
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

    const rolePolicy = new aws.iam.RolePolicy(
      `agent-${agentId}-policy`,
      {
        name: agentFunctionName(agentId),
        role: role.name,
        policy: pulumi
          .all([runs.arn, secret.arn])
          .apply(([bucketArn, secretArn]) =>
            JSON.stringify(agentLambdaPolicy(bucketArn, secretArn)),
          ),
      },
      { provider },
    );

    const fn = new aws.lambda.Function(
      `agent-${agentId}`,
      {
        name: agentFunctionName(agentId),
        role: role.arn,
        // The image is `agents/Dockerfile`, built and pushed by
        // `deploy-infrastructure.yml` before the apply that names it here. The
        // command comes from the image's CMD.
        packageType: "Image",
        imageUri: pulumi.interpolate`${repository.repositoryUrl}:${imageTag}`,
        // The asynchronous maximum, and not a target: a run approaching it is a
        // run whose tools are looping. The old fifteen-minute ceiling would have
        // cut a legitimate run, which is why the number is thirty.
        timeout: 900,
        memorySize: 1024,
        // The repository checkout lives in /tmp, and a monorepo at one commit is
        // a few hundred megabytes.
        ephemeralStorage: { size: 2048 },
        environment: {
          variables: {
            // The container filesystem is read-only except /tmp, and git and gh
            // both look at $HOME. Without this a tool that writes a dotfile
            // fails under the runtime user rather than reporting its own error.
            HOME: "/tmp",
            AGENT_RUN_RECORD_DIR: "/tmp/agent-runs",
            AGENT_RUN_RECORD_BUCKET: runs.bucket,
            // The runtime loader's `agents/secrets.ts` reads this secret and
            // nothing else; unset is a no-op, so the name is the whole contract.
            AGENT_SECRETS_ARN: secret.arn,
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
        // The literal name, not `fn.name`: `deploy.sh` holds this and the
        // function out of the first pass while the image repository is created,
        // and an input read from an excluded resource is an unknown the apply
        // cannot resolve.
        functionName: agentFunctionName(agentId),
        // A retry would re-run a verdict that already spent money and may already
        // have reported. A failed invocation is a failed invocation.
        maximumRetryAttempts: 0,
        maximumEventAgeInSeconds: 3600,
      },
      // The literal name gives Pulumi no dependency on the function, so on a
      // first apply it could call PutFunctionEventInvokeConfig before
      // CreateFunction finished and fail with ResourceNotFound. `fn` orders it,
      // and is only read for the dependency (the name above is still the
      // literal, so an excluded function is not an unknown here).
      { provider, dependsOn: [fn] },
    );

    return { agentId, fn, role, logGroup };
  });

  return { repository, runs, secret, lambdas };
};
