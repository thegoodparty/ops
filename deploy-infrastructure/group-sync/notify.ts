/**
 * The one outbound message the group sync sends: the removal summary that says
 * who left, "Observability" in `docs/google-group-sync.md`.
 *
 * Why this exists at all. The per-pair `Removed` alarm says *how many* members
 * a run took out of the target group, and nothing else: the CloudWatch email
 * carries the metric's datapoint and a description, not a name. A removal is
 * usually an expected event (someone left the company, or an admin took them
 * out of the Google group), and the first question the person reading the page
 * asks is "who". Answering that from the alarm alone means opening the Google
 * Admin audit log and guessing which change produced the count.
 *
 * So the run publishes one summary to the same SNS topic the alarms use. It is
 * the *only* place an address leaves this job, and it deliberately does not
 * travel through CloudWatch: the logging rule in `./log` stands, and the
 * metric and audit lines still carry counts and opaque user ids only.
 *
 * The notifier is a small interface, like `Metrics` and `Logger`, so `run.ts`
 * can be driven by a fake in the tests without AWS.
 */
import { PublishCommand, SNSClient } from "@aws-sdk/client-sns";

/** One message: a subject line and a plain-text body. */
export type Notification = { subject: string; body: string };

/** The sink `run.ts` publishes through. */
export interface Notifier {
  publish(notification: Notification): Promise<void>;
}

/** The subset of the SDK client the adapter uses, so a fake is one method. */
export type SnsClientLike = Pick<SNSClient, "send">;

/** The real sink: one `sns:Publish` to the alert topic the alarms use. */
export const createSnsNotifier = (options: {
  client: SnsClientLike;
  topicArn: string;
}): Notifier => ({
  async publish({ subject, body }: Notification): Promise<void> {
    await options.client.send(
      new PublishCommand({
        TopicArn: options.topicArn,
        Subject: subject,
        Message: body,
      }),
    );
  },
});

/**
 * The sink for a run with no topic configured (a local invocation, or an
 * environment Pulumi has not set yet). It swallows the message rather than
 * failing the run: the sync itself is the job, and `handler.ts` logs one line
 * when it falls back to this.
 */
export const noopNotifier: Notifier = {
  async publish(): Promise<void> {},
};

/** One removed member, named if the directory could name them. */
export type RemovedMember = {
  /**
   * The address, or the Identity Store user id when the lookup failed. The
   * message says which is which, so a reader never mistakes an opaque id for an
   * address.
   */
  value: string;
  resolved: boolean;
};

export type RemovalSummary = {
  pairId: string;
  sourceGroupEmail: string;
  targetGroupId: string;
  /** The run's start time; rendered in UTC because the log lines are. */
  removedAt: Date;
  removed: RemovedMember[];
  counts: { added: number; skipped: number; failed: number };
};

/**
 * The display-name half of SNS's subject limit. SNS rejects a subject longer
 * than 100 characters, and a rejected publish is a notification nobody gets,
 * so the pair id is what gets shortened rather than the whole message dropped.
 */
export const SUBJECT_LIMIT = 100;

/**
 * The message. Plain text, one fact per line, and it reads as an expected
 * event: the point of the change is that a human can tell a real departure from
 * a fault without reading the Lambda's code.
 */
export const formatRemovalSummary = (
  summary: RemovalSummary,
): Notification => {
  const { pairId, sourceGroupEmail, targetGroupId, removedAt, removed } =
    summary;
  const unresolved = removed.filter((member) => !member.resolved).length;
  const plural = removed.length === 1 ? "member" : "members";

  const lines = [
    `Pair: ${pairId}`,
    `Source group: ${sourceGroupEmail}`,
    `Target group: ${targetGroupId}`,
    `Run (UTC): ${removedAt.toISOString()}`,
    "",
    `Removed ${removed.length} ${plural} from the target group:`,
    ...removed.map((member) => `  ${member.value}`),
  ];
  if (unresolved > 0) {
    // The one thing the reader must not misread: a `u-` value is a directory
    // id, not an address, and the difference is a failed lookup, not a member
    // without an email.
    lines.push(
      "",
      `${unresolved} of these is an Identity Store user id, not an address: the directory lookup for that member failed, so the alert names the id it does have.`,
    );
  }
  lines.push(
    "",
    `Added: ${summary.counts.added}  Skipped: ${summary.counts.skipped}  Failed: ${summary.counts.failed}`,
    "",
    "This is expected when a member leaves the Google Workspace group or an admin takes them out of it. No action is needed unless the removal is unexpected.",
    `Who made the change: the Google Admin console's audit log for ${sourceGroupEmail} (Reports > Audit log > Groups).`,
  );

  const subject = `[IdentityGroupSync] ${pairId} removed ${removed.length} ${plural}`;
  return {
    // Only the pair id can realistically push this over the limit, and a
    // truncated subject still says which pair and how many.
    subject: subject.slice(0, SUBJECT_LIMIT),
    body: lines.join("\n"),
  };
};
