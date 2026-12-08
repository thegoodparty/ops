import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  ConflictException,
  CreateGroupMembershipCommand,
  CreateUserCommand,
  DeleteGroupMembershipCommand,
  DescribeUserCommand,
  GetUserIdCommand,
  ListGroupMembershipsCommand,
  ResourceNotFoundException,
} from "@aws-sdk/client-identitystore";

import {
  ABORT_REASON_CLASS,
  POLL_INTERVAL_SECONDS,
  RESERVED_TARGET_GROUP_IDS,
  SYNC_CONFIG,
  SYNC_PAIRS,
  type SyncPair,
  type SyncConfig,
} from "./group-sync/config";
import { SyncAbortError } from "./group-sync/errors";
import {
  deriveDisplayName,
  createIdentityDirectory,
  resolveCreateUserName,
  withRetry,
  type IdentityDirectory,
  type IdentityStoreClientLike,
} from "./group-sync/identity";
import { emailRef, memoryLogger } from "./group-sync/log";
import { METRIC_NAMES, memoryMetrics, type Metrics } from "./group-sync/metrics";
import {
  formatRemovalSummary,
  noopNotifier,
  SUBJECT_LIMIT,
  type Notification,
  type Notifier,
} from "./group-sync/notify";
import {
  parseSyncConfig,
  runPair,
  runSync,
  validatePair,
  type PairOutcome,
} from "./group-sync/run";
import {
  buildAssertion,
  createDirectoryClient,
  parseServiceAccountKey,
  type FetchLike,
} from "./group-sync/google";
import {
  fetchSourceMembers,
  type DirectoryClient,
  type DirectoryMember,
  type DirectoryMemberPage,
  type DirectoryUserName,
} from "./group-sync/source";
import {
  ALERT_TOPIC_ENV,
  buildNotifier,
  handle,
  parseOverride,
} from "./group-sync/handler";
import {
  ABORT_ALARM_SPECS,
  ABORT_CLASSES,
  abortFilterPattern,
  ABORT_CLASS_METRICS,
  GROUP_SYNC_ALERT_TOPIC_ARN,
  GROUP_SYNC_ALERT_TOPIC_NAME,
  GROUP_SYNC_ROLE_NAME,
  GROUP_SYNC_PARAMETER_NAME,
  GROUP_SYNC_SECRET_NAME,
  GROUP_SYNC_SCHEDULE_EXPRESSION,
  GROUP_SYNC_TIMEOUT_SECONDS,
  groupSyncLambdaPolicy,
  groupSyncLambdaTrust,
  buildGroupSyncCode,
} from "./group-sync-lambda";
import { GRANT_SESSION_NAME } from "../deploy/components/identity-group-sync-grant";

// ---------------------------------------------------------------------------
// The configured pair, pinned.
//
// Step 3 resolved open question 7: `engineering@goodparty.org` mirrors the
// `Engineers` Identity Center group. The id, mode, cap and allowlist are policy
// and are asserted here so a change to any of them is a change to this test.
// ---------------------------------------------------------------------------

const ENGINEERS_GROUP_ID = "383193a0-7001-70d9-a321-ffe6d8af7378";
const ADMINS_GROUP_ID = "88c1b330-a001-707a-06ca-94e289013bf5";

// The `Approvers` group, the `approvers-google` pair's target. A literal in
// `deploy-infrastructure/group-sync/config.ts` and in the management-account
// grant, both pinned here so the three cannot drift.
const APPROVERS_GROUP_ID = "e841e310-0051-7062-2ea4-9905d12f345e";
// The `Data Engineers` group, the `data-engineers-google` pair's target.
const DATA_ENGINEERS_GROUP_ID = "88914300-a061-70e5-aa91-132b0baa47f5";

const pairById = (id: string) => {
  const found = SYNC_PAIRS.find((pair) => pair.id === id);
  assert.ok(found, `no configured pair ${id}`);
  return found;
};

const identityCenterSource = (): string =>
  fs.readFileSync(
    path.resolve(__dirname, "../deploy/components/identity-center.ts"),
    "utf8",
  );

describe("the configured sync pair", () => {
  it("applies the engineering@ Workspace group into Engineers after its reviewed dry run", () => {
    // Rollout step 4: the pair shipped `dry-run`, the dry run against the real
    // group was reviewed, and this is the reviewed change that flips it to
    // `apply`. It is asserted here rather than assumed, so a pair that quietly
    // starts writing -- or stops -- is a failing test.
    assert.equal(SYNC_PAIRS.length, 3);
    const pair = pairById("engineers-google");
    assert.deepEqual(pair, {
      id: "engineers-google",
      sourceGroupEmail: "engineering@goodparty.org",
      targetGroupId: ENGINEERS_GROUP_ID,
      mode: "apply",
      removalCap: { maxCount: 5, maxFraction: 0.1 },
      allowlist: ["@goodparty.org"],
      removalAlertThreshold: 0,
    });
  });

  it("applies the eng-admin@ Workspace group into Approvers after its reviewed dry run", () => {
    // The second pair is a parallel copy of the first: same id shape, same cap,
    // same allowlist. It shipped `dry-run` because that is "Adding a pair" step
    // 4, its dry run was reviewed, and this is the reviewed change that flips it
    // to `apply`. It is pinned here so flipping it back -- or changing its
    // source, target or allowlist -- is a reviewed change to this test.
    assert.deepEqual(pairById("approvers-google"), {
      id: "approvers-google",
      sourceGroupEmail: "eng-admin@goodparty.org",
      targetGroupId: APPROVERS_GROUP_ID,
      mode: "apply",
      removalCap: { maxCount: 5, maxFraction: 0.1 },
      allowlist: ["@goodparty.org"],
      removalAlertThreshold: 0,
    });
  });

  it("applies the data_engineers@ Workspace group into Data Engineers after its reviewed dry run", () => {
    // "Adding a pair" step 4: the pair shipped `dry-run`, its diff was
    // checked, and this is the reviewed change that flips it to `apply`.
    assert.deepEqual(pairById("data-engineers-google"), {
      id: "data-engineers-google",
      sourceGroupEmail: "data_engineers@goodparty.org",
      targetGroupId: DATA_ENGINEERS_GROUP_ID,
      mode: "apply",
      removalCap: { maxCount: 5, maxFraction: 0.1 },
      allowlist: ["@goodparty.org"],
      removalAlertThreshold: 0,
    });
  });

  it("names a target that exists in identity-center.ts", () => {
    // The group is created out of band, so the id is a literal in two files.
    // Read the source so the two cannot drift, the way sheriff-grant.test.ts
    // pins Admins.
    const source = identityCenterSource();
    assert.match(
      source,
      new RegExp(`Engineers: "${pairById("engineers-google").targetGroupId}"`),
    );
  });

  it("names a target the management-account grant is authorized for", () => {
    // "Adding a pair" is two changes: the config and the grant. A pair whose
    // group ARN is missing from the grant fails closed at its first
    // CreateGroupMembership with an AccessDenied, which is safe but noisy.
    const grant = fs.readFileSync(
      path.resolve(
        __dirname,
        "../deploy/components/identity-group-sync-grant.ts",
      ),
      "utf8",
    );
    for (const pair of SYNC_PAIRS) {
      assert.ok(
        grant.includes(`arn:aws:identitystore:::group/${pair.targetGroupId}`),
        `grant has no ARN for ${pair.id}`,
      );
    }
  });

  it("reserves the Admins group and never configures it as a target", () => {
    assert.match(identityCenterSource(), new RegExp(`Admins: "${ADMINS_GROUP_ID}"`));
    assert.ok(RESERVED_TARGET_GROUP_IDS.includes(ADMINS_GROUP_ID));
    assert.ok(
      SYNC_PAIRS.every((pair) => pair.targetGroupId !== ADMINS_GROUP_ID),
    );
  });

  it("writes a config the handler's parser accepts", () => {
    // Pulumi writes `JSON.stringify(SYNC_CONFIG)` to SSM; the Lambda parses the
    // same string. If the two ever disagree, every run aborts on `invalid-config`
    // and the heartbeat alarm is the only warning.
    const parsed = parseSyncConfig(JSON.stringify(SYNC_CONFIG));
    assert.equal(parsed.pollIntervalSeconds, POLL_INTERVAL_SECONDS);
    assert.deepEqual(parsed.pairs, [...SYNC_PAIRS]);
    for (const pair of parsed.pairs) {
      assert.deepEqual(validatePair(pair), []);
    }
  });

  it("keeps the interval a multiple of 60 with the timeout below it", () => {
    // The alarm periods are this interval; the function must not outlive it.
    assert.equal(POLL_INTERVAL_SECONDS % 60, 0);
    assert.ok(GROUP_SYNC_TIMEOUT_SECONDS < POLL_INTERVAL_SECONDS);
    assert.equal(
      GROUP_SYNC_SCHEDULE_EXPRESSION,
      `rate(${POLL_INTERVAL_SECONDS / 60} minutes)`,
    );
  });
});

// ---------------------------------------------------------------------------
// The Lambda's identity and grant, pinned against the management-account role
// it assumes. The two names are a seam: a drift is an AccessDenied at the first
// run, not an apply-time error.
// ---------------------------------------------------------------------------

