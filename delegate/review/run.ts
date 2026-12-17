import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runAgent } from "../framework/agent";
import { mintBedrockToken } from "../framework/bedrock-token";
import type { AgentConfig, AgentResult, RunOverrides, SubagentCall, ToolCallHandler, TokenUsage } from "../framework/types";
import { pathGuardHook } from "./guards";
import { bedrockReviewFor, buildRepairPrompt, buildReviewPrompt, onBedrock, prReviewer, reviewerForBundle } from "../agents/pr-reviewer";
import { POSTMORTEM_SELECTOR, selectPostmortems } from "./postmortems";
import type { SelectedPostmortem } from "./postmortems";
import { promptDiff } from "./prompt-diff";
import { parseDiffAnchors, placeFindings } from "./anchors";
import type { Placement } from "./anchors";
import { renderBody, renderFailureBody, renderRefusalBody } from "./body";
import { buildBundle, priorFindingsFrom } from "./bundle";
import { decide } from "./gates";
import {
  evaluateGating,
  isGatedRepo,
  parseGatingMode,
  type GatingMode,
  type GatingResult,
} from "./gating";
import { createGitTools } from "./git-tools";
import { createGitHub } from "./github";
import {
  dismissablePriorFindings,
  matchPriorFindings,
  planCarriedFindings,
} from "./match";
import {
  FindingSchema,
  HumanApprovalSchema,
  PlanConsistencySchema,
  ReviewOutputSchema,
  type Bundle,
  type Finding,
  type PostedFinding,
  type ReviewOutput,
  type ReviewRecord,
} from "./schema";
import { createStore } from "./store";
import { emit } from "./telemetry";

export type ReviewTrigger = ReviewRecord["trigger"];

// Everything the agent subprocess (and therefore the model) can see in its
// environment.
//
// Allowlist, not denylist: the worker's env is the whole DELEGATES secret bundle,
// and a read of /proc/self/environ would leak any key we forgot to name.
// `agentEnv()` is what crosses into the spawned child — `framework/agent.ts`
// passes it as `spawn`'s env, so this list is the whole of what the model can
// see: the child holds these names and nothing else. It replaces the Claude CLI's
// allowlist, and the shape is deliberately the same, because the property is the
// same: a short list a reviewer can read in one screen.
//
// **Shaped for a non-role credential.** Stage 2 of
// `docs/delegate-harness-migration.md` moves the provider without putting a
// model-invoke grant on the task role, which means the credential that arrives is
// a bearer token in the environment rather than something found through the
// instance metadata service. So the list is provider keys **by name** —
// `ANTHROPIC_API_KEY` today, `AWS_BEARER_TOKEN_BEDROCK` and `FIREWORKS_API_KEY`
// later, each declared additively — plus the process and region names a spawned
// Node child needs, and **no credential-provider path at all**: no
// `AWS_CONTAINER_CREDENTIALS_*`, no `AWS_PROFILE`, no `AWS_ACCESS_KEY_ID`. Any of
// those would let the child fetch role credentials, which is the thing S7's
// separate principal exists to prevent. Adding a key later is one line here; the
// shape does not move.
//
// **Dropped in S5: the `CLAUDE_` and `DISABLE_` prefixes.** They were the Claude
// CLI's own knobs (`CLAUDE_CODE_MAX_OUTPUT_TOKENS`, the twenty
// `CLAUDE_CODE_DISABLE_*` lines in the eval workflows) and nothing in the AI SDK
// reads one. Keeping the prefixes would carry two namespaces of dead configuration
// into a process whose environment is meant to be a short, reviewable list.
//
// Of the `ANTHROPIC_*` names, `@ai-sdk/anthropic` reads exactly two,
// `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL`, and only those are allowed. The
// model is an argument to `createAnthropic()`, so `ANTHROPIC_MODEL` is refused: a
// name in this set is a name the child can read, and a dead one is leftover
// surface.
const ENV_ALLOW_EXACT = new Set([
  // The child is a Node process: enough to start and to print.
  "PATH",
  "HOME",
  "USER",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_OPTIONS",
  // Region, for anything that resolves an AWS endpoint by name. Not credentials.
  "AWS_DEFAULT_REGION",
  "AWS_REGION",
  // The provider keys and base URL, by name. `AWS_BEARER_TOKEN_BEDROCK` is the
  // short-term token `reviewPass` mints per run, never a stored key, and
  // `DELEGATE_BEDROCK_ROLE_ARN` (what it is minted from) is deliberately absent:
  // the role stays on the parent's side of the boundary.
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "FIREWORKS_API_KEY",
  // Logical model name -> application inference profile ARN. Not a secret.
  "DELEGATE_BEDROCK_PROFILES",
]);

