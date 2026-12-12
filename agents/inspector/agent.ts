import { defineAgent } from '../types'
import { sqlTool } from '../tools/databricks'
import {
  commitsBetween,
  pullRequest,
  releasedBy,
  shipped,
} from '../tools/github'
import { logsTool } from '../tools/grafana'
import {
  blameTool,
  checkoutAt,
  diffTool,
  globTool,
  grepTool,
  logTool,
  readFileTool,
  refAt,
  showTool,
} from '../tools/repo'
import type { Checkouts } from '../tools/repo'
import type { Prepared } from '../types'
import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { z } from 'zod'

// Three states, not a boolean pair. "resolved" means provably fixed, "unresolved"
// means provably not, and "inconclusive" means the end state could not be reached
// — a deploy still in flight, a page that will not load, a report that does not
// name the thing it is about. Collapsing the third into "not resolved" would make
// the agent claim a fault it has not seen.
export const VerdictSchema = z.object({
  verdict: z.enum(['resolved', 'unresolved', 'inconclusive']),
  // Why, in the terms a person acts on: what a user would still see, or what
  // could not be checked and why.
  reasoning: z.string(),
  // What was actually looked at, so a reader can tell "checked and fine" from
  // "never checked".
  evidence: z.array(z.string()),
})

export type Verdict = z.infer<typeof VerdictSchema>

const PROMPT = loadPrompt('inspector', __dirname)

// The bug as prose, whatever condensed it. A caller that has a ClickUp ticket
// flattens it before invoking; this agent never learns which system the text came
// from, which is what keeps it runnable from a ticket, a Slack message or a test
// with no second shape of input.
export const InspectorInput = z.object({
  bugDescription: z.string(),
})

export type InspectorInput = z.infer<typeof InspectorInput>

// The repos a bug can live in, all three checked out for every run.
//
// `omni` renders the value, `gp-data-platform` produces what it renders, and `ops`
// is the automation around both — an agent judging whether a fix stuck has to read
// the thing that shipped it, not just the code it changed. Three shallow checkouts
// is a few seconds; guessing wrong is a verdict built on not having looked.
export const REPOS = [
  'thegoodparty/omni',
  'thegoodparty/gp-data-platform',
  'thegoodparty/ops',
] as const

export default defineAgent({
  id: 'inspector',
  description:
    'Decides whether a reported bug is actually fixed for the user, from the end state rather than from the code change.',
  instructions: PROMPT,
  model: modelFor('inspector', 'bedrock:anthropic.claude-opus-5-5'),
  input: InspectorInput,
  // Nothing to assemble: the bug arrives as prose. `prepare` earns its place when
  // an agent has a phase of its own to run first — delegate choosing which
  // post-mortems the reviewer reads — and inspector has none.
  // The repos are checked out here, deterministically, at the commit that was the
  // default branch's tip when the bug was reported. The tools then navigate what is
  // on disk, so a run's cost does not depend on how many times the model looks.
  prepare: async (input, ctx): Promise<Prepared<InspectorInput>> => {
    const checkouts: Checkouts = {}
    for (const repo of REPOS) {
      checkouts[repo] = await checkoutAt(repo, await refAt(repo, ctx.instant))
    }
    return { input, world: { checkouts } }
  },
  output: VerdictSchema,
  tools: (world) => {
    const checkouts = world.checkouts ?? {}
    return {
    sql: sqlTool(world),
    pullRequest: pullRequest(world),
    shipped: shipped(world),
    releasedBy: releasedBy(world),
    commitsBetween: commitsBetween(world),
    logs: logsTool(world),
    // The code, as of the instant. `prepare` checked it out, so a read is a read.
    readFile: readFileTool(checkouts),
    grep: grepTool(checkouts),
    glob: globTool(checkouts),
    log: logTool(checkouts),
    show: showTool(checkouts),
    diff: diffTool(checkouts),
    blame: blameTool(checkouts),
    }
  },
  maxSteps: 20,
})