describe("the Lambda's execution role", () => {
  it("is named exactly as the grant's trust expects, with the grant's session name", () => {
    assert.equal(GROUP_SYNC_ROLE_NAME, "identity-group-sync");
    assert.equal(GRANT_SESSION_NAME, "identity-group-sync");
    assert.match(
      fs.readFileSync(
        path.resolve(
          __dirname,
          "../deploy/components/identity-group-sync-grant.ts",
        ),
        "utf8",
      ),
      /INFRASTRUCTURE_ACCOUNT_ID\}:role\/identity-group-sync`/,
    );
  });

  it("trusts only lambda.amazonaws.com", () => {
    assert.deepEqual(groupSyncLambdaTrust.Statement, [
      {
        Effect: "Allow",
        Principal: { Service: "lambda.amazonaws.com" },
        Action: "sts:AssumeRole",
      },
    ]);
  });

  it("assumes the one grant role, reads its own secret and config, publishes one summary, writes its own metrics and logs", () => {
    const statements = [...groupSyncLambdaPolicy.Statement];
    const bySid = Object.fromEntries(statements.map((s) => [s.Sid, s]));

    assert.deepEqual(Object.keys(bySid).sort(), [
      "AssumeSyncGrant",
      "OwnLogs",
      "PublishRemovalSummary",
      "PutSyncMetrics",
      "ReadConfig",
      "ReadGoogleSecret",
    ]);
    assert.equal(
      bySid.AssumeSyncGrant.Resource,
      "arn:aws:iam::333022194791:role/identity-group-sync-grant",
    );
    assert.equal(
      bySid.ReadGoogleSecret.Resource,
      `arn:aws:secretsmanager:us-west-2:394495727159:secret:${GROUP_SYNC_SECRET_NAME}-*`,
    );
    assert.equal(
      bySid.ReadConfig.Resource,
      `arn:aws:ssm:us-west-2:394495727159:parameter${GROUP_SYNC_PARAMETER_NAME}`,
    );
    assert.equal(GROUP_SYNC_PARAMETER_NAME, "/identity-group-sync/pairs");
    assert.equal(
      GROUP_SYNC_SECRET_NAME,
      "identity-group-sync/google-service-account",
    );
    assert.equal(bySid.PutSyncMetrics.Resource, "*");
    assert.deepEqual(bySid.PutSyncMetrics.Condition, {
      StringEquals: { "cloudwatch:namespace": "IdentityGroupSync" },
    });
    assert.deepEqual([...bySid.OwnLogs.Action], [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]);
  });

  // The removal summary is the only `sns:Publish` the function holds, and it is
  // the topic the alarms already publish to. Nothing else in SNS.
  it("publishes the removal summary to its own alert topic and nothing else", () => {
    const publish = groupSyncLambdaPolicy.Statement.find(
      (statement) => statement.Sid === "PublishRemovalSummary",
    );
    assert.ok(publish);
    assert.equal(publish.Action, "sns:Publish");
    assert.equal(GROUP_SYNC_ALERT_TOPIC_NAME, "identity-group-sync-alerts");
    assert.equal(
      GROUP_SYNC_ALERT_TOPIC_ARN,
      "arn:aws:sns:us-west-2:394495727159:identity-group-sync-alerts",
    );
    assert.equal(publish.Resource, GROUP_SYNC_ALERT_TOPIC_ARN);
  });

  it("holds no directory, secret-write, KMS or SSM-write permission of its own", () => {
    // Every identitystore call goes through the assumed role; the secret's
    // value is set by hand; the default KMS keys admit the account.
    const actions = groupSyncLambdaPolicy.Statement.flatMap((statement) =>
      Array.isArray(statement.Action) ? statement.Action : [statement.Action],
    );
    for (const action of actions) {
      assert.doesNotMatch(action, /^identitystore:/, action);
      assert.doesNotMatch(action, /^(sso|sso-directory|sso-oauth):/, action);
      assert.doesNotMatch(action, /^kms:/, action);
      assert.doesNotMatch(action, /^ssm:(Put|Delete|GetParameters)/, action);
      assert.doesNotMatch(action, /^secretsmanager:(Put|Create|Update|Delete)/, action);
    }
  });

  it("bundles the handler as the function's only asset", async () => {
    // A broken entry point would otherwise only fail at deploy.
    const archive = buildGroupSyncCode();
    assert.deepEqual(Object.keys(await archive.assets), ["handler.js"]);
  });

  it("takes the impersonation admin from the stack config deploy.sh sets", () => {
    // `googleImpersonationEmail` is deployment state (manual Google setup step
    // 4 in docs/google-group-sync.md), and unset means every pair aborts with
    // `source-read-failed`. Pulumi.*.yaml is gitignored, so the value is
    // declared in deploy.sh the way `providerRoleName` is, and read here into
    // the environment the handler keys on. Pin both ends so a drift is a
    // failing test rather than a red heartbeat after a deploy.
    const lambda = fs.readFileSync(
      path.resolve(__dirname, "group-sync-lambda.ts"),
      "utf8",
    );
    assert.match(lambda, /get\("googleImpersonationEmail"\)/);
    assert.match(lambda, /GOOGLE_IMPERSONATION_EMAIL:/);

    const deploy = fs.readFileSync(
      path.resolve(__dirname, "deploy.sh"),
      "utf8",
    );
    assert.match(
      deploy,
      /pulumi config set googleImpersonationEmail svc-identity-group-sync@goodparty\.org/,
    );
  });
});

// ---------------------------------------------------------------------------
// Fakes. Nothing below reaches Google or AWS.
// ---------------------------------------------------------------------------

const member = (email: string | null, type: string | null): DirectoryMember => ({
  email,
  type,
});

const fakeDirectory = (options: {
  pages: Array<DirectoryMemberPage | Error>;
  groupError?: Error;
  calls?: string[];
  /** Profile names by userKey, for the create path. Absent means "no name". */
  profileNames?: Record<string, DirectoryUserName>;
  profileError?: Error;
}): DirectoryClient => {
  const calls = options.calls ?? [];
  let pageIndex = 0;
  return {
    async getGroup(request) {
      calls.push(`getGroup:${request.groupKey}`);
      if (options.groupError) throw options.groupError;
      return { id: "google-group", email: request.groupKey };
    },
    async listMembers(request) {
      calls.push(`listMembers:${request.groupKey}:${request.pageToken ?? ""}`);
      const page = options.pages[pageIndex++] ?? { members: [] };
      if (page instanceof Error) throw page;
      return page;
    },
    async getUser(request) {
      calls.push(`getUser:${request.userKey}`);
      if (options.profileError) throw options.profileError;
      return options.profileNames?.[request.userKey] ?? {};
    },
  };
};

const fakeIdentity = (options: {
  users?: Record<string, string>;
  memberships?: Array<{ userId: string; membershipId: string }>;
  calls: string[];
  /** Override the write behaviour per member, for failure cases. */
  onCreateUser?: (email: string) => Promise<string>;
  onAddMembership?: (userId: string) => Promise<void>;
  onRemoveMembership?: (membershipId: string) => Promise<void>;
  /** User id to address, for the removal summary. */
  emails?: Record<string, string>;
  /** Override the address read, for the failure path. */
  onDescribeUserEmail?: (userId: string) => Promise<string | null>;
  /**
   * Removed user ids whose address was read, in order. Kept out of `calls` on
   * purpose: `calls` is asserted whole by the ordering tests, and the name read
   * happens after the writes that matter.
   */
  describes?: string[];
}): IdentityDirectory => {
  const users = { ...(options.users ?? {}) };
  const memberships = [...(options.memberships ?? [])];
  const calls = options.calls;
  return {
    async resolveUserId(email) {
      calls.push(`GetUserId:${email}`);
      return users[email] ?? null;
    },
    async describeUserEmail(userId) {
      options.describes?.push(userId);
      if (options.onDescribeUserEmail) {
        return options.onDescribeUserEmail(userId);
      }
      return options.emails?.[userId] ?? null;
    },
    async createUser(email, name) {
      calls.push(`CreateUser:${email}`);
      if (options.onCreateUser) return options.onCreateUser(email);
      // The name the run resolved is recorded so a test can assert on which
      // path named the user, the way the real adapter logs `nameSource`.
      if (name?.givenName || name?.familyName) {
        calls.push(`CreateUser-name:${name.givenName}/${name.familyName}`);
      }
      const userId = `u-${email.split("@")[0]}`;
      users[email] = userId;
      return userId;
    },
    async addMembership(userId) {
      calls.push(`CreateGroupMembership:${userId}`);
      if (options.onAddMembership) return options.onAddMembership(userId);
    },
    async removeMembership(membershipId) {
      calls.push(`DeleteGroupMembership:${membershipId}`);
      if (options.onRemoveMembership) return options.onRemoveMembership(membershipId);
      const index = memberships.findIndex(
        (entry) => entry.membershipId === membershipId,
      );
      if (index >= 0) memberships.splice(index, 1);
    },
    async listMemberships() {
      calls.push("ListGroupMemberships");
      return memberships;
    },
  };
};

const WRITE_CALLS = /^(CreateUser|CreateGroupMembership|DeleteGroupMembership):/;

const writes = (calls: string[]): string[] =>
  calls.filter((call) => WRITE_CALLS.test(call));

const pair = (overrides: Partial<SyncPair> = {}): SyncPair => ({
  id: "test-pair",
  sourceGroupEmail: "engineering@goodparty.org",
  targetGroupId: ENGINEERS_GROUP_ID,
  mode: "apply",
  removalCap: { maxCount: 5, maxFraction: 0.1 },
  allowlist: ["@goodparty.org"],
  removalAlertThreshold: 0,
  ...overrides,
});

const metricValues = (
  records: Array<{ pairId: string; values: Array<{ name: string; value: number; dimensions?: Record<string, string> }> }>,
  pairId: string,
): Map<string, number> => {
  const map = new Map<string, number>();
  for (const record of records.filter((entry) => entry.pairId === pairId)) {
    for (const value of record.values) map.set(value.name, value.value);
  }
  return map;
};

/**
 * A notifier that keeps what it was asked to send.
 *
 * The summary is the one place an address leaves the job, so the tests assert
 * on the message content here and on the absence of addresses in every log
 * line separately.
 */
const fakeNotifier = (options: { failWith?: Error } = {}): {
  notifier: Notifier;
  messages: Notification[];
} => {
  const messages: Notification[] = [];
  return {
    messages,
    notifier: {
      async publish(notification) {
        if (options.failWith) throw options.failWith;
        messages.push(notification);
      },
    },
  };
};

const runWith = async (options: {
  syncPair: SyncPair;
  directory: DirectoryClient;
  identity: IdentityDirectory;
  overrideRemovalCap?: boolean;
  notify?: Notifier;
}): Promise<{
  outcome: PairOutcome;
  metrics: ReturnType<typeof memoryMetrics>;
  log: ReturnType<typeof memoryLogger>;
  notifications: Notification[];
}> => {
  const metrics = memoryMetrics();
  const log = memoryLogger();
  const sink = fakeNotifier();
  const outcome = await runPair(options.syncPair, {
    directory: options.directory,
    identity: options.identity,
    metrics: metrics.metrics,
    notify: options.notify ?? sink.notifier,
    log: log.log,
    now: () => 0,
    ...(options.overrideRemovalCap
      ? { overrideRemovalCap: options.overrideRemovalCap }
      : {}),
  });
  return { outcome, metrics, log, notifications: sink.messages };
};

// ---------------------------------------------------------------------------
// Step 6: dry-run applies nothing.
// ---------------------------------------------------------------------------

describe("dry-run", () => {
  it("computes and logs the diff and applies nothing", async () => {
    const calls: string[] = [];
    const { outcome, metrics } = await runWith({
      syncPair: pair({ mode: "dry-run" }),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({
        users: {},
        memberships: [{ userId: "u-departed", membershipId: "m-departed" }],
        calls,
      }),
    });

    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.wouldAdd, 1);
    assert.equal(outcome.counts.wouldRemove, 1);
    assert.equal(outcome.counts.added, 0);
    assert.equal(outcome.counts.removed, 0);
    // The whole point: not one write, not even for the member that is already
    // resolvable.
    assert.deepEqual(writes(calls), []);
    // `Removed` stays zero so the removals alarm does not page on a rehearsal;
    // the heartbeat is still emitted, because the run did happen.
    const values = metricValues(metrics.records, "test-pair");
    assert.equal(values.get(METRIC_NAMES.added), 0);
    assert.equal(values.get(METRIC_NAMES.removed), 0);
    assert.equal(values.get(METRIC_NAMES.success), 1);
  });
});

// ---------------------------------------------------------------------------
// Step 6: the reserved-target guard, in the handler as well as the config.
// ---------------------------------------------------------------------------

describe("reserved target", () => {
  it("refuses the Admins group and changes nothing", async () => {
    const calls: string[] = [];
    const { outcome, metrics, log } = await runWith({
      syncPair: pair({ targetGroupId: ADMINS_GROUP_ID }),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({
        memberships: [{ userId: "u-x", membershipId: "m-x" }],
        calls,
      }),
    });

    assert.equal(outcome.aborted?.reason, "reserved-target");
    assert.deepEqual(calls, []);
    assert.deepEqual(writes(calls), []);
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.reason, "reserved-target");
    const values = metricValues(metrics.records, "test-pair");
    assert.equal(values.get(METRIC_NAMES.aborted), 1);
    // No heartbeat on an abort: the absence is the dead-man's switch.
    assert.equal(values.get(METRIC_NAMES.success), undefined);
  });

  it("is refused by the pair loop with reason reserved-target, before any read", async () => {
    const calls: string[] = [];
    const metrics = memoryMetrics();
    const log = memoryLogger();
    const outcomes = await runSync({
      config: {
        pollIntervalSeconds: 900,
        pairs: [pair({ targetGroupId: ADMINS_GROUP_ID, mode: "apply" })],
      },
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
        calls,
      }),
      identityFor: () => fakeIdentity({ users: {}, memberships: [], calls }),
      metrics: metrics.metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
    });

    // The plan's pinned assertion: the reason is `reserved-target`, not the
    // `invalid-config` a malformed pair gets, and the pair never read anything.
    assert.equal(outcomes[0].aborted?.reason, "reserved-target");
    assert.deepEqual(calls, []);
    assert.equal(
      metricValues(metrics.records, "test-pair").get(METRIC_NAMES.aborted),
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// The single most important test: a partial source read produces no writes.
// Step 2 pinned the adapter's rejection; this pins that the handler's apply
// step is never reached.
// ---------------------------------------------------------------------------

describe("incomplete source read", () => {
  it("aborts the pair and makes no CreateUser, CreateGroupMembership or DeleteGroupMembership call", async () => {
    const calls: string[] = [];
    const { outcome, metrics } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [
          { members: [member("alice@goodparty.org", "USER")], nextPageToken: "p2" },
          new Error("500 backendError"),
        ],
      }),
      identity: fakeIdentity({
        memberships: [
          { userId: "u-bob", membershipId: "m-bob" },
          { userId: "u-carol", membershipId: "m-carol" },
        ],
        calls,
      }),
    });

    assert.equal(outcome.aborted?.reason, "source-read-failed");
    assert.deepEqual(writes(calls), []);
    // The target was never even listed: the read failed before step 4.
    assert.ok(!calls.includes("ListGroupMemberships"));
    const values = metricValues(metrics.records, "test-pair");
    assert.equal(values.get(METRIC_NAMES.aborted), 1);
    assert.equal(values.get(METRIC_NAMES.success), undefined);
  });

  it("aborts on a domain-wide CUSTOMER member rather than mass-removing", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member(null, "CUSTOMER")] }],
      }),
      identity: fakeIdentity({
        memberships: [{ userId: "u-bob", membershipId: "m-bob" }],
        calls,
      }),
    });
    assert.equal(outcome.aborted?.reason, "domain-wide-membership");
    assert.deepEqual(writes(calls), []);
  });
});

// ---------------------------------------------------------------------------
// Step 6: the removal cap, and the invocation-payload override.
// ---------------------------------------------------------------------------

describe("removal cap", () => {
  const memberships = Array.from({ length: 20 }, (_, index) => ({
    userId: `u-${index}`,
    membershipId: `m-${index}`,
  }));

  it("aborts the whole pair on a large removal, adds included", async () => {
    const calls: string[] = [];
    const { outcome, metrics } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("new@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({ memberships, calls }),
    });

    assert.equal(outcome.aborted?.reason, "removal-cap");
    // Even the add that would have been safe is not applied: a large removal
    // means the source is not what we think it is.
    assert.deepEqual(writes(calls), []);
    const values = metricValues(metrics.records, "test-pair");
    assert.equal(values.get(METRIC_NAMES.removalCapTripped), 1);
    assert.equal(values.get(METRIC_NAMES.aborted), 1);
  });

  it("lets an explicit override through, and records it", async () => {
    const calls: string[] = [];
    const directory = fakeDirectory({ pages: [{ members: [] }] });
    const identity = fakeIdentity({ memberships, calls });
    const metrics = memoryMetrics();
    const log = memoryLogger();

    const outcomes = await runSync({
      config: { pollIntervalSeconds: 900, pairs: [pair()] },
      directory,
      identityFor: () => identity,
      metrics: metrics.metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
      override: { pairId: "test-pair", overrideRemovalCap: true },
    });

    assert.equal(outcomes[0].aborted, null);
    assert.equal(outcomes[0].counts.removed, 20);
    assert.deepEqual(
      writes(calls).filter((call) => call.startsWith("DeleteGroupMembership")),
      memberships.map((entry) => `DeleteGroupMembership:${entry.membershipId}`),
    );
    const completed = log.events.find((entry) => entry.event === "sync.completed");
    assert.equal(completed?.fields.overridden, true);
  });

  it("still evaluates the cap in dry-run and reports it without aborting", async () => {
    const calls: string[] = [];
    const { outcome, metrics } = await runWith({
      syncPair: pair({ mode: "dry-run" }),
      directory: fakeDirectory({ pages: [{ members: [] }] }),
      identity: fakeIdentity({ memberships, calls }),
    });
    assert.equal(outcome.aborted, null);
    assert.deepEqual(writes(calls), []);
    assert.equal(
      metricValues(metrics.records, "test-pair").get(
        METRIC_NAMES.removalCapTripped,
      ),
      1,
    );
    assert.equal(
      metricValues(metrics.records, "test-pair").get(METRIC_NAMES.success),
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// Step 7: apply order, idempotency and the ambiguous-user stop.
// ---------------------------------------------------------------------------

describe("apply", () => {
  it("creates, then adds, then removes", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
        calls,
      }),
      identity: fakeIdentity({
        users: {},
        memberships: [{ userId: "u-gone", membershipId: "m-gone" }],
        calls,
      }),
    });

    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.added, 1);
    assert.equal(outcome.counts.removed, 1);
    assert.deepEqual(calls, [
      "getGroup:engineering@goodparty.org",
      "listMembers:engineering@goodparty.org:",
      // Step 3's resolution pass, then the target, then the profile that names
      // the new user, then the create.
      "GetUserId:alice@goodparty.org",
      "ListGroupMemberships",
      // Create, then add, then remove: the group is never briefly smaller
      // than the union of source and target.
      "getUser:alice@goodparty.org",
      "CreateUser:alice@goodparty.org",
      "CreateGroupMembership:u-alice",
      "DeleteGroupMembership:m-gone",
    ]);
  });

  it("names a new user from their Google profile, not from the address", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("swain@goodparty.org", "USER")] }],
        calls,
        profileNames: {
          "swain@goodparty.org": { givenName: "Robin", familyName: "Swain" },
        },
      }),
      identity: fakeIdentity({ users: {}, memberships: [], calls }),
    });

    assert.equal(outcome.aborted, null);
    // The profile wins over the derived placeholder, which for this address
    // would have been "Swain" / "Swain".
    assert.ok(calls.includes("CreateUser-name:Robin/Swain"));
  });

  it("falls back to the derived name when the profile lookup fails", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("swain@goodparty.org", "USER")] }],
        calls,
        profileError: new Error("HTTP 403"),
      }),
      identity: fakeIdentity({ users: {}, memberships: [], calls }),
    });

    // A cosmetic lookup must never fail the pair: the create still happens,
    // and `createUser` derives a valid name for it.
    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.added, 1);
    assert.ok(calls.includes("CreateUser:swain@goodparty.org"));
    assert.ok(!calls.some((call) => call.startsWith("CreateUser-name:")));
  });

  it("still removes members when every profile lookup fails", async () => {
    // The ordering decision: the profile read is part of the create pass and
    // cannot gate the access-reducing pass behind it.
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("swain@goodparty.org", "USER")] }],
        calls,
        profileError: new Error("HTTP 403"),
      }),
      identity: fakeIdentity({
        users: {},
        memberships: [{ userId: "u-gone", membershipId: "m-gone" }],
        calls,
      }),
    });

    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.removed, 1);
    assert.ok(calls.includes("DeleteGroupMembership:m-gone"));
  });

  it("reuses an existing user instead of creating one", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({
        users: { "alice@goodparty.org": "u-alice" },
        memberships: [],
        calls,
      }),
    });
    assert.equal(outcome.counts.toCreate, 0);
    assert.ok(!calls.some((call) => call.startsWith("CreateUser:")));
    assert.deepEqual(
      writes(calls).filter((call) => call.startsWith("CreateGroupMembership")),
      ["CreateGroupMembership:u-alice"],
    );
  });

  it("is a no-op when the run already converged", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({
        users: { "alice@goodparty.org": "u-alice" },
        memberships: [{ userId: "u-alice", membershipId: "m-alice" }],
        calls,
      }),
    });
    assert.equal(outcome.aborted, null);
    assert.deepEqual(writes(calls), []);
    assert.equal(outcome.counts.added, 0);
    assert.equal(outcome.counts.removed, 0);
  });

  it("counts a failed write and withholds the heartbeat", async () => {
    const calls: string[] = [];
    const { outcome, metrics } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identity: fakeIdentity({
        users: { "alice@goodparty.org": "u-alice" },
        memberships: [],
        calls,
        onAddMembership: async () => {
          throw new SyncAbortError("apply-failed", "boom");
        },
      }),
    });
    assert.equal(outcome.aborted?.reason, "apply-failed");
    assert.equal(outcome.counts.failed, 1);
    const values = metricValues(metrics.records, "test-pair");
    // The heartbeat is absent so the dead-man's alarm sees a sync that did not
    // complete, not only a metric that says "failed".
    assert.equal(values.get(METRIC_NAMES.success), undefined);
    assert.equal(values.get(METRIC_NAMES.failed), 1);
  });

  it("stops on an ambiguous user rather than adding a duplicate", async () => {
    const calls: string[] = [];
    const { outcome } = await runWith({
      syncPair: pair(),
      directory: fakeDirectory({
        pages: [
          {
            members: [
              member("alice@goodparty.org", "USER"),
              member("bob@goodparty.org", "USER"),
            ],
          },
        ],
      }),
      identity: fakeIdentity({
        users: {},
        memberships: [],
        calls,
        onCreateUser: async () => {
          throw new SyncAbortError("ambiguous-user", "conflict, no user");
        },
      }),
    });
    assert.equal(outcome.aborted?.reason, "ambiguous-user");
    // The second member was never attempted.
    assert.equal(
      calls.filter((call) => call.startsWith("CreateUser:")).length,
      1,
    );
  });
});

// ---------------------------------------------------------------------------
// Step 9: the removal summary that names who left. The alarm says how many;
// this is the only signal that says who, and the only place an address leaves
// the job.
// ---------------------------------------------------------------------------

describe("the removal summary", () => {
  const removedMemberships = [
    { userId: "u-alice", membershipId: "m-alice" },
    { userId: "u-bob", membershipId: "m-bob" },
  ];
  const addresses = {
    "u-alice": "alice@goodparty.org",
    "u-bob": "bob@goodparty.org",
  };

  /**
   * The removal cap is a different guard from the alert threshold, and it is
   * deliberately wide here: this block is about the threshold, so a two-member
   * target must not trip the cap on its 10% fraction.
   */
  const summaryPair = (
    overrides: Partial<SyncPair> = {},
  ): SyncPair =>
    pair({ removalCap: { maxCount: 100, maxFraction: 1 }, ...overrides });

  /** No pair here reads Google, so one empty page is the whole source. */
  const emptySource = (): DirectoryClient =>
    fakeDirectory({ pages: [{ members: [] }] });

  it("publishes nothing below the pair's threshold", async () => {
    const calls: string[] = [];
    const describes: string[] = [];
    const { outcome, notifications } = await runWith({
      // Two removals, threshold 2: the alarm stays quiet and so does the
      // summary. `Removed > threshold` is strict, the same comparison the
      // CloudWatch alarm uses.
      syncPair: summaryPair({ removalAlertThreshold: 2 }),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: removedMemberships,
        calls,
        describes,
        emails: addresses,
      }),
    });

    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.removed, 2);
    assert.deepEqual(notifications, []);
    // Not even the lookup runs: the summary is not built to be thrown away.
    assert.deepEqual(describes, []);
  });

  it("publishes one summary naming every removed address at the threshold", async () => {
    const calls: string[] = [];
    const describes: string[] = [];
    const { outcome, notifications, log } = await runWith({
      syncPair: summaryPair({ removalAlertThreshold: 1 }),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: removedMemberships,
        calls,
        describes,
        emails: addresses,
      }),
    });

    assert.equal(outcome.aborted, null);
    assert.equal(notifications.length, 1);
    const [notification] = notifications;
    assert.equal(
      notification.subject,
      "[IdentityGroupSync] test-pair removed 2 members",
    );
    // One message, both addresses, one per line.
    assert.match(notification.body, /^\s+alice@goodparty\.org$/m);
    assert.match(notification.body, /^\s+bob@goodparty\.org$/m);
    assert.match(notification.body, /Source group: engineering@goodparty\.org/);
    assert.match(notification.body, new RegExp(ENGINEERS_GROUP_ID));
    assert.match(notification.body, /Run \(UTC\): 1970-01-01T00:00:00\.000Z/);
    assert.deepEqual(describes, ["u-alice", "u-bob"]);

    // The rule the summary must not break: the addresses are in the email and
    // nowhere in CloudWatch.
    const logged = JSON.stringify(log.events);
    assert.ok(!logged.includes("alice@goodparty.org"), logged);
    assert.ok(!logged.includes("bob@goodparty.org"), logged);
    const published = log.events.find(
      (entry) => entry.event === "notify.published",
    );
    assert.equal(published?.fields.removedCount, 2);
    assert.equal(published?.fields.unresolvedCount, 0);
  });

  it("falls back to the user id when the address lookup throws, and says so", async () => {
    const calls: string[] = [];
    const { notifications, log, outcome } = await runWith({
      syncPair: summaryPair(),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: removedMemberships,
        calls,
        onDescribeUserEmail: async (userId) => {
          if (userId === "u-bob") {
            throw new SyncAbortError(
              "identity-read-failed",
              "DescribeUser failed: AccessDeniedException",
            );
          }
          return addresses["u-alice"] ?? null;
        },
      }),
    });

    // A failed name read is not a failed run: the removal already happened.
    assert.equal(outcome.aborted, null);
    assert.equal(notifications.length, 1);
    const body = notifications[0].body;
    assert.match(body, /^\s+alice@goodparty\.org$/m);
    assert.match(body, /^\s+u-bob$/m);
    assert.match(body, /1 of these is an Identity Store user id, not an address/);

    const skipped = log.events.find(
      (entry) =>
        entry.event === "member.skipped" &&
        entry.fields.reason === "removal-name-lookup-failed",
    );
    assert.equal(skipped?.fields.userId, "u-bob");
    assert.match(String(skipped?.fields.error), /AccessDeniedException/);
    // Even the failure line carries no address.
    assert.ok(!JSON.stringify(log.events).includes("alice@goodparty.org"));
  });

  it("treats a missing user as a fallback too, not as a failure", async () => {
    // `ResourceNotFoundException` reads as `null`, which is what a member that
    // was deleted between the removal and the summary looks like.
    const calls: string[] = [];
    const { notifications, outcome } = await runWith({
      syncPair: summaryPair(),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: [{ userId: "u-gone", membershipId: "m-gone" }],
        calls,
        emails: {},
      }),
    });
    assert.equal(outcome.aborted, null);
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].body, /^\s+u-gone$/m);
  });

  it("publishes nothing on a dry-run, even with removals in the diff", async () => {
    const calls: string[] = [];
    const describes: string[] = [];
    const { outcome, notifications } = await runWith({
      syncPair: summaryPair({ mode: "dry-run" }),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: removedMemberships,
        calls,
        describes,
        emails: addresses,
      }),
    });
    assert.equal(outcome.counts.wouldRemove, 2);
    assert.equal(outcome.counts.removed, 0);
    assert.deepEqual(notifications, []);
    assert.deepEqual(describes, []);
  });

  it("publishes nothing on an abort", async () => {
    const calls: string[] = [];
    const describes: string[] = [];
    const memberships = Array.from({ length: 20 }, (_, index) => ({
      userId: `u-${index}`,
      membershipId: `m-${index}`,
    }));
    const { outcome, notifications } = await runWith({
      // The narrow default cap, so 20 removals of 20 trip it. The abort is the
      // point: no writes, no summary, only the `Aborted` and
      // `RemovalCapTripped` alarms.
      syncPair: pair(),
      directory: emptySource(),
      identity: fakeIdentity({ memberships, calls, describes }),
    });

    // The cap aborted the pair before a single removal, so there is nothing to
    // report and the `Aborted` alarm is the signal.
    assert.equal(outcome.aborted?.reason, "removal-cap");
    assert.equal(outcome.counts.removed, 0);
    assert.deepEqual(notifications, []);
    assert.deepEqual(describes, []);
  });

  it("still reports the removals when a later write fails", async () => {
    // The removals happen last, and a failure among them aborts the pair. The
    // removals that did land are worth naming regardless.
    const calls: string[] = [];
    const { outcome, notifications } = await runWith({
      syncPair: summaryPair(),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: [
          { userId: "u-alice", membershipId: "m-alice" },
          { userId: "u-bob", membershipId: "m-bob" },
        ],
        calls,
        emails: addresses,
        onRemoveMembership: async (membershipId) => {
          if (membershipId === "m-bob") throw new Error("AccessDenied");
        },
      }),
    });

    assert.equal(outcome.aborted?.reason, "apply-failed");
    assert.equal(outcome.counts.removed, 1);
    assert.equal(notifications.length, 1);
    assert.equal(
      notifications[0].subject,
      "[IdentityGroupSync] test-pair removed 1 member",
    );
    assert.match(notifications[0].body, /^\s+alice@goodparty\.org$/m);
    assert.ok(!notifications[0].body.includes("bob@goodparty.org"));
  });

  it("does not fail the run when the publish itself fails", async () => {
    const calls: string[] = [];
    const sink = fakeNotifier({ failWith: new Error("SNS unavailable") });
    const { outcome, log } = await runWith({
      syncPair: summaryPair(),
      directory: emptySource(),
      identity: fakeIdentity({
        memberships: [{ userId: "u-alice", membershipId: "m-alice" }],
        calls,
        emails: addresses,
      }),
      notify: sink.notifier,
    });

    assert.equal(outcome.aborted, null);
    assert.equal(outcome.counts.removed, 1);
    const failed = log.events.find((entry) => entry.event === "notify.failed");
    assert.match(String(failed?.fields.error), /SNS unavailable/);
    assert.equal(
      log.events.find((entry) => entry.event === "notify.published"),
      undefined,
    );
  });

  it("reads as an expected event, with the counts and the audit-log pointer", () => {
    const { subject, body } = formatRemovalSummary({
      pairId: "engineers-google",
      sourceGroupEmail: "engineering@goodparty.org",
      targetGroupId: ENGINEERS_GROUP_ID,
      removedAt: new Date("2026-12-02T22:28:00.000Z"),
      removed: [{ value: "alice@goodparty.org", resolved: true }],
      counts: { added: 1, skipped: 2, failed: 0 },
    });

    assert.equal(
      subject,
      "[IdentityGroupSync] engineers-google removed 1 member",
    );
    assert.match(body, /Run \(UTC\): 2026-12-02T22:28:00\.000Z/);
    assert.match(body, /Added: 1 {2}Skipped: 2 {2}Failed: 0/);
    assert.match(body, /This is expected when a member leaves/);
    assert.match(body, /Google Admin console/);
    assert.match(body, /engineering@goodparty\.org/);
    // A real address needs no explanation, so the fallback note is absent.
    assert.ok(!body.includes("not an address"));
  });

  it("keeps the subject inside SNS's 100-character limit", () => {
    const { subject } = formatRemovalSummary({
      pairId: "x".repeat(200),
      sourceGroupEmail: "engineering@goodparty.org",
      targetGroupId: ENGINEERS_GROUP_ID,
      removedAt: new Date(0),
      removed: [{ value: "alice@goodparty.org", resolved: true }],
      counts: { added: 0, skipped: 0, failed: 0 },
    });
    // SNS rejects a longer subject, which would drop the whole message.
    assert.equal(subject.length, SUBJECT_LIMIT);
  });
});

// ---------------------------------------------------------------------------
// Step 1: config validation, and one bad pair not taking down the others.
// ---------------------------------------------------------------------------

describe("config", () => {
  it("parses the envelope and rejects an unusable poll interval", () => {
    assert.equal(
      parseSyncConfig(
        JSON.stringify({ pollIntervalSeconds: 900, pairs: [] } as SyncConfig),
      ).pollIntervalSeconds,
      900,
    );
    for (const bad of [
      "not json",
      JSON.stringify({ pollIntervalSeconds: 90, pairs: [] }),
      JSON.stringify({ pollIntervalSeconds: 900 }),
    ]) {
      assert.throws(
        () => parseSyncConfig(bad),
        (err: unknown) =>
          err instanceof SyncAbortError && err.reason === "invalid-config",
      );
    }
  });

  it("reports every problem in a pair, not just the first", () => {
    const problems = validatePair({
      id: "",
      sourceGroupEmail: "not-an-address",
      targetGroupId: "g-1",
      mode: "nope",
      removalCap: { maxCount: -1, maxFraction: 2 },
      allowlist: [],
      removalAlertThreshold: -1,
    });
    assert.ok(problems.length >= 7, problems.join("; "));
  });

  it("treats a reserved target as well-formed config, refused by the guard instead", () => {
    // The reason matters: `invalid-config` would say "the pair is broken", and
    // `reserved-target` says "this group is off limits", which is what an
    // operator needs to read.
    assert.deepEqual(
      validatePair(pair({ targetGroupId: ADMINS_GROUP_ID })),
      [],
    );
  });

  it("skips an invalid pair with invalid-config and still runs the good one", async () => {
    const calls: string[] = [];
    const metrics = memoryMetrics();
    const log = memoryLogger();
    const outcomes = await runSync({
      config: {
        pollIntervalSeconds: 900,
        pairs: [
          pair({ id: "broken", sourceGroupEmail: "nope" }),
          pair({ id: "good", mode: "dry-run" }),
        ],
      },
      directory: fakeDirectory({
        pages: [{ members: [member("alice@goodparty.org", "USER")] }],
      }),
      identityFor: () =>
        fakeIdentity({ users: {}, memberships: [], calls }),
      metrics: metrics.metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
    });

    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[0].aborted?.reason, "invalid-config");
    assert.equal(outcomes[1].aborted, null);
    // The broken pair never reached the source read.
    assert.ok(!calls.some((call) => call.includes("listMembers")));
  });
});

// ---------------------------------------------------------------------------
// The invocation shapes and the SSM read.
// ---------------------------------------------------------------------------

const handlerDeps = (options: {
  raw?: string | (() => Promise<string>);
  calls?: string[];
  identity?: IdentityDirectory;
  metrics?: Metrics;
  notify?: Notifier;
  pages?: DirectoryMemberPage[];
}) => {
  const calls = options.calls ?? [];
  const log = memoryLogger();
  const metrics = options.metrics ?? memoryMetrics().metrics;
  return {
    calls,
    log,
    deps: {
      readParameter: async () => {
        if (typeof options.raw === "function") return options.raw();
        return options.raw ?? JSON.stringify(SYNC_CONFIG);
      },
      buildDirectory: async () =>
        fakeDirectory({
          pages: options.pages ?? [
            { members: [member("alice@goodparty.org", "USER")] },
          ],
          calls,
        }),
      buildIdentity: async () =>
        options.identity ?? fakeIdentity({ users: {}, memberships: [], calls }),
      metrics,
      notify: options.notify ?? noopNotifier,
      log: log.log,
      now: () => 0,
    },
  };
};

describe("the invocation", () => {
  it("skips the removal summary with one log line when no alert topic is set", async () => {
    // A local invocation has no topic. The sync still runs; only the summary is
    // lost, and it says so once rather than per pair.
    assert.equal(ALERT_TOPIC_ENV, "ALERT_TOPIC_ARN");
    const log = memoryLogger();
    const notify = buildNotifier({ topicArn: "", log: log.log });
    assert.equal(
      log.events.filter((entry) => entry.event === "notify.disabled").length,
      1,
    );
    // Publishing is a no-op rather than a throw, so `run.ts` needs no branch.
    await notify.publish({ subject: "s", body: "b" });
  });

  it("refuses an unrecognised action rather than treating it as a run", async () => {
    const calls: string[] = [];
    const { deps, log } = handlerDeps({ calls });
    const outcomes = await handle({ action: "apply" }, deps);
    assert.deepEqual(outcomes, []);
    assert.deepEqual(calls, []);
    assert.equal(
      log.events.find((entry) => entry.event === "sync.aborted")?.fields.reason,
      "invalid-config",
    );
  });

  it("aborts the whole invocation when SSM cannot be read", async () => {
    const calls: string[] = [];
    const { deps, log } = handlerDeps({
      calls,
      raw: async () => {
        throw new Error("ParameterNotFound");
      },
    });
    const outcomes = await handle({ action: "sync" }, deps);
    assert.deepEqual(outcomes, []);
    // Nothing was read and nothing was written.
    assert.deepEqual(calls, []);
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.reason, "invalid-config");
    assert.match(String(aborted?.fields.detail), /ParameterNotFound/);
  });

  it("parses the manual override payload and ignores everything else about it", () => {
    assert.deepEqual(parseOverride({ action: "sync" }), {
      overrideRemovalCap: false,
    });
    assert.deepEqual(
      parseOverride({
        action: "sync",
        pairId: "engineers-google",
        overrideRemovalCap: true,
      }),
      { pairId: "engineers-google", overrideRemovalCap: true },
    );
    // Only a literal `true` is an override.
    assert.equal(
      parseOverride({ action: "sync", overrideRemovalCap: "true" })
        ?.overrideRemovalCap,
      false,
    );
    // An EventBridge scheduled event has no `action` and runs every pair.
    assert.equal(parseOverride({ version: "0", source: "aws.events" }), undefined);
  });

  it("refuses an override that names no pair, rather than ignoring it", async () => {
    // The override is applied per pair, so one without a `pairId` cannot mean
    // anything. Accepting it and doing nothing would look to the operator like
    // the cap had been let through.
    assert.throws(
      () => parseOverride({ action: "sync", overrideRemovalCap: true }),
      (err: unknown) =>
        err instanceof SyncAbortError &&
        err.reason === "invalid-config" &&
        /pairId/.test(err.message),
    );

    const calls: string[] = [];
    const { deps, log } = handlerDeps({ calls });
    const outcomes = await handle(
      { action: "sync", overrideRemovalCap: true },
      deps,
    );
    assert.deepEqual(outcomes, []);
    assert.deepEqual(calls, []);
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.reason, "invalid-config");
    assert.match(String(aborted?.fields.detail), /pairId/);
  });

  it("refuses an override that names a pair which is not configured", async () => {
    const calls: string[] = [];
    const metrics = memoryMetrics();
    const log = memoryLogger();
    const outcomes = await runSync({
      config: { pollIntervalSeconds: 900, pairs: [pair({ mode: "dry-run" })] },
      directory: fakeDirectory({ pages: [{ members: [] }], calls }),
      identityFor: () => fakeIdentity({ users: {}, memberships: [], calls }),
      metrics: metrics.metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
      override: { pairId: "not-a-pair", overrideRemovalCap: true },
    });
    // No pair ran, and the run says why instead of reporting success by
    // omission.
    assert.deepEqual(outcomes, []);
    assert.deepEqual(calls, []);
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.reason, "invalid-config");
    assert.match(String(aborted?.fields.detail), /not-a-pair/);
  });

  it("runs the configured pairs from the SSM value in their configured mode", async () => {
    const calls: string[] = [];
    const metrics = memoryMetrics();
    const alice = { members: [member("alice@goodparty.org", "USER")] };
    // One page per source group. The fake directory pages across every pair in
    // an invocation, so the second pair needs its own page to see the member.
    const { deps } = handlerDeps({
      calls,
      metrics: metrics.metrics,
      pages: [alice, alice, alice],
    });
    const outcomes = await handle({ action: "sync" }, deps);

    // Every configured pair runs, in config order, and all three are `apply`,
    // so each one's diff reaches the write path. This test is what would fail
    // if a mode in the config stopped matching the mode the handler acts on.
    assert.deepEqual(
      outcomes.map((outcome) => outcome.pairId),
      ["engineers-google", "approvers-google", "data-engineers-google"],
    );
    for (const outcome of outcomes) {
      assert.equal(outcome.aborted, null);
      assert.equal(outcome.counts.wouldAdd, 1);
      assert.equal(outcome.counts.added, 1);
    }
    // One create and one membership per pair, the same fixture member in each
    // pair's own target group.
    assert.deepEqual(writes(calls), [
      "CreateUser:alice@goodparty.org",
      "CreateGroupMembership:u-alice",
      "CreateUser:alice@goodparty.org",
      "CreateGroupMembership:u-alice",
      "CreateUser:alice@goodparty.org",
      "CreateGroupMembership:u-alice",
    ]);
    for (const pairId of ["engineers-google", "approvers-google", "data-engineers-google"]) {
      assert.equal(
        metricValues(metrics.records as never, pairId).get(METRIC_NAMES.success),
        1,
      );
    }
  });

  it("restricts a manual invocation to the one pair it names", async () => {
    const calls: string[] = [];
    const config: SyncConfig = {
      pollIntervalSeconds: 900,
      pairs: [pair({ id: "a", mode: "dry-run" }), pair({ id: "b", mode: "dry-run" })],
    };
    const { deps } = handlerDeps({ calls, raw: JSON.stringify(config) });
    const outcomes = await handle({ action: "sync", pairId: "b" }, deps);
    assert.deepEqual(outcomes.map((outcome) => outcome.pairId), ["b"]);
  });
});

// ---------------------------------------------------------------------------
// The Identity Store adapter's idempotency, driven through a fake SDK client so
// the command shapes and the error handling are exercised too.
// ---------------------------------------------------------------------------

const sdkClient = (
  handler: (command: unknown) => Promise<unknown>,
): IdentityStoreClientLike =>
  ({ send: handler }) as unknown as IdentityStoreClientLike;

describe("identity adapter", () => {
  it("resolves on emails.value and treats ResourceNotFound as 'create it'", async () => {
    const seen: string[] = [];
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof GetUserIdCommand) {
          seen.push(
            `${command.input.AlternateIdentifier?.UniqueAttribute?.AttributePath}="${command.input.AlternateIdentifier?.UniqueAttribute?.AttributeValue}"`,
          );
          throw new ResourceNotFoundException({
            message: "no such user",
            $metadata: {},
          });
        }
        throw new Error("unexpected command");
      }),
    });
    assert.equal(await directory.resolveUserId("Alice@GoodParty.org"), null);
    assert.deepEqual(seen, ['emails.value="alice@goodparty.org"']);
  });

  it("treats ConflictException on CreateUser as success once the user resolves", async () => {
    let resolves = 0;
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof GetUserIdCommand) {
          resolves += 1;
          // First resolution (before the create) misses; the re-resolve after
          // the conflict finds the user.
          if (resolves === 1) {
            throw new ResourceNotFoundException({ message: "", $metadata: {} });
          }
          return { UserId: "u-alice" };
        }
        if (command instanceof CreateUserCommand) {
          assert.equal(command.input.UserName, "alice@goodparty.org");
          assert.equal(command.input.Emails?.[0]?.Value, "alice@goodparty.org");
          assert.equal(command.input.DisplayName, "Alice");
          throw new ConflictException({ message: "exists", $metadata: {} });
        }
        throw new Error("unexpected command");
      }),
    });
    assert.equal(await directory.createUser("alice@goodparty.org"), "u-alice");
  });

  it("aborts with ambiguous-user when the conflict does not resolve", async () => {
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof GetUserIdCommand) {
          throw new ResourceNotFoundException({ message: "", $metadata: {} });
        }
        if (command instanceof CreateUserCommand) {
          throw new ConflictException({ message: "unique", $metadata: {} });
        }
        throw new Error("unexpected command");
      }),
    });
    await assert.rejects(
      directory.createUser("alice@goodparty.org"),
      (err: unknown) =>
        err instanceof SyncAbortError && err.reason === "ambiguous-user",
    );
  });

  it("treats ConflictException on add and ResourceNotFound on remove as success", async () => {
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof CreateGroupMembershipCommand) {
          assert.equal(command.input.GroupId, ENGINEERS_GROUP_ID);
          assert.deepEqual(command.input.MemberId, { UserId: "u-alice" });
          throw new ConflictException({ message: "member", $metadata: {} });
        }
        if (command instanceof DeleteGroupMembershipCommand) {
          assert.equal(command.input.MembershipId, "m-alice");
          throw new ResourceNotFoundException({ message: "", $metadata: {} });
        }
        throw new Error("unexpected command");
      }),
    });
    // Neither throws: both mean the desired state already holds.
    await directory.addMembership("u-alice");
    await directory.removeMembership("m-alice");
  });

  // The removal summary names a member by their `UserName`, which is the email for
  // every user this job creates, and treats a missing user as an unnameable one.
  it("reads UserName for a removed member and returns null when the user is gone", async () => {
    const seen: string[] = [];
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        assert.ok(command instanceof DescribeUserCommand);
        seen.push(command.input.UserId ?? "");
        if (command.input.UserId === "u-gone") {
          throw new ResourceNotFoundException({ message: "", $metadata: {} });
        }
        return { UserName: "alice@goodparty.org" };
      }),
    });
    assert.equal(
      await directory.describeUserEmail("u-alice"),
      "alice@goodparty.org",
    );
    // The summary renders the id rather than failing the notification.
    assert.equal(await directory.describeUserEmail("u-gone"), null);
    assert.deepEqual(seen, ["u-alice", "u-gone"]);
  });

  it("wraps any other DescribeUser failure as a read abort", async () => {
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async () => {
        throw new Error("AccessDeniedException: not authorized");
      }),
    });
    await assert.rejects(
      directory.describeUserEmail("u-alice"),
      (err: unknown) =>
        err instanceof SyncAbortError &&
        err.reason === "identity-read-failed" &&
        /DescribeUser failed/.test(err.message),
    );
  });

  it("retries a throttled DescribeUser like every other call", async () => {
    let attempts = 0;
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        assert.ok(command instanceof DescribeUserCommand);
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("slow down"), {
            name: "ThrottlingException",
          });
        }
        return { UserName: "alice@goodparty.org" };
      }),
      // No real waiting in a test.
      sleep: async () => {},
    });
    assert.equal(
      await directory.describeUserEmail("u-alice"),
      "alice@goodparty.org",
    );
    assert.equal(attempts, 2);
  });

  it("lists every membership page before the diff sees the target", async () => {
    let page = 0;
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        assert.ok(command instanceof ListGroupMembershipsCommand);
        page += 1;
        if (page === 1) {
          return {
            GroupMemberships: [{ MemberId: { UserId: "u-1" }, MembershipId: "m-1" }],
            NextToken: "next",
          };
        }
        return {
          GroupMemberships: [{ MemberId: { UserId: "u-2" }, MembershipId: "m-2" }],
        };
      }),
    });
    assert.deepEqual(await directory.listMemberships(), [
      { userId: "u-1", membershipId: "m-1" },
      { userId: "u-2", membershipId: "m-2" },
    ]);
  });

  it("retries throttling with exponential backoff and nothing else", async () => {
    const delays: number[] = [];
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) {
          throw Object.assign(new Error("slow down"), {
            name: "ThrottlingException",
          });
        }
        return "ok";
      },
      { sleep: async (ms) => void delays.push(ms) },
    );
    assert.equal(result, "ok");
    assert.deepEqual(delays, [200, 400]);

    // A non-throttling error is not retried at all.
    attempts = 0;
    await assert.rejects(
      withRetry(async () => {
        attempts += 1;
        throw new Error("denied");
      }),
      /denied/,
    );
    assert.equal(attempts, 1);
  });

  it("prefers the Google profile name and falls back to the derived one", () => {
    // The profile is used only when it supplies both halves, because the store
    // rejects a `Name` without `FamilyName`.
    assert.deepEqual(
      resolveCreateUserName("swain@goodparty.org", {
        givenName: "Robin",
        familyName: "Swain",
      }),
      {
        displayName: "Robin Swain",
        givenName: "Robin",
        familyName: "Swain",
        source: "google",
      },
    );
    // A profile with only a given name is not a name the store accepts, so the
    // derived placeholder is used instead of a half-empty request.
    for (const half of [
      { givenName: "Robin", familyName: null },
      { givenName: "Robin", familyName: "   " },
      { givenName: null, familyName: "Swain" },
      {},
      undefined,
    ]) {
      const resolved = resolveCreateUserName("swain@goodparty.org", half as never);
      assert.equal(resolved.source, "derived");
      assert.equal(resolved.givenName, "Swain");
      assert.equal(resolved.familyName, "Swain");
    }
  });

  it("derives a display name from the local part", () => {
    // Open question 3 keeps the Google scope to group reads, so the name comes
    // from the address and a human corrects it later.
    assert.deepEqual(deriveDisplayName("jeff.jagoda@goodparty.org"), {
      displayName: "Jeff Jagoda",
      givenName: "Jeff",
      familyName: "Jagoda",
    });
    // A single-token local part duplicates the token: the store requires a
    // non-empty `FamilyName`, and omitting it failed the create outright.
    assert.deepEqual(deriveDisplayName("swain@goodparty.org"), {
      displayName: "Swain",
      givenName: "Swain",
      familyName: "Swain",
    });
  });

  it("creates a single-token user with a family name the store accepts", async () => {
    // The regression this pins: a member whose local part has no separator used
    // to reach `CreateUser` without `Name.FamilyName`, and the live store
    // aborted the run with a `ValidationException`. Run the real adapter against
    // a fake client and assert on the command it actually sends.
    const sent: CreateUserCommand[] = [];
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof GetUserIdCommand) {
          throw new ResourceNotFoundException({ message: "", $metadata: {} });
        }
        if (command instanceof CreateUserCommand) {
          sent.push(command);
          return { UserId: "u-swain" };
        }
        throw new Error("unexpected command");
      }),
    });
    assert.equal(await directory.createUser("Swain@GoodParty.org"), "u-swain");
    assert.equal(sent.length, 1);
    const input = sent[0]!.input;
    assert.equal(input.UserName, "swain@goodparty.org");
    assert.equal(input.DisplayName, "Swain");
    assert.equal(input.Name?.GivenName, "Swain");
    assert.equal(input.Name?.FamilyName, "Swain");
  });

  it("creates a multi-token user with both name fields split from the local part", async () => {
    const sent: CreateUserCommand[] = [];
    const directory = createIdentityDirectory({
      groupId: ENGINEERS_GROUP_ID,
      client: sdkClient(async (command) => {
        if (command instanceof GetUserIdCommand) {
          throw new ResourceNotFoundException({ message: "", $metadata: {} });
        }
        if (command instanceof CreateUserCommand) {
          sent.push(command);
          return { UserId: "u-jeff" };
        }
        throw new Error("unexpected command");
      }),
    });
    assert.equal(
      await directory.createUser("jeff.jagoda@goodparty.org"),
      "u-jeff",
    );
    const input = sent[0]!.input;
    assert.equal(input.DisplayName, "Jeff Jagoda");
    assert.equal(input.Name?.GivenName, "Jeff");
    assert.equal(input.Name?.FamilyName, "Jagoda");
  });
});

// ---------------------------------------------------------------------------
// The Google adapter. A fake `fetch` and a generated key: no network, but the
// JWT, the token exchange, the pagination and the abort on a non-2xx are real.
// ---------------------------------------------------------------------------

const serviceAccountKey = (): {
  json: string;
  privateKeyPem: string;
  publicKey: KeyObject;
} => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return {
    privateKeyPem,
    publicKey,
    json: JSON.stringify({
      type: "service_account",
      client_email: "identity-group-sync@example.iam.gserviceaccount.com",
      private_key: privateKeyPem,
    }),
  };
};

/**
 * Verifies an assertion the way Google does: RS256 over the signing input, with
 * the public key. A double-encoded signature fails this even though it is a
 * well-formed JWT, which is why the test is a verification and not a shape
 * check.
 */
const assertionIsSigned = (assertion: string, publicKey: KeyObject): boolean => {
  const [header, claims, signature] = assertion.split(".");
  return verify(
    "RSA-SHA256",
    Buffer.from(`${header}.${claims}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
};

const response = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() {
    return body;
  },
  async text() {
    return JSON.stringify(body);
  },
});

describe("google adapter", () => {
  it("signs a delegated assertion for exactly the three read scopes", () => {
    const { json, publicKey } = serviceAccountKey();
    const key = parseServiceAccountKey(json);
    const assertion = buildAssertion({
      key,
      impersonationEmail: "group-sync-admin@goodparty.org",
      nowSeconds: 1_700_000_000,
    });
    const [header, claims, signature] = assertion.split(".");

    // The signature is the raw RSA output, base64url-encoded exactly once:
    // 256 bytes for a 2048-bit key. The double-encoded regression produced a
    // ~344-character signature that decodes to base64 text, and Google
    // rejected every assertion.
    assert.equal(Buffer.from(signature, "base64url").length, 256);
    assert.equal(assertionIsSigned(assertion, publicKey), true);
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
      alg: "RS256",
      typ: "JWT",
    });
    const decoded = JSON.parse(Buffer.from(claims, "base64url").toString());
    assert.equal(decoded.iss, key.client_email);
    assert.equal(decoded.sub, "group-sync-admin@goodparty.org");
    assert.equal(
      decoded.scope,
      "https://www.googleapis.com/auth/admin.directory.group.readonly https://www.googleapis.com/auth/admin.directory.group.member.readonly https://www.googleapis.com/auth/admin.directory.user.readonly",
    );
    assert.equal(decoded.aud, "https://oauth2.googleapis.com/token");
    assert.equal(decoded.exp - decoded.iat, 3600);
  });

  it("refuses a malformed secret without quoting it", () => {
    for (const bad of ["not json", JSON.stringify({ client_email: "x" })]) {
      assert.throws(
        () => parseServiceAccountKey(bad),
        (err: unknown) =>
          err instanceof SyncAbortError &&
          err.reason === "source-read-failed" &&
          !err.message.includes("not json"),
      );
    }
  });

  it("reads the group and every member page through the real client", async () => {
    const { json, publicKey } = serviceAccountKey();
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      urls.push(url);
      if (url === "https://oauth2.googleapis.com/token") {
        assert.equal(init?.method, "POST");
        assert.match(String(init?.body), /grant_type=/);
        // The assertion the client actually sends is one Google would accept:
        // a signature over the header and claims, verifiable with the key.
        const assertion = new URLSearchParams(String(init?.body)).get(
          "assertion",
        );
        assert.ok(assertion);
        assert.equal(assertionIsSigned(assertion, publicKey), true);
        return response(200, { access_token: "token-1" });
      }
      assert.equal(init?.headers?.authorization, "Bearer token-1");
      if (url.includes("pageToken=p2")) {
        return response(200, {
          members: [{ email: "bob@goodparty.org", type: "USER" }],
        });
      }
      return response(200, {
        members: [{ email: "alice@goodparty.org", type: "USER" }],
        nextPageToken: "p2",
      });
    };

    const client = await createDirectoryClient({
      keyJson: json,
      impersonationEmail: "group-sync-admin@goodparty.org",
      fetchImpl,
    });
    const result = await fetchSourceMembers({
      client,
      groupEmail: "engineering@goodparty.org",
      allowlist: ["@goodparty.org"],
    });

    assert.deepEqual(result.emails, ["alice@goodparty.org", "bob@goodparty.org"]);
    // One token exchange for the run, then the group and two member pages.
    assert.equal(urls.filter((url) => url.includes("oauth2")).length, 1);
    assert.equal(urls.length, 4);
  });

  it("reads a user's public profile name, and asks for the public view", async () => {
    // `viewType=domain_public` is the whole reason this is a non-administrator
    // read: it is what lets the impersonated Groups Reader call `users.get`
    // without a user-management privilege. Pin the query, not just the parse.
    const { json } = serviceAccountKey();
    const urls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      urls.push(url);
      if (url.includes("oauth2")) return response(200, { access_token: "t" });
      return response(200, {
        name: { givenName: "Robin", familyName: "Swain" },
      });
    };
    const client = await createDirectoryClient({
      keyJson: json,
      impersonationEmail: "group-sync-admin@goodparty.org",
      fetchImpl,
    });

    assert.deepEqual(await client.getUser({ userKey: "swain@goodparty.org" }), {
      givenName: "Robin",
      familyName: "Swain",
    });
    const userUrl = urls.find((url) => url.includes("/users/"));
    assert.ok(userUrl);
    assert.match(userUrl, /\/users\/swain%40goodparty\.org\?/);
    assert.match(userUrl, /viewType=domain_public/);
  });

  it("reports an absent name field as null rather than inventing one", async () => {
    const { json } = serviceAccountKey();
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("oauth2")) return response(200, { access_token: "t" });
      return response(200, { name: { givenName: "Robin" } });
    };
    const client = await createDirectoryClient({
      keyJson: json,
      impersonationEmail: "group-sync-admin@goodparty.org",
      fetchImpl,
    });
    assert.deepEqual(await client.getUser({ userKey: "swain@goodparty.org" }), {
      givenName: "Robin",
      familyName: null,
    });
  });

  it("aborts when a later member page returns a non-2xx", async () => {
    const { json } = serviceAccountKey();
    const fetchImpl: FetchLike = async (url) => {
      if (url.includes("oauth2")) return response(200, { access_token: "t" });
      if (url.includes("pageToken=p2")) return response(500, { error: "boom" });
      return response(200, {
        members: [{ email: "alice@goodparty.org", type: "USER" }],
        nextPageToken: "p2",
      });
    };
    const client = await createDirectoryClient({
      keyJson: json,
      impersonationEmail: "group-sync-admin@goodparty.org",
      fetchImpl,
    });
    // The read retries a 5xx, so a fake sleep keeps this test instant and
    // pins that the page really was attempted more than once.
    let pageAttempts = 0;
    const retryingFetch: FetchLike = async (url) => {
      if (url.includes("pageToken=p2")) pageAttempts += 1;
      return fetchImpl(url);
    };
    const retryingClient = await createDirectoryClient({
      keyJson: json,
      impersonationEmail: "group-sync-admin@goodparty.org",
      fetchImpl: retryingFetch,
    });
    await assert.rejects(
      fetchSourceMembers({
        client: retryingClient,
        groupEmail: "engineering@goodparty.org",
        allowlist: ["@goodparty.org"],
        retry: { sleep: async () => {} },
      }),
      (err: unknown) =>
        err instanceof Error && err.name === "SourceReadError" &&
        (err as { reason?: string }).reason === "source-read-failed",
    );
    // The retry happened at the transport layer, and it gave up: the read
    // still threw rather than returning page one.
    assert.equal(pageAttempts, 3);
  });

  it("fails closed when no impersonation admin is configured", async () => {
    const { json } = serviceAccountKey();
    await assert.rejects(
      createDirectoryClient({
        keyJson: json,
        impersonationEmail: "",
        fetchImpl: async () => response(200, {}),
      }),
      (err: unknown) =>
        err instanceof SyncAbortError && err.reason === "source-read-failed",
    );
  });
});

