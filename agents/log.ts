import type { Logger } from 'pino'
import pino from 'pino'
import type { RunStep } from './run'
import type { RunResult } from './types'

// Structured logging, through pino rather than a hand-rolled JSON.stringify.
//
// pino gives us three things a template string does not: level filtering, a
// per-run child logger so `agent` and `run` are on every line without being
// repeated at each call site, and an output format CloudWatch already parses.
//
// Pretty-printed output stays out of the deployed path: a wrapped line is
// unparseable by every log store, so the default is one JSON object per line and
// a developer who wants colour sets LOG_PRETTY.

export type { Logger }

export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: undefined,
  timestamp: pino.stdTimeFunctions.isoTime,
})

export const runLogger = (agentId: string, runId: string): Logger =>
  logger.child({ agent: agentId, run: runId })

// Tool names only. Tool inputs can carry ticket text or log lines, and a log
// store is not the place to accumulate the world.
export const stepFields = (step: RunStep) => ({
  step: step.stepNumber,
  tools: step.toolCalls.map((call) => call.toolName),
  inputTokens: step.usage.inputTokens,
  outputTokens: step.usage.outputTokens,
})

export const logRunEnd = (
  log: Logger,
  result: RunResult<unknown>,
): void => {
  const fields = {
    status: result.status,
    steps: result.steps,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    ...(result.status === 'complete'
      ? { output: result.output }
      : { reason: result.reason }),
  }
  if (result.status === 'complete') log.info(fields, 'run complete')
  else log.error(fields, 'run failed')
}
