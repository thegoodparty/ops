import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { evalSuites, selectEvalSuites } from './select-evals'

// Which suites a change runs. A change under `agents/<id>/` runs that agent's
// suite and nothing else; a shared framework file runs every suite, because
// that is what the suites grade through. The cost of getting this wrong in the
// narrow direction is a suite that silently stops running on a change to the
// code it covers.

const suites = ['example', 'pr-reviewer'] as const

describe('the eval suites this repo has', () => {
  it('are the agent directories holding an evals.ts', () => {
    assert.deepEqual(evalSuites(), ['example', 'pr-reviewer'])
  })
})

describe('selecting suites from changed files', () => {
  it('runs one agent for a change under its own directory', () => {
    assert.deepEqual(selectEvalSuites(['agents/pr-reviewer/agent.ts'], suites), ['pr-reviewer'])
    assert.deepEqual(selectEvalSuites(['agents/example/prompt.md'], suites), ['example'])
  })

  it('runs both when two agents change', () => {
    assert.deepEqual(
      selectEvalSuites(['agents/pr-reviewer/agent.ts', 'agents/example/evals.ts'], suites),
      ['example', 'pr-reviewer'],
    )
  })

  it('runs every suite for a shared framework file', () => {
    for (const file of [
      'agents/run.ts',
      'agents/eval.ts',
      'agents/types.ts',
      'agents/providers.ts',
      'agents/tools/repo.ts',
      'package.json',
      'package-lock.json',
      '.github/workflows/agent-eval.yml',
    ]) {
      assert.deepEqual(selectEvalSuites([file], suites), ['example', 'pr-reviewer'], file)
    }
  })

  it('runs nothing for a file no suite depends on', () => {
    assert.deepEqual(selectEvalSuites(['README.md'], suites), [])
    assert.deepEqual(selectEvalSuites(['delegate/review/run.ts'], suites), [])
    // A file directly under agents/ that is not a shared input (a test for the
    // framework) still matches no suite's directory.
    assert.deepEqual(selectEvalSuites(['agents/pr-reviewer.test.ts'], suites), [])
  })

  it('does not treat a prefix of another agent id as that agent', () => {
    assert.deepEqual(selectEvalSuites(['agents/example-extra/x.ts'], suites), [])
  })
})

describe('the selector CLI', () => {
  const cli = join(__dirname, 'select-evals.ts')
  const run = (input: string, args: string[] = []) =>
    execFileSync('npx', ['tsx', cli, ...args], { input, encoding: 'utf8' }).trim()

  it('reads changed paths on stdin and prints suite ids', () => {
    assert.equal(run('agents/pr-reviewer/agent.ts\nREADME.md\n'), 'pr-reviewer')
    assert.equal(run('agents/run.ts\n'), 'example,pr-reviewer')
    assert.equal(run('README.md\n'), '')
  })

  it('accepts the paths as arguments too', () => {
    assert.equal(run('', ['agents/example/evals.ts']), 'example')
  })
})
