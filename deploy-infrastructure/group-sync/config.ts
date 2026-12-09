/**
 * The configuration schema and the reserved-target guard for the Google
 * Workspace -> IAM Identity Center group sync, step 2 of
 * `docs/google-group-sync.md`.
 *
 * The schema is copied from "Configuration" in that plan, deliberately as
 * types rather than an interface: the plan writes it as a `type`, and the
 * object literals below are `SyncPair`s. The denylist that keeps the job off
 * a group `sheriff` manages lives here too, and so does the pair list itself,
 * which landed with the SSM parameter in step 3: a pair is not authorized
 * until its target group ARN is in the management-account grant
 * (`deploy/components/identity-group-sync-grant.ts`), so the two are reviewed
 * together.
 *
 * Nothing in this file touches AWS or Google. It is imported by the pure
 * guards, by the read adapter and by the Lambda's bundle so the reasons a
 * pair aborts are one list, not a string typed three times, and so the
 * reserved-target list the handler re-asserts is the same one the config is
 * validated against.
 */

/** `dry-run` computes and logs the diff and applies nothing. */
export type SyncMode = "dry-run" | "apply";

/**
 * Blast-radius cap. The run refuses to remove when either bound is exceeded.
 * Both are checked; the stricter wins (see `evaluateRemovalCap`).
 */
export type RemovalCap = {
  /** Absolute removals per run. */
  maxCount: number;
  /** 0..1 of the current target membership. */
  maxFraction: number;
};

export type SyncPair = {
  /** Stable id. The config key, the metric dimension and the log field. */
  id: string;
  /** The Google group whose `type == USER` members are the source of truth. */
  sourceGroupEmail: string;
  /**
   * The Identity Store group that mirrors it. Owned elsewhere; never created
   * here.
   */
  targetGroupId: string;
  mode: SyncMode;
  removalCap: RemovalCap;
  /**
   * Emails or domains (`@goodparty.org`) eligible to be provisioned into the
   * target. A member outside the list is logged and skipped.
   */
  allowlist: string[];
  /**
   * Page on more than this many removals in one run; 0 pages on any. The same
   * comparison decides whether the run publishes the removal summary that names
   * the members, so the email and the alarm never disagree.
   */
  removalAlertThreshold: number;
};

export type SyncConfig = {
  /**
   * The poll interval the heartbeat alarm is sized against, in seconds. A
   * multiple of 60 (CloudWatch's alarm period floor); the Lambda's timeout is
   * set below it so a run cannot overlap the next.
   */
  pollIntervalSeconds: number;
  pairs: SyncPair[];
};

/**
 * The groups this job must never target. `sheriff` grants time-boxed access
 * by adding `Admins` memberships (`docs/sheriff.md`); a strict mirror over
 * `Admins` would revert every grant on its next poll. A new sheriff-managed
 * group has to be added here in the same PR that teaches sheriff about it.
 *
 * The `Admins` literal is mirrored from `deploy/components/identity-center.ts`
 * and pinned by a test in `deploy-infrastructure/group-sync.test.ts`, the way
 * `deploy/sheriff-grant.test.ts` pins it, so the two cannot drift silently.
 */
export const RESERVED_TARGET_GROUP_IDS: readonly string[] = [
  "88c1b330-a001-707a-06ca-94e289013bf5", // Admins
];

/**
 * The reasons a pair aborts with `sync.aborted`. One vocabulary so the read
 * adapter, the guards and the handler agree on what the `Aborted` metric and
 * the audit log key on. The classification below is typed against it, so a new
 * reason cannot be added without deciding which alarm carries it.
 */
export type SyncAbortReason =
  | "invalid-config"
  | "reserved-target"
  | "source-read-failed"
  | "domain-wide-membership"
  | "ambiguous-user"
  | "removal-cap"
  // Added in step 3, because the plan's list stopped at the guards and the
  // runtime needs a reason for the two failures it can also hit: a failed
  // directory read (AssumeRole, `GetUserId`, `ListGroupMemberships`) and a
  // write that still failed after the throttling retries. Both abort the pair
  // and neither is safe to fold into another reason, because the alarm's
  // `Reason` dimension is how an operator tells "the source is unreadable"
  // from "the directory is unreadable" without opening the log group.
  | "identity-read-failed"
  | "apply-failed";

/**
 * How loud a reason is. Two classes and no third: an abort a retry cannot fix
 * pages on its first occurrence, and an abort the next run may not hit pages
 * only when it happens twice in a row, because two in a row is what "the job
 * is not converging" looks like.
 */
export type AbortClass = "non-transient" | "transient";

