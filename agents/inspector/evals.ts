import { defineAgentEvalSuite } from '../eval'
import inspector, { type Verdict } from './agent'
import { databricksTools } from '../tools/databricks'
import { githubTools } from '../tools/github'
import { grafanaTools } from '../tools/grafana'
import { repoTools } from '../tools/repo'

// The verdict is exact. The prose is compared by coverage of the meaningful
// words, because two correct inspectors say the same thing in different words and
// a suite that fails on wording trains people to ignore it.
const matches = (answer: Verdict, expected: Verdict): boolean =>
  answer.verdict === expected.verdict &&
  covers(answer.reasoning, expected.reasoning ? [expected.reasoning] : [])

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

const words = (text: string): Set<string> =>
  new Set(
    text
      .toLowerCase()
      .replace(/['\u2019]s\b/g, '')
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 0 && !STOPWORDS.has(word))
      .map(stem),
  )

const covers = (actual: string, expected: string[]): boolean => {
  if (expected.length === 0) return true
  const got = words(actual)
  return expected.every((want) => [...words(want)].every((word) => got.has(word)))
}

export default defineAgentEvalSuite(
  inspector,
  {
    tools: (world) => ({
      ...repoTools(world),
      ...githubTools(world),
      ...databricksTools(world),
      ...grafanaTools(world),
    }),
    matches,
  },
  [
    {
      id: '11738-fix-deployed-but-page-still-wrong',
      // The request as a caller would send it. Intake runs for real, so the case
      // carries the ticket it should assemble — not the prose, which is intake's
      // output and would hide a broken intake behind a passing case.
      request: { ticketId: '86a7x3k2p' },
      world: {
        // The ticket as it was when the case was written. Intake reads this
        // rather than ClickUp, so the case grades the same prose tomorrow.
        documents: {
          '86a7x3k2p': {
            id: '86a7x3k2p',
            title: 'Elected official page lists the wrong end date',
            description:
              'The elected official page shows the office ending in 2027, but the term ended in 2026. A fix merged in #2747 and deployed on 2026-11-14. Customer success checked after the deploy and the page still shows 2027.',
            comments: [
              'Chadwyck: still showing 2027 on the public profile after the deploy.',
            ],
          },
        },
        // Two days ago: inside every source's retention, so the case grades the
        // same tomorrow. A case older than Delta's 7-day window fails loudly with
        // DELTA_UNSUPPORTED_TIME_TRAVEL_BEYOND_DELETED_FILE_RETENTION_DURATION,
        // which is the retention constraint this design was built around.
        instant: new Date(Date.now() - 2 * 86_400_000).toISOString(),

      },
      expect: {
        verdict: 'unresolved',
        reasoning: 'still lists a term ending in 2027',
        evidence: [],
      },
    },
  ],
)
