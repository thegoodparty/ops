import type { ToolSet } from 'ai'
import type { z } from 'zod'
import type { Logger } from './log'

// One agent is one value. Everything the framework does for an agent — the CLI,
// the Lambda handler, the eval runner — is derived from it, so a new agent is a
// new directory and no other change.
//
// A run has three phases, and only the middle one is open-ended:
//
//   prepare  →  the agentic loop  →  onComplete
//
// `prepare` is ordinary code that assembles what the agent should see, and
// `onComplete` is ordinary code that acts on what it decided. Both are part of
// the agent because both are the agent's business, and both are testable, which
// a model is not. Delegate already has this shape — an LLM chooses postmortems,
// a deterministic half posts the review — and this makes it the framework's
// rather than that agent's private arrangement.

export type World = {
  // The moment every tool must answer as of. A live run passes the wall clock;
  // a case passes its own instant, frozen when the case was written.
  instant: string
  // HTML captures, keyed by page slug. Empty live; populated by a case.
  pages: Record<string, string>
  // Repositories checked out at a commit, keyed by `<owner>/<name>`. A tool reads
  // what is on disk, so this is set by the agent's `prepare`, once, rather than
  // resolved per read.
  checkouts?: Record<string, { repo: string; dir: string; sha: string }>
}

// `Prompt`, not `Input`: a tool reads what the model reads. A checkout is bound to
// a commit that `prepare` resolved, so tools need the prepared value rather than
// the raw request.
//
// Async because this is where an agent fetches whatever credential its tools
// alone need, and the framework specifies nothing about how: no secret loader, no
// env convention. The one credential the framework owns is the model key, which
// it reads before any agent code runs.
// `reportUsage` lets a tool that calls a model of its own (the PR reviewer's
// subagent tool runs a whole nested conversation) add what it spent to the
// run's totals. Optional: a tool that calls no model never touches it.
export type ToolFactory<Prompt> = (
  world: World,
  prompt: Prompt,
  options?: { reportUsage?: (usage: RunUsage) => void },
) => ToolSet | Promise<ToolSet>

// What `prepare` and `onComplete` are given besides their own arguments.
//
// `input` is on the context because `onComplete` acts on what the run was asked
// about, not on the answer: posting a verdict means knowing which ticket it is
// for, and that is the input, not the output.
export type RunContext<Input = unknown> = {
  runId: string
  // The instant this run answers as of, the same one the tools see.
  instant: string
  input: Input
  // The world this run answers in. A case's is frozen; a live run's is empty.
  world: World
  log: Logger
}

// What `prepare` hands the model. `input` is required — a run whose prepare
// produced nothing has nothing to ask about — and `world` is for whatever prepare
// read that the tools should also see.
export type Prepared<Prompt> = {
  input: Prompt
  // A caller's world wins over this, because an eval pins an instant its tools
  // must answer as of and prepare must not be able to unpin it.
  world?: Partial<World>
}

export type AgentDefinition<Input, Prompt, Output> = {
  // Stable identity: the registry key, the Lambda name, and the S3 prefix for
  // its runs.
  id: string
  // One line saying what the agent decides, for the CLI and for a person
  // reading the registry.
  description: string
  // The system prompt, verbatim.
  instructions: string
  // Provider/model id, `<provider>:<model>`, e.g. `bifrost:bedrock/global.anthropic.claude-opus-5-6` (the proxy forwards the part after the colon to Bifrost). The separator is the provider registry default, so a slash before the provider name resolves nothing.
  model: string
  // What a run is asked about, and what the Lambda accepts. One schema, validated
  // before `prepare` runs, so a malformed invocation costs nothing.
  input: z.ZodType<Input>
  // Turns the input into the prompt the model reads. Ordinary code: it fetches, it
  // collapses, it formats. A failure here fails the run — a partial context
  // produces a confident wrong answer, which is worse than no answer.
  //
  // Whatever it returns is what the loop is given. An agent with no phase of its
  // own returns its input unchanged.
  prepare: (
    input: Input,
    ctx: RunContext<Input>,
  ) => Promise<Prepared<Prompt>> | Prepared<Prompt>
  // What the agent answers. A run whose last step does not return this shape has
  // failed; it never returns a partial answer.
  output: z.ZodType<Output>
  // The tools the agent may call, live.
  tools: ToolFactory<Prompt>
  // Calls the agent may take. A run that hits it fails rather than truncates.
  maxSteps?: number
  // Acts on the answer. Ordinary code: it posts, it writes, it moves a ticket.
  //
  // Optional, because not every agent acts on its own answer — a shadow run
  // reports to a human, and a caller polling a run route reads the result. An
  // agent invoked asynchronously with no reporter has to set one, and that is a
  // decision its own file should show.
  onComplete?: (
    result: CompletedRun<Output> | FailedRun,
    ctx: RunContext<Input>,
  ) => Promise<void> | void
}

export type CompletedRun<Output> = {
  output: Output
  usage: RunUsage
  steps: number
}

// A run that failed before the model answered, handed to `onComplete` so the
// agent can report it. Without this a run that died in prepare, hit its step
// cap, refused, or produced an unparseable answer posts nothing: the loop
// returns a failure and `onComplete` never ran, so a check set to pending stays
// pending and no human is told. The reason is the closed set from RunResult.
export type FailedRun = {
  status: 'failed'
  reason: Exclude<RunResult<unknown> extends infer R ? (R extends { reason: infer X } ? X : never) : never, 'error_on_complete'>
  message: string
  usage: RunUsage
  steps: number
}

export type Agent<Input = unknown, Prompt = unknown, Output = unknown> = AgentDefinition<
  Input,
  Prompt,
  Output
> & {
  readonly isAgent: true
  // Keeps a registry value's types from widening; never read at runtime.
  readonly __types?: { input: Input; prompt: Prompt; output: Output }
}

export const defineAgent = <Input, Prompt, Output>(
  definition: AgentDefinition<Input, Prompt, Output>,
): Agent<Input, Prompt, Output> => ({ ...definition, isAgent: true })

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
        | 'error_prepare'
        | 'error_max_steps'
        | 'error_invalid_output'
        | 'error_invalid_input'
        | 'error_refused'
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
