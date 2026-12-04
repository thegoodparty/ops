/**
 * One Bedrock call from the eval's own credentials, run by delegate-eval.yml
 * before main's replay.
 *
 * It goes the way a replayed review will: assume `DELEGATE_BEDROCK_ROLE_ARN`
 * and mint a short-term token (`mintBedrockToken`, as `reviewPass` does), then
 * ask the eval Sonnet profile from `DELEGATE_BEDROCK_PROFILES` for two tokens.
 * A failure names the stage that failed and exits non-zero. Nothing here
 * prints the token or a credential.
 */
import { BEDROCK_TOKEN_REGION, mintBedrockToken } from "../../framework/bedrock-token";

const PROBE_MODEL = "claude-sonnet-5-5";

export const converseUrl = (profileArn: string, region = BEDROCK_TOKEN_REGION): string =>
  `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(profileArn)}/converse`;

export const profileFor = (raw: string | undefined, model: string): string => {
  const map = JSON.parse(raw ?? "{}") as Record<string, unknown>;
  const arn = map[model];
  if (typeof arn !== "string" || arn === "") {
    throw new Error(`DELEGATE_BEDROCK_PROFILES has no profile for ${model}`);
  }
  return arn;
};

const main = async (): Promise<void> => {
  const roleArn = process.env.DELEGATE_BEDROCK_ROLE_ARN;
  if (!roleArn) throw new Error("DELEGATE_BEDROCK_ROLE_ARN is not set");
  const profileArn = profileFor(process.env.DELEGATE_BEDROCK_PROFILES, PROBE_MODEL);

  let token: string;
  try {
    token = await mintBedrockToken(roleArn, "eval-bedrock-check");
  } catch (err) {
    throw new Error(`token mint failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const res = await fetch(converseUrl(profileArn), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      messages: [{ role: "user", content: [{ text: "Say ok" }] }],
      inferenceConfig: { maxTokens: 2 },
    }),
  });
  if (!res.ok) {
    // The body is Bedrock's error message, not an echo of the request.
    throw new Error(`converse on the eval ${PROBE_MODEL} profile returned ${res.status}: ${await res.text()}`);
  }
  console.log(`Bedrock: minted a token and the eval ${PROBE_MODEL} profile answered.`);
};

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(`Bedrock check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
