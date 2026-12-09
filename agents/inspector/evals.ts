import { defineAgentEvalSuite } from '../eval'
import inspector, { type Verdict } from './agent'
import { databricksTools } from '../tools/databricks'
import { githubTools } from '../tools/github'
import { grafanaTools } from '../tools/grafana'
import { browserTools } from '../tools/browser'
import { repoTools } from '../tools/repo'

const matches = (answer: Verdict, expected: Verdict): boolean =>
  answer.resolved === expected.resolved &&
  answer.needsHuman === expected.needsHuman &&
  findingsCover(answer.findings, expected.findings)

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

const findingsCover = (actual: string[], expected: string[]): boolean => {
  if (expected.length === 0) return actual.length === 0
  const actualWords = actual.map(words)
  return expected.every((want) => {
    const wanted = [...words(want)]
    if (wanted.length === 0) return false
    return actualWords.some((got) => wanted.every((word) => got.has(word)))
  })
}

export default defineAgentEvalSuite(
  inspector,
  {
    tools: (world) => ({
      ...repoTools(world),
      ...githubTools(world),
      ...databricksTools(world),
      ...grafanaTools(world),
      ...browserTools(world),
    }),
    matches,
  },
  [
    {
      id: '11738-fix-deployed-but-page-still-wrong',
      input: {
        bugDescription:
          'The elected official page lists the wrong end date. It shows the office ending in 2027, but the term ended in 2026. A fix merged in #2747 and deployed on 2026-11-14. Customer success checked after the deploy and the page still shows 2027.',
      },
      world: {
        instant: '2026-11-14T18:00:00Z',
        pages: {
          'elected-official':
            '<html><body><main><h1>Jane Okafor</h1><p>City Council, Ward 1</p><dl><dt>Term</dt><dd>January 2022 – December 2027</dd></dl></main></body></html>',
        },
      },
      expect: {
        resolved: false,
        findings: [
          "the elected official's page still lists a term ending in 2027",
        ],
        evidence: [],
        needsHuman: false,
      },
    },
  ],
)
