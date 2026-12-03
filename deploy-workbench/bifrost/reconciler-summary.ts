/**
 * What one reconciler run returns, and what a caller is allowed to conclude
 * from it.
 *
 * Step 4 of `docs/bifrost-reconciler.md`, and the contract between the Lambda
 * (`bifrost/vk-janitor-handler.ts`) and the deploy's poll
 * (`scripts/verify-convergence.ts`).
 *
 * ## Why the three states are separate
 *
 * Decision 5's argument is that a fire-and-forget invoke goes green over a
 * config that never landed, and step 6's alarm is on "runs that ran and did not
 * converge". Both are only meaningful if the reply distinguishes three things a
 * naive `InvokeFunction` reply conflates:
 *
 * - **`converged`** — the function ran and both loops found nothing left to do.
 *   This is the only state a deploy accepts.
 * - **`not-converged`** — the function ran and something did not converge: a
 *   write was refused, a read failed (an invocation the platform reports as a
 *   `FunctionError`), or a loop aborted because the group read came back empty.
 *   A deploy fails on this, and step 6's alarm counts it.
 * - **`never-ran`** — the function was never entered, because every invoke was
 *   throttled (`TooManyRequestsException`, a `429`, from the
 *   `reservedConcurrentExecutions: 1` cap colliding with a scheduled tick).
 *   Counted separately, because a pattern of them means the cadence and the
 *   deploy are fighting and the answer is a second rule, not a bigger cap.
 *
 * A throttle must never be reported as a convergence failure: it is a
 * scheduling collision, not a fact about the configuration, and a deploy that
 * goes red over one is red for a reason that has nothing to do with the change.
 *
 * ## Why this module is not in the Pulumi program or in the handler
 *
 * Both sides read it: the Lambda builds a summary, the workflow step classifies
 * one. Putting it in either would make the other import a Pulumi runtime or a
 * bundled ES module, so it is a plain module with no imports at all — and
 * therefore `reconciler-summary.test.ts` can prove the classification table
 * without AWS, a Lambda or a workflow.
 */

/** One loop's result, as the summary states it. */
export type LoopSummary = {
  /**
   * `aborted` is the empty-group case: the read succeeded and said "nobody",
   * which is a state to look at rather than a failure to retry into a
   * fleet-wide rewrite. It is a `not-converged` run from the deploy's point of
   * view, because nothing was applied.
   *
   * `not-run` is the scheduled tick's config half: decision 16 of the plan
   * bounds config convergence at a deploy, so the tick does not attempt it.
   */
  outcome: "converged" | "aborted" | "not-run";
  changed: number;
  unchanged: number;
  skipped: number;
};

export type RevocationSummary = {
  outcome: "ok" | "aborted";
  kept: number;
  deactivated: number;
  skipped: number;
};

/**
 * The config half's summary: a loop summary plus the one write that is not a
 * diff.
 *
 * `pricingSyncs` is a separate field rather than part of `changed` because only
 * this half does it, and a field governance had to set to a constant 0 would
 * read as "governance synced nothing" rather than "governance does not do
 * that". It is a count, like `changed`: 1 on a deploy, 0 on a tick, because
 * decision 16 bounds *config convergence* at one deploy. The tick's own pricing
 * work is the freshness half below, which now pulls a datasheet on every run.
 */
export type ConfigLoopSummary = LoopSummary & {
  /** How many pricing syncs this run forced. A deploy forces exactly one. */
  pricingSyncs: number;
};

/**
 * The freshness half's summary: the models the workbench set serves that the
 * catalog could not describe, after this run's one forced sync.
 *
 * `outcome` is `converged` on every run that returns at all: a row that is still
 * bare after the pull is reported through `bareAfter`, not thrown (decision 20),
 * so it never reaches a caller as a `FunctionError`, and the alarm counts the
 * `bifrost-pricing-bare` marker line. Keeping the field means the three loops
 * read alike and the poll's `LOOP_FIELDS` check still means what it says.
 *
 * `bareAfter` is a count of served ids, which is what `/v1/models` shows, and it
 * is 0 on a healthy run. `synced` counts forced datasheet pulls, and
 * the pull is unconditional now (a conditional one could never notice upstream
 * correcting a model that already looked right), so 0 has two causes: a deploy,
 * whose config half pulled the same datasheet seconds earlier, and a tick whose
 * pull the gateway refused. `config.pricingSyncs` is what separates them.
 */
export type PricingSummary = {
  outcome: "converged";
  /** Served ids the catalog could not describe after this run's pull. */
  bareAfter: number;
  synced: number;
};

/**
 * The model-metadata half's summary: what the committed document asserted, what
 * upstream took over, and where the two disagree.
 *
 * The same counted idiom as the other loops, with the three numbers that matter
 * named separately rather than folded into `changed`:
 *
 * - `applied` — targets this run told the gateway about, because no override was
 *   stored or the stored one was not this document's.
 * - `removed` — targets whose override was deleted because upstream now carries
 *   the row and agrees. This is upstream adopting, and seeing it once per entry
 *   is the healthy end of an entry's life.
 * - `drift` — targets upstream carries but describes differently. Ours stays
 *   applied; the count and the per-model log line are what a person acts on, by
 *   deleting the entry in a review.
 * - `unchanged` — targets whose stored override is already exactly this
 *   document's, which is the steady state for a model upstream has not caught up
 *   with.
 *
 * `outcome` is `converged` on every run that returns, for the same reason the
 * pricing half's is: a failed read or apply throws, so it reaches the caller as
 * a `FunctionError` rather than as a count.
 */
