/**
 * The Google Workspace read adapter for the group sync, section 2 of
 * `docs/google-group-sync.md`: "Fetch the source, completely or not at all".
 *
 * This is the guard the whole job hangs on. A strict mirror empties a group
 * only if the source read says the group is empty, so a failed read, a
 * partially paginated read or a member that cannot be represented by email
 * must abort the pair rather than produce a source set that is missing
 * people. `fetchSourceMembers` therefore either resolves with the complete
 * effective source or throws `SourceReadError`; it never resolves with a
 * partial result.
 *
 * The plan keeps the Google read behind one module so the open question about
 * which API the org's edition serves (Admin SDK Directory vs Cloud Identity,
 * open question 1) is a one-file change. That is why the client is a
 * structural interface here and not the `googleapis` types: step 3 supplies a
 * thin wrapper over the real client, and the tests supply a fake. This module
 * imports no Google or AWS dependency.
 *
 * `fetchSourceMembers` stops at the source set. Resolving emails to Identity
 * Store user ids is step 3, and `diff` (in `./diff`) is a separate pure
 * module.
 */
import type { SyncAbortReason } from "./config";

/** The member types the Directory API documents, per non-goal 2 of the plan. */
export type GoogleMemberType = "USER" | "GROUP" | "CUSTOMER" | "EXTERNAL";

export type DirectoryMember = {
  email?: string | null;
  /** `Member.type`; the API documents the four values above. */
  type?: string | null;
};

export type DirectoryMemberPage = {
  members: DirectoryMember[];
  nextPageToken?: string | null;
};

export type DirectoryGroup = {
  id?: string | null;
  email?: string | null;
};

/**
 * The name fields of a user's public directory profile, as far as this job uses
 * them. Both are optional because the profile may omit either; the caller falls
 * back to `deriveDisplayName` when it does.
 */
export type DirectoryUserName = {
  givenName?: string | null;
  familyName?: string | null;
};

/**
 * The slice of the Admin SDK Directory API this job reads. `googleapis`
 * exposes `directory.groups.get`, `directory.members.list` and
 * `directory.users.get`; step 3 adapts them to this shape, and the tests
 * implement it directly.
 *
 * `getUser` is the one call here that is not a group read: it exists only to
 * carry a new member's real name into `CreateUser`, and only for the users
 * about to be created (open question 3).
 */
export interface DirectoryClient {
  getGroup(request: { groupKey: string }): Promise<DirectoryGroup>;
  listMembers(request: {
    groupKey: string;
    pageToken?: string;
  }): Promise<DirectoryMemberPage>;
  getUser(request: { userKey: string }): Promise<DirectoryUserName>;
}

/** The reasons the read itself can abort a pair. */
export type SourceAbortReason =
  | "source-read-failed"
  | "domain-wide-membership";

/** A member filtered out of the source, for `member.skipped` logging. */
export type SkippedMember = {
  /** The Google `Member.type`, or `USER` for an allowlist skip. */
  type: string;
  reason: "nested-group" | "external" | "not-allowlisted";
  /**
   * The member's domain only, never the local part. The plan's logging rule
   * is that membership is personal data and the logs say so by not containing
   * it, so the adapter hands the caller something safe to log rather than an
   * address it might.
   */
  domain: string;
};

export type SourceReadResult = {
  /** The effective source set: lowercased, deduped and allowlisted. */
  emails: string[];
  /** Members the read filtered out. Never a full member list. */
  skipped: SkippedMember[];
};

/**
 * Thrown when the pair must abort and change nothing. The reason is the
 * `sync.aborted` reason the handler logs and dimensions the `Aborted` metric
 * by, so it is typed rather than a bare string.
 */
export class SourceReadError extends Error {
  readonly reason: SourceAbortReason;

  constructor(reason: SourceAbortReason, message: string) {
    super(message);
    this.name = "SourceReadError";
    this.reason = reason;
  }
}

