import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { getToken } from "@aws/bedrock-token-generator";

// The parent's half of Bedrock auth.
//
// There is no stored Bedrock key. Each run assumes a role, signs a short-term
// bearer token with the session credentials, and hands the child only that token
// (`AWS_BEARER_TOKEN_BEDROCK`). The role ARN, the task role's own credentials and
// the session's access keys all stay here: the token is the one thing that
// crosses, and it is scoped to Bedrock and expires.
//
// Assuming a role with credentials that are themselves a role session is role
// chaining, which AWS caps at one hour. That is why the worker deadline has to
// stay under it (`assertDeadlineFitsRoleChain`).

export const BEDROCK_TOKEN_REGION = "us-west-2";
export const ROLE_CHAIN_SECONDS = 3600;

type Assume = Pick<STSClient, "send">;

export type MintDeps = {
  sts?: Assume;
  getToken?: typeof getToken;
};

/** STS session names allow `[\w+=,.@-]`, 2 to 64 characters. */
const sessionNameOf = (name: string): string => name.replace(/[^\w+=,.@-]/g, "-").slice(0, 64).padEnd(2, "-");

/**
 * A Bedrock bearer token minted from an assumed-role session. Rejects when STS
 * does, or when it returns no credentials; the caller fails the run before the
 * child spawns.
 */
export const mintBedrockToken = async (
  roleArn: string,
  sessionName: string,
  deps: MintDeps = {},
): Promise<string> => {
  const sts = deps.sts ?? new STSClient({ region: BEDROCK_TOKEN_REGION });
  const out = await sts.send(
    new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: sessionNameOf(sessionName),
      DurationSeconds: ROLE_CHAIN_SECONDS,
    }),
  );
  const c = out.Credentials;
  if (c?.AccessKeyId === undefined || c.SecretAccessKey === undefined || c.SessionToken === undefined) {
    throw new Error("STS AssumeRole returned no credentials");
  }
  return (deps.getToken ?? getToken)({
    credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
    region: BEDROCK_TOKEN_REGION,
    expiresInSeconds: ROLE_CHAIN_SECONDS,
  });
};

/**
 * Startup check: a run that can outlive the chained session (one hour) would
 * start failing mid-review, so refuse to start. Only applies when the role ARN
 * is set; nothing changes while it is not.
 */
export const assertDeadlineFitsRoleChain = (deadlineMs: number, env: NodeJS.ProcessEnv = process.env): void => {
  if (!env.DELEGATE_BEDROCK_ROLE_ARN) return;
  if (deadlineMs >= ROLE_CHAIN_SECONDS * 1000) {
    throw new Error(
      `AGENT_DEADLINE_MS (${deadlineMs}) must be under ${ROLE_CHAIN_SECONDS * 1000} when DELEGATE_BEDROCK_ROLE_ARN is set: role chaining caps the Bedrock session at one hour`,
    );
  }
};
