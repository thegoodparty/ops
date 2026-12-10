import { join } from 'node:path'
import { mkdir, appendFile } from 'node:fs/promises'
import type { RunStep } from './run'
import type { RunResult } from './types'

// What a run did, written down. This is a debugging record, not an eval
// fixture: it says what an agent looked at, which is exactly what a case must
// not be, because a case is a world a person defined.
//
// One file per run, JSON Lines, one line per step. Appending rather than
// buffering means a run killed mid-flight still has everything up to the kill,
// which is the case the record exists for.

export type RunRecorder = {
  step: (step: RunStep) => Promise<void>
  finish: (result: RunResult<unknown>) => Promise<void>
}

const enabled = (): boolean =>
  process.env.AGENT_RUN_RECORD_DIR !== undefined

export const recorderFor = (agentId: string, runId: string): RunRecorder => {
  const base = process.env.AGENT_RUN_RECORD_DIR
  if (!base || !enabled()) {
    return { step: async () => {}, finish: async () => {} }
  }
  const dir = join(base, agentId)
  const file = join(dir, `${runId}.jsonl`)
  const write = async (line: unknown) => {
    await mkdir(dir, { recursive: true })
    await appendFile(file, `${JSON.stringify(line)}\n`)
  }
  return {
    step: async (step) => {
      await write({
        at: new Date().toISOString(),
        kind: 'step',
        step: step.stepNumber,
        // Tool *names* and the input each was given. Not the outputs: an output
        // can be a page of ticket text or a window of logs, and this file is a
        // log, not a place to accumulate the world.
        tools: step.toolCalls.map((call) => ({
          name: call.toolName,
          input: call.input,
        })),
        usage: step.usage,
      })
    },
    finish: async (result) => {
      await write({
        at: new Date().toISOString(),
        kind: 'finish',
        status: result.status,
        ...(result.status === 'failed'
          ? { reason: result.reason, message: result.message }
          : { output: result.output }),
        usage: result.usage,
        steps: result.steps,
      })
    },
  }
}
