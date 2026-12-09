import { runAgent } from './run'
import { getAgent } from './registry'
import { resolveModel } from './providers'
import { logRunEnd, runLogger, stepFields } from './log'
import { recorderFor } from './record'
import type { RunStep } from './run'
import type { World } from './types'
import './index'

// The Lambda body. One function serves every agent: the payload names which.
//
// It is invoked asynchronously, so there is no response channel — the verdict
// goes wherever the caller's reporter puts it, and the invocation result says
// only whether the run finished. That is why the handler always resolves rather
// than throwing: a failed run has already been recorded, and a thrown error would
// only produce a second, less useful failure signal.

export type InvokePayload = {
  agent: string
  input: unknown
  // Optional. Live runs default to now; a replay of an old invocation passes
  // the instant it ran so its world is reproduced.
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
  const world: World = {
    instant: payload.instant ?? new Date().toISOString(),
    pages: {},
    documents: {},
  }

  const log = runLogger(payload.agent, runId)
  log.info('run start')
  const result = await runAgent(agent, payload.input, log, {
    world,
    resolveModel,
    runId,
    onStep: async (step) => {
      log.info(stepFields(step), 'step')
      await record.step(step)
    },
  })
  await record.finish(result)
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
export const handler = async (event: unknown): Promise<InvokeResult> =>
  handle(event as InvokePayload)
