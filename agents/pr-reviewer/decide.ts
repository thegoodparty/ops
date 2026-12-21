import { parseDiffAnchors, placeFindings } from './anchors'
import { decide } from './gates'
import { evaluateGating } from './gating'
import { isGatedRepo } from './gating'
import type { Decision } from './gates'
import type { GatingResult } from './gating'
import type { Bundle, ReviewOutput } from './schema'
import type { Placement } from './anchors'

// The deterministic half of a review, shared by `onComplete` and the eval suite
// so a case is graded by the same gate the review is posted under. A replay
// treats a bundle's changed paths as de-owned, because a bundle carries no
// CODEOWNERS and a case is about the model's answer, not about this repo's
// ownership rules; the ownership assertions live in delegate/review/gating.test.ts.
export const replayGating = (bundle: Bundle): GatingResult | undefined => {
  if (!isGatedRepo(bundle.repo)) return undefined
  const codeowners = ['* @thegoodparty/gp-contrib', ...bundle.changedFiles].join('\n')
  return evaluateGating({
    mode: 'enforce',
    body: bundle.body,
    baseRef: bundle.baseRef,
    changedFiles: bundle.changedFiles,
    codeowners,
    plan:
      bundle.plan !== undefined
        ? { path: bundle.plan.path, blobSha: bundle.plan.blobSha }
        : undefined,
  })
}

export type DecidedReview = {
  placed: Placement[]
  dropped: Extract<Placement, { unplaceable: true }>['finding'][]
  decision: Decision
}

export const decideReview = (
  output: ReviewOutput,
  bundle: Bundle,
  gating: GatingResult | undefined,
  extra: { unparseableCount?: number } = {},
): DecidedReview => {
  if (output.status !== 'complete') {
    throw new Error(`cannot decide a run whose review failed: ${output.reason}`)
  }
  const placed = placeFindings(output.findings, parseDiffAnchors(bundle.diff))
  const dropped = placed.filter((p) => 'unplaceable' in p).map((p) => p.finding)
  const decision = decide(output, {
    unparseableCount: extra.unparseableCount ?? 0,
    unplaceableCount: dropped.length,
    ...(gating !== undefined ? { gating } : {}),
  })
  return { placed, dropped, decision }
}
