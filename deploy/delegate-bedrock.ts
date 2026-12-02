import { INFRASTRUCTURE_ACCOUNT_ID } from "../utils/accounts";

/**
 * What the management-account side (`deploy/`) knows about delegate's Bedrock
 * access, which lives in the infrastructure account
 * (`deploy-infrastructure/delegate-bedrock.ts`).
 *
 * Module constants rather than a `StackReference`, for the reason under
 * "Cross-project dependencies" in `docs/workbench-account.md`. The role names
 * are fixed, so their ARNs are constants that can be written before the
 * infrastructure stack applies. The profile ARNs are not: Bedrock assigns each
 * application inference profile a random id when it is created.
 * `deploy-infrastructure/delegate-bedrock.test.ts` pins the two role names
 * against the infrastructure side, so a rename there fails a test here.
 */
const infrastructureRoleArn = (name: string) =>
  `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/${name}`;

export const DELEGATE_BEDROCK_REVIEWER_ROLE_NAME = "delegate-bedrock-reviewer";
export const DELEGATE_BEDROCK_EVAL_ROLE_NAME = "delegate-bedrock-eval";

/** Assumed by the worker task role to mint a short-term Bedrock bearer token. */
export const DELEGATE_BEDROCK_REVIEWER_ROLE_ARN = infrastructureRoleArn(
  DELEGATE_BEDROCK_REVIEWER_ROLE_NAME,
);

/** Assumed by `github-actions-delegate-eval`. */
export const DELEGATE_BEDROCK_EVAL_ROLE_ARN = infrastructureRoleArn(
  DELEGATE_BEDROCK_EVAL_ROLE_NAME,
);

/**
 * Logical model name to prod application inference profile ARN.
 *
 * Fill after the first apply of `organization/infrastructure/main`, from its
 * `delegateBedrockProdProfiles` output. Until then it is empty and the worker
 * task definition carries no Bedrock environment at all (see
 * `delegateBedrockEnvironment`), so the first `deploy/` apply after this
 * merges is safe to run before the infrastructure stack has one.
 *
 * Expected shape, with the real ids in place of the placeholders:
 *
 *   "claude-opus-5-5":   arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/<id>
 *   "claude-sonnet-5-5": arn:aws:bedrock:us-west-2:394495727159:application-inference-profile/<id>
 */
export const DELEGATE_BEDROCK_PROD_PROFILES: Record<string, string> = {};

/**
 * The two plain (non-secret) environment entries for the worker container.
 *
 * Both or neither: a role ARN without profiles, or the reverse, is a half
 * configuration the reviewer would fail on at runtime rather than at deploy.
 */
export const delegateBedrockEnvironment = (
  profiles: Record<string, string> = DELEGATE_BEDROCK_PROD_PROFILES,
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
      ];
