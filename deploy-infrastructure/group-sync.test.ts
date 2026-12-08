import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  RESERVED_TARGET_GROUP_IDS,
  type RemovalCap,
} from "./group-sync/config";
import { diff, type SourceMember, type TargetMembership } from "./group-sync/diff";
import { evaluateRemovalCap, isReservedTarget } from "./group-sync/guards";
import {
  DirectoryRequestError,
  fetchSourceMembers,
  isAllowlisted,
  SOURCE_READ_ATTEMPTS,
  SOURCE_READ_RETRY_BASE_MS,
  SourceReadError,
  type DirectoryClient,
  type DirectoryMember,
  type DirectoryMemberPage,
  type DirectoryGroup,
} from "./group-sync/source";

// ---------------------------------------------------------------------------
// Fixtures and fakes.
//
// The Google client is a structural interface (`./group-sync/source`), so the
// tests implement it directly. Nothing here reaches Google or AWS; the point
// of step 2 is that the correctness of the job is testable without either.
// ---------------------------------------------------------------------------

const member = (
  email: string | null,
  type: string | null,
): DirectoryMember => ({ email, type });

const user = (email: string): DirectoryMember => member(email, "USER");

/** A fake Directory client driven by a queue of pages. */
const fakeDirectory = (options: {
  group?: DirectoryGroup;
  groupError?: Error;
  pages?: Array<DirectoryMemberPage | Error>;
  calls?: string[];
}): DirectoryClient => {
  const calls = options.calls ?? [];
  let pageIndex = 0;
  return {
    async getGroup(request) {
      calls.push(`getGroup:${request.groupKey}`);
      if (options.groupError) throw options.groupError;
      return options.group ?? { id: "group-1", email: request.groupKey };
    },
    async listMembers(request) {
      calls.push(
        `listMembers:${request.groupKey}:${request.pageToken ?? ""}`,
      );
      const page = options.pages?.[pageIndex++] ?? { members: [] };
      if (page instanceof Error) throw page;
      return page;
    },
    // This file is the source-read and diff suite: it never reaches the create
    // path, so there are no profiles to answer with.
    async getUser(request) {
      calls.push(`getUser:${request.userKey}`);
      return {};
    },
  };
};

const source = (
  email: string,
  userId: string | null = null,
): SourceMember => ({ email, userId });

const target = (userId: string, membershipId: string): TargetMembership => ({
  userId,
  membershipId,
});

// The plan's worked-example cap, so the arithmetic tests read against the
// same numbers the config ships with.
const CAP: RemovalCap = { maxCount: 5, maxFraction: 0.1 };

// ---------------------------------------------------------------------------
// The pure diff, section 5.
// ---------------------------------------------------------------------------

