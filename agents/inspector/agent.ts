import { defineAgent } from '../types'
import { databricksTools } from '../tools/databricks'
import { githubTools } from '../tools/github'
import { grafanaTools } from '../tools/grafana'
import { repoTools } from '../tools/repo'
import { describeTicket, liveDeps, ticketFrom } from './phases'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

const PROMPT = readFileSync(join(__dirname, 'prompt.md'), 'utf8')

// What the Lambda is invoked with: a ticket id. What the agent reads is the
// ticket assembled into prose, and the two shapes are deliberately different — an
// id is what a caller has, and prose is what the model needs.
export const InspectorRequest = z.object({
  ticketId: z.string(),
})

export type InspectorRequest = z.infer<typeof InspectorRequest>

export type InspectorInput = { bugDescription: string }

export default defineAgent({
  id: 'inspector',
  description:
    'Decides whether a reported bug is actually fixed for the user, from the end state rather than from the code change.',
  instructions: PROMPT,
  model: 'bedrock:anthropic.claude-opus-5-5',
  intake: InspectorRequest,
  // Intake is where a ticket becomes a prompt. It fetches the ticket and its
  // comments and flattens them, which is the one place that knows ClickUp's shape
  // — the agent reads prose and never learns where it came from.
  prepare: async (request, ctx) => {
    const ticket = await ticketFrom(liveDeps)(request.ticketId, ctx)
    return { input: { bugDescription: describeTicket(ticket) } }
  },
  input: z.object({ bugDescription: z.string() }),
  output: VerdictSchema,
  tools: (world) => ({
    ...repoTools(world),
    ...githubTools(world),
    ...databricksTools(world),
    ...grafanaTools(world),
  }),
  maxSteps: 20,
  // The verdict has to leave the process: an async invocation has no response
  // channel, so a verdict nobody acts on is a run that did nothing.
  onComplete: async (result, ctx) => {
    await liveDeps.recordVerdict(ctx.request.ticketId, result.output, {
      runId: ctx.runId,
      instant: ctx.instant,
      log: ctx.log,
    })
  },
})
