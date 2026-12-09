import { runAgent } from './run'
import { getAgent } from './registry'
import { resolveModel } from './providers'
import { stdoutLogger, traceRun } from './telemetry'
import { recorderFor } from './record'
import './index'

// The Lambda body. One function serves every agent: the payload names which.
//
// It is invoked asynchronously, so there is no response channel — the verdict
// goes wherever the agent's `report` puts it, and the invocation result only
// says whether the run finished. That is why the handler always resolves rather
// than throwing: a failed run has already reported itself, and a thrown error
// would only produce a second, less useful failure signal.

export type InvokePayload = {
  agent: string
  input: unknown
  // Optional so a replay of an old invocation reproduces its world.
  instant?: string
  runId?: string
}

export type InvokeResult = {
  runId: string
  agent: string
  status: 'complete' | 'failed'
  reason?: string
}

export const handle = async (payload: InvokePayload): Promise<InvokeResult> => {
  const agent = getAgent(payload.agent)
  const runId = payload.runId ?? crypto.randomUUID()
  const record = recorderFor(payload.agent, runId)
  const instant = payload.instant ? new Date(payload.instant) : undefined

  const worldBuilder = (agent as unknown as { world?: () => unknown }).world
  if (typeof worldBuilder !== 'function') {
    throw new Error(`agent "${payload.agent}" has no live world to run`)
  }

  const result = await traceRun(payload.agent, runId, () =>
    runAgent(agent as never, payload.input, {
      world: worldBuilder() as never,
      resolveModel: resolveModel(),
      runId,
      instant,
      onStep: async (step) => {
        stdoutLogger({
          agent: payload.agent,
          run: runId,
          event: 'run.step',
          step: step.stepNumber,
          tools: step.toolCalls.map((call) => call.toolName),
        })
        await record.step(step)
      },
    }),
  )

  await record.finish(result)
  stdoutLogger({
    agent: payload.agent,
    run: runId,
    event: result.status === 'complete' ? 'run.complete' : 'run.failed',
    ...(result.status === 'failed' ? { reason: result.reason } : {}),
    steps: result.steps,
  })

  return {
    runId,
    agent: payload.agent,
    status: result.status,
    ...(result.status === 'failed' ? { reason: result.reason } : {}),
  }
}

// The entry point AWS calls. Kept to parsing and delegation so the logic above
// stays callable from a test without a Lambda runtime.
export const handler = async (event: unknown): Promise<InvokeResult> =>
  handle(event as InvokePayload)
