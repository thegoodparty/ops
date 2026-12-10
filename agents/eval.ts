import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runAgent } from './run'
import { resolveModel } from './providers'
import { runLogger, stepFields } from './log'
import type { RunStep } from './run'
import type { Agent, World } from './types'
import type { ResolveModel } from './providers'

// An eval suite registers itself as tests. Importing the file runs the suite, so
// `npm test` covers evals with no separate runner: a suite is a test file that
// happens to call an agent.
//
// A case holds the *request* the Lambda would receive, and the whole thing runs:
// intake assembles the prompt, the agentic loop decides over as many turns as it
// wants, and the suite grades the answer.
// Intake runs for real because the most common way an agent answers wrongly is by
// being handed the wrong context, which no assertion about the model can catch.
//
// `onComplete` does not run. A case grades the answer, and grading must not post
// to a real ticket or move a real status.

// Anthropic's rule: a case that passes once and fails once is a flaky agent, not
// a passing agent. Three attempts, all must match, and any disagreement fails the
// test. A suite can lower it for a genuinely deterministic agent.
export const ATTEMPTS = 3

export type CaseWorld = {
  // The moment every tool must answer as of, ISO 8601 with a time zone.
  instant: string
  pages?: Record<string, string>
}

export type EvalCase<Request, Expected> = {
  // A name a person reads in the test output. Should say what went wrong, not
  // `case-4`.
  id: string
  // What the Lambda would be invoked with, matching the agent's intake schema.
  request: Request
  // The answer a person decided is right.
  expect: Expected
  world: CaseWorld
}

export type AgentEvalSuiteOptions<Intake, Input, Output, Expected> = {
  // The mocked tools, built from the case's world. Same shape as the agent's
  // live `tools`, so a mock and a live implementation are the same kind of value
  // and the agent cannot tell them apart.
  tools: (world: World) => ReturnType<Agent<Intake, Input, Output>['tools']>
  // Whether an answer counts as the one the case expects. Required, with no
  // default: writing it is where a person decides what "right" means here.
  matches: (answer: Output, expect: Expected) => boolean
  // How a run reaches a model. Defaults to the live providers, so a suite only
  // sets this to run offline.
  resolveModel?: ResolveModel
  // Defaults to ATTEMPTS.
  attempts?: number
}

// Only the parts a run needs. Typed separately from the suite so the expectation
// type does not have to travel into the runner.
type RunInputs<Intake, Input, Output> = Pick<
  AgentEvalSuiteOptions<Intake, Input, Output, unknown>,
  'tools' | 'resolveModel'
>

const runOne = async <Intake, Input, Output>(
  agent: Agent<Intake, Input, Output>,
  c: EvalCase<Intake, unknown>,
  options: RunInputs<Intake, Input, Output>,
  attempt: number,
): Promise<Output> => {
  const log = runLogger(agent.id, `${c.id}#${attempt}`)
  const result = await runAgent(agent, c.request, log, {
    world: {
      instant: c.world.instant,
      pages: c.world.pages ?? {},
    },
    resolveModel: options.resolveModel ?? resolveModel,
    runId: `${c.id}#${attempt}`,
    // The suite's tools win over the agent's, which is what makes a case hermetic
    // without pinning the path the agent took.
    tools: options.tools,
    onStep: (step: RunStep) =>
      log.info(stepFields(step), 'step'),
    skipOnComplete: true,
  })
  if (result.status !== 'complete') {
    throw new Error(`${c.id} did not finish: ${result.reason} — ${result.message}`)
  }
  return result.output
}

export const defineAgentEvalSuite = <Intake, Input, Output, Expected>(
  agent: Agent<Intake, Input, Output>,
  options: AgentEvalSuiteOptions<Intake, Input, Output, Expected>,
  cases: EvalCase<Intake, Expected>[],
): void => {
  if (cases.length === 0) {
    throw new Error(`the suite for "${agent.id}" has no cases, so it would grade nothing`)
  }
  const ids = cases.map((entry) => entry.id)
  const duplicate = ids.find((id, index) => ids.indexOf(id) !== index)
  if (duplicate) {
    // Two cases with one id report as one case and count once, which is a silent
    // loss of coverage rather than an error.
    throw new Error(`two cases in "${agent.id}" share the id "${duplicate}"`)
  }

  const attempts = options.attempts ?? ATTEMPTS

  describe(agent.id, () => {
    for (const c of cases) {
      it(`${c.id} (${attempts} attempts)`, async () => {
        // Every attempt must match, and any mismatch fails the test. A case that
        // agreed twice and disagreed once is a flaky agent, and reporting it as a
        // pass is how a suite stops meaning anything.
        //
        // In parallel: an attempt is an independent run against its own frozen
        // world, so serialising them only makes a suite wait. Each attempt gets
        // its own numbered run id so a record or a log line is still attributable.
        const answers = await Promise.all(
          Array.from({ length: attempts }, (_, index) =>
            runOne(agent, c as EvalCase<Intake, unknown>, options, index + 1),
          ),
        )
        const failures = answers.flatMap((answer, index) =>
          options.matches(answer, c.expect)
            ? []
            : [
                `attempt ${index + 1} of ${attempts} did not match.\n  expected: ${JSON.stringify(c.expect)}\n  got: ${JSON.stringify(answer)}`,
              ],
        )
        assert.deepEqual(
          failures,
          [],
          `${failures.length} of ${attempts} attempts disagreed:\n\n${failures.join('\n\n')}`,
        )
      })
    }
  })
}
