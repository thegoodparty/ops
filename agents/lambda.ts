import { runAgent } from './run'
import { getAgent } from './registry'
import { resolveModel } from './providers'
import { logRunEnd, runLogger, stepFields } from './log'
import { recorderFor } from './record'
import { modelKeyLoader } from './modelKey'
import type { World } from './types'
import './index'

// The Lambda body. One function serves every agent: the payload names which.
//
// It is invoked asynchronously, so there is no response channel — the answer goes
// wherever the agent's `onComplete` puts it, and the invocation result says only
// whether the run finished. That is why the handler always resolves rather than
// throwing: a failed run has already been recorded, and a thrown error would only
// produce a second, less useful failure signal.

export type InvokePayload = {
  agent: string
  // The agent's input shape, whatever that agent declares.
  request: unknown
  // Optional. Live runs default to now; a replay of an old invocation passes the
  // instant it ran so its world is reproduced.
  instant?: string
  // A caller-supplied identity for this run. Async invocations are retried, so
  // passing a stable id is what lets `onComplete` recognise a repeat.
  runId?: string
}

export type InvokeResult = {
  runId: string
  agent: string
  status: 'complete' | 'failed'
  reason?: string
}

// What a synchronous handler gets from the runtime. Only the fields this uses, so
// a test can pass a literal.
export type LambdaContext = {
  awsRequestId?: string
  getRemainingTimeInMillis?: () => number
}

// The run gives up with this much left, rather than being killed at zero. A Lambda
// that dies mid-run leaves no record and no failure, and the async retry then
// starts the whole thing again.
const DEADLINE_MARGIN_MS = 5_000

// One fetch per container: the memo belongs to the module and the Lambda reuses
// the process across invocations. The log is passed per call, so this only reads
// the secret and sets FIREWORKS_API_KEY.
const loadModelKey = modelKeyLoader()

const isPayload = (event: unknown): event is InvokePayload =>
  typeof event === 'object' &&
  event !== null &&
  typeof (event as InvokePayload).agent === 'string' &&
  (event as InvokePayload).agent.length > 0

export const handle = async (
  event: InvokePayload | unknown,
  context: LambdaContext = {},
): Promise<InvokeResult> => {
  // The request id is read before the shape check so a malformed event is still
  // logged and still reported. A `null` payload used to throw a TypeError here,
  // rejecting with nothing written down and the async retry failing identically.
  const maybe = (event ?? {}) as Partial<InvokePayload>
  const runId = maybe.runId ?? context.awsRequestId ?? crypto.randomUUID()

  if (!isPayload(event)) {
    runLogger('unknown', runId).error({ event: typeof event }, 'payload is not an invocation')
    return { runId, agent: 'unknown', status: 'failed', reason: 'error' }
  }
  const payload = event
  const log = runLogger(payload.agent, runId)

  const remaining = context.getRemainingTimeInMillis?.()
  const signal =
    remaining !== undefined
      ? AbortSignal.timeout(Math.max(remaining - DEADLINE_MARGIN_MS, 1_000))
      : undefined

  const record = recorderFor(payload.agent, runId)
  const world: World = {
    instant: payload.instant ?? new Date().toISOString(),
    pages: {},
  }

  // An unknown agent must not reject: nothing has been logged yet, and a thrown
  // error here produces a retry that fails identically.
  let agent
  try {
    agent = getAgent(payload.agent)
  } catch (error) {
    log.error({ error: String(error) }, 'no such agent')
    return { runId, agent: payload.agent, status: 'failed', reason: 'error' }
  }

  // The one credential the framework owns, read before the model resolver is
  // called. Every other secret is the agent's own business, fetched in its tools
  // factory. No-op when the env var naming the secret is unset (local, tests).
  await loadModelKey(log)

  log.info('run start')
  const result = await runAgent(agent, payload.request, log, {
    world,
    resolveModel,
    runId,
    ...(signal ? { signal } : {}),
    onStep: async (step) => {
      log.info(stepFields(step), 'step')
      // The recorder is a debugging aid. A failed write must not fail a run that
      // already answered, and must not reject into an unhandled rejection.
      await record.step(step).catch((error: unknown) => {
        log.warn({ error: String(error) }, 'step not recorded')
      })
    },
  })

  await record.finish(result).catch((error: unknown) => {
    log.warn({ error: String(error) }, 'run not recorded')
  })
  logRunEnd(log, result)

  return {
    runId,
    agent: payload.agent,
    status: result.status,
    ...(result.status === 'failed' ? { reason: result.reason } : {}),
  }
}

// What AWS calls. Kept to delegation so the logic above stays callable from a
// test without a Lambda runtime.
export const handler = async (
  event: unknown,
  context?: LambdaContext,
): Promise<InvokeResult> => handle(event as InvokePayload, context ?? {})
