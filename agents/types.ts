import type { ToolSet } from 'ai'
import type { z } from 'zod'

// One agent is one value. Everything the framework does for an agent — the
// CLI, the Lambda handler, the eval runner, the trace name — is derived from
// this value, so a new agent is a new file in `agents/` and nothing else.
//
// The world an agent reads is not part of its definition: an agent names the
// tools it wants, and the *caller* supplies them. That is what lets an eval
// bind the same agent to a fixed instant without the agent knowing an eval is
// running.

export type AgentDefinition<Input, Output> = {
  // Stable identity. It is the agent's registry key, the Lambda's name, the
  // S3 prefix for its runs, and `agent_name` on every trace it emits.
  id: string
  // One line describing what the agent decides, for a person reading the CLI
  // or the Grafana agent catalogue.
  description: string
  // The system prompt, verbatim. Agents keep theirs in a `.md` file beside
  // themselves and import it, so the prompt is reviewable as prose.
  instructions: string
  // Provider/model id as the AI SDK expects it, e.g. `anthropic/claude-opus-5-5`.
  model: string
  // What the agent decides, as a schema. The run only succeeds if the model
  // returns this shape.
  output: z.ZodType<Output>
  // What the caller must give the agent, as a schema. Validated before the
  // model is called, so a bad invocation fails without spending tokens.
  input: z.ZodType<Input>
  // Bounds. A run that hits either is a failed run, not a truncated one.
  maxSteps?: number
  maxBudgetUsd?: number
}

export type Agent<Input, Output> = AgentDefinition<Input, Output> & {
  readonly isAgent: true
  // Present so TypeScript keeps the input/output types on a registry value
  // rather than widening it to `AgentDefinition<unknown, unknown>`.
  readonly __types?: { input: Input; output: Output }
}

// Defining an agent does not register it or run it. It is a plain value, so a
// test can build one inline and an eval can hold a case's world next to it.
export const defineAgent = <Input, Output>(
  definition: AgentDefinition<Input, Output>,
): Agent<Input, Output> => ({
  ...definition,
  isAgent: true,
})

export type ToolContext = {
  // The instant this call must answer as of. Live runs pass "now", evals pass
  // the case's instant, and every tool implementation branches on it. A tool
  // that ignores it is a bug the eval cannot catch.
  instant: Date
  // The run's own id, so a tool that writes can attribute what it wrote.
  runId: string
}

export type ToolFactory<T = ToolSet> = (ctx: ToolContext) => T

// What a run produced, whether it succeeded.
export type RunResult<Output> =
  | {
      status: 'complete'
      output: Output
      // Cost and usage are the framework's, not the caller's, so a shadow run
      // and an eval both report the same numbers.
      usage: RunUsage
      steps: number
    }
  | {
      status: 'failed'
      // A closed vocabulary, not a message: callers branch on this.
      reason: 'error_max_steps' | 'error_max_budget' | 'error_invalid_output' | 'error_tool' | 'error'
      message: string
      usage: RunUsage
      steps: number
    }

export type RunUsage = {
  inputTokens: number
  outputTokens: number
  costUsd: number
}
