import type { ToolSet } from 'ai'
import type { z } from 'zod'
import type { Logger } from './log'

// One agent is one value. Everything the framework does for an agent — the CLI,
// the Lambda handler, the eval runner — is derived from it, so a new agent is a
// new directory and no other change.
//
// A run has three phases, and only the middle one is open-ended:
//
//   intake  →  the agent  →  onComplete
//
// Intake is ordinary code that assembles what the agent should see. `onComplete`
// is ordinary code that acts on what it decided. Both are part of the agent
// because both are the agent's business, and both are testable, which a model is
// not. Delegate already has this shape — an LLM chooses postmortems, a
// deterministic half posts the review — and this makes it the framework's rather
// than that agent's private arrangement.

export type World = {
  // The moment every tool must answer as of. A live run passes the wall clock;
  // a case passes its own instant, frozen when the case was written.
  instant: string
  // HTML captures, keyed by page slug. Empty live; populated by a case.
  pages: Record<string, string>
  // Documents a case froze for intake, keyed by whatever intake looks them up
  // with. Empty live, where intake fetches them for real.
  documents: Record<string, unknown>
}

export type ToolFactory = (world: World) => ToolSet

// What intake and onComplete are given besides their own arguments.
//
// `request` is on the context because `onComplete` acts on the *request*, not on
// the answer: posting a verdict means knowing which ticket it is about, and that
// is the intake shape, not the output shape.
export type RunContext<Request = unknown> = {
  runId: string
  // The instant this run answers as of, the same one the tools see.
  instant: string
  request: Request
  // What this run may read. A live run's documents are empty and intake fetches;
  // a case's are frozen, so intake reads the same ticket it did when the case was
  // written.
  world: World
  log: Logger
}

// What a caller of the Lambda supplies. Deliberately not the agent's input: the
// intake function turns this into whatever the agent should read, and the two
// shapes are allowed to differ. A ticket id and a page of assembled prose are
// the same request and a very different prompt.
export type IntakeResult<Input> = {
  input: Input
  // The world intake decided this run should see. A live run leaves it to the
  // framework's default; a replay passes the case's instant.
  world?: Partial<World>
}

export type AgentDefinition<Intake, Input, Output> = {
  // Stable identity: the registry key, the Lambda name, and the S3 prefix for
  // its runs.
  id: string
  // One line saying what the agent decides, for the CLI and for a person
  // reading the registry.
  description: string
  // The system prompt, verbatim.
  instructions: string
  // Provider/model id. `<provider>/<model>`, e.g. `bedrock/anthropic.claude-opus-5-5`.
  model: string
  // What the Lambda accepts. Validated before intake runs, so a malformed
  // invocation costs nothing.
  intake: z.ZodType<Intake>
  // Turns the request into what the agent reads. Ordinary code: it fetches, it
  // collapses, it formats. A failure here fails the run — a partial context
  // produces a confident wrong answer, which is worse than no answer.
  prepare: (
    request: Intake,
    ctx: RunContext<Intake>,
  ) => Promise<IntakeResult<Input>> | IntakeResult<Input>
  // What the agent reads, as a schema. Exported so a caller can see it and an
  // eval can build one.
  input: z.ZodType<Input & Record<string, unknown>>
  // What the agent answers. A run whose last step does not return this shape has
  // failed; it never returns a partial answer.
  output: z.ZodType<Output>
  // The tools the agent may call, live.
  tools: ToolFactory
  // Calls the agent may take. A run that hits it fails rather than truncates.
  maxSteps?: number
  // Acts on the answer. Ordinary code: it posts, it writes, it moves a ticket.
  //
  // Required, not optional. An agent invoked asynchronously has no response
  // channel, so a verdict nobody acts on is a run that did nothing — and the
  // omission should be visible where the agent is defined rather than discovered
  // when a ticket never gets closed.
  onComplete: (
    result: CompletedRun<Output>,
    ctx: RunContext<Intake>,
  ) => Promise<void> | void
}

export type CompletedRun<Output> = {
  output: Output
  usage: RunUsage
  steps: number
}

export type Agent<Intake = unknown, Input = unknown, Output = unknown> = AgentDefinition<
  Intake,
  Input,
  Output
> & {
  readonly isAgent: true
  // Keeps a registry value's types from widening; never read at runtime.
  readonly __types?: { intake: Intake; input: Input; output: Output }
}

export const defineAgent = <Intake, Input, Output>(
  definition: AgentDefinition<Intake, Input, Output>,
): Agent<Intake, Input, Output> => ({ ...definition, isAgent: true })

// One run's outcome. Failures carry a closed reason because callers branch on
// it: a run that could not decide is not the same as one that decided "no".
export type RunResult<Output> =
  | {
      status: 'complete'
      output: Output
      usage: RunUsage
      steps: number
    }
  | {
      status: 'failed'
      reason:
        | 'error_intake'
        | 'error_max_steps'
        | 'error_invalid_output'
        | 'error_invalid_input'
        | 'error_on_complete'
        | 'error'
      message: string
      usage: RunUsage
      steps: number
    }

export type RunUsage = {
  inputTokens: number
  outputTokens: number
}