// ---------------------------------------------------------------------------
// Logging: membership is personal data, and the logs say so by not containing
// it.
// ---------------------------------------------------------------------------

describe("logging", () => {
  it("logs a stable reference to an email, never the address", () => {
    const ref = emailRef("Alice@GoodParty.org");
    assert.match(ref, /^[0-9a-f]{12}$/);
    assert.equal(ref, emailRef("alice@goodparty.org"));
    assert.ok(!ref.includes("alice"));
    assert.ok(!ref.includes("goodparty"));
  });
});

// ---------------------------------------------------------------------------
// The abort split: one transient failure is not a page, and two in a row is.
//
// The requirement is "a single transient error should not page, provided the
// next run converges", and the principle behind it is that an abort you can
// retry is not the same event as an abort you cannot. These tests pin both
// halves: the classification itself, and the window that turns it into an
// alarm state. The window is asserted against CloudWatch's M-of-N rule rather
// than by restating `evaluationPeriods`, because the M is the part that would
// be wrong if it were left implicit (`AlarmThatSendsEmail`'s "M out of N"
// section, and the `datapointsToAlarm` API docs).
// ---------------------------------------------------------------------------

describe("abort classification", () => {
  it("sorts every reason into exactly one class, with no leftovers", () => {
    // The map is `satisfies Record<SyncAbortReason, AbortClass>`, so tsc catches
    // a missing or invented key. This is the runtime half: the two lists the
    // alarms are built from must be disjoint and cover the union.
    const reasons = Object.keys(ABORT_REASON_CLASS);
    assert.equal(new Set(reasons).size, reasons.length);
    for (const reason of reasons) {
      const value = ABORT_REASON_CLASS[reason as keyof typeof ABORT_REASON_CLASS];
      assert.ok(
        value === "non-transient" || value === "transient",
        `${reason} has class ${String(value)}`,
      );
    }
    const transient = reasons.filter(
      (reason) => ABORT_REASON_CLASS[reason as keyof typeof ABORT_REASON_CLASS] === "transient",
    );
    const nonTransient = reasons.filter(
      (reason) => ABORT_REASON_CLASS[reason as keyof typeof ABORT_REASON_CLASS] === "non-transient",
    );
    assert.deepEqual([...transient].sort(), [
      "ambiguous-user",
      "apply-failed",
      "identity-read-failed",
      "source-read-failed",
    ]);
    assert.deepEqual([...nonTransient].sort(), [
      "domain-wide-membership",
      "invalid-config",
      "removal-cap",
      "reserved-target",
    ]);
  });

  it("puts each reason in the class the requirement names, and says why for ambiguous-user", () => {
    // The two that are decisions rather than judgement calls. `removal-cap`
    // stays loud on the first occurrence and keeps its own alarm; it is never
    // quieted by being put in the slower class.
    assert.equal(ABORT_REASON_CLASS["removal-cap"], "non-transient");
    assert.equal(ABORT_REASON_CLASS["invalid-config"], "non-transient");
    assert.equal(ABORT_REASON_CLASS["reserved-target"], "non-transient");
    assert.equal(
      ABORT_REASON_CLASS["domain-wide-membership"],
      "non-transient",
    );
    assert.equal(ABORT_REASON_CLASS["source-read-failed"], "transient");
    assert.equal(ABORT_REASON_CLASS["identity-read-failed"], "transient");
    assert.equal(ABORT_REASON_CLASS["apply-failed"], "transient");
    // `ambiguous-user` is a deliberate conflict, not eventual consistency. It is
    // classified transient on the narrow ground that a genuine duplicate fails
    // every run and so still reaches an alarm on the second one, while a
    // just-created user the identity store has not indexed yet would clear. The
    // comment beside the map records that; this pins the decision.
    assert.equal(ABORT_REASON_CLASS["ambiguous-user"], "transient");
  });

  it("stamps the class on every sync.aborted line the run can emit", async () => {
    const abortReasons = [
      "source-read-failed",
      "removal-cap",
      "reserved-target",
    ] as const;
    for (const reason of abortReasons) {
      const log = memoryLogger();
      const metrics = memoryMetrics();
      const pairFor = pair({
        ...(reason === "removal-cap"
          ? { mode: "apply" as const }
          : {}),
        ...(reason === "reserved-target"
          ? { targetGroupId: ADMINS_GROUP_ID }
          : {}),
      });
      const calls: string[] = [];
      await runSync({
        config: { pollIntervalSeconds: 900, pairs: [pairFor] },
        directory: fakeDirectory({
          pages:
            reason === "source-read-failed"
              ? [new Error("500 backendError")]
              : [
                  {
                    members: Array.from({ length: 3 }, (_, i) =>
                      member(`gone-${i}@goodparty.org`, "USER"),
                    ),
                  },
                ],
        }),
        identityFor: () =>
          fakeIdentity({
            memberships: Array.from({ length: 20 }, (_, i) => ({
              userId: `u-gone-${i}`,
              membershipId: `m-gone-${i}`,
            })),
            calls,
          }),
        metrics: metrics.metrics,
        notify: noopNotifier,
        log: log.log,
        now: () => 0,
      });

      const aborted = log.events.find((entry) => entry.event === "sync.aborted");
      assert.equal(aborted?.fields.reason, reason);
      assert.equal(
        aborted?.fields.abortClass,
        ABORT_REASON_CLASS[reason],
        `${reason} must carry its class on the log line`,
      );
    }
  });

  it("stamps the class on a pair-skipping abort too, not only a pair that ran", async () => {
    // `recordAbort` is a separate path from `finish()`; both have to carry the
    // field or the filter silently misses the class one of them emits.
    const log = memoryLogger();
    const outcomes = await runSync({
      config: {
        pollIntervalSeconds: 900,
        pairs: [pair({ id: "broken", sourceGroupEmail: "nope" })],
      },
      directory: fakeDirectory({ pages: [{ members: [] }] }),
      identityFor: () => fakeIdentity({ memberships: [], calls: [] }),
      metrics: memoryMetrics().metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
    });
    assert.equal(outcomes[0].aborted?.reason, "invalid-config");
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.abortClass, "non-transient");
  });
});

