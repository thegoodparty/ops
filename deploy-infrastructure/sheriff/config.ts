/**
 * Policy inputs for the break-glass tool, step 4 ("approval wired to a real
 * grant") of `docs/sheriff.md`.
 *
 * Approval authority is membership in the `Approvers` Identity Center group,
 * resolved live at decision time exactly the way the requester is resolved at
 * request time: Slack `users.info` email -> `identitystore:GetUserId` on
 * `emails.value` -> `identitystore:IsMemberInGroups` against the `Approvers`
 * group id. There is no hard-coded Slack id list and no mirrored copy in
 * DynamoDB or SSM, so there is no sync lag and revocation takes effect on the
 * next click. "Approval policy" in `docs/sheriff.md` records that decision, the
 * group it replaces, and the security trade-off it accepts.
 *
 * The requester mapping is resolved the same way, gated on the `Engineers`
 * group. That is why the `sheriff-grant` role's inline policy carries
 * `GetUserId` and `IsMemberInGroups` scoped to both gate groups; see
 * `deploy/components/sheriff-grant.ts`.
 */
import { IDENTITY_STORE_ID } from "../../utils/accounts";

/**
 * The `Approvers` Identity Store group id, mirrored from
 * `deploy-infrastructure/group-sync/config.ts`, where the `approvers-google`
 * pair mirrors the `Engineering Admin` Workspace group
 * (`eng-admin@goodparty.org`) into it. A literal for the same reason the
 * `Engineers` id is one: it is a stable Identity Center id recorded from the
 * group as it exists in AWS, and group existence is not Pulumi's business here.
 * `deploy/sheriff-grant.test.ts` and `deploy-infrastructure/sheriff.test.ts`
 * read the group-sync literal so the two cannot drift silently.
 */
export const APPROVERS_GROUP_ID = "e841e310-0051-7062-2ea4-9905d12f345e";

/**
 * The `Data Engineers` Identity Store group id: the approvers for every
 * Databricks role (`roles.ts`). Created by hand in the Identity Center console,
 * like `Approvers`, and fed from `data_engineers@goodparty.org` by the
 * `data-engineers-google` group-sync pair. Recorded here as a literal for the
 * same reason as `Approvers`.
 * `deploy/sheriff-grant.test.ts` reads this literal so the `sheriff-grant`
 * role's `IsMemberInGroups` statement cannot drift from it.
 */
export const DATA_ENGINEERS_GROUP_ID = "88914300-a061-70e5-aa91-132b0baa47f5";

/**
 * The `Admins` Identity Store group id, mirrored from
 * `deploy/components/identity-center.ts`. It is the group a grant adds the
 * requester to. A literal rather than an import because that file does not
 * export its group map; `deploy/sheriff-grant.test.ts` reads the literal in
 * that file so the two cannot drift silently.
 */
export const ADMINS_GROUP_ID = "88c1b330-a001-707a-06ca-94e289013bf5";

/**
 * The `Engineers` Identity Store group id. Step 4's requester gate: only a
 * member of this group may submit a break-glass request, checked at request
 * time so an ineligible requester gets immediate feedback rather than a request
 * that can never be granted.
 */
export const ENGINEERS_GROUP_ID = "383193a0-7001-70d9-a321-ffe6d8af7378";

/**
 * The default AWS access portal URL, derived from the identity store id.
 *
 * Identity Center shows this URL in the console and it is the address a user
 * signs in to. The built-in directory's portal URL is
 * `https://<identity-store-id>.awsapps.com/start`; a customized URL would
 * differ, and if this organization has one this constant is the one line to
 * change. The Slack grant copy links it and tells the user to sign out and back
 * in, because a membership change is not visible in an already-open session.
 */
export const SSO_PORTAL_URL = `https://${IDENTITY_STORE_ID}.awsapps.com/start`;

/**
 * The data platform workspace. SCIM reads (resolving a requester or approver
 * and their groups) go here; rule-set writes go to the account API.
 */
export const DATABRICKS_WORKSPACE_HOST =
  "https://dbc-3d8ca484-79f3.cloud.databricks.com";

