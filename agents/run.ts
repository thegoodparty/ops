import { generateText, Output, stepCountIs } from 'ai'
import type { ToolSet } from 'ai'
import { DIRECT_TOOL_CALL, experimental_codeModeTool as codeModeTool } from '@ai-sdk/code-mode'
import type { ResolveModel } from './providers'
import type { Agent, RunContext, RunResult, RunUsage, World } from './types'

// A run has three phases, and only the middle one is open-ended:
//
//   intake  →  the agent  →  onComplete
//
// Intake and onComplete are ordinary code the agent owns. Keeping them here
// rather than in a caller means one code path for the CLI, the Lambda and an
// eval: an eval exercises the intake that assembles a prompt and the handler
// that acts on the answer, not only the loop between them.

export type RunOptions = {
  // Overrides on the world a live run builds. An eval passes the case's instant
  // so every tool answers as of it.
  world?: Partial<World>
  resolveModel: ResolveModel
  signal?: AbortSignal
  onStep?: (step: RunStep) => void
  // The run's identity, when the caller already has one — a Lambda invocation
  // passes its own so a log line and an S3 record join.
  runId?: string
  // Skips the onComplete phase. Only an eval sets this, because a case grades the
  // answer and must not post it to a real ticket.
  skipOnComplete?: boolean
  // Replaces the agent's live tools. Only an eval sets this: a case supplies the
  // same shape bound to a fixed world, which is what makes it hermetic without
  // pinning the path the agent took.
  tools?: (world: World) => ToolSet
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

const contextFor = <Request>(
  runId: string,
  request: Request,
  world: World,
  log: RunContext['log'],
): RunContext<Request> => ({ runId, instant: world.instant, request, world, log })

export const runAgent = async <Intake, Input, Output>(
  agent: Agent<Intake, Input, Output>,
  request: Intake,
  log: RunContext['log'],
  options: RunOptions,
): Promise<RunResult<Output>> => {
  const runId = options.runId ?? crypto.randomUUID()
  const requestedWorld: World = {
    instant: options.world?.instant ?? new Date().toISOString(),
    pages: options.world?.pages ?? {},
    documents: options.world?.documents ?? {},
  }
  const ctx = contextFor(runId, request, requestedWorld, log)

  const parsedRequest = agent.intake.safeParse(request)
  if (!parsedRequest.success) {
    return {
      status: 'failed',
      reason: 'error_invalid_input',
      message: `the request does not match the agent's intake schema: ${parsedRequest.error.message}`,
      usage: emptyUsage(),
      steps: 0,
    }
  }

  // Intake is where a partial context would become a confident wrong answer, so
  // a throw here fails the run rather than degrading to whatever came back.
  let prepared: Awaited<ReturnType<typeof agent.prepare>>
  try {
    prepared = await agent.prepare(parsedRequest.data, ctx)
  } catch (error) {
    return {
      status: 'failed',
      reason: 'error_intake',
      message: `intake failed: ${error instanceof Error ? error.message : String(error)}`,
      usage: emptyUsage(),
      steps: 0,
    }
  }

  const parsedInput = agent.input.safeParse(prepared.input)
  if (!parsedInput.success) {
    return {
      status: 'failed',
      reason: 'error_intake',
      message: `intake produced something the agent's input schema rejects: ${parsedInput.error.message}`,
      usage: emptyUsage(),
      steps: 0,
    }
  }

  const world: World = {
    instant: prepared.world?.instant ?? requestedWorld.instant,
    pages: prepared.world?.pages ?? requestedWorld.pages,
    documents: prepared.world?.documents ?? requestedWorld.documents,
  }

  const answer = await runLoop(agent as Agent<unknown, Input, Output>, parsedInput.data, world, options)
  if (answer.status === 'failed') return answer

  if (!options.skipOnComplete) {
    // The answer is already earned, so a handler that throws does not make the
    // verdict wrong. It does make the run failed, because nothing was reported.
    try {
      await agent.onComplete(
        { output: answer.output, usage: answer.usage, steps: answer.steps },
        contextFor(runId, parsedRequest.data, world, log),
      )
    } catch (error) {
      return {
        ...answer,
        status: 'failed',
        reason: 'error_on_complete',
        message: `onComplete failed: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  return answer
}

const runLoop = async <Input, Output>(
  agent: Agent<unknown, Input, Output>,
  input: Input,
  world: World,
  options: RunOptions,
): Promise<RunResult<Output>> => {
  const maxSteps = agent.maxSteps ?? DEFAULT_MAX_STEPS
  let usage = emptyUsage()
  let steps = 0
  let hitStepCap = false

  try {
    // Every agent gets code mode, without asking for it. It is a tool the model
    // may choose over calling tools one at a time, which matters when a run needs
    // several independent reads: the agent can call them together and hand back
    // only what it kept, instead of paying a round trip per source.
    //
    // The direct callers stay available. A single grep is cheaper as a plain tool
    // call than as a program, and forcing code mode on every step would trade one
    // cost for another.
    const tools = (options.tools ?? agent.tools)(world)
    const withCodeMode = {
      ...tools,
      code_mode: codeModeTool({ executionPolicy: { timeoutMs: 30_000 } }),
    }
    const toolCallers = Object.fromEntries(
      Object.keys(tools).map((name) => [name, ['code_mode', DIRECT_TOOL_CALL]]),
    )

    const result = await generateText({
      model: options.resolveModel(agent.model),
      system: agent.instructions,
      // Every input is an object, so it always reaches the model the same way.
      // One shape means a prompt can rely on its fields existing, and a case
      // cannot accidentally test a string where production sends an object.
      prompt: JSON.stringify(input, null, 2),
      tools: withCodeMode,
      experimental_toolCallers: toolCallers,
      stopWhen: stepCountIs(maxSteps + 1),
      prepareStep: ({ stepNumber }) =>
        stepNumber >= maxSteps
          ? { activeTools: [], toolChoice: 'none' as const }
          : {},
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
        message: `the answer does not match the output schema: ${parsed.error.message}`,
        usage,
        steps,
      }
    }
    return { status: 'complete', output: parsed.data, usage, steps }
  } catch (error) {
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
