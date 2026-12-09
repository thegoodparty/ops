import type { LoadedCase } from './case'
import type { AgentDefinition } from './types'

// An eval is a directory of cases with the same shape as one agent's answer.
//
// The format is deliberately the one omni's `@goodparty_org/judge` already uses
// for expected-result suites: `run` produces an output, `judge` turns it into a
// judgment, and every case's `expected` is the judgment a person already ruled
// correct. Three attempts, every attempt must match.
//
// What is different here is only *where the world comes from*: instead of a
// mocked tool call, a case is a frozen instant. See `docs/agent-evals.md` in
// omni for the shape this borrows and why the world boundary replaces stubs.

export const ATTEMPTS = 3

export type EvalDefinition<Output, Judgment> = {
  // The agent under test. An eval does not name it by string: passing the value
  // means a renamed agent breaks its evals at compile time rather than at run
  // time.
  agent: AgentDefinition<unknown, Output>
  // The directory holding `case.json` files, relative to the repo root.
  casesDir: string
  // Turns one run's answer into the thing a person has an opinion about. Often
  // the identity; sometimes it reduces an output to the one field under test,
  // so a case is not brittle about fields it does not care about.
  judge: (output: Output) => Promise<unknown> | unknown
}

export type CaseOutcome = {
  id: string
  // Every attempt's judgment, in order, so a report can show which attempt
  // disagreed rather than only that one did.
  judgments: unknown[]
  expected: unknown
  passed: boolean
}

export type EvalSummary = {
  passed: number,
  failed: number,
  outcomes: CaseOutcome[]
}

export const summarize = (outcomes: CaseOutcome[]): EvalSummary => ({
  passed: outcomes.filter((outcome) => outcome.passed).length,
  failed: outcomes.filter((outcome) => !outcome.passed).length,
  outcomes,
})

// A case with no `expected` is a draft. Refusing it here rather than grading
// against `undefined` is the difference between a suite that means something and
// one that passes because nobody said what right was.
export const assertCasesAreGradable = (cases: LoadedCase[]) => {
  const drafts = cases.filter((entry) => entry.case.expected === undefined)
  if (drafts.length > 0) {
    throw new Error(
      `these cases have no "expected" and would grade against nothing: ${drafts
        .map((entry) => entry.case.id)
        .join(', ')}`,
    )
  }
}