/**
 * How long a Databricks OAuth token can outlive the grant. A token minted just
 * before the Assume grant is removed keeps the role until it expires, so the
 * worst case is the window plus this, the same shape as the AWS session.
 */
export const DATABRICKS_TOKEN_LIFETIME_SECONDS = 60 * 60;

/** Where the request and every outcome are posted. No DMs. */
export const DEFAULT_APPROVAL_CHANNEL = "#sensitive-access-requests";

/**
 * Duration cap, settled in review (open question 5): default `PT1H`, max
 * `PT4H`. The modal's select is bounded to exactly these options, and the
 * handler re-checks the chosen value against `MAX_DURATION_SECONDS` so a
 * hand-crafted submission cannot exceed it.
 */
export const MAX_DURATION_SECONDS = 4 * 60 * 60;

export const DEFAULT_DURATION_VALUE = "PT1H";

export const DURATION_OPTIONS: readonly {
  value: string;
  label: string;
  seconds: number;
}[] = [
  { value: "PT1H", label: "1 hour", seconds: 60 * 60 },
  { value: "PT2H", label: "2 hours", seconds: 2 * 60 * 60 },
  { value: "PT3H", label: "3 hours", seconds: 3 * 60 * 60 },
  { value: "PT4H", label: "4 hours (maximum)", seconds: 4 * 60 * 60 },
];

/**
 * The per-user cap on requests per day. 20/day is the value the flow currently
 * enforces; whether it is final is still open in the plan ("Rate limit"), and
 * it is one line to change.
 */
export const MAX_REQUESTS_PER_DAY = 20;

/**
 * DynamoDB TTL, retention only. It never ends a grant (`docs/sheriff.md`,
 * "States"): revocation is the sweeper in step 4 and the one-shot scheduler in
 * step 5. 90 days keeps the application audit readable for a quarter without a
 * second store.
 */
export const REQUEST_TTL_SECONDS = 90 * 24 * 60 * 60;

/**
 * Rate counters are short-lived: they only need to outlive the UTC day they
 * count. Two days of slack covers clock skew across a day boundary.
 */
export const RATE_TTL_SECONDS = 2 * 24 * 60 * 60;

/**
 * How long a `granting` record is left alone by the sweeper before it is
 * reconciled. The approve path is a cross-account AssumeRole, one
 * `CreateGroupMembership` and a few DynamoDB writes, which completes in
 * seconds; five minutes is comfortably longer, and the sweeper runs every five
 * minutes anyway. Without this, a sweep that observes the record between
 * `putGrant` and the membership write would mark it `failed` while the
 * membership lands afterwards, stranding an untracked standing admin.
 */
export const SWEEP_GRANTING_GRACE_MS = 5 * 60 * 1000;

/**
 * The permission set's session duration, in the Slack copy only.
 *
 * `deploy/components/identity-center.ts` shortens the `administrator` set to
 * `PT1H`. A revoke removes the membership but does not end a session that is
 * already open, so the honest worst case is the requested duration plus the
 * remaining session. The copy says "up to 1 hour more" rather than implying a
 * hard cutoff; this constant is that 1 hour, named so the copy and the
 * permission set can be reconciled by a reader.
 */
export const SESSION_DURATION_SECONDS = 60 * 60;

/**
 * Step 5's EventBridge Scheduler one-shot, one per grant, fired at the grant's
 * `expiresAt`. The name is `sheriff-<requestId>`: deterministic, so it can be
 * stored on the grant record before the schedule exists and a retry addresses
 * the same schedule instead of creating a second one.
 */
export const SCHEDULE_NAME_PREFIX = "sheriff-";

/**
 * The retry policy on the expiry schedule. EventBridge Scheduler retries the
 * target on a thrown error, then dead-letters the event once the attempts are
 * exhausted. The sweeper is the backstop either way, so these are bounded
 * rather than infinite: three attempts within an hour is enough for a
 * transient AWS or Slack error, and a grant stuck longer than that is the
 * sweeper's problem and an alarm.
 */
export const SCHEDULE_MAX_RETRY_ATTEMPTS = 3;
export const SCHEDULE_MAX_EVENT_AGE_SECONDS = 60 * 60;