describe("diff", () => {
  it("adds a source member with no Identity Store user yet", () => {
    const result = diff([source("alice@goodparty.org")], []);
    assert.deepEqual(result, {
      toCreate: ["alice@goodparty.org"],
      add: [source("alice@goodparty.org")],
      remove: [],
    });
  });

  it("removes a target member absent from the source", () => {
    const result = diff([], [target("u-1", "m-1")]);
    assert.deepEqual(result, {
      toCreate: [],
      add: [],
      remove: [target("u-1", "m-1")],
    });
  });

  it("computes adds and removes together", () => {
    const result = diff(
      [source("alice@goodparty.org"), source("bob@goodparty.org", "u-bob")],
      [target("u-carol", "m-carol")],
    );
    assert.deepEqual(result, {
      toCreate: ["alice@goodparty.org"],
      add: [
        source("alice@goodparty.org"),
        source("bob@goodparty.org", "u-bob"),
      ],
      remove: [target("u-carol", "m-carol")],
    });
  });

  it("is a no-op when source and target already agree", () => {
    const result = diff(
      [source("alice@goodparty.org", "u-alice")],
      [target("u-alice", "m-alice")],
    );
    assert.deepEqual(result, { toCreate: [], add: [], remove: [] });
  });

  it("removes every target membership when the source is empty", () => {
    // The empty source is a valid read of an empty group; the removal cap
    // (not the diff) is what stops it from emptying a non-empty target.
    const result = diff(
      [],
      [target("u-1", "m-1"), target("u-2", "m-2")],
    );
    assert.deepEqual(result.remove, [
      target("u-1", "m-1"),
      target("u-2", "m-2"),
    ]);
    assert.deepEqual(result.add, []);
    assert.deepEqual(result.toCreate, []);
  });

  it("adds every source member when the target is empty", () => {
    const result = diff(
      [source("alice@goodparty.org"), source("bob@goodparty.org", "u-bob")],
      [],
    );
    assert.deepEqual(result.toCreate, ["alice@goodparty.org"]);
    assert.deepEqual(result.add, [
      source("alice@goodparty.org"),
      source("bob@goodparty.org", "u-bob"),
    ]);
    assert.deepEqual(result.remove, []);
  });

  it("lists a to-create member in both toCreate and add", () => {
    // The handler creates the user from toCreate and adds it from add; the
    // plan is explicit that the same member appears in both.
    const result = diff([source("new@goodparty.org")], []);
    assert.ok(result.toCreate.includes("new@goodparty.org"));
    assert.deepEqual(result.add, [source("new@goodparty.org")]);
  });

  it("does not add a source member already in the target", () => {
    const result = diff(
      [source("alice@goodparty.org", "u-alice")],
      [target("u-alice", "m-alice")],
    );
    assert.deepEqual(result.add, []);
    assert.deepEqual(result.remove, []);
  });

  it("removes by membershipId, never by user id", () => {
    const result = diff([], [target("u-1", "m-1")]);
    assert.equal(result.remove[0].membershipId, "m-1");
  });

  it("is pure: it does not mutate its inputs", () => {
    const src = [source("alice@goodparty.org", "u-alice")];
    const tgt = [target("u-other", "m-other")];
    const srcBefore = structuredClone(src);
    const tgtBefore = structuredClone(tgt);
    diff(src, tgt);
    assert.deepEqual(src, srcBefore);
    assert.deepEqual(tgt, tgtBefore);
  });
});

// ---------------------------------------------------------------------------
// The removal cap, section 6.
// ---------------------------------------------------------------------------

describe("evaluateRemovalCap", () => {
  it("passes at the absolute bound and trips one over it", () => {
    // n == maxCount passes; n == maxCount + 1 trips. Here the absolute bound
    // is the stricter one (maxCount 5 < ceil(0.1 * 100) = 10).
    const atBound = evaluateRemovalCap(5, 100, CAP);
    assert.equal(atBound.tripped, false);
    assert.equal(atBound.allowedRemovals, 5);

    const overBound = evaluateRemovalCap(6, 100, CAP);
    assert.equal(overBound.tripped, true);
  });

  it("uses the fraction bound when it is the stricter of the two", () => {
    const cap: RemovalCap = { maxCount: 100, maxFraction: 0.1 };
    const atBound = evaluateRemovalCap(10, 100, cap);
    assert.equal(atBound.fractionBound, 10);
    assert.equal(atBound.allowedRemovals, 10);
    assert.equal(atBound.tripped, false);

    assert.equal(evaluateRemovalCap(11, 100, cap).tripped, true);
  });

  it("rounds the fraction bound up", () => {
    // ceil(0.1 * 15) = 2, not 1. A floor would allow one fewer removal than
    // the config's fraction, which is a fail-open in the wrong direction.
    const result = evaluateRemovalCap(2, 15, CAP);
    assert.equal(result.fractionBound, 2);
    assert.equal(result.tripped, false);
    assert.equal(evaluateRemovalCap(3, 15, CAP).tripped, true);
  });

  it("trips on a mass removal from an empty source against a non-empty target", () => {
    const result = evaluateRemovalCap(200, 200, CAP);
    assert.equal(result.tripped, true);
    assert.equal(result.allowedRemovals, 5);
  });

  it("trips on any removal when the fraction bound is zero", () => {
    const cap: RemovalCap = { maxCount: 5, maxFraction: 0 };
    assert.equal(evaluateRemovalCap(0, 100, cap).tripped, false);
    assert.equal(evaluateRemovalCap(1, 100, cap).tripped, true);
  });

  it("never trips on a no-removal run", () => {
    assert.equal(evaluateRemovalCap(0, 0, CAP).tripped, false);
    assert.equal(evaluateRemovalCap(0, 100, CAP).tripped, false);
  });
});

// ---------------------------------------------------------------------------
// The reserved-target guard, section 6.
// ---------------------------------------------------------------------------

