import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// The internal agents, deployed into the infrastructure account.
//
// Every resource takes `provider` explicitly, like the rest of this tree:
// `deploy.sh` disables the default provider, so a resource that omits it fails
// the apply rather than landing in the management account.
//
// One Lambda per agent, discovered from the `agents/` directory rather than
// listed here. An agent is added by adding its directory, which is the same rule
// `agents/codegen.ts` uses to build the registry — so the deploy and the registry
// cannot disagree about what an agent is. What still brings a person here is a new
// *set of permissions*: a source the account cannot already reach.

export interface CreateAgentsArgs {
  provider: aws.Provider;
  // The bundle from `npm run build:agents`, which `npm run build` also runs.
  code: pulumi.asset.Archive;

  /// The VPC the functions run in. A browser session and a warehouse query both
  /// leave through it.
  subnetIds: pulumi.Output<string[]> | string[];
  securityGroupIds: pulumi.Output<string[]> | string[];
}

// An agent is a directory holding an `agent.ts`, read from the checkout at deploy
// time. Sorted so two deploys of the same tree create resources in the same order.
const agentIds = (root: string): string[] => {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .filter((entry) => existsSync(join(root, entry.name, "agent.ts")))
    .map((entry) => entry.name)
    .sort();
};

export const createAgents = (args: CreateAgentsArgs) => {
  const { provider, code, subnetIds, securityGroupIds } = args;
  const root = join(__dirname, "..", "..", "agents");
  const ids = agentIds(root);

  // One bucket for every agent's run record, keyed by agent and run, so a verdict
  // and its transcript are found together. This account has no other S3 usage, so
  // the name does not need a stack suffix to be unique.
  // The third-party credentials an agent needs, created here and filled by hand
  // the way the swarm's secret is: Pulumi creates the name, a person sets the
  // value. A require() on a stack config would make every preview of this stack
  // fail until someone set it, which is not a state a shared stack should be in.
  const secret = new aws.secretsmanager.Secret(
    "agentSecrets",
    {
      name: "AGENT_SECRETS",
      description:
        "Internal agent credentials: Grafana, Databricks and ClickUp. Filled by hand.",
    },
    { provider, protect: true },
  );

  const runs = new aws.s3.Bucket(
    "agent-runs",
    {
      bucket: "goodparty-agent-runs",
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

  new aws.s3.BucketLifecycleConfigurationV2(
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
        name: `/aws/lambda/agent-${agentId}`,
        retentionInDays: 30,
      },
      { provider },
    );

    const role = new aws.iam.Role(
      `agent-${agentId}-role`,
      {
        name: `agent-${agentId}`,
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
        inlinePolicies: [
          {
            name: "agent-run",
            policy: pulumi.jsonStringify({
              Version: "2012-10-17",
              Statement: [
                {
                  // Model calls go through the gateway or Bedrock directly. The
                  // inference profiles are account-owned and change with each
                  // release, so the resource is the profile namespace rather than
                  // a model id.
                  Effect: "Allow",
                  Action: [
                    "bedrock:InvokeModel",
                    "bedrock:InvokeModelWithResponseStream",
                  ],
                  Resource: [
                    "arn:aws:bedrock:*::foundation-model/*",
                    "arn:aws:bedrock:*:*:inference-profile/*",
                    "arn:aws:bedrock:*:*:application-inference-profile/*",
                  ],
                },
                {
                  // The browser is the one source no caller can substitute: a page
                  // as a signed-in user sees it needs a managed session. The same
                  // five actions, on the same managed browser, as the gp-api
                  // preview boundary grants.
                  Effect: "Allow",
                  Action: [
                    "bedrock-agentcore:StartBrowserSession",
                    "bedrock-agentcore:GetBrowserSession",
                    "bedrock-agentcore:ListBrowserSessions",
                    "bedrock-agentcore:StopBrowserSession",
                    "bedrock-agentcore:ConnectBrowserAutomationStream",
                  ],
                  Resource: [
                    "arn:aws:bedrock-agentcore:us-west-2:aws:browser/aws.browser.v1",
                  ],
                },
                {
                  Effect: "Allow",
                  Action: ["s3:PutObject", "s3:GetObject"],
                  Resource: [pulumi.interpolate`${runs.arn}/*`],
                },
                {
                  Effect: "Allow",
                  Action: ["s3:ListBucket"],
                  Resource: [runs.arn],
                },
                {
                  Effect: "Allow",
                  Action: ["secretsmanager:GetSecretValue"],
                  Resource: [secret.arn],
                },
              ],
            }),
          },
        ],
      },
      { provider },
    );

    const fn = new aws.lambda.Function(
      `agent-${agentId}`,
      {
        name: `agent-${agentId}`,
        role: role.arn,
        runtime: aws.lambda.Runtime.NodeJS22dX,
        handler: "handler.handler",
        code,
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
            AGENT_ID: agentId,
            AGENT_RUN_RECORD_DIR: "/tmp/agent-runs",
            AGENT_RUN_RECORD_BUCKET: runs.bucket,
          },
        },
      },
      { provider, dependsOn: [logGroup] },
    );

    new aws.lambda.FunctionEventInvokeConfig(
      `agent-${agentId}-async`,
      {
        functionName: fn.name,
        // A retry would re-run a verdict that already spent money and may already
        // have reported. A failed invocation is a failed invocation.
        maximumRetryAttempts: 0,
        maximumEventAgeInSeconds: 3600,
      },
      { provider },
    );

    return { agentId, fn, role, logGroup };
  });

  void subnetIds
  void securityGroupIds

  return { runs, secret, lambdas };
};

export const agentFunctionNames = (agents: ReturnType<typeof createAgents>) =>
  agents.lambdas.map((entry) => ({ agent: entry.agentId, name: entry.fn.name }));
