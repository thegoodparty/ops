import assert from 'node:assert/strict'
import { consistencyFlag } from '../../delegate/review/gating'
import { promptDiff } from '../../delegate/review/prompt-diff'
import type { ReviewOutput } from '../../delegate/review/schema'
import { defineAgentEvalSuite } from '../eval'
import reviewer from './agent'
import {
  readFileTool,
  grepTool,
  globTool,
  logTool,
  showTool,
  diffTool,
  blameTool,
} from '../tools/repo'
import { loadReviewCases } from './cases'

const cases = loadReviewCases()
const byHead = new Map(cases.map((entry) => [entry.request.repo + '@' + entry.request.headSha, entry]))
type Expected = (typeof cases)[number]["expected"]

// The verdict a case expects is derived, not asserted: the flags a fixture covers
// and whether the review found anything are deterministic, so they are equality
// checks. Only the reason is prose, and only it goes to the judge.
const check = async ({
  output,
  expected,
  judgeThat,
}: {
  output: ReviewOutput
  expected: Expected
  judgeThat: (statement: string) => Promise<void>
}) => {
  assert.equal(output.status, 'complete', 'the review finished')

  const consistency = output.planConsistency?.verdict
  if (expected.consistency !== undefined) {
    assert.equal(consistency, expected.consistency, 'plan consistency')
  }
  if (expected.verdict === 'consistency') return

  // These fixtures are graded without the production posting or the CODEOWNERS
  // gate, so the flags are computed from what the case says it covers.
  const flags = [
    expected.touchesDocs ? 'touches_docs' : undefined,
    expected.checksPlan ? consistencyFlag(consistency) : undefined,
  ].filter((flag) => flag !== undefined)
  const verdict = flags.length > 0 ? 'flag' : output.findings.length > 0 ? 'block' : 'approve'
  assert.equal(verdict, expected.verdict, 'verdict')

  // A flag case's reason names the flag, so there is no prose.
  if (expected.verdict === 'flag') {
    assert.ok(expected.reason !== undefined && flags.includes(expected.reason), `flag ${expected.reason}`)
    return
  }
  if (expected.verdict === 'approve') return

  assert.ok(
    !output.findings.some((finding) => expected.noFindingIn?.includes(finding.path)),
    'no finding on a path the case rules out',
  )
  if (expected.reason !== undefined) {
    await judgeThat(`a finding explains that ${expected.reason}`)
  }
}

export default defineAgentEvalSuite(reviewer, {
  // Same repo tools the live agent gets. A case that needs a tree the fixture
  // describes and the commit does not has to build it, which is what `prepare`
  // does for a real review: the tools never invent content.
  tools: (world) => {
    const checkouts = world.checkouts ?? {}
    return {
      readFile: readFileTool(checkouts),
      grep: grepTool(checkouts),
      glob: globTool(checkouts),
      log: logTool(checkouts),
      show: showTool(checkouts),
      diff: diffTool(checkouts),
      blame: blameTool(checkouts),
    }
  },
  check,
}, cases)
