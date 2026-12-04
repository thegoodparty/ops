/**
 * The keys the `DELEGATES` secret is expected to hold.
 *
 * This is the source of truth for the `secrets` list on the `agent` container.
 * It is declared in the repo rather than read from the live secret so that a
 * `pulumi preview` never needs `secretsmanager:GetSecretValue`; see
 * `docs/pr-previews.md`, step 3. `delegate/.env.example` mirrors this list, and
 * adding or removing a key is now a reviewed change here instead of a silent
 * edit to the secret that changes the task definition on the next deploy.
 *
 * `check-secret-keys.ts` checks the live secret against this list on apply, and
 * `index.ts` passes it to `createWorker`.
 */
export const DELEGATE_SECRET_KEYS = [
  // Anthropic. Stays until the Bedrock cutover is complete (ENG-11805 task 12).
  "ANTHROPIC_API_KEY",

  // Fireworks, the `delegate-reviewer` key. `delegate/review/run.ts` passes it
  // to the child through `agentEnv`, so any agent can be pointed at
  // `fireworks:<model>`. Nothing uses it until one is.
  "FIREWORKS_API_KEY",

  // Verifies GitHub webhook deliveries in the Lambda.
  "GITHUB_WEBHOOK_SECRET",

  // GitHub App (delegate-reviewer). pr-reviewer runs entirely as this App:
  // checkout, review, and status. Read by `worker/github-auth.ts`;
  // pr-reviewer exits at boot without it.
  "REVIEWER_APP_PRIVATE_KEY",
] as const;

/** Keys declared here but absent from the live secret, and vice versa. */
export interface DelegateSecretKeyDiff {
  missing: string[];
  extra: string[];
}

/**
 * Compare the keys actually in the live secret against the declared list.
 *
 * Pure so it can be tested without AWS; `check-secret-keys.ts` turns the result
 * into an exit code.
 */
export const diffDelegateSecretKeys = (
  actual: readonly string[]
): DelegateSecretKeyDiff => {
  const declared = new Set<string>(DELEGATE_SECRET_KEYS);
  const present = new Set(actual);

  return {
    missing: DELEGATE_SECRET_KEYS.filter((key) => !present.has(key)),
    extra: actual.filter((key) => !declared.has(key)),
  };
};
