import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import { INFRASTRUCTURE_ACCOUNT_ID } from "../../utils/accounts";

export interface WorkerConfig {
  imageUri: string;
  secretArn: string;
  secretKeys: string[];
  subnetIds: string[];
  securityGroupIds: string[];
}

/**
 * What the management-account side (`deploy/`) knows about delegate's Bedrock
 * access, which lives in the infrastructure account
 * (`deploy-infrastructure/delegate-bedrock.ts`).
 *
 * Module constants rather than a `StackReference`, for the reason under
 * "Cross-project dependencies" in `docs/workbench-account.md`. The role name
 * is fixed, so its ARN is a constant that can be written before the
 * infrastructure stack applies. The profile ARNs are not: Bedrock assigns each
 * application inference profile a random id when it is created.
 * `deploy-infrastructure/delegate-bedrock.test.ts` pins the role name against
 * the infrastructure side, so a rename there fails a test here.
 *
 * These live in this file, not a separate module, on purpose: `worker.ts` is
 * human-owned in CODEOWNERS, and the reviewer role ARN it may assume and the
 * environment it hands the worker are the reviewer's own authority. A
 * de-owned file defining them would let a bot-approved PR re-point it.
 */
export const DELEGATE_BEDROCK_REVIEWER_ROLE_NAME = "delegate-bedrock-reviewer";

/** Assumed by the worker task role to mint a short-term Bedrock bearer token. */
export const DELEGATE_BEDROCK_REVIEWER_ROLE_ARN = `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/${DELEGATE_BEDROCK_REVIEWER_ROLE_NAME}`;

/**
 * Logical model name to prod application inference profile ARN.
 *
 * From the `delegateBedrockProdProfiles` output of
 * `organization/infrastructure/main`, first applied 2026-12-02
 * (`delegate-prod-opus` and `delegate-prod-sonnet`). If those profiles are ever
 * replaced, their ids change and these must be updated to match: the reviewer
 * role's policy names the new ARNs, so a stale entry fails as AccessDenied.
 *
 * Setting these also sets `DELEGATE_BEDROCK_ROLE_ARN` on the worker (see
 * `delegateBedrockEnvironment`), so every review mints a Bedrock token before
 * it starts. Model keys with no `bedrock:` prefix still go to Anthropic direct.
 */
export const DELEGATE_BEDROCK_PROD_PROFILES: Record<string, string> = {
  "claude-opus-5-5": "arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/58g17sds0e9e",
  "claude-sonnet-5-5": "arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/pvfn734ocgw3",
};

/**
 * The repos whose reviews run on Bedrock, read by `bedrockReviewFor` in
 * `delegate/agents/pr-reviewer.ts`: a comma-separated list of `owner/repo`, or
 * `*`. Every other repo stays on Anthropic. Ops goes first because it is the
 * smallest stream of reviews and the one we watch most closely; the full evals on
 * #690 put Bedrock level with Anthropic on average, with a few answers a run that
 * need production's repair turn. Widening it, or emptying it to turn Bedrock off,
 * is a change to this line and a deploy.
 */
export const DELEGATE_BEDROCK_REPOS = "thegoodparty/ops";

/**
 * The plain (non-secret) environment entries for the worker container.
 *
 * All or none: a role ARN without profiles, or the reverse, is a half
 * configuration the reviewer would fail on at runtime rather than at deploy, and
 * the repo list means nothing without both.
 */
export const delegateBedrockEnvironment = (
  profiles: Record<string, string> = DELEGATE_BEDROCK_PROD_PROFILES,
  repos: string = DELEGATE_BEDROCK_REPOS,
): { name: string; value: string }[] =>
  Object.keys(profiles).length === 0
    ? []
    : [
        {
          name: "DELEGATE_BEDROCK_ROLE_ARN",
          value: DELEGATE_BEDROCK_REVIEWER_ROLE_ARN,
        },
        {
          name: "DELEGATE_BEDROCK_PROFILES",
          value: JSON.stringify(profiles),
        },
        {
          name: "DELEGATE_BEDROCK_REPOS",
          value: repos,
        },
      ];

// The task role's inline policy, kept pure so a test can read its statements.
// No `bedrock:*` action: the reviewer reaches Bedrock only by assuming the
// role in the infrastructure account and handing the child a short-term bearer
// token, so the child never sees AWS credentials.
export const workerTaskRolePolicy = {
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Action: [
        "ssmmessages:OpenDataChannel",
        "ssmmessages:OpenControlChannel",
        "ssmmessages:CreateDataChannel",
        "ssmmessages:CreateControlChannel",
      ],
      Resource: ["*"],
    },
    {
      Sid: "ReviewBucketObjects",
      Effect: "Allow",
      Action: ["s3:PutObject", "s3:GetObject", "s3:GetObjectVersion", "s3:DeleteObject"],
      Resource: ["arn:aws:s3:::delegate-reviews/*"],
    },
    {
      Sid: "ReviewBucketList",
      Effect: "Allow",
      Action: ["s3:ListBucket"],
      Resource: ["arn:aws:s3:::delegate-reviews"],
    },
    {
      Sid: "AssumeDelegateBedrockReviewer",
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Resource: DELEGATE_BEDROCK_REVIEWER_ROLE_ARN,
    },
  ],
};