describe("isReservedTarget", () => {
  it("reserves the Admins group and nothing else in the example set", () => {
    assert.equal(
      isReservedTarget("88c1b330-a001-707a-06ca-94e289013bf5"),
      true,
    );
    // The Engineers group the plan uses as its worked example is a legal
    // target.
    assert.equal(
      isReservedTarget("383193a0-7001-70d9-a321-ffe6d8af7378"),
      false,
    );
    assert.equal(isReservedTarget(""), false);
  });

  it("keeps the reserved list to the one Admins id today", () => {
    assert.deepEqual(RESERVED_TARGET_GROUP_IDS, [
      "88c1b330-a001-707a-06ca-94e289013bf5",
    ]);
  });

  // The literal is duplicated from identity-center.ts because the group is
  // created out of band and that file does not export its group map. Read the
  // source so the two cannot drift silently, the way sheriff-grant.test.ts
  // does. A future sheriff-managed group has to be added to both.
  it("mirrors the Admins group id in identity-center.ts", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../deploy/components/identity-center.ts"),
      "utf8",
    );
    assert.match(source, /Admins: "88c1b330-a001-707a-06ca-94e289013bf5"/);
    assert.ok(
      RESERVED_TARGET_GROUP_IDS.includes(
        "88c1b330-a001-707a-06ca-94e289013bf5",
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// The Google read adapter, section 2: "completely or not at all".
// ---------------------------------------------------------------------------

describe("isAllowlisted", () => {
  it("matches a domain entry against the exact domain, case-insensitively", () => {
    assert.equal(isAllowlisted("Alice@GoodParty.org", ["@goodparty.org"]), true);
    assert.equal(isAllowlisted("alice@goodparty.org", ["@goodparty.org"]), true);
    assert.equal(isAllowlisted("alice@evil.org", ["@goodparty.org"]), false);
    // A suffix match on the bare string would wrongly admit this.
    assert.equal(isAllowlisted("alice@notgoodparty.org", ["@goodparty.org"]), false);
    assert.equal(isAllowlisted("alice@sub.goodparty.org", ["@goodparty.org"]), false);
  });

  it("matches a full-address entry exactly", () => {
    assert.equal(
      isAllowlisted("alice@goodparty.org", ["alice@goodparty.org"]),
      true,
    );
    assert.equal(
      isAllowlisted("bob@goodparty.org", ["alice@goodparty.org"]),
      false,
    );
  });

  it("ignores blank entries", () => {
    assert.equal(isAllowlisted("alice@goodparty.org", ["", "  "]), false);
  });
});

describe("fetchSourceMembers", () => {
  const GROUP = "engineers@goodparty.org";
  const ALLOW = ["@goodparty.org"];

  it("reads every page, lowercases and dedupes", async () => {
    const calls: string[] = [];
    const client = fakeDirectory({
      pages: [
        {
          members: [user("Alice@GoodParty.org"), user("bob@goodparty.org")],
          nextPageToken: "page-2",
        },
        {
          members: [user("ALICE@goodparty.org"), user("carol@goodparty.org")],
        },
      ],
      calls,
    });

    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });

    assert.deepEqual(result.emails, [
      "alice@goodparty.org",
      "bob@goodparty.org",
      "carol@goodparty.org",
    ]);
    assert.deepEqual(result.skipped, []);
    // The pageToken loop follows the token and then stops.
    assert.deepEqual(calls, [
      `getGroup:${GROUP}`,
      `listMembers:${GROUP}:`,
      `listMembers:${GROUP}:page-2`,
    ]);
  });

  it("treats an empty group as an empty source, not a failure", async () => {
    const client = fakeDirectory({ pages: [{ members: [] }] });
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });
    assert.deepEqual(result, { emails: [], skipped: [] });
  });

  it("skips a nested GROUP member as out of scope", async () => {
    const client = fakeDirectory({
      pages: [
        {
          members: [
            user("alice@goodparty.org"),
            member("nested@goodparty.org", "GROUP"),
          ],
        },
      ],
    });
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });
    assert.deepEqual(result.emails, ["alice@goodparty.org"]);
    assert.deepEqual(result.skipped, [
      { type: "GROUP", reason: "nested-group", domain: "goodparty.org" },
    ]);
  });

  it("skips an EXTERNAL member as out of scope", async () => {
    const client = fakeDirectory({
      pages: [
        {
          members: [
            user("alice@goodparty.org"),
            member("contractor@outside.example", "EXTERNAL"),
          ],
        },
      ],
    });
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });
    assert.deepEqual(result.emails, ["alice@goodparty.org"]);
    assert.deepEqual(result.skipped, [
      { type: "EXTERNAL", reason: "external", domain: "outside.example" },
    ]);
  });

  it("skips a member outside the allowlist and logs only its domain", async () => {
    const client = fakeDirectory({
      pages: [
        {
          members: [
            user("alice@goodparty.org"),
            user("outsider@elsewhere.example"),
          ],
        },
      ],
    });
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });
    assert.deepEqual(result.emails, ["alice@goodparty.org"]);
    assert.deepEqual(result.skipped, [
      {
        type: "USER",
        reason: "not-allowlisted",
        domain: "elsewhere.example",
      },
    ]);
    // The skip record carries no local part.
    assert.ok(!JSON.stringify(result.skipped).includes("outsider"));
  });

  it("aborts when the group cannot be read", async () => {
    const client = fakeDirectory({
      groupError: new Error("404 notFound"),
    });
    await assert.rejects(
      fetchSourceMembers({ client, groupEmail: GROUP, allowlist: ALLOW }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "source-read-failed");
        return true;
      },
    );
  });

  it("aborts on a CUSTOMER (domain-wide) member", async () => {
    const client = fakeDirectory({
      pages: [{ members: [member(null, "CUSTOMER")] }],
    });
    await assert.rejects(
      fetchSourceMembers({ client, groupEmail: GROUP, allowlist: ALLOW }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "domain-wide-membership");
        return true;
      },
    );
  });

  it("aborts on a USER member with no email", async () => {
    const client = fakeDirectory({
      pages: [{ members: [member(null, "USER")] }],
    });
    await assert.rejects(
      fetchSourceMembers({ client, groupEmail: GROUP, allowlist: ALLOW }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "domain-wide-membership");
        return true;
      },
    );
  });

  it("aborts on an unknown member type rather than dropping it", async () => {
    // Skipping a type that turns out to carry users would compute a source
    // set missing people and then mass-remove them. Fail closed.
    const client = fakeDirectory({
      pages: [{ members: [member("x@goodparty.org", "SOMETHING_NEW")] }],
    });
    await assert.rejects(
      fetchSourceMembers({ client, groupEmail: GROUP, allowlist: ALLOW }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "source-read-failed");
        return true;
      },
    );
  });

  it("aborts the whole read when a later page throws, discarding the pages already read", async () => {
    // The single most important test in the job: a partially paginated read
    // must never become a source set, because a source set missing people is
    // a mass removal. The handler-level assertion that this produces no
    // CreateUser/CreateGroupMembership/DeleteGroupMembership call is step 3;
    // here the property is that the adapter rejects and yields nothing.
    const calls: string[] = [];
    const client = fakeDirectory({
      pages: [
        {
          members: [user("alice@goodparty.org")],
          nextPageToken: "page-2",
        },
        new Error("500 backendError"),
      ],
      calls,
    });

    await assert.rejects(
      fetchSourceMembers({ client, groupEmail: GROUP, allowlist: ALLOW }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "source-read-failed");
        return true;
      },
    );
    // The second page was attempted, so the failure is mid-chain, not a
    // short-circuit before pagination.
    assert.deepEqual(calls, [
      `getGroup:${GROUP}`,
      `listMembers:${GROUP}:`,
      `listMembers:${GROUP}:page-2`,
    ]);
  });

  it("keeps paginating through a page with no members but a token", async () => {
    const client = fakeDirectory({
      pages: [
        { members: [], nextPageToken: "page-2" },
        { members: [user("alice@goodparty.org")] },
      ],
    });
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
    });
    assert.deepEqual(result.emails, ["alice@goodparty.org"]);
  });
});

