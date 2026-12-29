import { randomUUID } from 'node:crypto'
import { renderBody, renderFailureBody, renderRefusalBody } from './body'
import { decideReview } from './decide'
import { createGitHub } from './github'
import { matchPriorFindings } from './match'
import { evaluateGating, isGatedRepo, parseGatingMode } from './gating'
import type { Bundle, Finding, PostedFinding, ReviewOutput } from './schema'
import type { CompletedRun, FailedRun, RunContext } from '../types'

// The deterministic half after the loop: what delegate's `run.ts` does once the
// model has answered, minus the S3 record and the Lambda's own dispatch. It is
// what the agent's `onComplete` calls, and it is ordinary code so a case cannot
// reach it (the eval suite skips `onComplete`).
//
// What is deliberately out: the per-sha S3 lock, the review record, telemetry,
// the check status, thread resolution (unresolve/resolve) and dismissing a
// stale prior thread. Those read or write a stored prior record, which this
// agent has no store for; they belong to the dispatch that invokes it.
//
// Prior findings are still matched, from the bundle: `bundle.priorFindings` is
// the bot's own list from the previous run, and a finding the model re-emits is
// carried (listed in the body, not posted as a second inline comment). With no
// comment/thread id in the bundle, the carried finding has no link back to its
// comment, so its thread is neither resolved nor reopened.
//
// The bundle is the caller's, but `postReviewOnComplete` does not trust it on
// the live path: before posting it re-reads the PR's tip and its changed files
// from GitHub and throws on a mismatch, so a caller-supplied `changedFiles`
// list omitting a `docs/` path, or a stale `headSha`, yields no verdict rather
// than an approval the gate never saw. The model still reviewed the caller's
// `diff` and `plan` text, so the dispatcher should build the bundle from GitHub
// with `buildBundle`; the approval-time checks narrow that trust, they do not
// replace it.

export const modeFor = (env: NodeJS.ProcessEnv = process.env) =>
  parseGatingMode(env.DELEGATE_GATING_MODE)

export const gatingFor = (bundle: Bundle, env: NodeJS.ProcessEnv = process.env) => {
  const mode = modeFor(env)
  if (mode === 'off' || !isGatedRepo(bundle.repo)) return undefined
  return { mode }
}

// Everything up to the review event, computed from the answer and the bundle.
// Pure given the three arguments, which is what makes the posting testable
// without GitHub and the verdict testable without a model.
export const planCompletion = async (args: {
  output: ReviewOutput
  bundle: Bundle
  runId: string
  gatingMode?: Exclude<ReturnType<typeof parseGatingMode>, 'off'>
  codeowners?: string
  priorFindings?: PostedFinding[]
}) => {
  if (args.output.status !== 'complete') {
    return {
      failed: true as const,
      body: renderFailureBody({ runId: args.runId, headSha: args.bundle.headSha }),
    }
  }
  const gating =
    args.gatingMode !== undefined
      ? evaluateGating({
          mode: args.gatingMode,
          body: args.bundle.body,
          baseRef: args.bundle.baseRef,
          changedFiles: args.bundle.changedFiles,
          codeowners: args.codeowners,
          plan:
            args.bundle.plan !== undefined
              ? { path: args.bundle.plan.path, blobSha: args.bundle.plan.blobSha }
              : undefined,
        })
      : undefined
  const { placed, dropped, decision } = decideReview(args.output, args.bundle, gating)
  const placeable = placed.filter(
    (p): p is { finding: Finding; adjusted: boolean } => !('unplaceable' in p),
  )
  const priorMatches = matchPriorFindings(
    placeable.map((p) => p.finding),
    args.priorFindings ?? [],
  )
  const carried: PostedFinding[] = []
  const fresh: PostedFinding[] = []
  placeable.forEach((p, i) => {
    const prior = priorMatches[i]
    if (prior) {
      carried.push({
        ...p.finding,
        id: prior.id,
        commentId: prior.commentId,
        threadId: prior.threadId,
        anchorAdjusted: prior.anchorAdjusted,
      })
    } else {
      fresh.push({ ...p.finding, id: randomUUID(), anchorAdjusted: p.adjusted })
    }
  })
  const body = renderBody({
    decision,
    summary: args.output.summary,
    runId: args.runId,
    headSha: args.bundle.headSha,
    inlineCount: fresh.length,
    droppedCount: dropped.length,
    carriedForward: carried.map((f) => ({ id: f.id, path: f.path, line: f.line })),
    humanApproval: args.output.humanApproval,
  })
  return {
    failed: false as const,
    gating,
    decision,
    body,
    inline: fresh,
    carried,
    dropped,
    event: decision.action === 'approve' ? ('APPROVE' as const) : ('COMMENT' as const),
  }
}

