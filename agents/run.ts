import { generateText, NoObjectGeneratedError, NoOutputGeneratedError, Output, stepCountIs } from 'ai'
import type { ToolSet } from 'ai'
import type { ResolveModel } from './providers'
import { isBedrockModel, maxOutputTokensFor, PROVIDER_OPTIONS, withBedrockCachePoint } from './providers'
import { removeCheckouts, withCheckoutCleanup } from './tools/repo'
import type { Agent, CompletedRun, FailedRun, Prepared, RunContext, RunResult, RunUsage, World } from './types'

// A run has three phases, and only the middle one is open-ended:
//
//   prepare  →  the agentic loop  →  onComplete
//
// `prepare` and `onComplete` are ordinary code the agent owns. Keeping them here
// rather than in a caller means one code path for the CLI, the Lambda and an
// eval: an eval exercises the phase that assembles a prompt and the handler that
// acts on the answer, not only the loop between them.

export type RunOptions<Prompt = unknown> = {
  // Overrides on the world a live run builds. An eval passes the case's instant
  // so every tool answers as of it.
  world?: Partial<World>
  resolveModel: ResolveModel
  signal?: AbortSignal
  // May be async: a caller's handler can do I/O, and a swallowed rejection would
  // crash the process instead of failing the run.
  onStep?: (step: RunStep) => void | Promise<void>
  // The run's identity, when the caller already has one — a Lambda invocation
  // passes its own so a log line and a run record join.
  runId?: string
  // Skips the onComplete phase. Only an eval sets this, because a case grades the
  // answer and must not post it to a real ticket.
  skipOnComplete?: boolean
  // Replaces the agent's live tools. Only an eval sets this: a case supplies the
  // same shape bound to a fixed world, which is what makes it hermetic.
  tools?: (world: World, prompt: Prompt) => ToolSet | Promise<ToolSet>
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

const contextFor = <Input>(
  runId: string,
  input: Input,
  world: World,
  log: RunContext['log'],
): RunContext<Input> => ({ runId, instant: world.instant, input, world, log })

export const runAgent = async <Input, Prompt, Output>(
  agent: Agent<Input, Prompt, Output>,
  request: Input,
  log: RunContext['log'],
  options: RunOptions<Prompt>,
): Promise<RunResult<Output>> => {
  const runId = options.runId ?? crypto.randomUUID()
  const requestedWorld: World = {
    instant: options.world?.instant ?? new Date().toISOString(),
    pages: options.world?.pages ?? {},
  }
  // `prepare` sees the caller's world too: a case that supplies a checkout is
  // saying "read this tree", and prepare must not fetch a second one over it.
  const startingWorld: World = {
    ...requestedWorld,
    ...options.world,
    instant: requestedWorld.instant,
    pages: { ...requestedWorld.pages, ...options.world?.pages },
    ...(options.world?.checkouts !== undefined
      ? { checkouts: { ...options.world.checkouts } }
      : {}),
  }

  // The caller's own checkouts are removed the same way the run's are, so every
  // failure path after this point — invalid input, a throwing prepare, the loop,
  // onComplete — leaves nothing behind. `withCheckoutCleanup` only covers the
  // checkouts `prepare` itself creates; a caller (an eval case) hands in a
  // directory it made, and that one is the run's to remove once handed over.
  const removeCallerCheckouts = async () => {
    await removeCheckouts(startingWorld.checkouts)
  }

  const parsedInput = agent.input.safeParse(request)
  if (!parsedInput.success) {
    await removeCallerCheckouts()
    return {
      status: 'failed',
      reason: 'error_invalid_input',
      message: `the request does not match the agent's input schema: ${parsedInput.error.message}`,
      usage: emptyUsage(),
      steps: 0,
    }
  }
  // Both phases get the parsed request, not the raw one. `prepare` runs after
  // validation and `onComplete` after the answer, and they must see the same
  // value: a phase reading the unparsed request would act on a shape the schema
  // rejected, or on defaults it never applied.
  const ctx = contextFor(runId, parsedInput.data, startingWorld, log)

  // Prepare is where a partial context would become a confident wrong answer, so
  // a throw here fails the run rather than degrading to whatever came back. Any
  // checkout it made before throwing is removed by `withCheckoutCleanup`.
  const failedRun = (reason: FailedRun['reason'], message: string, usage: RunUsage, steps: number): FailedRun => ({
    status: 'failed',
    reason,
    message,
    usage,
    steps,
  })

  // A failed run is handed to onComplete so the agent can report it, whether it
  // failed in prepare or in the loop. The answer is already earned, so a
  // handler that throws does not make the verdict wrong; it does make the run
  // failed, because nothing was reported. Returns an optional override: an
  // `error_on_complete` failure replaces whatever `result` was.
  //
  // When `result` was already a failure, its cause is kept in the override's
  // message: nothing else records it (`logRunEnd` and the Lambda return only
  // the reason), and a failed report must not hide why the run failed first.
  const report = async (
    result: CompletedRun<Output> | FailedRun,
    worldForReport: World,
  ): Promise<RunResult<Output> | undefined> => {
    if (!agent.onComplete || options.skipOnComplete) return undefined
    try {
      await agent.onComplete(result, contextFor(runId, parsedInput.data, worldForReport, log))
      return undefined
    } catch (error) {
      const original =
        'status' in result && result.status === 'failed'
          ? `${result.reason}: ${result.message}; `
          : ''
      return {
        status: 'failed',
        reason: 'error_on_complete',
        message: `${original}onComplete failed: ${error instanceof Error ? error.message : String(error)}`,
        usage: result.usage,
        steps: result.steps,
      }
    }
  }

  let prepared: Prepared<Prompt>
  try {
    prepared = await withCheckoutCleanup(() => agent.prepare(parsedInput.data, ctx))
  } catch (error) {
    const message = `prepare failed: ${error instanceof Error ? error.message : String(error)}`
    const override = await report(failedRun('error_prepare', message, emptyUsage(), 0), startingWorld)
    await removeCallerCheckouts()
    if (override !== undefined) return override
    return {
      status: 'failed',
      reason: 'error_prepare',
      message,
      usage: emptyUsage(),
      steps: 0,
    }
  }

  // The caller's world wins over prepare's. An eval pins the instant its tools
  // must answer as of, and prepare is ordinary code that could name any instant it
  // likes; letting prepare win would silently un-pin the case it is graded on.
  // Every field of the world is merged, not just the two this run happens to
  // touch. Adding a field to `World` and forgetting it here is silent: the tools
  // see an empty object and the model reports that the run had nothing to read.
  const world: World = {
    ...requestedWorld,
    ...prepared.world,
    ...options.world,
    instant: options.world?.instant ?? prepared.world?.instant ?? requestedWorld.instant,
    pages: { ...prepared.world?.pages, ...options.world?.pages },
    // The caller's world wins, then prepare's, then this run's default — the same
    // order `instant` follows.
    checkouts: {
      ...requestedWorld.checkouts,
      ...prepared.world?.checkouts,
      ...options.world?.checkouts,
    },
  }

  // The checkouts this run fetched are its own and go when it ends, whether it
  // answered or failed. `onComplete` runs before they are removed, because it
  // gets the same world and may read the checkout while reporting.
  let answer: RunResult<Output>
  try {
    answer = await runLoop(agent as Agent<unknown, Prompt, Output>, prepared.input, world, options)

    const completed: CompletedRun<Output> | FailedRun =
      answer.status === 'complete'
        ? { output: answer.output, usage: answer.usage, steps: answer.steps }
        : failedRun(answer.reason as FailedRun['reason'], answer.message, answer.usage, answer.steps)
    const override = await report(completed, world)
    return override ?? answer
  } finally {
    await removeCheckouts(world.checkouts)
  }
}

const runLoop = async <Prompt, Output>(
  agent: Agent<unknown, Prompt, Output>,
  input: Prompt,
  world: World,
  options: RunOptions<Prompt>,
): Promise<RunResult<Output>> => {
  const maxSteps = agent.maxSteps ?? DEFAULT_MAX_STEPS
  let usage = emptyUsage()
  let steps = 0
  let hitStepCap = false
  // A tool that runs a nested model conversation (the pr-reviewer's `task` tool)
  // reports its own spend here, so the run's usage is the whole tree's rather
  // than the orchestrator's alone.
  const reportUsage = (nested: RunUsage): void => {
    usage = addUsage(usage, nested)
  }
  // The last step's finish reason, from onStepFinish: a refusal arrives as the
  // SDK's NoOutputGeneratedError with no finishReason on the error, so the only
  // way to tell it from any other empty answer is the step that produced it.
  let lastFinishReason: string | undefined

  try {
    const result = await generateText({
      model: options.resolveModel(agent.model),
      providerOptions: PROVIDER_OPTIONS,
      maxOutputTokens: maxOutputTokensFor(agent.model),
      system: agent.instructions,
      // A prompt that is already prose goes verbatim; an object is serialised so
      // the model reads the prepared value with its field names.
      prompt: typeof input === 'string' ? input : JSON.stringify(input, null, 2),
      // Awaited: the factory is where an agent fetches any credential its tools
      // need, and the framework names none.
      tools: await (options.tools ?? agent.tools)(world, input, { reportUsage }),
      // One extra step beyond the cap: the answering call is a model call too,
      // and `stepCountIs` would otherwise stop before it, leaving a run that did
      // all the work with no answer.
      stopWhen: stepCountIs(maxSteps + 1),
      // The answering step gets no tools, so the schema is the only thing the
      // model can return. `toolChoice` is left alone: Bedrock's `outputFormat`
      // mode delivers the object through the response format, and naming a tool
      // choice here makes the SDK add a competing json tool instead.
      // Bedrock also needs a cache point on the step's last message, moved
      // forward each step.
      prepareStep: ({ stepNumber, messages: stepMessages }) => ({
        ...(stepNumber >= maxSteps ? { activeTools: [] } : {}),
        ...(isBedrockModel(agent.model) ? { messages: withBedrockCachePoint(stepMessages) } : {}),
      }),
      toolChoice: 'auto',
      output: Output.object({ schema: agent.output }),
      ...(options.signal ? { abortSignal: options.signal } : {}),
      onStepFinish: async (step) => {
        const stepUsage: RunUsage = {
          inputTokens: step.usage.inputTokens ?? 0,
          outputTokens: step.usage.outputTokens ?? 0,
        }
        usage = addUsage(usage, stepUsage)
        lastFinishReason = step.finishReason
        steps += 1
        // The cap is reached only when the answering step has also finished. Before
        // that, `stopWhen` stopped us while a run still wanted to work.
        hitStepCap = steps > maxSteps
        await options.onStep?.({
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
    // An answer the schema rejected surfaces as this, not as `result.output`: the
    // SDK validates and throws, so without this branch a schema failure would be
    // reported as a budget problem.
    // The model declined to answer (a content-filter stop arrives as an object
    // call that produced no object). Distinct from a schema failure so a caller
    // can treat a refusal as a deliberate outcome. Only an empty answer whose
    // step finished on content-filter qualifies: the same error after a `stop`
    // is a schema problem.
    if (
      (NoObjectGeneratedError.isInstance(error) || NoOutputGeneratedError.isInstance(error)) &&
      lastFinishReason === 'content-filter'
    ) {
      return {
        status: 'failed',
        reason: 'error_refused',
        message: 'the model declined to answer',
        usage,
        steps,
      }
    }
    if (NoObjectGeneratedError.isInstance(error)) {
      return {
        status: 'failed',
        reason: 'error_invalid_output',
        message: `the answer does not match the output schema: ${error.message}`,
        usage,
        steps,
      }
    }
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