describe("the two abort alarms", () => {
  it("pages the non-transient class on the first occurrence, one period", () => {
    const spec = ABORT_ALARM_SPECS["non-transient"];
    assert.equal(spec.evaluationPeriods, 1);
    assert.equal(spec.datapointsToAlarm, 1);
    // The whole point of the class: no waiting.
    assert.equal(spec.evaluationPeriods - spec.datapointsToAlarm, 0);
  });

  it("requires two consecutive transient aborts, both periods breaching", () => {
    const spec = ABORT_ALARM_SPECS.transient;
    assert.equal(spec.evaluationPeriods, 2);
    // Written out rather than left to the default, which is
    // `evaluationPeriods` (CloudFormation's DatapointsToAlarm: "If you omit
    // this parameter, CloudWatch uses the same value here that you set for
    // EvaluationPeriods"). Pinning it here is what keeps a later edit from
    // making either number implicit. `evaluationPeriods - datapointsToAlarm
    // === 0` is "no quiet period is tolerated in the window", which is what
    // "two in a row" means.
    assert.equal(spec.datapointsToAlarm, 2);
    assert.equal(spec.evaluationPeriods - spec.datapointsToAlarm, 0);
  });

  it("does not alarm on a single abort followed by a normal run", () => {
    // The check the requirement asks for. The window is evaluated by a helper
    // that takes the datapoints and applies CloudWatch's documented rule --
    // "Datapoints to Alarm is the number of data points within the Evaluation
    // Periods that must be breaching" -- rather than by restating the config,
    // so the assertion is about the window's behaviour and not about two
    // numbers the test itself chose.
    const { evaluationPeriods: n, datapointsToAlarm: m } =
      ABORT_ALARM_SPECS.transient;
    // The window is oldest-first: 1 for a breaching interval, 0 for a quiet one.
    const alarmsFor = (window: number[]): boolean =>
      window.filter((value) => value >= 1).length >= m;

    assert.equal(n, 2);
    assert.equal(alarmsFor([0, 0]), false, "two clean runs must not alarm");
    assert.equal(alarmsFor([1, 0]), false, "abort then converged");
    assert.equal(alarmsFor([0, 1]), false, "converged then abort");
    assert.equal(alarmsFor([1, 1]), true, "two in a row");
    // Nothing tighter hides in the window either: with M = N = 2 the alarm is
    // exactly "the current and previous periods both breached", so one clean
    // run after two aborts is already OK again once it is the newest period.
    assert.equal(alarmsFor([1, 1, 0].slice(-n)), false, "recovery clears it");
  });

  it("names the reasons it covers in its own description, in the voice of the others", () => {
    // A description that does not say what it means is how an operator learns to
    // ignore the mail. Both name their class's reasons and what to do.
    assert.match(ABORT_ALARM_SPECS["non-transient"].description, /retry cannot fix/);
    assert.match(ABORT_ALARM_SPECS["non-transient"].description, /invalid-config/);
    assert.match(ABORT_ALARM_SPECS["non-transient"].description, /removal-cap/);
    assert.match(ABORT_ALARM_SPECS["non-transient"].description, /pages on the first occurrence/);
    assert.match(ABORT_ALARM_SPECS.transient.description, /two consecutive runs/);
    assert.match(ABORT_ALARM_SPECS.transient.description, /source-read-failed/);
    assert.match(ABORT_ALARM_SPECS.transient.description, /not converging/);
    // The backstop is named, because it is why one transient failure can be
    // quiet: a run that stops happening at all still pages.
    assert.match(ABORT_ALARM_SPECS.transient.description, /heartbeat/);
  });

  it("gives each class its own filter and its own metric, and neither is deleted", () => {
    assert.deepEqual(
      ABORT_CLASSES.map((entry) => entry.abortClass),
      ["non-transient", "transient"],
    );
    // The non-transient class keeps the existing `Aborted` name, so a dashboard
    // or saved query on `Aborted` still sees what it did before.
    assert.equal(ABORT_CLASS_METRICS["non-transient"], "Aborted");
    assert.equal(ABORT_CLASS_METRICS.transient, "AbortedTransient");
    // Two resources of each kind, so no alarm lost its action and none was
    // dropped to make room.
    assert.equal(ABORT_CLASSES.length, 2);
  });

  it("publishes both abort alarms, and the removal-cap and heartbeat ones, to the topic", () => {
    // The count of things that reach the topic must not shrink. Read the source
    // rather than standing up Pulumi, the way the sheriff and grant tests do.
    const source = fs.readFileSync(
      path.resolve(__dirname, "group-sync-lambda.ts"),
      "utf8",
    );
    const alarmActions = source.match(/alarmActions: \[alertTopic\.arn\]/g) ?? [];
    // The two abort alarms, the removal-cap alarm, per-pair removals and
    // per-pair heartbeats. The two abort ones replaced one, so the total grew.
    assert.ok(
      alarmActions.length >= 3,
      `expected at least the abort pair, the cap and the pair loops; got ${alarmActions.length}`,
    );
    // Both filters write `1` with a `defaultValue`, or a quiet interval would be
    // a hole rather than a zero and the transient window would mean nothing.
    // Read the whole filter block, up to the removal-cap filter, and assert on
    // each of the two in it.
    const filterBlock = source.slice(
      source.indexOf("const nonTransientFilter"),
      source.indexOf("groupSyncRemovalCapFilter"),
    );
    assert.equal(
      (filterBlock.match(/defaultValue: "0"/g) ?? []).length,
      2,
      "both abort filters need a default value",
    );
    assert.match(filterBlock, /abortFilterPattern\("non-transient"\)/);
    assert.match(filterBlock, /abortFilterPattern\("transient"\)/);
    // The non-transient pair keeps the names it had, so the alarm that already
    // paged is not deleted and recreated by this change.
    assert.match(source, /"groupSyncAbortedFilter",/);
    assert.match(source, /name: `\$\{NAME\}-aborted`,/);
    assert.match(source, /"groupSyncAbortedAlarm",/);
  });

  it("keeps the heartbeat exactly as it was, as the backstop", () => {
    // The transient class is quiet on the first occurrence *because* this alarm
    // fires on two silent intervals regardless of reason. A change here would
    // remove the safety net the quieter abort alarm leans on.
    const source = fs.readFileSync(
      path.resolve(__dirname, "group-sync-lambda.ts"),
      "utf8",
    );
    const heartbeat = source.slice(source.indexOf("groupSyncHeartbeat-"));
    assert.match(heartbeat, /metricName: "Success"/);
    assert.match(heartbeat, /evaluationPeriods: 2/);
    assert.match(heartbeat, /comparisonOperator: "LessThanThreshold"/);
    assert.match(heartbeat, /treatMissingData: "breaching"/);
  });

  it("leaves POLL_INTERVAL_SECONDS and the removal cap's own alarm alone", () => {
    assert.equal(POLL_INTERVAL_SECONDS, 15 * 60);
    const source = fs.readFileSync(
      path.resolve(__dirname, "group-sync-lambda.ts"),
      "utf8",
    );
    const capAlarm = source.slice(
      source.indexOf("groupSyncRemovalCapAlarm"),
      source.indexOf("groupSyncRemovals-"),
    );
    assert.match(capAlarm, /metricName: "RemovalCapTripped"/);
    assert.match(capAlarm, /evaluationPeriods: 1/);
    assert.match(capAlarm, /alarmActions: \[alertTopic\.arn\]/);
  });
});