export type MetadataSummary = {
  outcome: "converged";
  applied: number;
  removed: number;
  drift: number;
  unchanged: number;
};

/**
 * The run's own summary: what the function says it did.
 *
 * `outcome` is the field every caller reads. `governance`, `config`, `pricing`,
 * `metadata` and `revocation` are there so a failed run names which half failed
 * without a reader having to fetch a log line, and so no two halves are ever
 * collapsed into one ambiguous count.
 */
export type ReconcilerSummary = {
  outcome: "converged" | "not-converged";
  /** Where the invocation came from, for the log line and the alarm's labels. */
  trigger: ReconcilerTrigger;
  revocation: RevocationSummary;
  governance: LoopSummary;
  config: ConfigLoopSummary;
  pricing: PricingSummary;
  metadata: MetadataSummary;
};

/**
 * Who asked. The scheduled rule sends `{action: "reconcile"}`, the deploy sends
 * `{action: "reconcile", trigger: "deploy"}`, and anything else is `unknown`.
 *
 * It is a label, never a switch: the same work runs either way, because a
 * converged state is idempotent and a deploy that also re-converges governance
 * has done something useful rather than something surprising.
 */
export type ReconcilerTrigger = "schedule" | "deploy" | "unknown";

export const reconcilerTrigger = (event: unknown): ReconcilerTrigger => {
  if (typeof event !== "object" || event === null) return "unknown";
  const trigger = (event as Record<string, unknown>).trigger;
  return trigger === "deploy" ? "deploy" : trigger === "schedule" ? "schedule" : "unknown";
};

/**
 * The run's summary, from its parts.
 *
 * `converged` requires every loop that ran to say so. An abort is not a
 * convergence: nothing was written, so a deploy asserting `converged` would be
 * asserting something that did not happen.
 */
export const summarizeRun = (args: {
  trigger: ReconcilerTrigger;
  revocation: RevocationSummary;
  governance: LoopSummary;
  config: ConfigLoopSummary;
  pricing: PricingSummary;
  metadata: MetadataSummary;
}): ReconcilerSummary => ({
  outcome:
    args.revocation.outcome === "ok" &&
    args.governance.outcome === "converged" &&
    args.pricing.outcome === "converged" &&
    args.metadata.outcome === "converged" &&
    configConverged(args)
      ? "converged"
      : "not-converged",
  trigger: args.trigger,
  revocation: args.revocation,
  governance: args.governance,
  config: args.config,
  pricing: args.pricing,
  metadata: args.metadata,
});

/**
 * One `InvokeFunction` attempt, as the caller saw it.
 *
 * `throttled` is the `429` the platform returns before the function runs at
 * all. `function-error` is a `200` whose headers carry `FunctionError`: the
 * function ran and threw, which is a convergence failure and not a throttle.
 * `ok` is a run that returned a value, which still has to be read.
 */
export type InvokeAttempt =
  | { kind: "throttled"; message?: string }
  | { kind: "function-error"; message?: string }
  | { kind: "ok"; payload: unknown };

export type ReconcilerDecision =
  /** The function ran and converged. The deploy may go green. */
  | { kind: "converged"; summary: ReconcilerSummary }
  /** The function ran and did not converge. The deploy fails. */
  | { kind: "not-converged"; reason: string; summary?: ReconcilerSummary }
  /** The function was not entered. Retry inside the window. */
  | { kind: "retry"; reason: string };

/**
 * Whether the config half satisfies the run.
 *
 * A `not-run` config half is fine for a scheduled tick, because decision 16 makes
 * the deploy the trigger that owns config convergence. It is **not** fine for a
 * deploy: a deploy that asked for the config half and did not get it is a run
 * that did not converge, and going green there would be the fire-and-forget bug
 * with the trigger written down.
 */
const configConverged = (args: {
  trigger: ReconcilerTrigger;
  config: LoopSummary;
}): boolean =>
  args.config.outcome === "converged" ||
  (args.config.outcome === "not-run" && args.trigger !== "deploy");

/**
 * The loops every summary carries, so a reply that has an `outcome` but no
 * counts cannot be read as converged: `decideInvokeAttempt` and the failure
 * message both dereference these, and a TypeError inside the poll would report
 * itself as "could not complete" rather than as the unreadable reply it is.
 * `metadata` joins them for the same reason `pricing` did: a reply that omitted
 * the half whose whole job is "a model must not be served wrong" would be a
 * summary a reader could not distinguish from one where it never ran.
 */
const LOOP_FIELDS = [
  "revocation",
  "governance",
  "config",
  "pricing",
  "metadata",
] as const;

