#!/usr/bin/env tsx
import { runAgent } from './run'
import { getAgent, listAgents } from './registry'
import { resolveModel } from './providers'
import { stdoutLogger } from './telemetry'
import { recorderFor } from './record'
import './index'

// The CLI is a wrapper, not a second code path: it builds the same options the
// Lambda handler builds and calls the same `runAgent`.
//
//   npm run agent -- list
//   npm run agent -- describe inspector
//   npm run agent -- run inspector --input '{"ticketId":"86a7x3"}'
//
// The world a run needs is the agent's own business, so an agent file exports a
// `world` alongside its definition; the CLI asks for it here rather than
// guessing.

const USAGE = `usage: npm run agent -- <command>

  list                              every agent in agents/
  describe <agent>                  what it decides, and what input it takes
  run <agent> --input <json>        run it against the live world
`

const main = async (argv: string[]) => {
  const [command, ...rest] = argv
  switch (command) {
    case 'list': {
      for (const agent of listAgents()) {
        process.stdout.write(`${agent.id}\t${agent.description}\n`)
      }
      return
    }
    case 'describe': {
      const [id] = rest
      if (!id) throw new Error('describe needs an agent id')
      const agent = getAgent(id)
      process.stdout.write(
        `${agent.id}\n  ${agent.description}\n  model: ${agent.model}\n  input: ${JSON.stringify(agent.input.shape ?? 'see schema')}\n`,
      )
      return
    }
    case 'run': {
      const [id] = rest
      if (!id) throw new Error('run needs an agent id')
      const inputFlag = rest.indexOf('--input')
      if (inputFlag === -1) throw new Error('run needs --input <json>')
      const raw = rest[inputFlag + 1]
      if (!raw) throw new Error('--input needs a value')
      const agent = getAgent(id)
      const runId = crypto.randomUUID()
      const record = recorderFor(id, runId)
      const result = await runAgent(agent as never, JSON.parse(raw), {
        world: worldOf(id),
        resolveModel: resolveModel(),
        runId,
        onStep: async (step) => {
          stdoutLogger({
            agent: id,
            run: runId,
            event: 'run.step',
            step: step.stepNumber,
            tools: step.toolCalls.map((call) => call.toolName),
          })
          await record.step(step)
        },
      })
      await record.finish(result)
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      process.exitCode = result.status === 'complete' ? 0 : 1
      return
    }
    default:
      process.stderr.write(`${USAGE}\n`)
      process.exitCode = command ? 1 : 0
  }
}

// Resolved lazily and by name so `list` and `describe` work without any
// credentials or network, which is what makes them useful in a fresh checkout.
const worldOf = (id: string) => {
  const agent = getAgent(id)
  if (!('world' in agent) || typeof agent.world !== 'function') {
    throw new Error(
      `agent "${id}" has no live world, so it can only be run against a case.`,
    )
  }
  return (agent as unknown as { world: () => never }).world()
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
