import * as pulumi from "@pulumi/pulumi";
import * as aws from "@pulumi/aws";
import {
  INFRASTRUCTURE_ACCOUNT_ID,
  MANAGEMENT_ACCOUNT_ID,
} from "../utils/accounts";

/**
 * Delegate's Bedrock access, in the infrastructure account.
 *
 * Why here and why roles. The Infrastructure SCP (`DenyIamUsersAndLongLivedKeys`
 * in `deploy-org/policies.ts`) denies IAM users and long-lived access keys, so
 * there are none. Two roles can invoke only delegate's own application
 * inference profiles, and the callers in the management account assume them to
 * mint short-term Bedrock bearer tokens: the worker task role assumes the
 * reviewer role, the eval CI role assumes the eval role. Nothing Bedrock-shaped
 * is stored in `DELEGATES` or in GitHub secrets.
 *
 * Four application inference profiles, two per role, tagged `service=delegate`
 * and split by `env`, so Bedrock spend shows up in Cost Explorer as delegate's
 * once the `service` and `env` cost allocation tags are activated (a manual
 * step in the management account). Prod and eval cannot invoke each other's
 * profiles, which is what keeps eval spend off the production line.
 *
 * The policy deliberately does not reuse `bedrockInvokeResources` from
 * `utils/bedrock-models.ts`: that list is the workbench's eight models.
 */

const REGION = "us-west-2";

/** The management-account principals the two roles trust, one each. */
export const WORKER_TASK_ROLE_ARN = `arn:aws:iam::${MANAGEMENT_ACCOUNT_ID}:role/delegate-task-role`;
export const EVAL_CI_ROLE_ARN = `arn:aws:iam::${MANAGEMENT_ACCOUNT_ID}:role/github-actions-delegate-eval`;

export const REVIEWER_ROLE_NAME = "delegate-bedrock-reviewer";
export const EVAL_ROLE_NAME = "delegate-bedrock-eval";

/** Logical model names, as the reviewer's `DELEGATE_BEDROCK_PROFILES` keys them. */
export const DELEGATE_MODELS = {
  "claude-opus-5-5": {
    profileSuffix: "opus",
    foundationModelId: "anthropic.claude-opus-5-5",
    // The `global.` system profile, the convention in utils/bedrock-models.ts.
    systemProfileId: "global.anthropic.claude-opus-5-5",
  },
  "claude-sonnet-5-5": {
    profileSuffix: "sonnet",
    foundationModelId: "anthropic.claude-sonnet-5-5",
    systemProfileId: "global.anthropic.claude-sonnet-5-5",
  },
} as const;

export type DelegateModel = keyof typeof DELEGATE_MODELS;
export const DELEGATE_MODEL_NAMES = Object.keys(DELEGATE_MODELS) as DelegateModel[];

export type DelegateEnv = "prod" | "eval";

/**
 * The inference profile's description. Bedrock only accepts
 * `([0-9a-zA-Z:.][ _-]?)+` here, so no commas or other punctuation.
 */
export const profileDescription = (env: DelegateEnv, model: DelegateModel) =>
  `Delegate ${env} ${model} tagged for Cost Explorer.`;

export const profileName = (env: DelegateEnv, model: DelegateModel) =>
  `delegate-${env}-${DELEGATE_MODELS[model].profileSuffix}`;

/** The system profile an application profile copies from, in this account. */
export const systemProfileArn = (model: DelegateModel) =>
  `arn:aws:bedrock:${REGION}:${INFRASTRUCTURE_ACCOUNT_ID}:inference-profile/${DELEGATE_MODELS[model].systemProfileId}`;

/**
 * The foundation model in any region the `global.` profile may route to.
 *
 * Cross-region inference needs this beside the profile, and a request fails
 * if any single destination region is blocked. The region is a wildcard on
 * purpose, as in `bedrockInvokeResources`: the destination set differs per
 * model and AWS may add regions to it, so a region list would drift and fail
 * intermittently while looking like missing model access. The model is the
 * control, and only this role's own two models are named.
 */
export const foundationModelArn = (model: DelegateModel) =>
  `arn:aws:bedrock:*::foundation-model/${DELEGATE_MODELS[model].foundationModelId}`;

export const BEDROCK_INVOKE_ACTIONS = [
  "bedrock:InvokeModel",
  "bedrock:InvokeModelWithResponseStream",
];

const trust = (principalArn: string) => ({
  Version: "2012-10-17",
  Statement: [
    {
      Effect: "Allow",
      Principal: { AWS: principalArn },
      Action: "sts:AssumeRole",
    },
  ],
});

export const reviewerRoleTrust = trust(WORKER_TASK_ROLE_ARN);
export const evalRoleTrust = trust(EVAL_CI_ROLE_ARN);

