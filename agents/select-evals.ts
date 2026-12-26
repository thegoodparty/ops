import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// Which eval suites a change affects. `npm run agent:eval` and the agent-eval
// workflow both go through this: a PR runs only the agents it changed, plus
// every agent when a shared framework file changed. Without it, every PR that
// touches `agents/` runs every suite, including the pr-reviewer's 165 paid
// reviews.
//
// The mapping is by directory: an agent is a directory holding `agent.ts` and
// its suite is the `evals.ts` beside it, so a change under `agents/<id>/`
// selects `<id>` and nothing else. A change to the shared framework selects
// every suite, because the framework is what every suite grades through.

const SUITES_DIR = __dirname

// The agents that have a suite, by directory name.
export const evalSuites = (dir: string = SUITES_DIR): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, 'evals.ts')))
    .map((entry) => entry.name)
    .sort()

// A file every suite depends on. Widened rather than narrowed: a missed file
// here is a suite that does not run on a change to the code it grades.
const SHARED = [
  /^agents\/eval\.ts$/,
  /^agents\/run\.ts$/,
  /^agents\/types\.ts$/,
  /^agents\/providers(\.local)?\.ts$/,
  /^agents\/bifrost\.ts$/,
  /^agents\/prompt\.ts$/,
  /^agents\/log\.ts$/,
  /^agents\/secrets\.ts$/,
  /^agents\/registry\.ts$/,
  /^agents\/codegen\.ts$/,
  /^agents\/select-evals\.ts$/,
  /^agents\/run-evals\.ts$/,
  /^agents\/tools\//,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^\.nvmrc$/,
  /^\.github\/workflows\/agent-eval\.yml$/,
]

export const selectEvalSuites = (
  changedFiles: readonly string[],
  suites: readonly string[] = evalSuites(),
): string[] => {
  if (changedFiles.some((file) => SHARED.some((re) => re.test(file)))) return [...suites]
  const selected = new Set<string>()
  for (const file of changedFiles) {
    const match = /^agents\/([^/]+)\//.exec(file)
    if (match !== null && suites.includes(match[1])) selected.add(match[1])
  }
  return [...selected].sort()
}

// CLI: newline-separated changed paths on stdin, comma-separated suite ids on
// stdout. The workflow pipes `git diff --name-only` or GitHub's file list in and
// passes the answer to `agent:eval`.
if (require.main === module) {
  const input =
    process.argv.length > 2
      ? process.argv.slice(2).join('\n')
      : require('node:fs').readFileSync(0, 'utf8')
  const changed = input
    .split(/\r?\n/)
    .map((line: string) => line.trim())
    .filter(Boolean)
  process.stdout.write(`${selectEvalSuites(changed).join(',')}\n`)
}