// ---------------------------------------------------------------------------
// The bounded retry on the source read.
//
// The asymmetry this closes: the write path retried throttling (`./group-sync/
// identity`) and the read path threw on its first failure, so one flaky Google
// minute became a page. The tests below pin the three things that make the
// retry safe rather than merely lenient: it retries 5xx and 429 and nothing
// else, it is bounded, and it never turns a partial read into a source set.
// ---------------------------------------------------------------------------

describe("the source read retry", () => {
  const GROUP = "engineers@goodparty.org";
  const ALLOW = ["@goodparty.org"];

  /** A sleeping stub that records the delays instead of waiting for them. */
  const fakeSleep = (): { sleep: (ms: number) => Promise<void>; delays: number[] } => {
    const delays: number[] = [];
    return {
      delays,
      sleep: async (ms) => {
        delays.push(ms);
      },
    };
  };

  /** A response-shaped error, as the transport would throw it. */
  const httpError = (status: number): DirectoryRequestError =>
    new DirectoryRequestError(status, `Google Directory request failed with HTTP ${status}`);

  it("retries a 503 and returns the complete set", async () => {
    // The exact shape of the incident: one 503 on groups.get, the next attempt
    // succeeds. The full member set comes back -- not an empty one, and not a
    // partial one.
    let calls = 0;
    const { sleep, delays } = fakeSleep();
    const client: DirectoryClient = {
      async getGroup() {
        calls += 1;
        if (calls === 1) throw httpError(503);
        return { id: "group-1", email: GROUP };
      },
      async listMembers() {
        return {
          members: [user("alice@goodparty.org"), user("bob@goodparty.org")],
        };
      },
      async getUser() {
        return {};
      },
    };

    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
      retry: { sleep },
    });

    assert.deepEqual(result.emails, ["alice@goodparty.org", "bob@goodparty.org"]);
    assert.equal(calls, 2);
    // One backoff, and it is short: the budget is seconds, not minutes. The
    // jitter is +/-50% around the base, so the assertion is a ceiling rather
    // than an equality.
    assert.equal(delays.length, 1);
    assert.ok(delays[0] <= SOURCE_READ_RETRY_BASE_MS * 1.5, String(delays[0]));
  });

  it("retries a 429, which is throttling and not a real answer", async () => {
    let calls = 0;
    const client: DirectoryClient = {
      async getGroup() {
        calls += 1;
        if (calls === 1) throw httpError(429);
        return { id: "group-1", email: GROUP };
      },
      async listMembers() {
        return { members: [user("alice@goodparty.org")] };
      },
      async getUser() {
        return {};
      },
    };
    const { sleep } = fakeSleep();
    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
      retry: { sleep },
    });
    assert.deepEqual(result.emails, ["alice@goodparty.org"]);
    assert.equal(calls, 2);
  });

  it("throws after N attempts on a persistent 503, and says how many it made", async () => {
    // Bounded: a source that is really down must abort the pair, not loop.
    let calls = 0;
    const client: DirectoryClient = {
      async getGroup() {
        calls += 1;
        throw httpError(503);
      },
      async listMembers() {
        return { members: [] };
      },
      async getUser() {
        return {};
      },
    };
    const { sleep } = fakeSleep();

    await assert.rejects(
      fetchSourceMembers({
        client,
        groupEmail: GROUP,
        allowlist: ALLOW,
        retry: { sleep },
      }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "source-read-failed");
        // The log line has to explain itself, so the count is in the message.
        assert.match(err.message, new RegExp(`after ${SOURCE_READ_ATTEMPTS} attempt`));
        assert.match(err.message, /503/);
        return true;
      },
    );
    assert.equal(calls, SOURCE_READ_ATTEMPTS);
  });

  it("does not retry a 403 or a 404", async () => {
    // A 403 is a permissions answer and a 404 is a config typo. Neither gets
    // better by asking again, and retrying one spends the function's clock.
    for (const status of [403, 404]) {
      let calls = 0;
      const { sleep, delays } = fakeSleep();
      const client: DirectoryClient = {
        async getGroup() {
          calls += 1;
          throw httpError(status);
        },
        async listMembers() {
          return { members: [] };
        },
        async getUser() {
          return {};
        },
      };

      await assert.rejects(
        fetchSourceMembers({
          client,
          groupEmail: GROUP,
          allowlist: ALLOW,
          retry: { sleep },
        }),
        (err: unknown) => {
          assert.ok(err instanceof SourceReadError);
          assert.equal(err.reason, "source-read-failed");
          // One attempt, and the message says so.
          assert.match(err.message, /after 1 attempt\(s\)/);
          return true;
        },
      );
      assert.equal(calls, 1, `HTTP ${status} must not be retried`);
      assert.deepEqual(delays, []);
    }
  });

  it("retries a member page, and returns every page once", async () => {
    // The retry wraps the single page call, not the pagination loop: a retried
    // page must not duplicate the members it already contributed.
    let pageTwoCalls = 0;
    const client: DirectoryClient = {
      async getGroup() {
        return { id: "group-1", email: GROUP };
      },
      async listMembers({ pageToken }) {
        if (!pageToken) {
          return {
            members: [user("alice@goodparty.org")],
            nextPageToken: "page-2",
          };
        }
        pageTwoCalls += 1;
        if (pageTwoCalls === 1) throw httpError(503);
        return { members: [user("bob@goodparty.org")] };
      },
      async getUser() {
        return {};
      },
    };
    const { sleep } = fakeSleep();

    const result = await fetchSourceMembers({
      client,
      groupEmail: GROUP,
      allowlist: ALLOW,
      retry: { sleep },
    });

    assert.deepEqual(result.emails, ["alice@goodparty.org", "bob@goodparty.org"]);
    assert.equal(pageTwoCalls, 2);
  });

  it("throws rather than returning a partial set when a page fails its attempts", async () => {
    // The property the whole job hangs on, now that a retry exists: exhausting
    // the attempts on page two still yields no source set at all.
    let pageTwoCalls = 0;
    const client: DirectoryClient = {
      async getGroup() {
        return { id: "group-1", email: GROUP };
      },
      async listMembers({ pageToken }) {
        if (!pageToken) {
          return {
            members: [user("alice@goodparty.org")],
            nextPageToken: "page-2",
          };
        }
        pageTwoCalls += 1;
        throw httpError(500);
      },
      async getUser() {
        return {};
      },
    };
    const { sleep } = fakeSleep();

    await assert.rejects(
      fetchSourceMembers({
        client,
        groupEmail: GROUP,
        allowlist: ALLOW,
        retry: { sleep },
      }),
      (err: unknown) => {
        assert.ok(err instanceof SourceReadError);
        assert.equal(err.reason, "source-read-failed");
        // The message names the page, so the log says where the chain broke.
        assert.match(err.message, /page page-2/);
        assert.match(err.message, new RegExp(`after ${SOURCE_READ_ATTEMPTS} attempt`));
        return true;
      },
    );
    // Page two was attempted the full number of times, and page one's member
    // was never returned.
    assert.equal(pageTwoCalls, SOURCE_READ_ATTEMPTS);
  });

  it("does not retry an error that is not a typed HTTP answer", async () => {
    // A bug or a malformed response is not evidence that Google is briefly
    // unavailable, so it propagates on the first throw.
    let calls = 0;
    const { sleep, delays } = fakeSleep();
    const client: DirectoryClient = {
      async getGroup() {
        calls += 1;
        throw new Error("boom");
      },
      async listMembers() {
        return { members: [] };
      },
      async getUser() {
        return {};
      },
    };
    await assert.rejects(
      fetchSourceMembers({
        client,
        groupEmail: GROUP,
        allowlist: ALLOW,
        retry: { sleep },
      }),
      (err: unknown) => err instanceof SourceReadError,
    );
    assert.equal(calls, 1);
    assert.deepEqual(delays, []);
  });

  it("stops retrying once the read's total backoff budget is spent", async () => {
    // Bounded by time as well as by attempts: a group with many pages must not
    // get its own budget per page.
    let calls = 0;
    const client: DirectoryClient = {
      async getGroup() {
        calls += 1;
        throw httpError(503);
      },
      async listMembers() {
        return { members: [] };
      },
      async getUser() {
        return {};
      },
    };
    const { sleep, delays } = fakeSleep();
    await assert.rejects(
      fetchSourceMembers({
        client,
        groupEmail: GROUP,
        allowlist: ALLOW,
        // A budget smaller than the first backoff: one retry, then out.
        retry: { sleep, budgetMs: 1 },
      }),
      (err: unknown) => err instanceof SourceReadError,
    );
    // The first backoff is clamped to the remaining budget and the second
    // attempt sees an empty budget, so it does not sleep again.
    assert.equal(calls, 2);
    assert.deepEqual(delays, [1]);
  });
});