/**
 * A role's inline policy, from its own two application profile ARNs.
 *
 * Two invoke statements, because Bedrock authorizes an application profile
 * that routes cross-region against the profile, the system profile it copies
 * and the foundation model behind it. `InvokeOwnProfiles` names only the two
 * application profiles, unconditionally. `InvokeBehindOwnProfiles` names the
 * shared system profiles and foundation models, which anyone in the account
 * may share, so it is conditioned on `bedrock:InferenceProfileArn` being one
 * of this role's own application profiles: without that condition a role
 * could call the system profile or the model directly and skip the tagged
 * profile, and with it the cost attribution and the prod/eval split.
 * `CallWithBearerToken` is `*` because that action takes no resource, and
 * bearer tokens, short-term ones included, require it.
 */
export const delegateBedrockPolicy = (
  profileArns: Record<DelegateModel, string>,
) => ({
  Version: "2012-10-17",
  Statement: [
    {
      Sid: "InvokeOwnProfiles",
      Effect: "Allow",
      Action: BEDROCK_INVOKE_ACTIONS,
      Resource: DELEGATE_MODEL_NAMES.map((m) => profileArns[m]),
    },
    {
      Sid: "InvokeBehindOwnProfiles",
      Effect: "Allow",
      Action: BEDROCK_INVOKE_ACTIONS,
      Resource: [
        ...DELEGATE_MODEL_NAMES.map(systemProfileArn),
        ...DELEGATE_MODEL_NAMES.map(foundationModelArn),
      ],
      Condition: {
        StringEquals: {
          "bedrock:InferenceProfileArn": DELEGATE_MODEL_NAMES.map(
            (m) => profileArns[m],
          ),
        },
      },
    },
    {
      Sid: "CallWithBearerToken",
      Effect: "Allow",
      Action: "bedrock:CallWithBearerToken",
      Resource: "*",
    },
  ],
});

export const createDelegateBedrock = ({ provider }: { provider: aws.Provider }) => {
  const profiles = (env: DelegateEnv) =>
    Object.fromEntries(
      DELEGATE_MODEL_NAMES.map((model) => [
        model,
        new aws.bedrock.InferenceProfile(
          `delegate-${env}-${DELEGATE_MODELS[model].profileSuffix}`,
          {
            name: profileName(env, model),
            description: profileDescription(env, model),
            modelSource: { copyFrom: systemProfileArn(model) },
            tags: { service: "delegate", env },
          },
          { provider },
        ),
      ]),
    ) as Record<DelegateModel, aws.bedrock.InferenceProfile>;

  const prod = profiles("prod");
  const evalProfiles = profiles("eval");

  const role = (
    id: string,
    name: string,
    description: string,
    trustDoc: object,
    own: Record<DelegateModel, aws.bedrock.InferenceProfile>,
  ) => {
    const r = new aws.iam.Role(
      id,
      {
        name,
        description,
        assumeRolePolicy: JSON.stringify(trustDoc),
        // maxSessionDuration stays at the default. Both callers are already
        // role sessions, so chaining caps this at an hour regardless, and the
        // worker's 45 minute deadline fits.
      },
      { provider },
    );
    new aws.iam.RolePolicy(
      `${id}Policy`,
      {
        name,
        role: r.name,
        policy: pulumi
          .all(DELEGATE_MODEL_NAMES.map((m) => own[m].arn))
          .apply((arns) =>
            JSON.stringify(
              delegateBedrockPolicy(
                Object.fromEntries(
                  DELEGATE_MODEL_NAMES.map((m, i) => [m, arns[i]]),
                ) as Record<DelegateModel, string>,
              ),
            ),
          ),
      },
      { provider },
    );
    return r;
  };

  const reviewerRole = role(
    "delegateBedrockReviewer",
    REVIEWER_ROLE_NAME,
    "Invokes delegate's prod Bedrock profiles. Assumed only by the worker task role, to mint short-term bearer tokens.",
    reviewerRoleTrust,
    prod,
  );
  const evalRole = role(
    "delegateBedrockEval",
    EVAL_ROLE_NAME,
    "Invokes delegate's eval Bedrock profiles. Assumed only by github-actions-delegate-eval, to mint short-term bearer tokens.",
    evalRoleTrust,
    evalProfiles,
  );

  const arnMap = (p: Record<DelegateModel, aws.bedrock.InferenceProfile>) =>
    Object.fromEntries(DELEGATE_MODEL_NAMES.map((m) => [m, p[m].arn])) as Record<
      DelegateModel,
      pulumi.Output<string>
    >;

  return {
    reviewerRole,
    evalRole,
    prodProfiles: arnMap(prod),
    evalProfiles: arnMap(evalProfiles),
  };
};
