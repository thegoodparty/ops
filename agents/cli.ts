#!/usr/bin/env tsx
import { runAgent } from './run'
import { getAgent, listAgents } from './registry'
import { resolveModel } from './providers'
import { logRunEnd, runLogger, stepFields } from './log'
import { recorderFor } from './record'
import './index'

// The CLI is a wrapper, not a second code path: it builds the same options the
// Lambda handler builds and calls the same `runAgent`.
//
//   npm run agent -- list
//   npm run agent -- describe example
//   npm run agent -- run example --input '{"prompt":"where is the license?"}'

const USAGE = `usage: npm run agent -- <command>

  list                              every agent in agents/
  describe <agent>                  what it decides, and what request it accepts
  run <agent> --input <text|json>   run it against the live world. A string is
                                    passed through as text; anything else is
                                    parsed as JSON and checked against the
                                    agent's input schema.
`

const main = async (argv: string[]) => {
  const [command, ...rest] = argv
  switch (command) {
    case 'list':
      for (const agent of listAgents()) {
        process.stdout.write(`${agent.id}\t${agent.description}\n`)
      }
      return
    case 'describe': {
      const [id] = rest
      if (!id) throw new Error('describe needs an agent id')
      const agent = getAgent(id)
      process.stdout.write(
        `${agent.id}\n  ${agent.description}\n  model: ${agent.model}\n`,
      )
      return
    }
    case 'run': {
      const [id] = rest
      if (!id) throw new Error('run needs an agent id')
      const flag = rest.indexOf('--input')
      if (flag === -1) throw new Error('run needs --input')
      const raw = rest[flag + 1]
      if (raw === undefined) throw new Error('--input needs a value')
      const agent = getAgent(id)
      const runId = crypto.randomUUID()
      const record = recorderFor(id, runId)
      // A string input is passed through as text; anything else is parsed as
      // JSON. An agent whose input schema is a string can take it bare; one with
      // an object schema rejects it with the schema's own message.
      const input = parseInput(raw)
      const log = runLogger(id, runId)
      log.info('run start')
      const result = await runAgent(agent, input, log, {
        // Live: the wall clock, and no captures. A tool that reads a page will
        // do so for real.
        world: { instant: new Date().toISOString(), pages: {} },
        resolveModel,
        runId,
        onStep: async (step) => {
          log.info(stepFields(step), 'step')
          // The recorder is a debugging aid, exactly as in the Lambda: a failed
          // write must not fail a run that already answered.
          await record.step(step).catch((error: unknown) => {
            log.warn({ error: String(error) }, 'step not recorded')
          })
        },
      })
      await record.finish(result).catch((error: unknown) => {
        log.warn({ error: String(error) }, 'run not recorded')
      })
      logRunEnd(log, result)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      process.exitCode = result.status === 'complete' ? 0 : 1
      return
    }
    default:
      process.stderr.write(`${USAGE}\n`)
      process.exitCode = command ? 1 : 0
  }
}

const parseInput = (raw: string): unknown => {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw
  try {
    return JSON.parse(trimmed)
  } catch {
    return raw
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