export const createWorker = (config: WorkerConfig) => {
  const cluster = new aws.ecs.Cluster("agentCluster", {
    name: "delegate-cluster",
    settings: [{ name: "containerInsights", value: "enabled" }],
  });

  const logGroup = new aws.cloudwatch.LogGroup("agentLogGroup", {
    name: "/aws/ecs/delegate",
    retentionInDays: 30,
  });

  const executionRole = new aws.iam.Role("agentExecutionRole", {
    name: "delegate-execution-role",
    assumeRolePolicy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRole",
          Effect: "Allow",
          Principal: { Service: "ecs-tasks.amazonaws.com" },
        },
      ],
    }),
    managedPolicyArns: [
      "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
    ],
    inlinePolicies: [
      {
        name: "secrets",
        policy: pulumi.jsonStringify({
          Version: "2012-10-17",
          Statement: [
            {
              Effect: "Allow",
              Action: ["secretsmanager:GetSecretValue"],
              Resource: [config.secretArn],
            },
          ],
        }),
      },
    ],
  });

  const reviewsBucket = new aws.s3.BucketV2("reviewsBucket", {
    bucket: "delegate-reviews",
  });

  new aws.s3.BucketVersioningV2("reviewsBucketVersioning", {
    bucket: reviewsBucket.id,
    versioningConfiguration: { status: "Enabled" },
  });

  new aws.s3.BucketPublicAccessBlock("reviewsBucketPublicAccess", {
    bucket: reviewsBucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });

  new aws.s3.BucketServerSideEncryptionConfigurationV2("reviewsBucketEncryption", {
    bucket: reviewsBucket.id,
    rules: [
      {
        applyServerSideEncryptionByDefault: { sseAlgorithm: "AES256" },
      },
    ],
  });

  const taskRole = new aws.iam.Role("agentTaskRole", {
    name: "delegate-task-role",
    assumeRolePolicy: JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Action: "sts:AssumeRole",
          Effect: "Allow",
          Principal: { Service: "ecs-tasks.amazonaws.com" },
        },
      ],
    }),
    // Empty, not omitted: omitting it leaves existing attachments in place.
    managedPolicyArns: [],
    inlinePolicies: [
      {
        name: "inline",
        policy: JSON.stringify(workerTaskRolePolicy),
      },
    ],
  });

  const taskDefinition = new aws.ecs.TaskDefinition("agentTaskDef", {
    family: "delegate",
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "1024",
    memory: "4096",
    executionRoleArn: executionRole.arn,
    taskRoleArn: taskRole.arn,
    runtimePlatform: {
      cpuArchitecture: "X86_64",
      operatingSystemFamily: "LINUX",
    },
    containerDefinitions: pulumi.jsonStringify([
      {
        name: "agent",
        image: config.imageUri,
        cpu: 1024,
        memory: 4096,
        essential: true,
        environment: [
          { name: "AWS_DEFAULT_REGION", value: "us-west-2" },
          { name: "REVIEW_BUCKET", value: "delegate-reviews" },
          // Enforce: the gate approves only when the deterministic checks pass
          // (a plan merged to `main`, a binding to it, no `docs/` in the diff)
          // and every changed path is unowned in `CODEOWNERS` on `main`. In this
          // repo that is the four Pulumi trees, minus the carve-out that keeps
          // this file and the rest of the reviewer's logic and authority
          // human-owned; everywhere else the verdict is a comment exactly as it
          // was in shadow. The default in code stays `off` (decision 13); see
          // `docs/plan-gated-merges.md`.
          { name: "DELEGATE_GATING_MODE", value: "enforce" },
          // The image tag is the ops commit; the review record stores it as
          // agentVersion so evals can name the variant that produced a review.
          { name: "AGENT_VERSION", value: config.imageUri.split(":").pop() ?? "unknown" },
          // Not secrets: the reviewer role to assume for a Bedrock bearer
          // token, and the prod profile map from `DELEGATE_BEDROCK_PROD_PROFILES`.
          ...delegateBedrockEnvironment(),
        ],
        secrets: config.secretKeys.sort().map((key) => ({
          name: key,
          valueFrom: `${config.secretArn}:${key}::`,
        })),
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": logGroup.name,
            "awslogs-region": "us-west-2",
            "awslogs-stream-prefix": "agent",
          },
        },
        linuxParameters: { initProcessEnabled: true },
      },
    ]),
  });

  return {
    cluster,
    taskDefinition,
    logGroup,
    subnetIds: config.subnetIds,
    securityGroupIds: config.securityGroupIds,
  };
};
