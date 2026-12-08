/**
 * The real Google read client for the group sync -- the "thin wrapper over the
 * real client" that step 2's `./source` deliberately left out.
 *
 * `docs/google-group-sync.md` keeps the Google read behind one module so that
 * open question 1 (Admin SDK Directory vs Cloud Identity) is a one-file
 * change. This is that file. `fetchSourceMembers` in `./source` only needs the
 * structural `DirectoryClient` (`getGroup`, `listMembers`, with the
 * `pageToken` chain), and the create path needs `getUser` for a new member's
 * name, so everything below is transport: a service-account JWT, a
 * domain-wide-delegation token exchange, and three GETs.
 *
 * **No `googleapis` dependency.** The official client is a very large tree, and
 * this repo builds every image from one `package.json`
 * (`.github/CODEOWNERS` records that as a security property, not a
 * convenience): adding it installs it into the delegate worker that holds the
 * GitHub App token, to make two HTTP GETs. The Admin SDK Directory API is a
 * plain REST API, so the call is a signed JWT and `fetch`, using `node:crypto`
 * which is already there.
 *
 * **The credentials.** The service account key (the JSON file Google hands
 * out) is in Secrets Manager, and the TwoLeggedOAuth flow below impersonates a
 * dedicated admin account (`sub`). Both the scopes and the impersonation are
 * fixed by "IAM -> Google access, read-only" in the plan: two group read
 * scopes and the public user profile, nothing else. There is no write path here
 * and no scope that could become one.
 *
 * Until the manual Google setup is done (service account, Admin SDK enablement,
 * domain-wide delegation, impersonation admin, key into the secret), a run
 * fails here with a `source-read-failed` abort and changes nothing. That is
 * the intended behaviour, not a bug: an unreadable source is never an empty
 * group.
 */
import { createSign } from "node:crypto";

import { SyncAbortError } from "./errors";
import { DirectoryRequestError, type DirectoryClient } from "./source";

/**
 * The three delegated scopes, and the whole of the job's Google access.
 *
 * The first two are the group read. The third is `users.get`, and it is the one
 * thing here that is not a group read: `CreateUser` needs a real given and
 * family name, and `members.list` carries no name field at all (open question
 * 3, resolved 2026-11-13 in favour of reading the name).
 *
 * It is deliberately the *public* profile of the user and nothing more: the
 * call passes `viewType=domain_public`, which is the path Google documents for
 * a non-administrator, so the impersonated account stays a Groups Reader with
 * no user-management privilege. `users.get` with `domain_public` needs contact
 * sharing to be enabled for the domain; when it is not, the profile is not
 * returned and `./run` falls back to a derived name rather than failing.
 */
export const GOOGLE_SCOPES: readonly string[] = [
  "https://www.googleapis.com/auth/admin.directory.group.readonly",
  "https://www.googleapis.com/auth/admin.directory.group.member.readonly",
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
];

/**
 * The public view of a user, which is what a non-administrator may read and all
 * this job needs: `admin_view` would return administrator-only fields the job
 * has no use for and would require a user-management privilege it does not have.
 */
export const GOOGLE_USER_VIEW_TYPE = "domain_public";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DIRECTORY_ROOT = "https://admin.googleapis.com/admin/directory/v1";
/** The API maximum for `members.list`; fewer pages is fewer chances to fail. */
export const GOOGLE_PAGE_SIZE = 200;

/** The fields of Google's service-account key file this client uses. */
export type ServiceAccountKey = {
  client_email: string;
  private_key: string;
};

/** The shape of `fetch` the client needs, so a test can supply a fake. */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}>;

/**
 * Unpadded, URL-safe base64 (RFC 7515 `base64url`).
 *
 * Takes the bytes themselves, so a caller cannot hand it an already-encoded
 * string by mistake: `Buffer.from(string)` encodes UTF-8, which re-encodes
 * base64 text instead of decoding it. The RSA signature is raw binary and goes
 * through here as a `Buffer`; Node's own `base64url` encoding does the work, so
 * there is one encoding step and no hand-rolled alphabet.
 */
const base64url = (value: Buffer | string): string =>
  Buffer.from(value).toString("base64url");

/**
 * Parses the secret's JSON into the two fields used, failing loudly on
 * anything else. The error never quotes the value: a malformed secret must not
 * put a private key fragment into CloudWatch.
 */
export const parseServiceAccountKey = (raw: string): ServiceAccountKey => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SyncAbortError(
      "source-read-failed",
      "service-account secret is not valid JSON",
    );
  }
  const key = parsed as Partial<ServiceAccountKey>;
  if (typeof key.client_email !== "string" || !key.client_email) {
    throw new SyncAbortError(
      "source-read-failed",
      "service-account secret has no client_email",
    );
  }
  if (typeof key.private_key !== "string" || !key.private_key) {
    throw new SyncAbortError(
      "source-read-failed",
      "service-account secret has no private_key",
    );
  }
  return { client_email: key.client_email, private_key: key.private_key };
};

/**
 * The signed assertion for the two-legged OAuth exchange. `sub` is what makes
 * it domain-wide delegation: the token is issued to the service account but
 * acts as the impersonated admin, which is the only identity the delegated
 * scopes were granted to.
 */
