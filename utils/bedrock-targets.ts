import { INFRASTRUCTURE_ACCOUNT_ID, WORKBENCH_ACCOUNT_ID } from "./accounts";
import { type BedrockModel, WORKBENCH_MODELS } from "./bedrock-models";

/**
 * The accounts `scripts/enable-bedrock-models.ts` can subscribe, and to what.
 *
 * Subscribing is per account: an agreement in one account does nothing for
 * another, so each account that invokes a Marketplace model needs its own run.
 * The workbench was the only such account until delegate moved to Bedrock in
 * the infrastructure account (ENG-11805), where Opus 5.5 and Sonnet 5.5 were
 * subscribed by hand on 2026-12-03 because this table did not exist yet.
 *
 * Kept apart from the script so it can be tested: `run-script.ts` imports
 * anything in `scripts/`, so a test file cannot live beside it.
 */
export type BedrockTarget = {
  /** The account the agreements are created in. */
  accountId: string;
  /** What to subscribe. Agreements are per foundation model, so `id` is what counts. */
  models: BedrockModel[];
  /**
   * The role to assume when the ambient credentials are in another account.
   * Only a role that exists and that something is granted to assume belongs
   * here; without one, the script needs ambient credentials in the account.
   */
  deployRoleArn?: string;
};

export const BEDROCK_TARGETS = {
  // The default, and the only target CI runs (`deploy-workbench.yml`). The
  // role is the one `deploy-workbench/index.ts` has its provider assume,
  // granted to CI as `AssumeWorkbenchDeployRole` in
  // `deploy/components/ci-roles/policies.ts`.
  workbench: {
    accountId: WORKBENCH_ACCOUNT_ID,
    models: WORKBENCH_MODELS,
    deployRoleArn: `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/pulumi-deploy`,
  },
  // Delegate's reviewer and eval models. Must match `DELEGATE_MODELS` in
  // `deploy-infrastructure/delegate-bedrock.ts`, which the test pins; that
  // file is not imported here because it loads the Pulumi runtime. The role is
  // the one `deploy-infrastructure/index.ts` assumes on an apply, granted as
  // `AssumeInfrastructureDeployRole` in the same policies file.
  infrastructure: {
    accountId: INFRASTRUCTURE_ACCOUNT_ID,
    models: [
      {
        id: "anthropic.claude-opus-5-5",
        invokeId: "global.anthropic.claude-opus-5-5",
        crossRegion: true,
      },
      {
        id: "anthropic.claude-sonnet-5-5",
        invokeId: "global.anthropic.claude-sonnet-5-5",
        crossRegion: true,
      },
    ],
    deployRoleArn: `arn:aws:iam::${INFRASTRUCTURE_ACCOUNT_ID}:role/pulumi-deploy`,
  },
} satisfies Record<string, BedrockTarget>;

export type BedrockTargetName = keyof typeof BEDROCK_TARGETS;

export const BEDROCK_TARGET_NAMES = Object.keys(
  BEDROCK_TARGETS
) as BedrockTargetName[];

/**
 * Picks the target from `TARGET`, defaulting to the workbench so that CI and
 * every existing invocation behave exactly as before. An unknown name throws
 * rather than falling back: this creates agreements, and a typo should not
 * quietly act on the workbench instead.
 */
export const selectBedrockTarget = (
  value: string | undefined = process.env.TARGET
): { name: BedrockTargetName; target: BedrockTarget } => {
  const name = value?.trim() || "workbench";
  if (!Object.hasOwn(BEDROCK_TARGETS, name)) {
    throw new Error(
      `Unknown TARGET "${name}". Expected one of: ${BEDROCK_TARGET_NAMES.join(", ")}.`
    );
  }
  const key = name as BedrockTargetName;
  return { name: key, target: BEDROCK_TARGETS[key] };
};
