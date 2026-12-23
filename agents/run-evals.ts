import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { evalSuites } from './select-evals'

// The one entry point for running agent evals. `npm run agent:eval` and the
// agent-eval workflow both call it, and it runs only the suites named in
// `AGENT_EVAL_SUITES` (or as arguments), so a PR pays for the agents it changed
// and no others.
//
// Naming a suite is what opts it in: the pr-reviewer's suite (165 Opus reviews,
// ~$170) is gated by `PR_REVIEWER_EVAL=1`, and this runner sets that only when
// pr-reviewer is in the requested list. A bare `npm run agent:eval` with no
// selection runs every suite, and the pr-reviewer's own gate still keeps it
// from paying for that corpus by accident: its suite registers nothing unless
// named.
//
// The selection is a list of agent ids, which are the directories holding
// `evals.ts`. An unknown id fails here rather than silently running nothing.

const fromEnv = (process.env.AGENT_EVAL_SUITES ?? '').trim()
const fromArgs = process.argv.slice(2).join(',')
const raw = fromEnv !== '' ? fromEnv : fromArgs
const requested = [...new Set(raw.split(',').map((id) => id.trim()).filter(Boolean))]

const all = evalSuites()
const unknown = requested.filter((id) => !all.includes(id))
if (unknown.length > 0) {
  process.stderr.write(
    `unknown eval suite(s): ${unknown.join(', ')}. Known: ${all.join(', ') || '(none)'}\n`,
  )
  process.exit(1)
}

const suites = requested.length > 0 ? all.filter((id) => requested.includes(id)) : all
if (suites.length === 0) {
  process.stdout.write('no agent eval suites to run\n')
  process.exit(0)
}

const files = suites.map((id) => join(__dirname, id, 'evals.ts'))
// A suite can require an opt-in of its own, and naming it is the opt-in. The
// pr-reviewer's gate (`PR_REVIEWER_EVAL=1`) is what keeps an unselected run
// from paying for its corpus; only an explicit request opens it.
const env: NodeJS.ProcessEnv = {
  ...process.env,
  ...(requested.includes('pr-reviewer') ? { PR_REVIEWER_EVAL: '1' } : {}),
}
const result = spawnSync('npx', ['tsx', '--test', ...files], { stdio: 'inherit', env })
process.exit(result.status ?? 1)
