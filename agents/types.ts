import type { ToolSet } from 'ai'
import type { z } from 'zod'

// One agent is one value. Everything the framework does for an agent — the CLI,
// the Lambda handler, the eval runner, the trace name — is derived from this
// value, so a new agent is a new file in `agents/` and nothing else.
//
// What an agent reads is not part of its definition: it names the tools it
// wants, and the caller supplies them bound to a world. That is what lets an
// eval hand the same agent a fixed instant without the agent knowing.

export type AgentDefinition<Input, Output> = {
  // Stable identity: the registry key, the Lambda name, the S3 prefix for its
  // runs, and `agent_name` on every trace it emits.
  id: string
  // One line saying what the agent decides, for the CLI and the Grafana agent
  // catalogue.
  description: string
  // The system prompt, verbatim. Agents keep theirs in a `.md` beside
  // themselves and import it, so the prompt is reviewable as prose.
  instructions: string
  // Provider/model id as the AI SDK expects it, e.g. `anthropic/claude-opus-5-5`.
  model: string
  // What the agent decides. A run whose last step does not return this shape
  // has failed; it does not return a partial answer.
  output: z.ZodType<Output>
  // What the caller must supply, validated before the model is called so a bad
  // invocation fails without spending tokens.
  input: z.ZodType<Input>
  // Calls the agent may take. A run that hits it fails rather than truncates.
  maxSteps?: number
}

export type Agent<Input, Output> = AgentDefinition<Input, Output> & {
  readonly isAgent: true
  // Keeps a registry value's types from widening to `AgentDefinition<unknown,
  // unknown>`; never read at runtime.
  readonly __types?: { input: Input; output: Output }
}

// Defining an agent neither registers nor runs it. It is a plain value, so a
// test can build one inline and an eval can hold a case's world beside it.
export const defineAgent = <Input, Output>(
  definition: AgentDefinition<Input, Output>,
): Agent<Input, Output> => ({ ...definition, isAgent: true })

// The world a tool answers from. Every tool takes one, and a tool that ignores
// `instant` is a bug no eval can catch — which is why it is a required field
// rather than an optional override.
export type ToolContext = {
  // The moment this call must answer *as of*. A live run passes "now"; an eval
  // passes the case's instant, and the world behind the tools decides whether
  // that means time travel, a ref lookup, or a saved file.
  instant: Date
  // The run's own id, so a tool that writes can attribute what it wrote.
  runId: string
}

// A world builds the tools an agent may call, for one instant. Production
// builds a live world; an eval builds one from a case. Same interface, so the
// agent cannot tell them apart.
export type World = {
  tools: (ctx: ToolContext) => ToolSet
}

// One run's outcome. Failures carry a closed reason because callers branch on
// it — a shadow run that could not decide is not the same as one that decided
// "not resolved".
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
        | 'error_max_steps'
        | 'error_invalid_output'
        | 'error_invalid_input'
        | 'error'
      message: string
      usage: RunUsage
      steps: number
    }

export type RunUsage = {
  inputTokens: number
  outputTokens: number
}
