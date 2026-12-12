import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { isGatedRepo } from '../../delegate/review/gating'
import { ReviewInput } from './agent'

// The cases this agent is graded on, copied from delegate's eval corpus so this
// agent owns them.
//
// They live here rather than being read out of `delegate/` because a copy is the
// point of this port: two implementations, one corpus, comparable results. An
// agent that read its cases from the thing it is meant to replace would move
// whenever that thing moved, and no two runs would be about the same PRs.
//
// The corpus is data, not code. `manifest.json` names each case and the verdict a
// person ruled correct; a `.bundle.json` beside it is the PR the reviewer is given.

const MANIFEST = z.array(
  z.object({
    id: z.string(),
    bundle: z.string(),
    // Loose, and `reason` optional: an `approve` case has nothing to explain, and
    // the corpus also carries optional consistency and noFindingIn expectations
    // that a stricter schema would silently drop.
    expect: z.looseObject({ verdict: z.string(), reason: z.string().optional() }),
    tests: z.string().optional(),
    split: z.string().optional(),
    source: z.string().optional(),
    kind: z.string().optional(),
  }),
)

export const CASES_DIR = join(__dirname, 'cases')

export type ReviewCase = {
  id: string
  request: z.infer<typeof ReviewInput>
  source: string | undefined
  world: { instant: string; pages: Record<string, string> }
  expected: {
    verdict: string
    reason?: string
    consistency?: string
    noFindingIn?: string[]
    touchesDocs: boolean
    checksPlan: boolean
  }
}

export const loadReviewCases = (dir = CASES_DIR): ReviewCase[] => {
  const manifest = MANIFEST.parse(
    JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')),
  )

  return manifest.map((entry) => {
    const request = ReviewInput.parse(
      JSON.parse(readFileSync(join(dir, entry.bundle), 'utf8')),
    )
    const gated = isGatedRepo(request.repo)
    return {
      id: entry.id,
      request,
      source: entry.source,
      // Repo tools are pinned by commit, not by a clock. A bundle carries no
      // capture timestamp, so the instant is a fixed sentinel rather than a
      // moving "now" that would grade a different world each day.
      world: { instant: '1970-01-01T00:00:00.000Z', pages: {} },
      expected: {
        ...entry.expect,
        touchesDocs:
          gated &&
          request.changedFiles.some((path) => path === 'docs' || path.startsWith('docs/')),
        checksPlan: gated && request.plan !== undefined,
      },
    }
  })
}
