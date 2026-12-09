import { isDeepStrictEqual } from 'node:util'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { instantOf, loadCase, type LoadedCase } from './case'
import { assertCasesAreGradable, summarize, type CaseOutcome, type EvalDefinition, type EvalSummary } from './eval'
import type { RunResult } from './types'

// Runs every case in a directory, ATTEMPTS times each, and reports per case.
//
// It is a library rather than a Vitest suite because the cases are data, not
// code: a person adds a case by writing a JSON file beside its captured pages,
// and a directory of them should run the same way from a terminal, from CI, and
// from an agent hill-climbing on a prompt.

export const ATTEMPTS = 3

export type RunOne<Output> = (options: {
  case: LoadedCase
  instant: Date
  runId: string
}) => Promise<RunResult<Output>>

export type EvaluateOptions<Output> = {
  definition: EvalDefinition<Output, unknown>
  // How to run the agent against one case's world. Passed in rather than
  // imported so an eval can run against the live agent or a local variant.
  runOne: RunOne<Output>
  attempts?: number
}

export const evaluate = async <Output>({
  definition,
  runOne,
  attempts = ATTEMPTS,
}: EvaluateOptions<Output>): Promise<EvalSummary> => {
  const cases = await loadCases(definition.casesDir)
  assertCasesAreGradable(cases)

  const outcomes: CaseOutcome[] = []
  for (const loaded of cases) {
    const expected = await definition.judge(
      loaded.case.expected as Output,
    )
    const judgments: unknown[] = []
    for (let attempt = 0; attempt < attempts; attempt++) {
      const result = await runOne({
        case: loaded,
        instant: instantOf(loaded.case),
        runId: `${loaded.case.id}-${attempt + 1}`,
      })
      judgments.push(
        result.status === 'complete'
          ? await definition.judge(result.output)
          : { runFailed: result.status, reason: result.reason },
      )
    }
    outcomes.push({
      id: loaded.case.id,
      judgments,
      expected,
      passed: judgments.every((judgment) => isDeepStrictEqual(judgment, expected)),
    })
  }

  return summarize(outcomes)
}

// Every subdirectory of `casesDir` holding a case.json, sorted by name so a run
// is reproducible and a report reads in human order.
export const loadCases = async (casesDir: string): Promise<LoadedCase[]> => {
  const entries = await readdir(casesDir, { withFileTypes: true })
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const loaded: LoadedCase[] = []
  for (const name of dirs) {
    try {
      loaded.push(await loadCase(join(casesDir, name)))
    } catch (error) {
      // A directory that is not a case is not a failure: captures and notes
      // live next to cases. A case that will not parse is.
      if (error instanceof Error && error.message.includes('ENOENT')) continue
      throw error
    }
  }
  return loaded
}
