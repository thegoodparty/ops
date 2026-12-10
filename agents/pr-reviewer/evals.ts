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
type Expected = (typeof cases)[number]['expect']

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'still', 'and',
  'or', 'of', 'to', 'in', 'on', 'for', 'with', 'that', 'this', 'it', 'its',
  'page', 'shows', 'show', 'list', 'lists', 'display', 'displays', 'reads',
])

const stem = (word: string): string => {
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1)
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3)
  if (word.length > 5 && word.endsWith('ed')) return word.slice(0, -2)
  return word
}

const words = (text: string): Set<string> => new Set(
  text.toLowerCase().replace(/['\u2019]s\b/g, '').replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/).filter((word) => word.length > 0 && !STOPWORDS.has(word)).map(stem),
)

const covers = (actual: string, expected: string): boolean => {
  const got = words(actual)
  return [...words(expected)].every((word) => got.has(word))
}

const matches = (answer: ReviewOutput, expected: Expected): boolean => {
  if (answer.status !== 'complete') return false
  const consistency = answer.planConsistency?.verdict
  if (expected.consistency !== undefined && expected.consistency !== consistency) return false
  if (expected.verdict === 'consistency') return true

  // The suite derives the flags covered by these fixtures without the production posting or CODEOWNERS gate.
  const flags = [expected.touchesDocs ? 'touches_docs' : undefined, expected.checksPlan ? consistencyFlag(consistency) : undefined]
    .filter((flag) => flag !== undefined)
  const verdict = flags.length > 0 ? 'flag' : answer.findings.length > 0 ? 'block' : 'approve'
  if (verdict !== expected.verdict) return false
  // A flag case's reason names the flag itself, so there is no prose to compare.
  if (expected.verdict === 'flag') return expected.reason !== undefined && flags.includes(expected.reason)
  if (expected.verdict === 'approve') return true
  if (answer.findings.some((finding) => expected.noFindingIn?.includes(finding.path))) return false
  if (expected.reason === undefined) return false
  return answer.findings.some((finding) => covers(
    [finding.path, finding.body, finding.suggestion].filter(Boolean).join(' '),
    expected.reason as string,
  ))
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
  matches,
}, cases)