export const agentEnv = (
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string | undefined> => ({
  ...Object.fromEntries(Object.entries(source).filter(([key]) => ENV_ALLOW_EXACT.has(key))),
  ...extra,
});

// The reviewer's path confinement is `pathGuardHook` in `./guards`, which is the
// same `confineTo` the read tools call themselves (`framework/tools.ts`). It is
// imported here rather than defined here because a spawned child needs to apply
// it too, and a guard defined in a module the child does not import cannot cross
// the pipe: see `framework/guards.ts`.


// Longer than the worker's wall-clock deadline (45 min) plus teardown.
const STALE_LOCK_MS = 60 * 60 * 1000;

// Whether the gate runs at all, decided by two things and neither of them the
// model's: the mode, read from `DELEGATE_GATING_MODE` with `off` as the default
// in code (decision 13 of `docs/plan-gated-merges.md`), and whether the repo
// has adopted gating (decision 12). `active: false` is the no-op guarantee:
// every gated code path below is behind this flag, so with the mode off there
// is no plan fetch, no `CODEOWNERS` read, no prompt change, no body change and
// no verdict change. A repo that has not adopted the gate behaves the same way
// even under `enforce` (see `GATED_REPOS`).
export type GatingRuntime =
  | { active: false; mode: GatingMode }
  | { active: true; mode: Exclude<GatingMode, "off"> };

export const gatingFor = (
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
): GatingRuntime => {
  const mode = parseGatingMode(env.DELEGATE_GATING_MODE);
  if (mode === "off" || !isGatedRepo(repo)) return { active: false, mode };
  return { active: true, mode };
};

export const isRefusalRecord = (record: ReviewRecord): boolean =>
  record.refused === true || /^agent error \(error_refused\)/.test(record.error ?? "");

// A failed run earns a same-sha retry only if nothing could have been posted to
// GitHub from it. An explicit `retryable` flag settles new records; older
// records fall back to the failure prefix `postReview` writes after it may
// already have created a review.
export const isRetryableFailure = (record: ReviewRecord): boolean =>
  record.action === "failed" &&
  !isRefusalRecord(record) &&
  (record.retryable === true ||
    (record.retryable === undefined && !/^posting the review failed/.test(record.error ?? "")));

export const statusForRecord = (
  record: ReviewRecord,
  targetUrl?: string,
): { state: "success" | "error"; description: string; targetUrl?: string } => {
  if (record.action === "approved") return { state: "success", description: "Approved", targetUrl };
  if (record.action === "commented") {
    // A gated comment can carry no finding at all: the flag is the comment. In
    // shadow nothing is ever approved, so the status says what the gate would
    // have done. The reasons come from `record.gates`, not `gating.flags`:
    // `unparseable_findings` and `unplaceable_findings` are blockers that are
    // not gating flags, and an empty `gating.flags` beside one of them does not
    // mean the gate would have approved. For a gated record `wouldApprove` is
    // false exactly when `gates` is non-empty. Ungated records take the
    // unchanged branch below.
    const g = record.gating;
    if (g !== undefined && record.findings.length === 0) {
      const reason = record.gates[0];
      const description =
        g.mode === "shadow"
          ? reason
            ? `Shadow: would comment (${reason})`
            : "Shadow: would approve"
          : reason
            ? `Commented: ${reason}`
            : "Commented: no findings";
      return { state: "success", description, targetUrl };
    }
    return { state: "success", description: `Commented: ${record.findings.length} finding(s)`, targetUrl };
  }
  if (record.action === "skipped") {
    return { state: "success", description: `Superseded by ${(record.tipMovedTo ?? "").slice(0, 7)}; review not posted`, targetUrl };
  }
  if (isRefusalRecord(record)) {
    return { state: "error", description: "Reviewer declined: a human must review", targetUrl };
  }
  return { state: "error", description: "Reviewer failed: no verdict", targetUrl };
};

export const latestCompletedRecord = (records: ReviewRecord[]): ReviewRecord | undefined =>
  [...records].reverse().find((r) => r.action === "approved" || r.action === "commented");

// What status a skipped re-review comment restores. The lambda already set the
// check to pending for this comment, so the restore has to use the newest record
// (a retry may have finished between the lock read and now) and must not put a
// failed status back while a same-sha retry of that very record is in flight.
export const statusOnSkip = (
  latestForSha: ReviewRecord | undefined,
  newest: ReviewRecord | undefined,
  targetUrl?: string,
): ReturnType<typeof statusForRecord> | undefined => {
  if (!newest) return undefined;
  if (latestForSha && newest.runId === latestForSha.runId && isRetryableFailure(newest)) {
    return undefined;
  }
  return statusForRecord(newest, targetUrl);
};

// The reply a re-review comment gets when no run can start. It has to say why,
// because "push a new commit" is wrong for a refusal (a human must review) and
// for a concurrent retry of an internal failure (one is already in flight).
export const alreadyReviewedReply = (
  headSha: string,
  latestForSha: ReviewRecord | undefined,
): string => {
  const sha7 = headSha.slice(0, 7);
  if (!latestForSha) return `\`${sha7}\` has a review run in progress.`;
  if (latestForSha.action === "failed") {
    if (isRefusalRecord(latestForSha)) {
      return `\`${sha7}\` already has a review run (failed). The reviewer declined; a human needs to review this PR, or push a new commit and comment \`delegate review\`.`;
    }
    if (!isRetryableFailure(latestForSha)) {
      return `\`${sha7}\` already has a review run (failed) that may already have posted to GitHub. Push a new commit, then comment \`delegate review\`.`;
    }
    return `\`${sha7}\` already has a review retry in progress.`;
  }
  return `\`${sha7}\` already has a review run (${latestForSha.action}). Each commit is reviewed once; push a new commit, then comment \`delegate review\`.`;
};

// One run per (pr, sha), whoever asked. The main lock is the whole gate for a
// completed run: a second run would review the same tree twice and could land a
// second, different verdict on it. Three exceptions, each through its own named
// lock so concurrent asks still get one run:
//  - a lock with no record behind it older than any run can live: the task died
//    before writing, and the sha would otherwise be unreviewable forever;
//  - an approval GitHub has since dismissed (a base retarget, or a human): no
//    verdict stands on the sha, so a second one cannot contradict it;
//  - the latest run failed with an internal reviewer error before anything was
//    posted: the author can comment `delegate review` to retry the same sha,
//    and each failed run buys exactly one retry. A retry that fails again writes
//    a new failed record, which earns its own retry. A deliberate model refusal
//    (`error_refused`) is not an internal error and is not retried on the same
//    sha, and neither is a `posting the review failed` record, because GitHub
//    may already hold a review from that run.
// The named locks go stale the same way the main one does; a rerun that writes a
// record moves latestForSha past the record the lock was keyed to, so a stale
// named lock can only mean its task died before writing.
export const acquireRunLock = async (args: {
  store: Pick<ReturnType<typeof createStore>, "acquireLock" | "releaseLock" | "lockAcquiredAt" | "listRecords">;
  github: Pick<ReturnType<typeof createGitHub>, "getReviewState">;
  repo: string;
  prNumber: number;
  headSha: string;
  trigger: ReviewTrigger;
  runId: string;
  now?: () => number;
}): Promise<{ locked: boolean; lockName?: string; latestForSha?: ReviewRecord }> => {
  const { store, github, repo, prNumber, headSha, trigger, runId } = args;
  const now = args.now ?? Date.now;

  const acquireNamed = async (name: string): Promise<boolean> => {
    let acquired = await store.acquireLock(repo, prNumber, headSha, name);
    if (!acquired) {
      const acquiredAt = await store
        .lockAcquiredAt(repo, prNumber, headSha, name)
        .catch(() => undefined);
      if (acquiredAt && now() - acquiredAt.getTime() > STALE_LOCK_MS) {
        await store.releaseLock(repo, prNumber, headSha, name).catch(() => undefined);
        acquired = await store.acquireLock(repo, prNumber, headSha, name);
      }
    }
    return acquired;
  };

  let locked = await store.acquireLock(repo, prNumber, headSha);
  if (locked) return { locked: true };

  const latestForSha = (await store.listRecords(repo, prNumber))
    .filter((r) => r.headSha === headSha)
    .at(-1);
  let lockName: string | undefined;

  if (latestForSha?.action === "approved" && latestForSha.reviewId && trigger === "re-review") {
    const state = await github
      .getReviewState(repo, prNumber, latestForSha.reviewId)
      .catch((err: unknown) => {
        console.error("getReviewState failed:", err);
        emit("review_state_unreadable", {
          repo,
          pr_number: prNumber,
          head_sha: headSha,
          run_id: runId,
          review_id: latestForSha.reviewId,
          error: err instanceof Error ? err.message : String(err),
        });
        return undefined;
      });
    if (state === "DISMISSED") {
      const name = `lock-after-${latestForSha.reviewId}`;
      if (await acquireNamed(name)) {
        locked = true;
        lockName = name;
        emit("review_rerun_after_dismissal", {
          repo,
          pr_number: prNumber,
          head_sha: headSha,
          run_id: runId,
          review_id: latestForSha.reviewId,
        });
      }
    }
  }

  if (!locked && latestForSha && isRetryableFailure(latestForSha) && trigger === "re-review") {
    const name = `lock-after-failed-${latestForSha.runId}`;
    if (await acquireNamed(name)) {
      locked = true;
      lockName = name;
      emit("review_rerun_after_failure", {
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        run_id: runId,
        failed_run_id: latestForSha.runId,
      });
    }
  }

  if (!locked && !latestForSha && trigger === "re-review") {
    const acquiredAt = await store.lockAcquiredAt(repo, prNumber, headSha).catch(() => undefined);
    if (acquiredAt && now() - acquiredAt.getTime() > STALE_LOCK_MS) {
      await store.releaseLock(repo, prNumber, headSha).catch(() => undefined);
      locked = await store.acquireLock(repo, prNumber, headSha);
      if (locked) {
        emit("review_lock_reclaimed", { repo, pr_number: prNumber, head_sha: headSha, run_id: runId });
      }
    }
  }

  return {
    locked,
    ...(lockName !== undefined ? { lockName } : {}),
    ...(latestForSha !== undefined ? { latestForSha } : {}),
  };
};

// The model sometimes wraps the JSON in prose. Prose can hold stray quotes
// and braces, so every `{` is a candidate start: scan a balanced object from
// it, string-aware, and keep the ones that parse.
const balancedObjectEnd = (text: string, start: number): number => {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
};

export const extractJsonObjects = (text: string): unknown[] => {
  const found: unknown[] = [];
  let i = text.indexOf("{");
  while (i !== -1) {
    const end = balancedObjectEnd(text, i);
    if (end !== -1) {
      try {
        found.push(JSON.parse(text.slice(i, end + 1)));
        i = text.indexOf("{", end + 1);
        continue;
      } catch {
        // not JSON from here; try the next brace
      }
    }
    i = text.indexOf("{", i + 1);
  }
  return found;
};

// A tolerant parse of one candidate object. Findings are validated one at a
// time so a single malformed finding cannot throw away the whole review: the
// bad one is counted and dropped, the rest survive. Returns undefined only
// when the candidate is genuinely unusable (no status, no valid finding and
// no summary, or a failed branch with no reason).
export type ParsedReviewOutput =
  | { output: ReviewOutput; droppedFindingCount: number }
  | { error: string };

const parseCandidate = (candidate: unknown): ParsedReviewOutput | undefined => {
  if (candidate === null || typeof candidate !== "object") return undefined;
  const obj = candidate as Record<string, unknown>;

  if (obj.status === "failed") {
    const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
    if (!reason) return undefined;
    return { output: { status: "failed", reason }, droppedFindingCount: 0 };
  }
  if (obj.status !== "complete") return undefined;

  const findings: Finding[] = [];
  let droppedFindingCount = 0;
  if (Array.isArray(obj.findings)) {
    for (const raw of obj.findings) {
      const parsed = FindingSchema.safeParse(raw);
      if (parsed.success) findings.push(parsed.data);
      else droppedFindingCount++;
    }
  } else {
    // A missing findings key is not an explicit empty list, and a non-array
    // value is not a list at all. Both are counted so a complete-with-summary
    // object cannot silently approve.
    droppedFindingCount++;
  }

  const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
  if (findings.length === 0 && summary === "") return undefined;

  const humanApproval = HumanApprovalSchema.safeParse(obj.humanApproval);
  if (!humanApproval.success) {
    return { error: `humanApproval failed schema: ${humanApproval.error.message}` };
  }

  const base = {
    status: "complete" as const,
    humanApproval: humanApproval.data,
    findings,
    summary: summary || "The reviewer returned findings without a summary.",
  };

  // This path rebuilds the object field by field, so a valid planConsistency
  // has to be carried over explicitly. A *present* answer that does not match
  // the schema is a failure, not something to drop: an `inconsistent` or
  // `unclear` verdict without its detail is exactly the unfalsifiable answer
  // the schema exists to stop, and letting it degrade to a generic flag would
  // post the verdict without the justification. An absent field is different:
  // the gate treats "no answer" as its own flag, because an ungated run never
  // asks the question.
  if (obj.planConsistency === undefined) {
    return { output: base, droppedFindingCount };
  }
  const planConsistency = PlanConsistencySchema.safeParse(obj.planConsistency);
  if (!planConsistency.success) {
    return {
      error: `planConsistency failed schema: ${planConsistency.error.message}`,
    };
  }

  return {
    output: { ...base, planConsistency: planConsistency.data },
    droppedFindingCount,
  };
};

const strictParse = (candidate: unknown): ParsedReviewOutput | undefined => {
  const parsed = ReviewOutputSchema.safeParse(candidate);
  return parsed.success ? { output: parsed.data, droppedFindingCount: 0 } : undefined;
};

const hasFindingsArray = (candidate: unknown): boolean =>
  candidate !== null &&
  typeof candidate === "object" &&
  Array.isArray((candidate as Record<string, unknown>).findings);

// A placeholder answer: the shape is right but nothing in it is prose. Run
// 24fa5369 on omni#4394 posted a review whose summary, finding path and finding
// body were all "x" after its subagents had confirmed a real blocker, and the
// harness treated it as a review: it posted "x" as the body and marked the two
// prior findings addressed because the new answer did not repeat them. With an
// empty findings list the same answer would have approved. A summary and a
// finding body are written for a human, so a single word is never one; such an
// answer is a shape failure, which earns the repair turn and otherwise fails
// the run instead of reaching GitHub.
const isPlaceholderText = (text: string): boolean => text.trim().split(/\s+/).filter(Boolean).length < 2;

const placeholderError = (parsed: ParsedReviewOutput): ParsedReviewOutput => {
  if ("error" in parsed || parsed.output.status !== "complete") return parsed;
  const { summary, findings } = parsed.output;
  if (isPlaceholderText(summary)) {
    return { error: `agent output is a placeholder: summary ${JSON.stringify(summary.slice(0, 40))}` };
  }
  const empty = findings.find((f) => isPlaceholderText(f.body));
  if (empty !== undefined) {
    return { error: `agent output is a placeholder: finding body ${JSON.stringify(empty.body.slice(0, 40))} at ${empty.path}:${empty.line}` };
  }
  return parsed;
};

export const parseReviewOutput = (
  result: { structuredOutput?: unknown; output: string },
): ParsedReviewOutput => placeholderError(parseShape(result));

const parseShape = (
  result: { structuredOutput?: unknown; output: string },
): ParsedReviewOutput => {
  // Structured output is the contract when the SDK supplies it. Fall through
  // to the text result only if it is genuinely unusable.
  if (result.structuredOutput !== undefined) {
    const strict = strictParse(result.structuredOutput);
    if (strict) return strict;
    const tolerant = parseCandidate(result.structuredOutput);
    if (tolerant) return tolerant;
    const validation = ReviewOutputSchema.safeParse(result.structuredOutput);
    const message = validation.success ? "no usable review object" : validation.error.message;
    return { error: `agent output failed schema: ${message}` };
  }

  const candidates = extractJsonObjects(result.output);
  if (candidates.length === 0) {
    return { error: `agent returned no JSON: ${result.output.slice(0, 300)}` };
  }

  // Prefer the strongest object, not merely the last one. A strict parse beats
  // a tolerant one, and among tolerant ones an explicit findings array beats a
  // bare summary. Ties go to the later object. Without this a trailing
  // summary-only object hides an earlier object that carried the findings.
  let best: { parsed: ParsedReviewOutput; rank: number } | undefined;
  let lastError = "no usable review object";
  for (const candidate of candidates) {
    const strict = strictParse(candidate);
    if (strict) {
      best = { parsed: strict, rank: 2 };
      continue;
    }
    const validation = ReviewOutputSchema.safeParse(candidate);
    if (!validation.success) lastError = validation.error.message;
    const tolerant = parseCandidate(candidate);
    if (!tolerant) continue;
    const rank = hasFindingsArray(candidate) ? 1 : 0;
    if (best === undefined || rank >= best.rank) best = { parsed: tolerant, rank };
  }
  return best?.parsed ?? { error: `agent output failed schema: ${lastError}` };
};

export type ReviewPass =
  | {
      status: "complete";
      output: Extract<ReviewOutput, { status: "complete" }>;
      /** Findings the model emitted that failed the schema and were dropped. */
      droppedFindingCount: number;
      /** Every finding placed against the diff; unplaceable ones are kept here. */
      placed: Placement[];
      /** The gate's decision, when the caller supplied a gating result. */
      decision: ReturnType<typeof decide>;
      postmortems: SelectedPostmortem[];
      costUsd: number | null;
      usage: TokenUsage | null;
      subagentCalls?: SubagentCall[];
    }
  | {
      /** The reviewer produced no usable review, and why. */
      status: "failed";
      reason: string;
      /**
       * The model declined to review (`error_refused`). A deliberate outcome that
       * never approves, reported to the PR as a request for a human review.
       */
      refused?: true;
      /** A `failed` answer the model did give, when it gave one. */
      output?: Extract<ReviewOutput, { status: "failed" }>;
      costUsd: number | null;
      usage: TokenUsage | null;
      subagentCalls?: SubagentCall[];
      postmortems: SelectedPostmortem[];
    };

export type ReviewRun = (config: AgentConfig, prompt: string, overrides: RunOverrides) => Promise<AgentResult>;

type ReviewPassDeps = {
  run: ReviewRun;
  cwd: string;
  gating?: GatingResult;
  redactPostmortems?: boolean;
  guards?: readonly ToolCallHandler[];
  abortController?: AbortController;
  repair?: boolean;
  /** Test hooks: the environment read for `DELEGATE_BEDROCK_ROLE_ARN`, and the token mint. */
  env?: NodeJS.ProcessEnv;
  mintToken?: typeof mintBedrockToken;
};

export const reviewPass = async (
  bundle: Bundle,
  deps: ReviewPassDeps,
): Promise<ReviewPass> => {
  const guards = [pathGuardHook(deps.cwd), ...(deps.guards ?? [])];

  // The Bedrock token, minted once before anything spawns so a failure here fails
  // the run without a child. Only when the role ARN is set: with it unset there is
  // no STS call and the child env is what it was. The ARN is read here and never
  // reaches `agentEnv`'s allowlist.
  const source = deps.env ?? process.env;
  const roleArn = source.DELEGATE_BEDROCK_ROLE_ARN;
  let bedrockToken: string | undefined;
  if (roleArn) {
    try {
      bedrockToken = await (deps.mintToken ?? mintBedrockToken)(roleArn, `review-${bundle.prNumber}`);
    } catch (err) {
      return {
        status: "failed",
        reason: `bedrock token mint failed: ${err instanceof Error ? err.message : String(err)}`,
        costUsd: null,
        usage: null,
        postmortems: [],
      };
    }
  }
  const run = (agentConfig: AgentConfig, prompt: string, extra: RunOverrides = {}) =>
    deps.run(agentConfig, prompt, {
      cwd: deps.cwd,
      env: agentEnv(source, bedrockToken !== undefined ? { AWS_BEARER_TOKEN_BEDROCK: bedrockToken } : {}),
      toolCallGuards: guards,
      ...(deps.abortController !== undefined ? { abortController: deps.abortController } : {}),
      ...extra,
    });

  // Under .git/ so it is inside the checkout for the path guard but never shows
  // up in the working tree the agent is reviewing.
  let diffPath: string | undefined;
  if (promptDiff(bundle.diff).oversized) {
    const dir = resolve(deps.cwd, ".git", "delegate-review");
    mkdirSync(dir, { recursive: true });
    diffPath = resolve(dir, "diff.patch");
    writeFileSync(diffPath, promptDiff(bundle.diff).inline);
  }

  // Every case asks what today's reviewer does, so the post-mortems are the ones
  // in this checkout whatever the case's date — and a replay strips the
  // identifiers first, so a post-mortem written about a case cannot name its
  // answer.
  const postmortems = await selectPostmortems(bundle, {
    redact: deps.redactPostmortems ?? false,
    ask: async (prompt) => {
      const selection = await run(POSTMORTEM_SELECTOR, prompt);
      if (selection.errorSubtype) {
        throw new Error(`${selection.errorSubtype}: ${selection.output.slice(0, 300)}`);
      }
      return selection.output;
    },
  });

  const reviewer = reviewerForBundle(bundle);
  let result: AgentResult;
  try {
    result = await run(reviewer, buildReviewPrompt(bundle, { diffPath, postmortems }), {
      gitTools: createGitTools({ root: deps.cwd }),
    });
  } catch (err) {
    return {
      status: "failed",
      reason: `agent threw: ${err instanceof Error ? err.message : String(err)}`,
      costUsd: null,
      usage: null,
      postmortems,
    };
  }

  let costUsd = result.costUsd ?? null;
  const carry = () => ({
    costUsd,
    usage: result.usage ?? null,
    ...(result.subagentCalls !== undefined ? { subagentCalls: result.subagentCalls } : {}),
    postmortems,
  });

  // A refusal is checked before anything that could lead to a verdict, and it is
  // terminal whatever else the run carried: a repair turn would ask the model that
  // just declined to review the same PR again.
  if (result.errorSubtype === "error_refused") {
    return {
      status: "failed",
      reason: `agent error (error_refused): ${result.output.slice(0, 300)}`,
      refused: true,
      ...carry(),
    };
  }

  // A failure is terminal unless the caller offered a repair turn *and* the run
  // carried the conversation to continue. Which failures carry one is the call
  // layer's taxonomy (a schema mismatch does, a cap does not), and whether to ask
  // again is the caller's policy: a replay has no repair turn, so every failure
  // there is terminal.
  if (result.errorSubtype !== undefined && (result.messages === undefined || !deps.repair)) {
    return {
      status: "failed",
      reason: `agent error (${result.errorSubtype}): ${result.output.slice(0, 300)}`,
      ...carry(),
    };
  }

  let parsed = parseReviewOutput(result);

  // One bounded repair turn, never looped, and never allowed to fail the review
  // on its own. The conversation is the `messages` array `runAgent` returned —
  // there is no session to resume — and it is present only when the failure was
  // the answer's shape, so a cap or a network error can never reach here.
  if ("error" in parsed && result.messages !== undefined && deps.repair) {
    // A failed call's `output` is the call layer's error message, not the answer;
    // the answer it could not parse is `rawText`.
    const previous =
      result.rawText ?? (result.structuredOutput !== undefined ? JSON.stringify(result.structuredOutput) : result.output);
    try {
      const repair = await run({ ...reviewer, maxTurns: 3 }, buildRepairPrompt({ validationError: parsed.error, previous }), {
        gitTools: createGitTools({ root: deps.cwd }),
        continuation: result.messages,
      });
      costUsd = (costUsd ?? 0) + (repair.costUsd ?? 0);
      if (repair.errorSubtype !== undefined) {
        console.error(`repair pass errored (${repair.errorSubtype}): ${repair.output.slice(0, 300)}`);
      } else {
        const repaired = parseReviewOutput(repair);
        if ("error" in repaired) {
          console.error(`repair pass still failed schema: ${repaired.error}`);
        } else {
          console.log("review repaired after one re-prompt");
          parsed = repaired;
        }
      }
    } catch (err) {
      console.error("repair pass crashed:", err);
    }
  }

  if ("error" in parsed) {
    return { status: "failed", reason: parsed.error, ...carry() };
  }
  if (parsed.output.status === "failed") {
    return { status: "failed", reason: parsed.output.reason, output: parsed.output, ...carry() };
  }

  // Placement comes before the decision so a gated run can record the findings
  // that cannot be posted. They block approval -- `decide` reads the model's
  // findings -- but they never reach the record's `findings`, and a status
  // rendered from that record has to still say why the verdict was a comment.
  const placed = placeFindings(parsed.output.findings, parseDiffAnchors(bundle.diff));
  const decision = decide(parsed.output, {
    unparseableCount: parsed.droppedFindingCount,
    unplaceableCount: placed.filter((p) => "unplaceable" in p).length,
    ...(deps.gating !== undefined ? { gating: deps.gating } : {}),
  });

  return {
    status: "complete",
    output: parsed.output,
    droppedFindingCount: parsed.droppedFindingCount,
    placed,
    decision,
    ...carry(),
  };
};

/**
 * What a failed review posts and emits.
 *
 * A pure function so the refusal's wiring can be asserted without GitHub. The
 * event is `COMMENT` for every failure, a refusal included: there is no path from
 * a failed review to an approval. `eventReason` is `"refused"` for a refusal, its
 * own value so an alert can tell a model that declined from a reviewer that
 * broke; every other failure keeps its full text, and the record's `error` keeps
 * the refusal's.
 */
export const failureReport = (args: {
  reason: string;
  refused: boolean;
  runId: string;
  headSha: string;
  logsUrl?: string;
  retryable?: boolean;
}) => ({
  event: "COMMENT" as const,
  body: args.refused
    ? renderRefusalBody({ runId: args.runId, headSha: args.headSha, logsUrl: args.logsUrl })
    : renderFailureBody({
        runId: args.runId,
        headSha: args.headSha,
        logsUrl: args.logsUrl,
        ...(args.retryable !== undefined ? { retryable: args.retryable } : {}),
      }),
  statusDescription: args.refused ? "Reviewer declined: a human must review" : "Reviewer failed: no verdict",
  eventReason: args.refused ? "refused" : args.reason,
});

const commentUrl = (repo: string, prNumber: number, commentId: number) =>
  `https://github.com/${repo}/pull/${prNumber}#discussion_r${commentId}`;

export const runReview = async (args: {
  repo: string;
  prNumber: number;
  reviewDir: string;
  trigger: ReviewTrigger;
  token: string;
  abortController: AbortController;
  logsUrl?: string;
}): Promise<ReviewRecord | undefined> => {
  const { repo, prNumber, reviewDir, trigger } = args;
  const github = createGitHub(args.token);
  const store = createStore();
  const runId = randomUUID();
  const startedAt = new Date();
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: reviewDir,
    timeout: 30_000,
  })
    .toString()
    .trim();
  const agentVersion = process.env.AGENT_VERSION ?? "unknown";

  // Boot-phase failure: nothing to review yet, so no record. Post enough to
  // GitHub that the check does not sit on pending forever, and give the lock
  // back when this run holds it: nothing was reviewed, so the next
  // `delegate review` must be able to run.
  let holdsLock = false;
  let lockName: string | undefined;
  const abort = async (reason: string) => {
    console.error(`review aborted: ${reason}`);
    if (holdsLock) {
      await store.releaseLock(repo, prNumber, headSha, lockName).catch((err: unknown) =>
        console.error("releaseLock failed:", err),
      );
    }
    await github
      .postStatus(repo, headSha, {
        state: "error",
        description: reason.slice(0, 140),
        targetUrl: args.logsUrl,
      })
      .catch((err: unknown) => console.error("error status failed:", err));
    emit("review_failed", { repo, pr_number: prNumber, head_sha: headSha, run_id: runId, reason });
    return undefined;
  };

  // Draft check comes before the lock on purpose: the lock is permanent, and
  // a draft that later goes ready_for_review on the same sha must still get
  // its one run.
  let pull: Awaited<ReturnType<typeof github.getPull>>;
  try {
    pull = await github.getPull(repo, prNumber);
  } catch (err) {
    return abort(`could not read the PR: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (pull.isDraft) {
    emit("review_skipped", { repo, pr_number: prNumber, head_sha: headSha, reason: "draft" });
    if (trigger === "re-review") {
      await github
        .postStatus(repo, headSha, {
          state: "error",
          description: "Draft PR: mark it ready and re-trigger",
        })
        .catch(() => undefined);
    }
    return undefined;
  }

  const claim = await acquireRunLock({ store, github, repo, prNumber, headSha, trigger, runId });
  if (!claim.locked) {
    const latestForSha = claim.latestForSha;
    emit("review_skipped", { repo, pr_number: prNumber, head_sha: headSha, run_id: runId, reason: "locked" });
    if (trigger === "re-review") {
      // Re-read before restoring: a same-sha retry may have finished since the
      // lock read, and restoring the snapshot would overwrite its result.
      const fresh = await store.listRecords(repo, prNumber).catch(() => undefined);
      const newest = fresh?.filter((r) => r.headSha === headSha).at(-1) ?? latestForSha;
      // The lambda already flipped the check to pending for this comment;
      // put back whatever the real run concluded so it does not sit there,
      // unless a same-sha retry of that record is still in flight.
      const restore = statusOnSkip(latestForSha, newest, args.logsUrl);
      if (restore) {
        await github
          .postStatus(repo, headSha, restore)
          .catch((err: unknown) => console.error("status restore failed:", err));
      }
      await github
        .postIssueComment(repo, prNumber, alreadyReviewedReply(headSha, newest))
        .catch((err: unknown) => console.error("already-reviewed comment failed:", err));
    }
    return undefined;
  }

  lockName = claim.lockName;
  holdsLock = true;

  let bundle: Bundle;
  let prior: ReviewRecord | undefined;
  const gatingRuntime = gatingFor(repo);
  let gating: GatingResult | undefined;
  try {
    if (trigger !== "re-review") {
      await github
        .postStatus(repo, headSha, {
          state: "pending",
          description: "Review in progress",
          targetUrl: args.logsUrl,
        })
        .catch((err: unknown) => console.error("pending status failed:", err));
    }

    prior = latestCompletedRecord(await store.listRecords(repo, prNumber));
    bundle = await buildBundle({
      repo,
      prNumber,
      reviewDir,
      github,
      priorFindings: priorFindingsFrom(prior),
      resolvePlan: gatingRuntime.active,
    });
    if (gatingRuntime.active) {
      // The same ref as the plan, and only `main` grants anything. A base ref
      // that is not `main` reads nothing here: `evaluateGating` flags it and
      // there is no point spending an API call on a file that cannot help.
      const codeowners =
        bundle.baseRef === "main"
          ? (await github.getFileAtRef(repo, ".github/CODEOWNERS", bundle.baseRef))?.text
          : undefined;
      gating = evaluateGating({
        mode: gatingRuntime.mode,
        body: bundle.body,
        baseRef: bundle.baseRef,
        changedFiles: bundle.changedFiles,
        codeowners,
        plan:
          bundle.plan !== undefined
            ? { path: bundle.plan.path, blobSha: bundle.plan.blobSha }
            : undefined,
      });
    }
  } catch (err) {
    return abort(`could not build review input: ${err instanceof Error ? err.message : String(err)}`);
  }

  // The recorded form of the decision, built once the verdict is known: it has
  // to carry case 5 too, which is the model's answer and so is folded in by
  // `decide`. Absent when the gate did not run, which is how a reader tells a
  // gated record from an ungated one. `findingsRecord` is the other half, kept
  // out of `gating` on purpose: a clean PR the gate blocked and a PR with a
  // finding are different outcomes, and the record has to say which without the
  // comment being read.
  let gatingRecord: ReviewRecord["gating"];
  let findingsRecord: ReviewRecord["findingsVerdict"];
  let postmortemsRecord: ReviewRecord["postmortems"];

  const finish = (
    partial: Pick<ReviewRecord, "output" | "verdict" | "action" | "gates" | "findings"> &
      Partial<
        Pick<
          ReviewRecord,
          "reviewId" | "tipMovedTo" | "error" | "costUsd" | "model" | "droppedFindings" | "refused" | "retryable"
        >
      >,
  ): ReviewRecord => {
    const finishedAt = new Date();
    return {
      runId,
      repo,
      prNumber,
      baseSha: bundle.baseSha,
      headSha,
      trigger,
      agentVersion,
      // The orchestrator's key as the switch routed it, so a record says which
      // provider wrote the review.
      model: partial.model ?? (bedrockReviewFor(repo) ? onBedrock(prReviewer) : prReviewer).model,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      wallTimeMs: finishedAt.getTime() - startedAt.getTime(),
      costUsd: partial.costUsd ?? null,
      bundle,
      output: partial.output,
      verdict: partial.verdict,
      action: partial.action,
      gates: partial.gates,
      ...(findingsRecord !== undefined ? { findingsVerdict: findingsRecord } : {}),
      ...(gatingRecord !== undefined ? { gating: gatingRecord } : {}),
      ...(postmortemsRecord !== undefined ? { postmortems: postmortemsRecord } : {}),
      findings: partial.findings,
      droppedFindings: partial.droppedFindings ?? [],
      reviewId: partial.reviewId,
      tipMovedTo: partial.tipMovedTo,
      error: partial.error,
      ...(partial.refused ? { refused: true } : {}),
      ...(partial.retryable !== undefined ? { retryable: partial.retryable } : {}),
    };
  };

  const fail = async (
    reason: string,
    extra: { output?: ReviewOutput | null; costUsd?: number | null; refused?: boolean; retryable?: boolean },
  ) => {
    console.error(`review failed: ${reason}`);
    const report = failureReport({
      reason,
      refused: extra.refused === true,
      runId,
      headSha,
      logsUrl: args.logsUrl,
      ...(extra.retryable !== undefined ? { retryable: extra.retryable } : {}),
    });
    await github
      .postReview(repo, prNumber, {
        commitId: headSha,
        event: report.event,
        body: report.body,
        comments: [],
      })
      .catch((err: unknown) => console.error("failure comment failed:", err));
    await github
      .postStatus(repo, headSha, {
        state: "error",
        description: report.statusDescription,
        targetUrl: args.logsUrl,
      })
      .catch((err: unknown) => console.error("error status failed:", err));
    const record = finish({
      output: extra.output ?? null,
      verdict: "failed",
      action: "failed",
      gates: [],
      findings: [],
      error: reason,
      costUsd: extra.costUsd,
      ...(extra.refused === true ? { refused: true } : {}),
      ...(extra.retryable !== undefined ? { retryable: extra.retryable } : {}),
    });
    await store.putRecord(record).catch((err: unknown) => console.error("putRecord failed:", err));
    emit("review_failed", {
      repo,
      pr_number: prNumber,
      head_sha: headSha,
      run_id: runId,
      reason: report.eventReason,
      cost_usd: extra.costUsd ?? null,
    });
    return record;
  };

  const pass = await reviewPass(bundle, {
    run: runAgent,
    cwd: reviewDir,
    abortController: args.abortController,
    repair: true,
    ...(gating !== undefined ? { gating } : {}),
  });

  postmortemsRecord = pass.postmortems.map((p) => ({ file: p.file, lessons: p.lessons }));
  const costUsd = pass.costUsd;
  if (pass.status === "failed") {
    return fail(pass.reason, {
      ...(pass.refused ? { refused: true } : {}),
      ...(pass.output !== undefined ? { output: pass.output } : {}),
      ...(costUsd !== null ? { costUsd } : {}),
      // Nothing has been posted to GitHub from this run, so an internal failure
      // may be retried on the same sha. A refusal is not retried.
      retryable: pass.refused !== true,
    });
  }

  const { output, placed, decision, droppedFindingCount } = pass;
  const dropped = placed.filter((p) => "unplaceable" in p).map((p) => p.finding);
  for (const f of dropped) {
    console.warn(`finding dropped, path not in diff: ${f.path}:${f.line}`);
  }

  if (gating !== undefined && decision.gating !== undefined) {
    findingsRecord = decision.findingsVerdict?.verdict;
    gatingRecord = {
      mode: decision.gating.mode,
      binding: decision.gating.binding,
      baseRef: decision.gating.baseRef,
      ...(decision.gating.plan !== undefined ? { plan: decision.gating.plan } : {}),
      authority: gating.authority,
      flags: decision.gating.flags,
    };
  }

  // Identity is the harness's job. Reconcile each placeable finding to the
  // prior finding it continues by path, category and line; a prior is claimed
  // at most once, so a match can never thread two findings onto one comment.
  const placeable = placed.filter(
    (p): p is { finding: Finding; adjusted: boolean } => !("unplaceable" in p),
  );
  const priorMatches = matchPriorFindings(
    placeable.map((p) => p.finding),
    prior?.findings ?? [],
  );

  const carried: PostedFinding[] = [];
  const fresh: PostedFinding[] = [];
  placeable.forEach((p, i) => {
    const priorFinding = priorMatches[i];
    if (priorFinding) {
      carried.push({
        ...p.finding,
        id: priorFinding.id,
        commentId: priorFinding.commentId,
        threadId: priorFinding.threadId,
        anchorAdjusted: priorFinding.anchorAdjusted,
      });
    } else {
      fresh.push({ ...p.finding, id: randomUUID(), anchorAdjusted: p.adjusted });
    }
  });

  // A dropped finding may have been a prior finding re-emitted with one bad
  // field, so it is indistinguishable from a fixed one. When anything was
  // dropped, retain every unmatched prior on the record so the next run still
  // sees it. These are kept apart from `carried`: they were not re-emitted,
  // so their threads are left exactly as they are — a resolved thread is not
  // reopened by a lossy run.
  const { retained, all: allCarried, reconcilable } = planCarriedFindings(
    carried,
    prior?.findings ?? [],
    droppedFindingCount,
  );
  if (retained.length > 0) {
    console.warn(
      `retained ${retained.length} prior finding(s) because ${droppedFindingCount} finding(s) were dropped as unparseable`,
    );
  }

  const body = renderBody({
    decision,
    summary: output.summary,
    runId,
    headSha,
    inlineCount: fresh.length,
    droppedCount: dropped.length,
    unparseableCount: droppedFindingCount,
    carriedForward: allCarried.map((f) => ({
      id: f.id,
      path: f.path,
      line: f.line,
      url: f.commentId ? commentUrl(repo, prNumber, f.commentId) : undefined,
    })),
    humanApproval: output.humanApproval,
  });

  // A review of a sha that is no longer the tip is superseded: the author has
  // moved on, and the next `delegate review` will cover the new tip. Posting
  // it would attach findings to code nobody is looking at. Record it and stop.
  const liveBeforePost = await github.getHeadSha(repo, prNumber).catch(() => headSha);
  if (liveBeforePost !== headSha) {
    await github
      .postStatus(repo, headSha, {
        state: "success",
        description: `Superseded by ${liveBeforePost.slice(0, 7)}; review not posted`,
        targetUrl: args.logsUrl,
      })
      .catch((err: unknown) => console.error("superseded status failed:", err));
    const record = finish({
      output,
      verdict: decision.verdict,
      action: "skipped",
      gates: decision.gates,
      findings: [...fresh, ...allCarried],
      droppedFindings: dropped,
      tipMovedTo: liveBeforePost,
      costUsd,
    });
    await store.putRecord(record).catch((err: unknown) => console.error("putRecord failed:", err));
    emit("review_skipped", {
      repo,
      pr_number: prNumber,
      head_sha: headSha,
      run_id: runId,
      reason: "superseded",
      tip: liveBeforePost,
      cost_usd: costUsd ?? null,
    });
    return record;
  }

  const inline = fresh;
  let posted: Awaited<ReturnType<typeof github.postReview>>;
  try {
    posted = await github.postReview(repo, prNumber, {
      commitId: headSha,
      event: decision.action === "approve" ? "APPROVE" : "COMMENT",
      body,
      comments: inline.map((finding) => ({
        path: finding.path,
        line: finding.endLine ?? finding.line,
        side: "RIGHT",
        ...(finding.endLine && finding.endLine !== finding.line
          ? { start_line: finding.line, start_side: "RIGHT" as const }
          : {}),
        body: finding.suggestion
          ? `${finding.body}\n\n\`\`\`suggestion\n${finding.suggestion}\n\`\`\``
          : finding.body,
      })),
    });
  } catch (err) {
    return fail(
      `posting the review failed: ${err instanceof Error ? err.message : String(err)}`,
      // `postReview` creates the review before it reads the comments back, so a
      // failure here may leave a review on GitHub. Retrying could post a second,
      // contradictory verdict; the author must push a new commit instead.
      { output, costUsd, retryable: false },
    );
  }

  const unmatched = [...posted.comments];
  for (const finding of inline) {
    const idx = unmatched.findIndex(
      (c) => c.path === finding.path && c.line === (finding.endLine ?? finding.line),
    );
    if (idx !== -1) {
      finding.commentId = unmatched[idx].id;
      unmatched.splice(idx, 1);
    }
  }

  if (prior && (carried.length > 0 || prior.findings.length > 0 || inline.length > 0)) {
    const threads = await github
      .listReviewThreads(repo, prNumber)
      .catch((err: unknown) => {
        console.error("listReviewThreads failed:", err);
        return [];
      });
    const carriedIds = new Set(allCarried.map((f) => f.id));

    for (const finding of inline) {
      if (finding.commentId) {
        finding.threadId = github.findThreadIdByCommentId(threads, finding.commentId);
      }
    }

    for (const f of reconcilable) {
      if (!f.threadId) continue;
      const thread = threads.find((t) => t.id === f.threadId);
      if (thread?.isResolved) {
        await github.unresolveThread(f.threadId).catch((err: unknown) =>
          console.error("unresolveThread failed:", err),
        );
      }
      emit("disposition_updated", {
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        finding_id: f.id,
        disposition: "pending",
      });
    }

    for (const pf of dismissablePriorFindings(
      prior.findings,
      carriedIds,
      droppedFindingCount,
    )) {
      if (pf.threadId) {
        const thread = threads.find((t) => t.id === pf.threadId);
        if (thread && !thread.isResolved) {
          await github.resolveThread(pf.threadId).catch((err: unknown) =>
            console.error("resolveThread failed:", err),
          );
        }
      }
      emit("disposition_updated", {
        repo,
        pr_number: prNumber,
        head_sha: headSha,
        finding_id: pf.id,
        disposition: "addressed",
      });
    }
  } else {
    const threads =
      inline.length > 0
        ? await github.listReviewThreads(repo, prNumber).catch(() => [])
        : [];
    for (const finding of inline) {
      if (finding.commentId) {
        finding.threadId = github.findThreadIdByCommentId(threads, finding.commentId);
      }
    }
  }

  let tipMovedTo: string | undefined;
  if (decision.action === "approve") {
    const live = await github.getHeadSha(repo, prNumber).catch(() => headSha);
    if (live !== headSha) {
      tipMovedTo = live;
      await github
        .dismissReview(
          repo,
          prNumber,
          posted.reviewId,
          `Reviewed ${headSha.slice(0, 7)}; tip moved to ${live.slice(0, 7)} during review.`,
        )
        .catch((err: unknown) => console.error("dismissReview failed:", err));
    }
  }

  // The record is built before the terminal status so the status can be
  // rendered from it: `statusForRecord` already knows what a gated comment was
  // gated on and what a shadow run would have done, and the terminal status is
  // the description a reader actually sees on the check. Deriving it here
  // instead is how a gated comment with no findings used to post
  // "Commented: 0 finding(s)". A dismissed approval is the one case the helper
  // cannot derive -- the dismissal is not part of the verdict -- so it is
  // spelled out, exactly as before.
  const record = finish({
    output,
    verdict: decision.verdict,
    action: decision.action === "approve" ? "approved" : "commented",
    gates: decision.gates,
    findings: [...fresh, ...allCarried],
    droppedFindings: dropped,
    reviewId: posted.reviewId,
    tipMovedTo,
    costUsd,
  });

  await github
    .postStatus(repo, headSha, {
      ...statusForRecord(record, args.logsUrl),
      ...(tipMovedTo !== undefined
        ? { description: "Approved, then dismissed: tip moved" }
        : {}),
    })
    .catch((err: unknown) => console.error("terminal status failed:", err));

  await store.putRecord(record).catch((err: unknown) => console.error("putRecord failed:", err));

  emit("review_posted", {
    repo,
    pr_number: prNumber,
    head_sha: headSha,
    run_id: runId,
    trigger,
    verdict: decision.verdict,
    action: record.action,
    gates: decision.gates,
    findings_new: fresh.length,
    findings_carried: allCarried.length,
    findings_adjusted: fresh.filter((f) => f.anchorAdjusted).length,
    findings_dropped: dropped.length,
    tip_moved: Boolean(tipMovedTo),
    cost_usd: costUsd ?? null,
    wall_time_ms: record.wallTimeMs,
    ...(decision.gating !== undefined
      ? {
          gating_mode: decision.gating.mode,
          gating_flags: decision.gating.flags,
          gating_would_approve: decision.gating.wouldApprove,
          gating_plan: decision.gating.plan?.path ?? null,
        }
      : {}),
  });
  for (const finding of fresh) {
    emit("finding_emitted", {
      repo,
      pr_number: prNumber,
      head_sha: headSha,
      run_id: runId,
      finding_id: finding.id,
      file: finding.path,
      line: finding.line,
      category: finding.category,
      confidence: finding.confidence,
      has_suggestion: Boolean(finding.suggestion),
      anchor_adjusted: finding.anchorAdjusted,
    });
  }

  return record;
};