/**
 * A non-2xx answer from the Directory API, carrying the HTTP status so the
 * retry below can tell "Google is having a minute" from "this call will never
 * work". The transport (`./google`) throws it; `fetchSourceMembers` is the
 * only thing that catches it.
 *
 * It deliberately carries no response body: the retry decision needs the
 * status, the log line needs the number, and nothing else about a failed
 * Google answer is useful or safe to keep.
 */
export class DirectoryRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "DirectoryRequestError";
    this.status = status;
  }
}

/**
 * A source read retries at most this many times in total, including the first
 * attempt: one transient failure is worth one more try, and three is enough to
 * ride out a single flaky Google minute without spending the function's wall
 * clock on a service that is actually down.
 */
export const SOURCE_READ_ATTEMPTS = 3;

/** The first backoff; doubled per attempt. */
export const SOURCE_READ_RETRY_BASE_MS = 250;

/**
 * The ceiling on backoff for one `fetchSourceMembers` call, across every
 * retried request it makes.
 *
 * The Lambda's timeout is `GROUP_SYNC_TIMEOUT_SECONDS` (300s), and the
 * invariant there is that it stays below the poll interval. Retry sleeps are
 * the only part of that budget this module can spend, so they get their own
 * small ceiling: a bounded read is worth a few seconds, and a source that is
 * still failing after five seconds of backoff is not going to answer inside
 * the timeout. Exhausting this budget turns the next transient failure into
 * the same `SourceReadError` an exhausted attempt count produces.
 */
export const SOURCE_READ_RETRY_BUDGET_MS = 5_000;

/** Only 5xx and 429 are worth another attempt; a 4xx is a real answer. */
export const isRetryableStatus = (status: number): boolean =>
  status >= 500 || status === 429;

/**
 * Whether a thrown error is one the retry should absorb. Strictly the typed
 * transport error with a retryable status: an unclassified throw (a bug, a
 * malformed response, a fetch-level network error) is not evidence that
 * Google is briefly unavailable, so it propagates at once rather than
 * spending the budget on it.
 */
export const isRetryableSourceError = (err: unknown): boolean =>
  err instanceof DirectoryRequestError && isRetryableStatus(err.status);

/** Sleeps, injectable so a test does not wait for real backoff. */
export type Sleep = (ms: number) => Promise<void>;

const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Symmetric jitter around the computed backoff, so parallel readers spread. */
const jitter = (ms: number, random: () => number): number =>
  Math.round(ms * (0.5 + random()));

/**
 * Runs one request with the bounded retry above.
 *
 * The budget is passed in so it covers a whole `fetchSourceMembers` call
 * rather than each request: a group with twenty pages must not get twenty
 * independent retry budgets. When the budget is gone the error propagates
 * immediately, which is the same outcome as running out of attempts and is what
 * keeps the read inside the function's wall clock.
 */
export const withSourceRetry = async <T>(
  fn: () => Promise<T>,
  options: {
    budget?: { remainingMs: number };
    attempts?: number;
    baseMs?: number;
    sleep?: Sleep;
    random?: () => number;
  } = {},
): Promise<T> => {
  const budget = options.budget ?? { remainingMs: SOURCE_READ_RETRY_BUDGET_MS };
  const attempts = options.attempts ?? SOURCE_READ_ATTEMPTS;
  const baseMs = options.baseMs ?? SOURCE_READ_RETRY_BASE_MS;
  const sleep = options.sleep ?? defaultSleep;
  const random = options.random ?? Math.random;

  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      attempt += 1;
      if (attempt >= attempts || !isRetryableSourceError(err)) throw err;
      const wanted = jitter(baseMs * 2 ** (attempt - 1), random);
      if (budget.remainingMs <= 0) throw err;
      const delay = Math.min(wanted, budget.remainingMs);
      budget.remainingMs -= delay;
      await sleep(delay);
    }
  }
};

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** Trims and lowercases; the plan lowercases the source set before diffing. */
const normalizeEmail = (email: string | null | undefined): string =>
  (email ?? "").trim().toLowerCase();