describe("the abort filters", () => {
  it("matches every reason in its own class and no reason in the other", () => {
    // The filter is generated from the classification, so this is the join
    // between the two: the pattern a class publishes must name exactly that
    // class's reasons. A reason in neither pattern would be an abort no alarm
    // ever sees, which is the failure mode the split could introduce.
    for (const abortClass of ["non-transient", "transient"] as const) {
      const pattern = abortFilterPattern(abortClass);
      for (const [reason, reasonClass] of Object.entries(ABORT_REASON_CLASS)) {
        const named = pattern.includes(`$.reason = "${reason}"`);
        assert.equal(
          named,
          reasonClass === abortClass,
          `${reason} (${reasonClass}) in the ${abortClass} pattern: ${pattern}`,
        );
      }
    }
  });

  it("is a JSON pattern over the fields sync.aborted actually carries", () => {
    const pattern = abortFilterPattern("transient");
    // Both fields are on every line `run.ts` emits, so the filter needs no new
    // field and no handler change to read them.
    assert.match(pattern, /^\{\s\$/);
    assert.match(pattern, /\$\.audit = "sync\.aborted"/);
    assert.match(pattern, /\$\.reason = "source-read-failed"/);
    assert.match(pattern, /\|\|/);
    assert.match(pattern, /\}$/);
  });
});

