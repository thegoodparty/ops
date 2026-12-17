import * as z from "zod";

// The token stays in this module, errors never echo a URL, token or body, and token-shaped text is refused.

const SLACK_POST_URL = "https://slack.com/api/chat.postMessage";
const TIMEOUT_MS = 20_000;
export const MAX_TEXT_LENGTH = 3000;

const SECRET_PATTERNS = [
  /xox[abeoprs]-/,
  /xapp-/,
  /gh[pous]_[A-Za-z0-9]/,
  /github_pat_/,
  /AKIA[0-9A-Z]{16}/,
  /ASIA[0-9A-Z]{16}/,
  /sk-[A-Za-z0-9_-]{20,}/,
  /[sr]k_live_/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\./,
];

const slackResponse = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  ts: z.string().optional(),
  channel: z.string().optional(),
});

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export type Deps = {
  env?: Record<string, string | undefined>;
  fetchFn?: Fetch;
};

export type Finding = {
  channel: string;
  text: string;
  blocks?: object[];
};

const looksLikeSecret = (value: string): boolean =>
  SECRET_PATTERNS.some((pattern) => pattern.test(value));

export const postSecurityFinding = async (
  finding: Finding,
  deps: Deps = {},
): Promise<{ ts: string; channel: string }> => {
  const token = (deps.env ?? process.env).SLACK_BOT_TOKEN;
  if (!token) throw new Error("SLACK_BOT_TOKEN missing");
  if (!finding.channel) throw new Error("security channel missing");
  if (finding.text.length > MAX_TEXT_LENGTH) {
    throw new Error(`text is over ${MAX_TEXT_LENGTH} characters`);
  }
  if (
    looksLikeSecret(finding.text) ||
    looksLikeSecret(JSON.stringify(finding.blocks ?? []))
  ) {
    throw new Error("refusing to post: content looks like a secret");
  }

  const fetchFn = deps.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(SLACK_POST_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({
        channel: finding.channel,
        text: finding.text,
        blocks: finding.blocks,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new Error("Slack chat.postMessage request failed");
  }
  if (!res.ok) throw new Error(`Slack chat.postMessage failed: ${res.status}`);
  const parsed = await res.json().then(
    (body) => slackResponse.safeParse(body),
    () => null,
  );
  if (!parsed?.success) throw new Error("Slack chat.postMessage response invalid");
  const { ok, error, ts, channel } = parsed.data;
  if (!ok) throw new Error(`Slack chat.postMessage failed: ${error ?? "unknown"}`);
  if (!ts || !channel) throw new Error("Slack chat.postMessage response invalid");
  return { ts, channel };
};

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
};

if (require.main === module) {
  const flag = process.argv.indexOf("--channel");
  const channel =
    flag === -1 ? process.env.SECURITY_CHANNEL_ID : process.argv[flag + 1];
  readStdin()
    .then((text) => postSecurityFinding({ channel: channel ?? "", text: text.trim() }))
    .then(({ ts }) => console.log(`posted ${ts}`))
    .catch((err: Error) => {
      console.error(err.message);
      process.exit(1);
    });
}