export const buildAssertion = (options: {
  key: ServiceAccountKey;
  impersonationEmail: string;
  nowSeconds: number;
  lifetimeSeconds?: number;
}): string => {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: options.key.client_email,
      sub: options.impersonationEmail,
      scope: GOOGLE_SCOPES.join(" "),
      aud: GOOGLE_TOKEN_URL,
      iat: options.nowSeconds,
      exp: options.nowSeconds + (options.lifetimeSeconds ?? 3600),
    }),
  );
  const signingInput = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(options.key.private_key);
  // The signature is raw bytes: encode it once. Passing its base64 text through
  // `base64url` would encode it twice and Google would reject every assertion.
  return `${signingInput}.${base64url(signature)}`;
};

type MemberPage = {
  members?: Array<{ email?: string | null; type?: string | null }>;
  nextPageToken?: string | null;
};

type UserResource = {
  name?: {
    givenName?: string | null;
    familyName?: string | null;
  } | null;
};

/**
 * Builds the Directory client over an access token obtained once per client
 * (one per invocation, which is one run of every pair).
 *
 * Every failure is a `SyncAbortError("source-read-failed")` or, for a non-2xx
 * from the Directory API itself, a `DirectoryRequestError` carrying the HTTP
 * status: the plan's rule is that "any error, any non-2xx, or a page chain that
 * ends without exhausting the token aborts the pair ... a failed or partially
 * paginated read is never treated as an empty group". `./source` turns either
 * into the abort; this layer only has to not swallow anything.
 *
 * The status is on the error rather than in the message because the read's
 * retry decides on it (`isRetryableStatus`): a 503 or a 429 is worth another
 * attempt, a 403 or a 404 is a real answer. The token exchange has no such
 * retry -- it is one call at the start of a run, and a failure there is the
 * same abort -- so it stays a `SyncAbortError`.
 */
export const createDirectoryClient = async (options: {
  keyJson: string;
  impersonationEmail: string;
  fetchImpl?: FetchLike;
  now?: () => number;
}): Promise<DirectoryClient> => {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
  const now = options.now ?? (() => Date.now());
  const key = parseServiceAccountKey(options.keyJson);
  if (!options.impersonationEmail) {
    throw new SyncAbortError(
      "source-read-failed",
      "no impersonation admin configured (GOOGLE_IMPERSONATION_EMAIL)",
    );
  }

  let accessToken: string | undefined;
  const getToken = async (): Promise<string> => {
    if (accessToken) return accessToken;
    const assertion = buildAssertion({
      key,
      impersonationEmail: options.impersonationEmail,
      nowSeconds: Math.floor(now() / 1000),
    });
    const response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      }).toString(),
    });
    if (!response.ok) {
      throw new SyncAbortError(
        "source-read-failed",
        `Google token exchange failed with HTTP ${response.status}`,
      );
    }
    const body = (await response.json()) as { access_token?: string };
    if (!body.access_token) {
      throw new SyncAbortError(
        "source-read-failed",
        "Google token exchange returned no access_token",
      );
    }
    accessToken = body.access_token;
    return accessToken;
  };

  const getJson = async (path: string): Promise<unknown> => {
    const token = await getToken();
    const response = await fetchImpl(`${DIRECTORY_ROOT}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
    });
    if (!response.ok) {
      // Typed, not a plain abort: `./source` retries this one on 5xx and 429.
      // The message is what a failed read puts in its `sync.aborted` detail, so
      // it still names the status.
      throw new DirectoryRequestError(
        response.status,
        `Google Directory request failed with HTTP ${response.status}`,
      );
    }
    return response.json();
  };

  return {
    async getGroup({ groupKey }) {
      const body = (await getJson(
        `/groups/${encodeURIComponent(groupKey)}`,
      )) as { id?: string; email?: string };
      return { id: body.id ?? null, email: body.email ?? null };
    },

    async listMembers({ groupKey, pageToken }) {
      const query = new URLSearchParams({
        maxResults: String(GOOGLE_PAGE_SIZE),
      });
      if (pageToken) query.set("pageToken", pageToken);
      const body = (await getJson(
        `/groups/${encodeURIComponent(groupKey)}/members?${query.toString()}`,
      )) as MemberPage;
      return {
        members: (body.members ?? []).map((member) => ({
          email: member.email ?? null,
          type: member.type ?? null,
        })),
        nextPageToken: body.nextPageToken ?? null,
      };
    },

    async getUser({ userKey }) {
      // `viewType=domain_public` is what makes this a non-administrator read:
      // the impersonated account stays a Groups Reader and sees only public
      // profile fields. A missing profile or an absent name field is a real
      // answer ("no name to use"), and `./run` falls back for it, but any
      // non-2xx still throws here rather than being read as "no such user".
      const query = new URLSearchParams({ viewType: GOOGLE_USER_VIEW_TYPE });
      const body = (await getJson(
        `/users/${encodeURIComponent(userKey)}?${query.toString()}`,
      )) as UserResource;
      return {
        givenName: body.name?.givenName ?? null,
        familyName: body.name?.familyName ?? null,
      };
    },
  };
};