describe("abortClass on every path", () => {
  it("stamps the class on the handler's invalid-config aborts too", async () => {
    // The handler has its own sync.aborted sites (an unrecognised action, an
    // unreadable SSM parameter, an unparseable one). They are not on the pair
    // loop, so `recordAbort` does not cover them; a log query asking for
    // abortClass must still find them.
    const { deps, log } = handlerDeps({
      calls: [],
      raw: async () => {
        throw new Error("ParameterNotFound");
      },
    });
    const outcomes = await handle({ action: "sync" }, deps);

    assert.deepEqual(outcomes, []);
    const aborted = log.events.find((entry) => entry.event === "sync.aborted");
    assert.equal(aborted?.fields.reason, "invalid-config");
    assert.equal(aborted?.fields.abortClass, "non-transient");
  });

  it("stamps the class on an unrecognised action and on an unconfigured override", async () => {
    const badAction = handlerDeps({ calls: [] });
    await handle({ action: "apply" }, badAction.deps);
    assert.equal(
      badAction.log.events.find((entry) => entry.event === "sync.aborted")
        ?.fields.abortClass,
      "non-transient",
    );

    const log = memoryLogger();
    await runSync({
      config: { pollIntervalSeconds: 900, pairs: [pair()] },
      directory: fakeDirectory({ pages: [{ members: [] }] }),
      identityFor: () => fakeIdentity({ memberships: [], calls: [] }),
      metrics: memoryMetrics().metrics,
      notify: noopNotifier,
      log: log.log,
      now: () => 0,
      // Names a pair that is not configured, so `runSync` refuses it before the
      // loop and logs its own line.
      override: { pairId: "not-a-pair" },
    });
    assert.equal(
      log.events.find((entry) => entry.event === "sync.aborted")?.fields
        .abortClass,
      "non-transient",
    );
  });

  it("never emits a sync.aborted line without a class, on any path under test", async () => {
    // A sweep over the abort paths the suite can drive, asserting the invariant
    // the docs state: every sync.aborted line names its class.
    const hasClass = (log: ReturnType<typeof memoryLogger>): boolean =>
      log.events
        .filter((entry) => entry.event === "sync.aborted")
        .every(
          (entry) =>
            entry.fields.abortClass === "transient" ||
            entry.fields.abortClass === "non-transient",
        );

    const cases = [
      // A pair that never ran (reserved target).
      async () => {
        const log = memoryLogger();
        await runSync({
          config: {
            pollIntervalSeconds: 900,
            pairs: [pair({ targetGroupId: ADMINS_GROUP_ID })],
          },
          directory: fakeDirectory({ pages: [{ members: [] }] }),
          identityFor: () => fakeIdentity({ memberships: [], calls: [] }),
          metrics: memoryMetrics().metrics,
          notify: noopNotifier,
          log: log.log,
          now: () => 0,
        });
        return log;
      },
      // A pair that ran and aborted at the read.
      async () => {
        const log = memoryLogger();
        await runSync({
          config: { pollIntervalSeconds: 900, pairs: [pair()] },
          directory: fakeDirectory({ pages: [new Error("500")] }),
          identityFor: () => fakeIdentity({ memberships: [], calls: [] }),
          metrics: memoryMetrics().metrics,
          notify: noopNotifier,
          log: log.log,
          now: () => 0,
        });
        return log;
      },
    ];

    for (const runIt of cases) {
      const log = await runIt();
      assert.ok(
        log.events.some((entry) => entry.event === "sync.aborted"),
        "the case was supposed to abort",
      );
      assert.ok(hasClass(log), "an abort line carried no abortClass");
    }
  });
});
