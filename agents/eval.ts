import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { runAgent } from './run'
import { resolveModel } from './providers'
import { stepLogFields, stdoutLogger } from './log'
import type { Agent, World } from './types'
import type { ResolveModel } from './providers'

// An eval suite registers itself as tests. Importing the file runs the suite,
// so `npm test` covers evals with no separate runner and no separate command:
// a suite is a test file that happens to call an agent.
//
// Three things make this different from a plain test, and all three matter:
//
// - **The world is declared, not mocked per call.** A case says one instant and
//   a set of captured pages. Every tool reads that, so the agent can call
//   anything in an order nobody predicted and the case still grades the same way.
// - **The tools are the suite's, not the agent's.** `tools` here replaces the
//   agent's live set for the duration of the case, which is what makes a run
//   hermetic without pinning the path it took.
// - **A case says what right looks like**, and a person wrote it. The suite
//   supplies `matches`, because what "right" means is per agent and a default
//   would hide the rule at the place it matters.

// Anthropic's rule: a case that passes once and fails once is a flaky agent, not
// a passing case. Three attempts, all must match. A suite can lower it for a
// genuinely deterministic agent.
export const ATTEMPTS = 3

export type CaseWorld = {
  // The moment every tool must answer as of, ISO 8601 with a time zone.
  instant: string
  // Captured HTML, keyed by whatever the suite's tools look up.
  pages?: Record<string, string>
}

export type EvalCase<Input, Expected> = {
  // A name a person reads in the test output. Should say what went wrong, not
  // `case-4`.
  id: string
  input: Input
  // The answer a person decided is right.
  expect: Expected
  world: CaseWorld
}

export type AgentEvalSuiteOptions<Input, Output, Expected> = {
  // The mocked tools, built from the case's world. Same shape as the agent's
  // live `tools`, so a mock and a live implementation are the same kind of value
  // and the agent cannot tell them apart.
  tools: (world: World) => ReturnType<Agent<Input, Output>['tools']>
  // Whether an answer counts as the one the case expects. Required, with no
  // default: writing it is where a person decides what "right" means for this
  // agent.
  matches: (answer: Output, expect: Expected) => boolean
  // How a run reaches a model. Defaults to the live providers, so a suite only
  // sets this to run offline.
  resolveModel?: ResolveModel
  // Defaults to ATTEMPTS.
  attempts?: number
}

const runOne = async <Input, Output>(
  agent: Agent<Input, Output>,
  c: EvalCase<Input, unknown>,
  options: AgentEvalSuiteOptions<Input, Output, unknown>,
): Promise<Output> => {
  const world: World = { instant: c.world.instant, pages: c.world.pages ?? {} }
  const result = await runAgent(agent, c.input, {
    world,
    // The suite's tools win over the agent's. Spreading the agent and
    // replacing `tools` is what keeps `runAgent` unchanged for both cases.
    resolveModel: options.resolveModel ?? resolveModel(),
    tools: options.tools as never,
    onStep: (step) => runLogger(agent.id, c.id).info(stepFields(step), 'step'),
  })
  if (result.status !== 'complete') {
    throw new Error(
      `${c.id} did not finish: ${result.reason} — ${result.message}`,
    )
  }
  return result.output
}

export const defineAgentEvalSuite = <Input, Output, Expected>(
  agent: Agent<Input, Output>,
  options: AgentEvalSuiteOptions<Input, Output, Expected>,
  cases: EvalCase<Input, Expected>[],
): void => {
  if (cases.length === 0) {
    throw new Error(
      `the suite for "${agent.id}" has no cases, so it would grade nothing`,
    )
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
        // agreed twice and disagreed once is a flaky agent, and reporting it as
        // a pass is how a suite stops meaning anything.
        //
        // Attempts run in sequence, not in parallel: they share a ledger of
        // failures and a parallel run would interleave the report.
        const failures: string[] = []
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const answer = await runOne(
            agent,
            c as EvalCase<Input, unknown>,
            options as never,
          )
          if (!options.matches(answer, c.expect)) {
            failures.push(
              `attempt ${attempt} of ${attempts} did not match.\n  expected: ${JSON.stringify(c.expect)}\n  got: ${JSON.stringify(answer)}`,
            )
          }
        }
        assert.deepEqual(
          failures,
          [],
          `${failures.length} of ${attempts} attempts disagreed:\n\n${failures.join('\n\n')}`,
        )
      })
    }
  })
}