/**
 * The classification, and the only place it is written down.
 *
 * - **`non-transient`**: configuration and invariant violations. A retry
 *   cannot fix a malformed pair, a target sheriff manages, a source that
 *   cannot be represented as a set of emails, or a removal large enough that a
 *   human has to look before anything else runs. Each stays true on the next
 *   run, so waiting for a second abort would only add a poll interval to a
 *   page that is already owed. `removal-cap` also keeps its own
 *   `RemovalCapTripped` alarm, so it stays at least as loud as it was.
 * - **`transient`**: a failure of an external read or write that the next run
 *   may not see. `source-read-failed` and `identity-read-failed` are Google
 *   Directory and AWS reads, and both answer 5xx and throttling responses that
 *   clear. `apply-failed` is a write that survived the throttling retries;
 *   every step is idempotent, so the next run retries it from the top. The
 *   source read retries 5xx and 429 itself, a bounded number of times, before
 *   it gives up (`source.ts`), so one flaky Google minute usually never
 *   reaches this class at all.
 *
 *   **The accepted cost, stated rather than hidden:** `source-read-failed` is
 *   one reason for both a 503 that clears and a 403 that never will (the
 *   service account losing Groups Reader, a secret with no value, a 404 on a
 *   renamed group). Those now page one interval later than they did before
 *   this split. Splitting them would need a second reason in the read's
 *   vocabulary, which the plan fixed at two, and the unchanged per-pair
 *   heartbeat already pages at two intervals regardless of reason -- so the
 *   worst case is the same page arriving 15 minutes later, never a permanent
 *   failure that stays silent.
 * - **`ambiguous-user` is transient on purpose.** It is thrown on the create
 *   path when `CreateUser` reports a uniqueness conflict but re-resolving the
 *   same email through `GetUserId` finds no user (`run.ts`). The plausible
 *   cause is eventual consistency: the conflicting user exists but the
 *   identity store has not indexed it for that lookup yet, and the next run
 *   does see it. A genuinely duplicated address is not transient and fails
 *   every run, so it pages on the second one and trips the per-pair heartbeat
 *   besides. Either way nothing was written, and the class decides only when
 *   the email is sent.
 */
export const ABORT_REASON_CLASS = {
  "invalid-config": "non-transient",
  "reserved-target": "non-transient",
  "domain-wide-membership": "non-transient",
  "removal-cap": "non-transient",
  "source-read-failed": "transient",
  "identity-read-failed": "transient",
  "apply-failed": "transient",
  "ambiguous-user": "transient",
} as const satisfies Record<SyncAbortReason, AbortClass>;

/**
 * The reasons in one class, derived from the map above rather than listed
 * again. The filter patterns and the alarm descriptions are both built from
 * this, so a reason cannot be in the classification and missing from an alarm.
 */
export const reasonsInClass = (abortClass: AbortClass): SyncAbortReason[] =>
  (Object.keys(ABORT_REASON_CLASS) as SyncAbortReason[]).filter(
    (reason) => ABORT_REASON_CLASS[reason] === abortClass,
  );

/**
 * The class field a `sync.aborted` line carries, so the line itself answers
 * "should I care about this one" without an operator holding the classification
 * in their head. Derived here for the same reason the filter pattern is
 * generated: the classification lives in one map, and a reason added to it
 * cannot produce a log line that disagrees with the alarm that carries it.
 */
export const abortClassFields = (
  reason: SyncAbortReason,
): { abortClass: AbortClass } => ({ abortClass: ABORT_REASON_CLASS[reason] });

/**
 * The poll interval, in seconds. **Placeholder** (open question 5): the plan
 * fixes the shape -- an interval in the config, a multiple of 60, with the
 * Lambda's timeout below it -- and leaves the number open until the first
 * group's size is known. Fifteen minutes is the placeholder, and changing it
 * is this one line: the EventBridge rule, the alarm periods and the function
 * timeout are all derived from it.
 */
export const POLL_INTERVAL_SECONDS = 15 * 60;

/**
 * The `Approvers` Identity Center group's id, added for the `approvers-google`
 * pair below: the `Engineering Admin` Workspace group
 * (`eng-admin@goodparty.org`) mirrors it.
 *
 * A literal for the same reason the `Engineers` id is one: it is a stable
 * Identity Center id recorded from the group as it exists in AWS. The group was
 * created out of band, in the console, and stays that way -- group existence is
 * not this job's business (non-goal 7 in `docs/google-group-sync.md`), so this
 * change deliberately adds no Pulumi resource for it. If that is ever revisited
 * and the group is brought under Pulumi, this becomes an `Output` and nothing
 * else changes.
 *
 * The id is also named as an ARN in `TARGET_GROUP_ARNS`
 * (`deploy/components/identity-group-sync-grant.ts`), which is "Adding a pair"
 * step 2: without it the assumed role is not authorized for the group's
 * memberships.
 */
