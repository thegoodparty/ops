import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gradeReview } from './grade'
import { defineAgentEvalSuite } from '../eval'
import reviewer from './agent'
import { buildCheckout, reviewCases } from './cases'
import { prReviewerTools } from './tools'
import type { ReviewCase } from './cases'
import type { ReviewOutput } from './schema'

// The 55 delegate expected-result cases, graded by delegate's own rules
// (`delegate/review/eval/expect.ts`): approve, block and flag are outcomes the
// deterministic gate and the findings decide, `requiresHumanApproval` is an
// equality check, and only a block's reason is prose enough to need a judge.

const cases = reviewCases()
const scratch = mkdtempSync(join(tmpdir(), 'pr-reviewer-evals-'))
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }))

const checkFor =
  (entry: ReviewCase) =>
  async ({
    output,
    judgeThat,
  }: {
    output: ReviewOutput
    judgeThat: (statement: string) => Promise<void>
  }) => {
    const grade = gradeReview({
      output,
      expected: entry.case.expect,
      bundle: entry.request,
      ...(entry.case.requiresHumanApproval !== undefined
        ? { requiresHumanApproval: entry.case.requiresHumanApproval }
        : {}),
    })
    if (grade.failures.length > 0) throw new Error(grade.failures.join('\n'))
    if (grade.needsJudgment && grade.judgmentStatement) await judgeThat(grade.judgmentStatement)
  }

// `prepare` runs for real, post-mortem selection included, exactly as delegate's
// replay does (redacted so a case cannot be shown its own answer). The selector
// has its own model name because the agent's AGENT_MODEL may point at a provider
// that does not serve Sonnet; set AGENT_SELECTOR_MODEL beside AGENT_MODEL and
// AGENT_JUDGE_MODEL for a run outside Bedrock.
export default defineAgentEvalSuite(
  reviewer,
  {
    tools: prReviewerTools,
  },
  cases.map((entry, index) => {
    // Each attempt gets its own directory, because `runAgent` removes the
    // checkout when an attempt ends and attempts run in parallel.
    let attempt = 0
    return {
      id: entry.id,
      request: entry.request,
      world: () => {
        attempt += 1
        return {
          instant: '1970-01-01T00:00:00.000Z',
          pages: {},
          checkouts: buildCheckout(entry, join(scratch, `${index}-${attempt}`)),
        }
      },
      check: checkFor(entry),
    }
  }),
)
