import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'

// A case is a frozen world plus the answer a person already ruled correct.
//
// Its whole job is the `instant`: every live tool answers as of that moment,
// so a case built on 2026-11-14 still grades the same way next year. Only two
// things have to be captured by hand — the ticket and the rendered pages —
// because everything else can be asked for as of a past time.

export const CaseSchema = z.object({
  // Stable, human-readable, and the S3 prefix. It should say what went wrong:
  // `11738-missing-incumbent`, not `case-4`.
  id: z.string().min(1),
  // The world this case is graded against. ISO 8601 with a time zone.
  instant: z.string().datetime({ offset: true }),
  // The ticket as the engineer first saw it, frozen. Not fetched: a ticket
  // edited after the fact must not change a case that already passes.
  ticket: z.object({
    id: z.string(),
    title: z.string(),
    description: z.string().optional(),
    comments: z.array(z.string()).default([]),
  }),
  // Page slugs whose captured HTML sits beside this file, under `pages/`.
  pages: z.array(z.string()).default([]),
  // What a person decided is right. A case with no expectation is a draft and
  // the runner refuses it, rather than grading against nothing.
  expected: z.unknown().optional(),
})

export type AgentCase = z.infer<typeof CaseSchema>

export type LoadedCase = {
  dir: string
  case: AgentCase
  // The captured HTML for one slug, or undefined when this case does not carry
  // it. Returning undefined rather than throwing is deliberate: the page tool
  // reports "not captured by this case" to the agent, which is a fact about the
  // world rather than a crash.
  page: (slug: string) => Promise<string | undefined>
}

export const loadCase = async (dir: string): Promise<LoadedCase> => {
  const raw = await readFile(join(dir, 'case.json'), 'utf8')
  const parsed = CaseSchema.safeParse(JSON.parse(raw))
  if (!parsed.success) {
    throw new Error(
      `case.json in ${dir} is not a case: ${parsed.error.message}`,
    )
  }
  return {
    dir,
    case: parsed.data,
    page: async (slug) => {
      try {
        return await readFile(join(dir, 'pages', `${slug}.html`), 'utf8')
      } catch {
        return undefined
      }
    },
  }
}

// The instant as a Date. Separate from the loader so a caller reports a bad
// instant as a case problem rather than a crash inside a tool.
export const instantOf = (agentCase: AgentCase): Date =>
  new Date(agentCase.instant)
