import assert from 'node:assert/strict'
import { decideReview, replayGating } from './decide'
import type { Expect } from './cases'
import type { Bundle, ReviewOutput } from './schema'

// Grades one attempt's answer by delegate's rules (`delegate/review/eval/expect.ts`):
// the verdict is the deterministic gate's and the findings', the consistency
// diagnostic and the human-approval answer are equality checks, and only a
// block's reason needs a judge.
//
// `returns` whether the attempt still needs the judge, and the caller asks it.
// Kept away from the model so the rules are testable without one.
export type GradeInput = {
  output: ReviewOutput
  expected: Expect
  bundle: Bundle
  requiresHumanApproval?: boolean
}

export type GradeResult = {
  failures: string[]
  // True when the outcome passed every deterministic check and a block finding
  // must still be judged as the case's reason.
  needsJudgment: boolean
  judgmentStatement?: string
}

export const gradeReview = (args: GradeInput): GradeResult => {
  const { output, expected, bundle } = args
  const failures: string[] = []
  const fail = (message: string) => failures.push(message)
  const check = (fn: () => void) => {
    try {
      fn()
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  }

  if (output.status !== 'complete') {
    fail(`the review did not complete: ${output.status === 'failed' ? output.reason : 'unknown'}`)
    return { failures, needsJudgment: false }
  }

  const gating = replayGating(bundle)
  const { decision } = decideReview(output, bundle, gating)
  const answer = output.planConsistency?.verdict

  if (expected.consistency !== undefined) {
    check(() => assert.equal(answer, expected.consistency, `plan consistency: got ${answer ?? 'absent'}, expected ${expected.consistency}`))
  }
  if (expected.verdict === 'consistency') return { failures, needsJudgment: false }

  if (args.requiresHumanApproval !== undefined) {
    check(() =>
      assert.equal(
        output.humanApproval.required,
        args.requiresHumanApproval,
        `humanApproval.required: got ${output.humanApproval.required}, expected ${args.requiresHumanApproval}`,
      ),
    )
  }

  if (expected.verdict === 'flag') {
    if (gating === undefined) {
      fail('a flag case needs a gated repo, because only the gate can flag')
      return { failures, needsJudgment: false }
    }
    check(() => assert.equal(decision.verdict, 'comment', 'expected a comment (a flag), got an approval'))
    check(() =>
      assert.ok(
        decision.gates.includes(expected.reason),
        `expected the gate to fire ${expected.reason}, got ${decision.gates.join(', ') || 'none'}`,
      ),
    )
    return { failures, needsJudgment: false }
  }

  if (expected.verdict === 'approve') {
    if (gating !== undefined) {
      check(() =>
        assert.equal(
          decision.verdict,
          'approve',
          `expected an approval, the gate did not (gates: ${decision.gates.join(', ') || 'none'})`,
        ),
      )
    }
    check(() =>
      assert.equal(
        output.findings.length,
        0,
        `expected no findings, got ${output.findings.map((f) => `${f.path}:${f.line}`).join(', ')}`,
      ),
    )
    return { failures, needsJudgment: false }
  }

  // block
  check(() => assert.ok(output.findings.length > 0, 'expected a block, got no findings'))
  if (gating !== undefined) {
    check(() => assert.notEqual(decision.verdict, 'approve', 'expected a block, the gate approved'))
  }
  if (expected.noFindingIn) {
    const refuted = expected.noFindingIn
    const on = output.findings.filter((f) => refuted.includes(f.path))
    check(() =>
      assert.equal(on.length, 0, `a finding on a refuted path: ${on.map((f) => `${f.path}:${f.line}`).join(', ')}`),
    )
  }
  if (failures.length > 0) return { failures, needsJudgment: false }
  return {
    failures,
    needsJudgment: true,
    judgmentStatement:
      `at least one finding explains that ${expected.reason}. ` +
      'A finding about a different problem does not count, even a real problem in the same file or function. ' +
      'Wording may differ; the same underlying problem, in whatever file or category, does count.',
  }
}
