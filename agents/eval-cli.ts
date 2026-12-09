#!/usr/bin/env tsx
import { join } from 'node:path'
import { evaluate } from './evaluate'
import { getAgent } from './registry'
import { resolveModel } from './providers'
import { stdoutLogger } from './telemetry'
import { runAgent } from './run'
import './index'

// Runs an agent's eval suite. A wrapper over `runAgent`, exactly like the CLI and
// the Lambda: the only thing an eval changes is which world the tools read.
//
//   npm run agent:eval -- inspector
//
// Cases live in `agents/evals/<agent>/` by default, or wherever AGENT_EVAL_DIR
// points.

const main = async (argv: string[]) => {
  const [id] = argv
  if (!id) throw new Error('usage: npm run agent:eval -- <agent id>')
  const agent = getAgent(id) as unknown as {
    evals?: { casesDir: string; judge: (output: never) => unknown }
    worldFor?: (ctx: { instant: Date; runId: string; caseDir: string }) => never
  }

  if (!agent.worldFor) {
    throw new Error(`agent "${id}" has no worldFor, so it cannot be graded`)
  }

  const casesDir =
    process.env.AGENT_EVAL_DIR ??
    agent.evals?.casesDir ??
    join(process.cwd(), 'agents', 'evals', id)

  const summary = await evaluate<never>({
    definition: {
      agent: agent as never,
      casesDir,
      judge: agent.evals?.judge ?? ((output: never) => output),
    },
    runOne: async ({ case: loaded, instant, runId }) => {
      const world = agent.worldFor!({
        instant,
        runId,
        caseDir: loaded.dir,
      })
      return runAgent(agent as never, loaded.case.ticket, {
        world,
        resolveModel: resolveModel(),
        instant,
        runId,
        onStep: (step) =>
          stdoutLogger({
            agent: id,
            run: runId,
            event: 'run.step',
            step: step.stepNumber,
            tools: step.toolCalls.map((call) => call.toolName),
          }),
      })
    },
  })

  for (const outcome of summary.outcomes) {
    process.stdout.write(
      `${outcome.passed ? 'PASS' : 'FAIL'} ${outcome.id}\n  expected: ${JSON.stringify(outcome.expected)}\n  got: ${JSON.stringify(outcome.judgments)}\n`,
    )
  }
  process.stdout.write(
    `\n${summary.passed} passed, ${summary.failed} failed\n`,
  )
  process.exitCode = summary.failed === 0 ? 0 : 1
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
