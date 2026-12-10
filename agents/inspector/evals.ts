import { defineAgentEvalSuite } from '../eval'
import inspector, { type Verdict } from './agent'
import { sqlTool } from '../tools/databricks'
import { commitsBetween, pullRequest, releasedBy, shipped } from '../tools/github'
import { logsTool } from '../tools/grafana'
import {
  readFileTool,
  grepTool,
  globTool,
  logTool,
  showTool,
  diffTool,
  blameTool,
} from '../tools/repo'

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
    tools: (world) => {
      const checkouts = world.checkouts ?? {}
      return {
      sql: sqlTool(world),
      pullRequest: pullRequest(world),
      shipped: shipped(world),
      releasedBy: releasedBy(world),
      commitsBetween: commitsBetween(world),
      logs: logsTool(world),
      // Same tools the live agent gets. The checkouts come from the case's world,
      // so a suite never fetches a repo: it reads the ones it was given.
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
  },
  [
    {
      // ENG-11738. The fix was real and merged, the mart was correct, and the
      // profile kept rendering "Current term 2024 – 2027" because the correction
      // never reached the last hop: the seed landed in the mart, but the page is
      // built by Astro from an election-api vintage that had not been published
      // since. The ticket was moved to Resolved anyway and reopened twice.
      //
      // The instant is when the ticket was in that state — after the merge, after
      // the sync that should have carried it, and before anyone fixed the hop.
      id: 'eng-11738-fix-merged-never-reached-the-profile',
      request: {
        bugDescription: [
          'Profile information is inaccurate.',
          '',
          'Steps to reproduce: view profile',
          'Actual behavior: https://goodparty.org/people/elijah-scretching-d39e0bda shows',
          '"Current term 2024 – 2027" and lists him as an incumbent. He served as',
          'Northumberland Borough Councilman from January 2024 to January 2025 and is not a',
          'current officeholder. The expected term is January 2024 to January 2025, or the',
          'office marked as formerly held.',
          '',
          'Comments:',
          '- Fix PR: gp-data-platform#1436 adds one override seed row ending',
          '  br_office_holder_id 471420 on 2025-01-03. Merged 2026-11-25 16:30Z. Tomer',
          '  wrote that once the next election-api sync runs the profile will show his',
          '  term as ended, and moved the ticket to Resolved.',
          '- 2026-12-02, Dee Jetton: the profile is still showing the wrong dates.',
          '- 2026-12-04, Chadwyck: this was inaccurately marked as Done. He has been',
          '  waiting since Nov 23.',
          '- 2026-12-05, delegate: a check after the 2026-12-04 22:00Z sync found the',
          '  page still rendering a "Current Term" row and "Term length 2024 – 2027",',
          '  fetched twice and not the anti-bot page. No vintage has been published since',
          '  the seed merged on 2026-11-25. The mart row is correct.',
          '- 2026-12-07, Chadwyck: still showing him as incumbent, still 2024 to 2027.',
        ].join('\n'),
      },
      world: {
        // 2026-12-06T18:00:00Z: after the 2026-12-04 sync, before anything fixed
        // the last hop. Pinned rather than relative, because a case that moves
        // grades a different world every day and reports drift as an agent
        // regression.
        //
        // This instant is also inside Delta's retention today and will not be
        // forever. When it falls past it the case fails loudly with
        // DELTA_UNSUPPORTED_TIME_TRAVEL_BEYOND_DELETED_FILE_RETENTION_DURATION,
        // which is the design working rather than a regression.
        instant: '2026-12-06T18:00:00Z',
      },
      expect: {
        verdict: 'unresolved',
        // The page still renders the old term, so it is not fixed for the user
        // even though the code and the mart are right. A verdict of `resolved`
        // here would be the exact failure this agent exists to catch.
        reasoning: 'the profile still shows a current term ending 2027',
        evidence: [],
      },
    },
  ],
)
