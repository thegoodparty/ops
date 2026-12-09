import { generateText, Output, stepCountIs } from 'ai'
import type { z } from 'zod'
import type { Agent, RunResult, RunUsage, World } from './types'

// The one place an agent is run. A CLI, a Lambda handler and an eval runner are
// all wrappers over this call, so there is one code path whether the agent runs
// on a laptop, in Lambda, or against a case's frozen world.
//
// The model is resolved by the caller: `resolveModel` takes the agent's model
// string and returns something the AI SDK will call. That keeps provider
// wiring — and its credentials — outside the framework, which is what lets an
// eval run offline with a local model if it ever needs to.

export type ResolveModel = (modelId: string) => Parameters<typeof generateText>[0]['model']

export type RunOptions = {
  world: World
  resolveModel: ResolveModel
  // Defaults to the wall clock. An eval passes the case's instant, and every
  // tool below sees it.
  instant?: Date
  runId?: string
  signal?: AbortSignal
  // Watches the run as it happens. The recorder and the eval reporter both
  // subscribe here rather than wrapping the SDK.
  onStep?: (step: RunStep) => void
}

export type RunStep = {
  stepNumber: number
  text: string
  toolCalls: { toolName: string; input: unknown }[]
  toolResults: { toolName: string; output: unknown }[]
  usage: RunUsage
}

const DEFAULT_MAX_STEPS = 24

const sum = (a: RunUsage, b: RunUsage): RunUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
})

const emptyUsage = (): RunUsage => ({ inputTokens: 0, outputTokens: 0 })

const usageOf = (usage: {
  inputTokens?: number
  outputTokens?: number
}): RunUsage => ({
  inputTokens: usage.inputTokens ?? 0,
  outputTokens: usage.outputTokens ?? 0,
})

export const runAgent = async <Input, Output>(
  agent: Agent<Input, Output>,
  input: Input,
  options: RunOptions,
): Promise<RunResult<Output>> => {
  const parsedInput = agent.input.safeParse(input)
  if (!parsedInput.success) {
    return {
      status: 'failed',
      reason: 'error_invalid_input',
      message: `input does not match the agent's schema: ${parsedInput.error.message}`,
      usage: emptyUsage(),
      steps: 0,
    }
  }

  const runId = options.runId ?? crypto.randomUUID()
  const ctx = { instant: options.instant ?? new Date(), runId }
  const maxSteps = agent.maxSteps ?? DEFAULT_MAX_STEPS

  let usage = emptyUsage()
  let steps = 0
  let hitStepCap = false

  try {
    const result = await generateText({
      model: options.resolveModel(agent.model),
      system: agent.instructions,
      prompt: renderInput(parsedInput.data),
      tools: options.world.tools(ctx),
      stopWhen: stepCountIs(maxSteps),
      // A run both calls tools and ends in an object, and `generateText`
      // resolves `output` only when the last step finishes on `stop` rather
      // than on a tool call. So the final step gets no tools, which leaves the
      // object the only thing the model can return.
      prepareStep: ({ stepNumber }) =>
        stepNumber >= maxSteps - 1
          ? { activeTools: [], toolChoice: 'none' as const }
          : {},
      output: Output.object({ schema: agent.output as z.ZodType<Output> }),
      ...(options.signal ? { abortSignal: options.signal } : {}),
      onStepFinish: (step) => {
        const stepUsage = usageOf(step.usage)
        usage = sum(usage, stepUsage)
        steps += 1
        hitStepCap = steps >= maxSteps
        options.onStep?.({
          stepNumber: steps,
          text: step.text,
          toolCalls: step.toolCalls.map((call) => ({
            toolName: call.toolName,
            input: call.input,
          })),
          toolResults: step.toolResults.map((toolResult) => ({
            toolName: toolResult.toolName,
            output: toolResult.output,
          })),
          usage: stepUsage,
        })
      },
    })

    const parsed = agent.output.safeParse(result.output)
    if (!parsed.success) {
      return {
        status: 'failed',
        reason: 'error_invalid_output',
        message: `the agent's answer does not match its output schema: ${parsed.error.message}`,
        usage,
        steps,
      }
    }

    return { status: 'complete', output: parsed.data, usage, steps }
  } catch (error) {
    // A cap hit is `error_max_steps` rather than a generic failure, because a
    // caller deciding whether to raise the cap needs to tell them apart.
    if (hitStepCap) {
      return {
        status: 'failed',
        reason: 'error_max_steps',
        message: `the run reached its ${maxSteps}-step cap without an answer`,
        usage,
        steps,
      }
    }
    return {
      status: 'failed',
      reason: 'error',
      message: error instanceof Error ? error.message : String(error),
      usage,
      steps,
    }
  }
}

// The input reaches the model as JSON rather than prose: an agent's input schema
// is the contract, and every field in it is one the agent may rely on.
const renderInput = (input: unknown): string => JSON.stringify(input, null, 2)
