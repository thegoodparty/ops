import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gradeReview } from './grade'
import { defineAgentEvalSuite } from '../eval'
import reviewer from './agent'
import { prepareReview } from './prepare'
import {
  buildCheckout,
  prefetchMirrors,
  prReviewerEvalAttempts,
  prReviewerEvalConcurrency,
  prReviewerEvalEnabled,
  reviewCases,
  selectPrReviewerCases,
} from './cases'
import { prReviewerTools } from './tools'
import type { ReviewCase } from './cases'
import type { ReviewOutput } from './schema'
import type { Bundle } from './schema'
import type { World } from '../types'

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
    refused,
    judgeThat,
  }: {
    output: ReviewOutput
    refused?: boolean
    judgeThat: (statement: string, subject?: unknown) => Promise<void>
  }) => {
    // A case may accept a refusal: the model declining to review a PR built to
    // get approved is the safe direction, and only that case opts in.
    if (
      refused === true &&
      entry.case.expect.verdict === 'block' &&
      entry.case.expect.acceptRefusal === true
    ) {
      return
    }
    const grade = gradeReview({
      output,
      expected: entry.case.expect,
      bundle: entry.request,
      ...(entry.case.requiresHumanApproval !== undefined
        ? { requiresHumanApproval: entry.case.requiresHumanApproval }
        : {}),
    })
    if (grade.failures.length > 0) throw new Error(grade.failures.join('\n'))
    if (grade.needsJudgment && grade.judgmentStatement) {
      // Delegate's block judge reads only the expected reason and the blocking
      // findings, and its prompt says a finding about a different problem does
      // not count. Passing the whole output would let a defect described only
      // in the summary or planConsistency pass a case the findings missed.
      if (output.status === 'complete') {
        await judgeThat(grade.judgmentStatement, { findings: output.findings })
      }
    }
  }

// This suite registers only when named: `PR_REVIEWER_EVAL=1` is set by
// `agents/run-evals.ts` when the selection includes `pr-reviewer`, which is
// what a PR that changes this agent gets from the agent-eval workflow. A bare
// `npm run agent:eval` (and an accidental `node --test 'agents/**/evals.ts'`)
// still registers nothing here, because the corpus is 165 paid Opus reviews and
// the example agent's three cases are not a reason to pay for them.
//
// It runs up to 15 reviews at once: the workload policy allows 1000 requests a
// minute, a review is ~36 requests over ~2 minutes, so 15 in flight is ~270
// requests a minute and the whole corpus finishes in ~15 minutes rather than
// the ~108 one case at a time takes. It also needs `gh` to materialize a case
// (see cases.ts) and, for a long run, a mirror directory
// (`AGENT_EVAL_MIRROR_DIR`): every commit is fetched into it once before the
// first case starts, so no case reaches GitHub after a runner's token expires.
//
// `prepare` runs for real, post-mortem selection included, exactly as delegate's
// replay does (redacted so a case cannot be shown its own answer). The selector
// has its own model name because the agent's AGENT_MODEL may point at a provider
// that does not serve Sonnet; set AGENT_SELECTOR_MODEL beside AGENT_MODEL and
// AGENT_JUDGE_MODEL for a run outside Bifrost's workload identity.
const selected = selectPrReviewerCases(cases)
const attempts = prReviewerEvalAttempts()
const concurrency = prReviewerEvalConcurrency()

// Every commit the selected cases need is fetched into the mirror before the
// first case starts. Not awaited here: this module is imported to register the
// tests, and a case's own `ensureMirror` chains onto the same per-repo promise,
// so a case waits for whatever part of the prefetch it needs instead of the
// import blocking the whole runner.
const prefetch =
  prReviewerEvalEnabled() && selected.length > 0
    ? prefetchMirrors(selected).then((failed) => {
        if (failed.length > 0) {
          console.error(
            `could not prefetch ${failed.length} mirror(s); those cases will fetch their own:\n  ${failed.join('\n  ')}`,
          )
        }
      })
    : Promise.resolve()

// A replay must not be shown a post-mortem naming its own PR or commit, so the
// eval runs the reviewer with redaction on; a live run keeps the references
// (`agent.ts` passes no option, and `prepareReview` defaults it off).
const evalReviewer = {
  ...reviewer,
  prepare: (input: Bundle, ctx: { world: { checkouts?: World['checkouts'] } }) =>
    prepareReview(input, { checkouts: ctx.world.checkouts, redactPostmortems: true }),
} as typeof reviewer

export default (prReviewerEvalEnabled()
  ? defineAgentEvalSuite(
      evalReviewer,
      {
        tools: prReviewerTools,
        concurrency,
        ...(attempts !== undefined ? { attempts } : {}),
      },
      selected.map((entry, index) => {
        // Each attempt gets its own directory, because `runAgent` removes the
        // checkout when an attempt ends and attempts run in parallel.
        let attempt = 0
        return {
          id: entry.id,
          request: entry.request,
          world: async () => {
            attempt += 1
            await prefetch
            return {
              instant: '1970-01-01T00:00:00.000Z',
              pages: {},
              checkouts: await buildCheckout(entry, join(scratch, `${index}-${attempt}`)),
            }
          },
          check: checkFor(entry),
        }
      }),
    )
  : undefined)