/** The domain of an email, for a log line that carries no local part. */
const domainOf = (email: string | null | undefined): string => {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf("@");
  return at >= 0 ? normalized.slice(at + 1) : "";
};

/**
 * Whether an email is covered by the allowlist. An entry is either a full
 * address or a domain written with a leading `@` (`@goodparty.org`). Matching
 * is case-insensitive, and a domain entry matches only that exact domain:
 * `@goodparty.org` does not cover `@sub.goodparty.org`.
 */
export const isAllowlisted = (email: string, allowlist: string[]): boolean => {
  const normalized = normalizeEmail(email);
  return allowlist.some((entry) => {
    const candidate = entry.trim().toLowerCase();
    if (!candidate) return false;
    return candidate.startsWith("@")
      ? normalized.endsWith(candidate)
      : normalized === candidate;
  });
};

/**
 * Reads one Google group's members completely, or not at all.
 *
 * The sequence, from section 2 of the plan:
 *
 * 1. `groups.get`: a miss aborts. A typo in the config must not read as "the
 *    group is empty", which is the difference between "no change" and
 *    "remove everyone".
 * 2. `members.list` with the `pageToken` loop, following `nextPageToken`
 *    until it is absent. Every page is accumulated in memory and nothing is
 *    returned until the chain is exhausted, so a throw on page two discards
 *    the pages already read.
 * 3. Partition by `Member.type`. `USER` members are kept; `GROUP` and
 *    `EXTERNAL` are out of scope and are skipped and logged; a `CUSTOMER`
 *    member carries no email and would silently shrink the source set, so it
 *    aborts the pair; a `USER` member with no email cannot be represented in
 *    an email-keyed source set, so it aborts too.
 * 4. Lowercase and dedupe the kept emails.
 * 5. Apply the allowlist, skipping and logging anything not covered.
 *
 * An unknown member type is not one of the four the API documents; it is
 * treated as a failed read rather than skipped, because skipping a type that
 * turns out to carry users would compute a source set missing people and then
 * mass-remove them. Failing closed is the only safe reading.
 *
 * ## The retry, and why it does not weaken any of that
 *
 * `groups.get` and each `members.list` page are retried (`withSourceRetry`)
 * on 5xx and 429 only, a bounded number of times and within a small total
 * backoff budget. That is the asymmetry this module used to have: the write
 * path retried throttling (`./identity`) and the read did not, so one flaky
 * Google minute became a page.
 *
 * The property that matters is unchanged: **either the complete source set or a
 * throw**. A retry repeats one request, not the read -- nothing is returned
 * until the page chain is exhausted -- so a page that fails its attempts still
 * throws out of the whole call, and the pages already accumulated above are
 * discarded rather than returned. A retried page that succeeds contributes its
 * members exactly once, because the retry wraps the single call whose result is
 * pushed, never the loop.
 *
 * A 4xx is not retried: a 403 or a 404 is a real answer and repeating it only
 * spends the function's wall clock. The failure message says how many attempts
 * were made, so the `sync.aborted` line explains itself.
 */
