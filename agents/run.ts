import { generateText, Output, stepCountIs } from 'ai'
import type { ResolveModel } from './providers'
import type { Agent, RunResult, RunUsage, World } from './types'

// The one place an agent is run. The CLI, the eval runner and the Lambda handler
// are all wrappers over this call, so there is one code path whether the agent
// runs on a laptop, in Lambda, or against a case's frozen world.

export type RunOptions = {
  // The world the tools read. Live, it holds the wall clock and no captures; a
  // case supplies its own instant and its captured pages.
  world: World
  resolveModel: ResolveModel
  // Replaces the agent's live tool set. Only an eval passes this: the suite's
  // mocked tools are substituted here rather than by rebuilding a variant of the
  // agent, so what runs is the agent itself.
  tools?: Agent<unknown, unknown>['tools']
  signal?: AbortSignal
  // Watches the run as it happens. The recorder subscribes here rather than
  // wrapping the SDK.
  onStep?: (step: RunStep) => void
}

export type RunStep = {
  stepNumber: number
  text: string
  toolCalls: { toolName: string; input: unknown }[]
  usage: RunUsage
}

const DEFAULT_MAX_STEPS = 20

const emptyUsage = (): RunUsage => ({ inputTokens: 0, outputTokens: 0 })

const addUsage = (a: RunUsage, b: RunUsage): RunUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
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

  const maxSteps = agent.maxSteps ?? DEFAULT_MAX_STEPS
  let usage = emptyUsage()
  let steps = 0
  let hitStepCap = false

  try {
    const result = await generateText({
      model: options.resolveModel(agent.model),
      system: agent.instructions,
      // Every input is an object, so it always reaches the model the same way.
      // One shape means a prompt can rely on its fields existing, and an eval case
      // cannot accidentally test a string where production sends an object.
      prompt: JSON.stringify(parsedInput.data, null, 2),
      tools: (options.tools ?? agent.tools)(options.world),
      stopWhen: stepCountIs(maxSteps + 1),
      // A run both calls tools and ends in an object, and `generateText` resolves
      // `output` only when the last step finishes on `stop` rather than on a tool
      // call. So the final step gets no tools, which leaves the schema the only
      // thing the model can return.
      // The step cap counts model calls, and the answering call is one of them.
      // `stepCountIs` stops after the last investigating step, which leaves no
      // call to answer in — so the solver gets its own step beyond the budget.
      // Without this a run that uses every step it is allowed fails with "No
      // object generated" having done all the work.
      prepareStep: ({ stepNumber }) =>
        stepNumber >= maxSteps
          ? { activeTools: [], toolChoice: 'none' as const }
          : {},
      // The agent's own schema decides the answer's shape, and the SDK validates
      // against it, so a wrong-shaped answer is a failed run rather than a cast.
      output: Output.object({ schema: agent.output }),
      ...(options.signal ? { abortSignal: options.signal } : {}),
      onStepFinish: (step) => {
        const stepUsage: RunUsage = {
          inputTokens: step.usage.inputTokens ?? 0,
          outputTokens: step.usage.outputTokens ?? 0,
        }
        usage = addUsage(usage, stepUsage)
        steps += 1
        hitStepCap = steps >= maxSteps
        options.onStep?.({
          stepNumber: steps,
          text: step.text,
          toolCalls: step.toolCalls.map((call) => ({
            toolName: call.toolName,
            input: call.input,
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
    // A cap hit gets its own reason: a caller deciding whether to raise the cap
    // needs to tell it apart from a genuine failure.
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