// The live `onComplete`: post the review for the PR the request named, then the
// status on the reviewed sha. It mints its own installation token from the
// reviewer app's key in the environment, so the agent's model-facing loop never
// holds a GitHub credential.
export const postReviewOnComplete = async (
  run: CompletedRun<ReviewOutput> | FailedRun,
  ctx: RunContext<Bundle>,
  deps: { token?: () => Promise<string>; env?: NodeJS.ProcessEnv } = {},
): Promise<void> => {
  // A run that failed before it answered (prepare, a cap, a refusal, an
  // unparseable answer) never produced a ReviewOutput. Report it on the PR
  // rather than returning silently: the check would otherwise sit pending.
  if ('status' in run && run.status === 'failed') {
    const env0 = deps.env ?? process.env
    const gh = createGitHub(await (deps.token ?? (() => mintToken(env0)))())
    const bundle0 = ctx.input
    const refused = run.reason === 'error_refused'
    // The same tip check the success path makes: a failure report for a commit
    // that is no longer the PR's tip would comment and set an error status on
    // the wrong sha. A lookup that fails throws, so nothing is posted and the
    // caller records `error_on_complete` rather than writing to a PR nobody
    // checked.
    const live0 = await gh.getHeadSha(bundle0.repo, bundle0.prNumber)
    if (live0 !== bundle0.headSha) {
      return
    }
    await gh.postReview(bundle0.repo, bundle0.prNumber, {
      commitId: bundle0.headSha,
      event: 'COMMENT',
      body: refused
        ? renderRefusalBody({ runId: ctx.runId, headSha: bundle0.headSha })
        : renderFailureBody({ runId: ctx.runId, headSha: bundle0.headSha, retryable: false }),
      comments: [],
    })
    await gh.postStatus(bundle0.repo, bundle0.headSha, {
      state: 'error',
      description: refused ? 'Reviewer declined: a human must review' : 'Reviewer failed: no verdict',
    })
    return
  }
  const env = deps.env ?? process.env
  const bundle = ctx.input
  const github = createGitHub(await (deps.token ?? (() => mintToken(env)))())

  // The bundle arrives from whoever invoked the Lambda, and the gate and the
  // approval rest on it. Re-read the PR's current tip and its changed files
  // from GitHub and refuse on a mismatch: a caller that sent a `changedFiles`
  // list omitting a `docs/` or owned path, or a stale `headSha`, gets no
  // verdict rather than an approval the gate never saw.
  const current = await github.getPull(bundle.repo, bundle.prNumber)
  if (current.headSha !== bundle.headSha) {
    throw new Error(
      `the bundle is for ${bundle.headSha.slice(0, 7)} but the PR's tip is ${current.headSha.slice(0, 7)}; refusing to post a review of a commit that is not the tip`,
    )
  }
  // The changed-file list the gate reads must be GitHub's, not the caller's.
  // Compare like for like: a gated run gets `getChangedFilesNoRenames` (renames
  // split, fails closed at the 3000-cap); an ungated run's bundle carries the
  // PR files endpoint's destination-only list (`pull.changedFiles`), which is
  // what `buildBundle` sends. Comparing the two forms against each other would
  // reject every ungated PR with a rename.
  const gated = gatingFor(bundle, env) !== undefined
  const liveChangedFiles = gated
    ? await github.getChangedFilesNoRenames(bundle.repo, bundle.prNumber)
    : current.changedFiles
  const bundleSet = [...new Set(bundle.changedFiles)].sort().join('\n')
  const liveSet = [...new Set(liveChangedFiles)].sort().join('\n')
  if (bundleSet !== liveSet) {
    throw new Error(
      'the bundle\'s changed_files do not match the PR\'s changed files on GitHub; refusing to post a review the gate would have decided on an incomplete list',
    )
  }

  // The definition of the change is GitHub's, not the caller's. The gate reads
  // `baseRef` and the PR body (for the `Plan:` binding), and the verdict reads
  // the diff; a caller that sent a different body could drop a binding, and one
  // that sent a different diff could have had the model review code that is not
  // the PR's. Re-read each from GitHub and refuse on a mismatch.
  if (bundle.baseRef !== current.baseRef) {
    throw new Error(
      `the bundle's base ref ${bundle.baseRef} is not the PR's base ref ${current.baseRef}; refusing to post`,
    )
  }
  if (bundle.body.trim() !== current.body.trim()) {
    throw new Error(
      'the bundle\'s body does not match the PR\'s body on GitHub; refusing to post a review whose plan binding may not be the PR\'s',
    )
  }
  if (bundle.author !== current.author) {
    throw new Error(
      `the bundle's author ${JSON.stringify(bundle.author)} is not the PR's author ${JSON.stringify(current.author)}; refusing to post`,
    )
  }
  const mergeBase = await github.getMergeBase(bundle.repo, current.baseSha, current.headSha)
  const liveDiff = await github.getCompareDiff(bundle.repo, mergeBase, current.headSha)
  if (liveDiff !== bundle.diff) {
    throw new Error(
      'the bundle\'s diff does not match the PR\'s diff on GitHub; refusing to post a review of code the PR does not contain',
    )
  }
  if (bundle.plan !== undefined) {
    const livePlan = await github.getFileAtRef(bundle.repo, bundle.plan.path, 'main')
    if (
      livePlan === undefined ||
      livePlan.blobSha !== bundle.plan.blobSha ||
      livePlan.text !== bundle.plan.text
    ) {
      throw new Error(
        `the bundle's plan ${bundle.plan.path} does not match that file on main; refusing to post a review against a plan the PR did not bind`,
      )
    }
  }
  // Past the failed case above, `run` is a completed review.
  const completed = run as CompletedRun<ReviewOutput>
  // The bundle carries the bot's own prior findings (path, line, category,
  // body), which is enough to match a re-emitted finding to the one it
  // continues and keep it off the inline list. Identity is derived here so the
  // match has something to key on: `<path>:<line>:<category>:<headSha>` is
  // stable across a re-review of the same comment. The comment and thread ids a
  // storer would add are absent, so the body lists a carried finding but no
  // thread is resolved or reopened.
  const priorFindings: PostedFinding[] = bundle.priorFindings.map((prior) => ({
    ...prior,
    confidence: 'high',
    id: `${prior.path}:${prior.line}:${prior.category}:${prior.headSha}`,
    anchorAdjusted: false,
  }))
  const completion = await planCompletion({
    output: completed.output,
    bundle,
    runId: ctx.runId,
    gatingMode: gatingFor(bundle, env)?.mode,
    codeowners:
      bundle.baseRef === 'main'
        ? (await github.getFileAtRef(bundle.repo, '.github/CODEOWNERS', bundle.baseRef).catch(() => undefined))?.text
        : undefined,
    priorFindings,
  })
  if (completion.failed) {
    await github.postReview(bundle.repo, bundle.prNumber, {
      commitId: bundle.headSha,
      event: 'COMMENT',
      body: completion.body,
      comments: [],
    })
    await github.postStatus(bundle.repo, bundle.headSha, {
      state: 'error',
      description: 'Reviewer failed: no verdict',
    })
    return
  }
  // A review of a sha that is no longer the tip is superseded: the author has
  // moved on and the next run covers the new tip. Posting it would attach
  // findings to code nobody is looking at, so record the status and stop.
  //
  // A failed lookup is not "the tip has not moved": a 5xx, a secondary rate
  // limit or a network error would otherwise post the review (or an approval)
  // for a commit the bot did not review. Fail closed, like the gate does, and
  // leave the sha's status pending so the next run picks it up.
  let liveBeforePost: string
  try {
    liveBeforePost = await github.getHeadSha(bundle.repo, bundle.prNumber)
  } catch (error) {
    throw new Error(
      `could not read the PR's live tip before posting: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (liveBeforePost !== bundle.headSha) {
    await github.postStatus(bundle.repo, bundle.headSha, {
      state: 'success',
      description: `Superseded by ${liveBeforePost.slice(0, 7)}; review not posted`,
    })
    return
  }
  const posted = await github.postReview(bundle.repo, bundle.prNumber, {
    commitId: bundle.headSha,
    event: completion.event,
    body: completion.body,
    comments: completion.inline.map((finding) => ({
      path: finding.path,
      line: finding.endLine ?? finding.line,
      side: 'RIGHT' as const,
      ...(finding.endLine && finding.endLine !== finding.line
        ? { start_line: finding.line, start_side: 'RIGHT' as const }
        : {}),
      body: finding.suggestion
        ? `${finding.body}\n\n\`\`\`suggestion\n${finding.suggestion}\n\`\`\``
        : finding.body,
    })),
  })
  await github.postStatus(bundle.repo, bundle.headSha, {
    state: 'success',
    description: completion.decision.action === 'approve' ? 'Approved' : `Commented: ${completion.inline.length} finding(s)`,
  })
  // The tip moving while the review was in flight makes an approval stale; the
  // next review covers the new commit. A failed lookup is not "the tip has not
  // moved": on an approval, throw so the caller records the failure rather than
  // leaving an approval on a commit nobody checked.
  if (completion.decision.action === 'approve' && posted.reviewId) {
    let live: string
    try {
      live = await github.getHeadSha(bundle.repo, bundle.prNumber)
    } catch (error) {
      throw new Error(
        `approved ${bundle.headSha.slice(0, 7)} but could not read the live tip to check it did not move: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (live !== bundle.headSha) {
      await github.dismissReview(
        bundle.repo,
        bundle.prNumber,
        posted.reviewId,
        `Reviewed ${bundle.headSha.slice(0, 7)}; tip moved to ${live.slice(0, 7)} during review.`,
      )
    }
  }
}

import { reviewerToken } from './github-app'

const mintToken = (env: NodeJS.ProcessEnv): Promise<string> => {
  if (!env.REVIEWER_APP_PRIVATE_KEY) {
    throw new Error('REVIEWER_APP_PRIVATE_KEY is not set, so the review cannot be posted')
  }
  return reviewerToken(env)
}

export const onComplete = (run: CompletedRun<ReviewOutput> | FailedRun, ctx: RunContext<Bundle>) =>
  postReviewOnComplete(run, ctx)
