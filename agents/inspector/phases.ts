import type { Logger } from '../log'
import type { Verdict } from './agent'

// `inspector`'s two ordinary phases: turning a ticket into prose, and acting on
// the verdict.
//
// Both live beside the agent because both are the agent's business, and both are
// plain code a test can call. What they talk to is injected, so a test does not
// need ClickUp and an eval does not post to a real ticket.

export type Ticket = {
  id: string
  title: string
  description: string
  comments: string[]
  status?: string
}

// Where a ticket comes from, and where a verdict goes. Injected so the agent file
// states its dependencies and a test supplies its own.
export type InspectorDeps = {
  getTicket: (ticketId: string, instant: string) => Promise<Ticket>
  recordVerdict: (ticketId: string, verdict: Verdict, ctx: VerdictContext) => Promise<void>
}

// Live dependencies. Both are unfilled until someone wires them: ClickUp's token
// lives in the agents' secret, and posting a verdict is the step that ships in
// shadow first. An unlifted dependency fails loudly rather than silently doing
// nothing, which is the failure mode that leaves tickets open forever.
export const liveDeps: InspectorDeps = {
  getTicket: async (ticketId, instant) => {
    void instant
    throw new Error(
      `no ClickUp client is wired, so ticket ${ticketId} could not be read. Set CLICKUP_API_TOKEN and wire getTicket in agents/inspector/phases.ts.`,
    )
  },
  recordVerdict: async () => {
    throw new Error(
      'no verdict reporter is wired. Wiring it is step 5, after the suite passes three times running.',
    )
  },
}

export type VerdictContext = {
  runId: string
  instant: string
  log: Logger
}

// Intake, with the frozen-first rule: a case's document wins, and the live client
// is only asked when the world has nothing. That is what makes a case grade the
// same prose tomorrow without a second code path for evals.
export const ticketFrom =
  (deps: InspectorDeps) =>
  async (ticketId: string, ctx: { instant: string; world: { documents: Record<string, unknown> } }) => {
    const frozen = ctx.world.documents[ticketId]
    if (frozen !== undefined) return frozen as Ticket
    return deps.getTicket(ticketId, ctx.instant)
  }

// A ticket flattened into what the model reads. The comment thread is included
// because a report's useful detail is usually in the replies, and the agent is not
// given a tool to fetch them: everything a ticket can say reaches it here or not
// at all.
export const describeTicket = (ticket: Ticket): string =>
  [
    `# ${ticket.title}`,
    ...(ticket.status ? [`Status: ${ticket.status}`] : []),
    '',
    ticket.description,
    ...(ticket.comments.length > 0
      ? ['', '## Comments', ...ticket.comments.map((comment) => `- ${comment}`)]
      : []),
  ]
    .join('\n')
    .trim()