const APPROVERS_GROUP_ID = "e841e310-0051-7062-2ea4-9905d12f345e";

/**
 * The `Data Engineers` Identity Center group's id, the target of the
 * `data-engineers-google` pair below, mirrored from the `data_engineers`
 * Workspace group (`data_engineers@goodparty.org`). It approves the Databricks
 * break-glass roles in sheriff. Created out of band in the console and recorded
 * as a literal, the same as `Approvers`, and named in `TARGET_GROUP_ARNS`
 * ("Adding a pair" step 2).
 */
const DATA_ENGINEERS_GROUP_ID = "88914300-a061-70e5-aa91-132b0baa47f5";

/**
 * The first real pair, resolved by the engineer in step 3 (open question 7):
 * the `engineering@goodparty.org` Workspace group mirrors the `Engineers`
 * Identity Center group, whose id and ARN are already in the merged grant
 * (`deploy/components/identity-group-sync-grant.ts`).
 *
 * `id` is the config key, the CloudWatch dimension and the log field, so it is
 * stable and does not follow the source group's exact spelling; the source is
 * `engineering@` (the Workspace group's name) and the target is `Engineers`
 * (the Identity Center group's name).
 *
 * `mode` is `apply`, the reviewed change of "Rollout" step 4. The pair shipped
 * `dry-run` first, and the dry run against the real group that was reviewed
 * before this flip reported 9 source members, 11 target members, 2 removals, 0
 * additions and `removalCapTripped: false`, so the first apply is that same
 * removal and nothing else. `runPair` returns before any write unless the mode
 * is `apply`, which is why the mode is the whole change.
 *
 * The second entry is the `Engineering Admin` Workspace group
 * (`eng-admin@goodparty.org`) mirroring the `Approvers` Identity Center group,
 * as a parallel sync: same id shape (`<target>-google`), same cap, same alert
 * threshold, same allowlist. It shipped `dry-run` first, per "Adding a pair"
 * step 4, and was flipped to `apply` by "Rollout" step 5 once its dry-run diff
 * was reviewed (2026-10-26, PR #376), exactly as the first pair was in PR
 * #351. That dry run reported 5 source members, 0 target members,
 * `toCreate: 0`, `wouldAdd: 5`, `wouldRemove: 0`, no skipped or failed
 * members and `removalCapTripped: false`, so the first apply is those 5
 * additions into an empty group and nothing else.
 *
 * The cap and alert threshold are the plan's defaults (`maxCount: 5`,
 * `maxFraction: 0.1`, `removalAlertThreshold: 0`), still placeholders for the
 * same reason as the interval. The allowlist is the organization's domain, as
 * the plan's worked example writes it: a source member outside it is skipped
 * and, because the mirror is strict, removed from the target if present, so it
 * must be a superset of intended membership.
 */
export const SYNC_PAIRS: readonly SyncPair[] = [
  {
    id: "engineers-google",
    sourceGroupEmail: "engineering@goodparty.org",
    targetGroupId: "383193a0-7001-70d9-a321-ffe6d8af7378", // Engineers
    mode: "apply",
    removalCap: { maxCount: 5, maxFraction: 0.1 },
    allowlist: ["@goodparty.org"],
    removalAlertThreshold: 0,
  },
  {
    id: "approvers-google",
    sourceGroupEmail: "eng-admin@goodparty.org",
    targetGroupId: APPROVERS_GROUP_ID, // Approvers
    mode: "apply",
    removalCap: { maxCount: 5, maxFraction: 0.1 },
    allowlist: ["@goodparty.org"],
    removalAlertThreshold: 0,
  },
  {
    // The third pair, a parallel copy of the second. It shipped `dry-run`
    // ("Adding a pair" step 4) and is flipped to `apply` here, in the same
    // change that makes sheriff use the group, once its dry-run diff was
    // checked: into an empty group, so additions only.
    id: "data-engineers-google",
    sourceGroupEmail: "data_engineers@goodparty.org",
    targetGroupId: DATA_ENGINEERS_GROUP_ID, // Data Engineers
    mode: "apply",
    removalCap: { maxCount: 5, maxFraction: 0.1 },
    allowlist: ["@goodparty.org"],
    removalAlertThreshold: 0,
  },
];

/**
 * What Pulumi writes to `/identity-group-sync/pairs` and the Lambda reads at
 * each run. `pairs` is a copy so the exported array is not aliased into the
 * parameter's JSON by a consumer that mutates it.
 */
export const SYNC_CONFIG: SyncConfig = {
  pollIntervalSeconds: POLL_INTERVAL_SECONDS,
  pairs: [...SYNC_PAIRS],
};
