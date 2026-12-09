import type { ToolSet } from 'ai'
import type { z } from 'zod'

// One agent is one value. Everything the framework does for an agent — the CLI,
// the Lambda handler, the eval runner — is derived from it, so a new agent is a
// new directory and no other change.
//
// An agent declares the tools it may call, and a *world* supplies them. Live,
// the world talks to real systems; under an eval, a suite supplies a mock set.
// The agent cannot tell the difference, which is what makes a case hermetic
// without pinning the path the agent took.

export type World = {
  // The moment every tool must answer as of. A live run passes the wall clock;
  // a case passes its own instant, frozen when the case was written.
  instant: string
  // HTML captures, keyed by page slug. Empty live; populated by a case.
  pages: Record<string, string>
}

export type ToolFactory = (world: World) => ToolSet

export type AgentDefinition<Input, Output> = {
  // Stable identity: the registry key, the Lambda name, and the S3 prefix for
  // its runs.
  id: string
  // One line saying what the agent decides, for the CLI and for a person
  // reading the registry.
  description: string
  // The system prompt, verbatim.
  instructions: string
  // Provider/model id. `<provider>/<model>`, e.g. `bedrock/anthropic.claude-opus-5-5`
  // or `fireworks/accounts/fireworks/models/kimi-k3`.
  model: string
  // What the caller must supply. An object, always: one shape means a prompt can
  // rely on its fields existing, and an eval case cannot accidentally test a
  // string where production sends an object.
  input: z.ZodType<Input & Record<string, unknown>>
  // What the agent answers. A run whose last step does not return this shape has
  // failed; it never returns a partial answer.
  output: z.ZodType<Output>
  // The tools the agent may call, live.
  tools: ToolFactory
  // Calls the agent may take. A run that hits it fails rather than truncates.
  maxSteps?: number
}

export type Agent<Input, Output> = AgentDefinition<Input, Output> & {
  readonly isAgent: true
  // Keeps a registry value's types from widening to `AgentDefinition<unknown,
  // unknown>`; never read at runtime.
  readonly __types?: { input: Input; output: Output }
}

export const defineAgent = <Input, Output>(
  definition: AgentDefinition<Input, Output>,
): Agent<Input, Output> => ({ ...definition, isAgent: true })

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
