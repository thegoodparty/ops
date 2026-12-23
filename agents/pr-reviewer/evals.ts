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

// Running this suite is opt-in: `PR_REVIEWER_EVAL=1`. `npm run agent:eval` runs
// every `agents/**/evals.ts`, and the agent-eval workflow's 15-minute job and the
// workload-default token rate limit (200k tokens / 5m) both assume the example
// agent's three tiny cases, not 55 PR reviews at roughly 700k billed tokens and
// two minutes each. The suite is opt-in rather than removed, so a run that has
// the time (a local machine, or a dedicated workflow with its own budget) runs
// the whole corpus. It also needs the checkout mirrors and `gh` to materialize a
// case (see cases.ts), which the hosted runner does have once checked out with a
// token.
//
// `prepare` runs for real, post-mortem selection included, exactly as delegate's
// replay does (redacted so a case cannot be shown its own answer). The selector
// has its own model name because the agent's AGENT_MODEL may point at a provider
// that does not serve Sonnet; set AGENT_SELECTOR_MODEL beside AGENT_MODEL and
// AGENT_JUDGE_MODEL for a run outside Bifrost's workload identity.
export const PR_REVIEWER_EVAL_OPT_IN = 'PR_REVIEWER_EVAL=1'
export const prReviewerEvalEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.PR_REVIEWER_EVAL === '1'

// A subset is runnable so a short CI job or a local session does not have to pay
// for all 165 runs: `PR_REVIEWER_EVAL_CASES=a,b` narrows the ids,
// `PR_REVIEWER_EVAL_ATTEMPTS` overrides the three attempts per case (a case that
// runs once still fails on a wrong answer, it just cannot see a flake).
export const selectPrReviewerCases = (
  all: typeof cases,
  env: NodeJS.ProcessEnv = process.env,
): typeof cases => {
  const ids = (env.PR_REVIEWER_EVAL_CASES ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  return ids.length === 0 ? all : all.filter((entry) => ids.includes(entry.id))
}

export const prReviewerEvalAttempts = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const raw = env.PR_REVIEWER_EVAL_ATTEMPTS
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`PR_REVIEWER_EVAL_ATTEMPTS must be a positive integer, got "${raw}"`)
  }
  return n
}

const selected = selectPrReviewerCases(cases)
const attempts = prReviewerEvalAttempts()

export default (prReviewerEvalEnabled()
  ? defineAgentEvalSuite(
      reviewer,
      {
        tools: prReviewerTools,
        ...(attempts !== undefined ? { attempts } : {}),
      },
      selected.map((entry, index) => {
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
  : undefined)