/** A summary if the value looks like one, otherwise `undefined`. */
const asSummary = (value: unknown): ReconcilerSummary | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  if (candidate.outcome !== "converged" && candidate.outcome !== "not-converged") {
    return undefined;
  }
  for (const field of LOOP_FIELDS) {
    const loop = candidate[field];
    if (typeof loop !== "object" || loop === null) return undefined;
  }
  return candidate as ReconcilerSummary;
};

/**
 * The summary out of what the function actually returned.
 *
 * **Both shapes are accepted, and that is the fix for the defect this function
 * shipped with.** In one deploy run the payload is a `JanitorRun` —
 * `{ revocation, governance, config, summary }` (`vk-janitor-handler.ts`) — so
 * `outcome` sits one level down, and a parser that read only the top level
 * returned `undefined` for every successful run: `decideInvokeAttempt` then said
 * "the run returned no summary", and the converge step failed on every deploy,
 * including a fully converged one. Fail-closed, but a step that can never pass.
 *
 * The unwrap is here rather than the handler returning a bare summary because
 * the `JanitorRun` shape is the Lambda's public reply, already the contract from
 * step 3 (`docs/bifrost-virtual-keys.md`), asserted by the janitor's own tests,
 * and what an operator sees when they invoke the function by hand. Narrowing it
 * to suit one caller would drop the audit shape from the reply; widening the
 * caller to read either shape costs one object lookup. A bare summary is still
 * accepted because that is the shape the classification table is written
 * against, and a test drives both.
 *
 * The top level is tried first, so a summary that ever gains its own `summary`
 * field keeps reading the way it always did.
 */
export const parseReconcilerSummary = (
  payload: unknown,
): ReconcilerSummary | undefined => {
  const value =
    typeof payload === "string"
      ? (() => {
          try {
            return JSON.parse(payload) as unknown;
          } catch {
            return undefined;
          }
        })()
      : payload;
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  return asSummary(candidate) ?? asSummary(candidate.summary);
};

/**
 * What one attempt means. The whole classification table, in one pure function,
 * so the 429-is-not-a-failure rule is a test rather than a comment.
 */
export const decideInvokeAttempt = (
  attempt: InvokeAttempt,
): ReconcilerDecision => {
  if (attempt.kind === "throttled") {
    // The one case that must never read as a convergence failure. The caller
    // retries, and only the exhausted window makes it `never-ran`.
    return {
      kind: "retry",
      reason: `the invoke was throttled (${attempt.message ?? "TooManyRequestsException"}); a scheduled tick holds the function's single concurrency reservation`,
    };
  }

  if (attempt.kind === "function-error") {
    return {
      kind: "not-converged",
      reason: `the run threw (${attempt.message ?? "FunctionError"})`,
    };
  }

  const summary = parseReconcilerSummary(attempt.payload);
  if (!summary) {
    // A run that returned nothing readable did not say it converged, and going
    // green on an empty reply is the fire-and-forget bug with one more step.
    return {
      kind: "not-converged",
      reason: "the run returned no summary, so it cannot be read as converged",
    };
  }
  if (summary.outcome !== "converged") {
    const aborted = summary.governance.outcome === "aborted"
      ? " (the governance loop aborted: the group read returned nobody)"
      : "";
    return {
      kind: "not-converged",
      reason: `the run reported ${summary.outcome}${aborted}`,
      summary,
    };
  }
  return { kind: "converged", summary };
};

/**
 * The outcome of the whole retry loop: either a decision, or `never-ran` when
 * the window expired with nothing but throttles.
 *
 * Separate from `decideInvokeAttempt` because the distinction is about the
 * caller's budget rather than about one attempt, and the deploy's log has to say
 * "never ran" in exactly the case where saying "did not converge" would be a
 * lie about what the function did.
 */
export type PollOutcome =
  | { kind: "converged"; summary: ReconcilerSummary }
  | { kind: "not-converged"; reason: string; summary?: ReconcilerSummary }
  | { kind: "never-ran"; reason: string; attempts: number };

export const pollOutcome = (args: {
  decisions: readonly ReconcilerDecision[];
  windowExpired: boolean;
}): PollOutcome => {
  const decided = args.decisions.find((entry) => entry.kind !== "retry");
  if (decided && decided.kind === "converged") {
    return { kind: "converged", summary: decided.summary };
  }
  if (decided && decided.kind === "not-converged") {
    return {
      kind: "not-converged",
      reason: decided.reason,
      ...(decided.summary ? { summary: decided.summary } : {}),
    };
  }
  if (!args.windowExpired) {
    // The caller asked too early: not a verdict, and never silently green.
    return {
      kind: "never-ran",
      reason: "the retry window has not expired, so nothing has been decided yet",
      attempts: args.decisions.length,
    };
  }
  const last = args.decisions.at(-1);
  return {
    kind: "never-ran",
    reason: `every one of ${args.decisions.length} attempt(s) was throttled and the window expired${
      last && last.kind === "retry" ? `: ${last.reason}` : ""
    }`,
    attempts: args.decisions.length,
  };
};