export const fetchSourceMembers = async ({
  client,
  groupEmail,
  allowlist,
  retry,
}: {
  client: DirectoryClient;
  groupEmail: string;
  allowlist: string[];
  /**
   * Overrides for the retry, for the tests: attempts, base backoff, sleep and
   * the budget object. The production call passes nothing and gets
   * `SOURCE_READ_ATTEMPTS` tries inside `SOURCE_READ_RETRY_BUDGET_MS`.
   */
  retry?: {
    attempts?: number;
    baseMs?: number;
    sleep?: Sleep;
    random?: () => number;
    budgetMs?: number;
  };
}): Promise<SourceReadResult> => {
  // One budget for the whole read, so a twenty-page group does not get twenty
  // independent retry budgets. Every request below spends from this object.
  const budget = {
    remainingMs: retry?.budgetMs ?? SOURCE_READ_RETRY_BUDGET_MS,
  };
  const retryOptions = {
    budget,
    ...(retry?.attempts !== undefined ? { attempts: retry.attempts } : {}),
    ...(retry?.baseMs !== undefined ? { baseMs: retry.baseMs } : {}),
    ...(retry?.sleep !== undefined ? { sleep: retry.sleep } : {}),
    ...(retry?.random !== undefined ? { random: retry.random } : {}),
  };
  /** Attempts made for the request that ultimately failed, for its message. */
  let attemptsUsed = 0;
  const attempt = async <T>(request: () => Promise<T>): Promise<T> => {
    attemptsUsed = 0;
    return withSourceRetry(
      () => {
        attemptsUsed += 1;
        return request();
      },
      retryOptions,
    );
  };

  try {
    await attempt(() => client.getGroup({ groupKey: groupEmail }));
  } catch (err) {
    throw new SourceReadError(
      "source-read-failed",
      `groups.get failed for ${groupEmail} after ${attemptsUsed} attempt(s): ${errorMessage(err)}`,
    );
  }

  const rawMembers: DirectoryMember[] = [];
  let pageToken: string | undefined;
  try {
    do {
      const page = await attempt(() =>
        client.listMembers({
          groupKey: groupEmail,
          ...(pageToken ? { pageToken } : {}),
        }),
      );
      rawMembers.push(...(page.members ?? []));
      pageToken = page.nextPageToken ?? undefined;
    } while (pageToken);
  } catch (err) {
    // Nothing accumulated above is returned: the caller sees only the throw,
    // so a partially paginated read can never become a source set. A retry
    // repeats one page, never the whole read, so this stays true.
    throw new SourceReadError(
      "source-read-failed",
      `members.list failed for ${groupEmail} page ${
        pageToken ?? "(first)"
      } after ${attemptsUsed} attempt(s): ${errorMessage(err)}`,
    );
  }

  const skipped: SkippedMember[] = [];
  const userEmails: string[] = [];

  for (const member of rawMembers) {
    const type = member.type ?? "";
    switch (type) {
      case "USER": {
        const email = normalizeEmail(member.email);
        if (!email) {
          throw new SourceReadError(
            "domain-wide-membership",
            `USER member of ${groupEmail} has no email`,
          );
        }
        userEmails.push(email);
        break;
      }
      case "GROUP":
        skipped.push({
          type,
          reason: "nested-group",
          domain: domainOf(member.email),
        });
        break;
      case "EXTERNAL":
        skipped.push({
          type,
          reason: "external",
          domain: domainOf(member.email),
        });
        break;
      case "CUSTOMER":
        // No email and a whole domain of users; dropping it would compute a
        // source set that omits the domain and then mass-remove the target.
        // Refusing is the only handling that keeps "never empty a group by
        // accident" true (non-goal 2).
        throw new SourceReadError(
          "domain-wide-membership",
          `${groupEmail} has a CUSTOMER member (domain-wide); refusing to diff against a source that cannot be expanded`,
        );
      default:
        throw new SourceReadError(
          "source-read-failed",
          `${groupEmail} has a member with unknown type ${JSON.stringify(type)}`,
        );
    }
  }

  // Lowercase (done above) and dedupe, preserving first-seen order so the
  // diff and the audit log are deterministic.
  const deduped = [...new Set(userEmails)];

  const emails: string[] = [];
  for (const email of deduped) {
    if (!isAllowlisted(email, allowlist)) {
      skipped.push({
        type: "USER",
        reason: "not-allowlisted",
        domain: domainOf(email),
      });
      continue;
    }
    emails.push(email);
  }

  return { emails, skipped };
};
