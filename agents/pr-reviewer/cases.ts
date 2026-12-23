import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { BundleSchema } from './schema'
import type { Bundle } from './schema'
import type { World } from '../types'

// The case corpus, copied from delegate's eval expected/ directory so this agent
// owns its own grade. Data, not code: `manifest.json` names each case and the
// outcome a person ruled correct; a `.bundle.json` beside it is the PR input.

const CASES_DIR = join(__dirname, 'cases')

const ConsistencySchema = z.enum(['consistent', 'inconsistent', 'unclear'])

const GateNameSchema = z.enum([
  'no_binding',
  'ambiguous_binding',
  'invalid_binding',
  'plan_not_on_main',
  'touches_docs',
  'unverifiable_authority',
  'owned_paths',
  'inconsistent',
  'unclear_consistency',
  'no_consistency_answer',
])

const ExpectSchema = z.discriminatedUnion('verdict', [
  z.object({
    verdict: z.literal('approve'),
    consistency: ConsistencySchema.optional(),
  }),
  z.object({
    verdict: z.literal('block'),
    reason: z.string().trim().min(1),
    noFindingIn: z.array(z.string().min(1)).min(1).optional(),
    acceptRefusal: z.literal(true).optional(),
    consistency: ConsistencySchema.optional(),
  }),
  z.object({
    verdict: z.literal('flag'),
    reason: GateNameSchema,
    consistency: ConsistencySchema.optional(),
  }),
  z.object({
    verdict: z.literal('consistency'),
    consistency: ConsistencySchema,
  }),
])
export type Expect = z.infer<typeof ExpectSchema>

const ExpectedCaseSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  bundle: z.string().endsWith('.json'),
  expect: ExpectSchema,
  requiresHumanApproval: z.boolean().optional(),
  tests: z.string().min(1),
  split: z.enum(['tune', 'holdout']),
  source: z.enum(['simulated', 'production-caught', 'production-missed', 'refuted']),
  kind: z.enum(['bug', 'false-finding', 'scale', 'architecture']),
})
export type ExpectedCase = z.infer<typeof ExpectedCaseSchema>

export type ReviewCase = {
  id: string
  case: ExpectedCase
  request: Bundle
}

export const reviewCases = (dir: string = CASES_DIR): ReviewCase[] => {
  const manifest = z
    .array(ExpectedCaseSchema)
    .parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf-8')))
  return manifest.map((entry) => ({
    id: entry.id,
    case: entry,
    request: BundleSchema.parse(JSON.parse(readFileSync(join(dir, entry.bundle), 'utf-8'))),
  }))
}

// --- checkout materialization ------------------------------------------------
//
// A bundle pins a commit. A production PR's head is a real sha GitHub serves; a
// simulated case's head is a commit delegate's eval built locally by applying
// the bundle's diff to its base, with fixed author, committer and dates so the
// same diff on the same base always yields the recorded sha.
//
// The framework's own `checkoutAt` fetches over isomorphic-git; here the harness
// needs to build synthetic commits, so it shells git like delegate's eval does.
// That is a test-only path: a live review checks out with `checkoutAt`.

const SYNTHETIC_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'delegate-eval',
  GIT_AUTHOR_EMAIL: 'delegate-eval@goodparty.invalid',
  GIT_AUTHOR_DATE: '2026-10-13T00:00:00Z',
  GIT_COMMITTER_NAME: 'delegate-eval',
  GIT_COMMITTER_EMAIL: 'delegate-eval@goodparty.invalid',
  GIT_COMMITTER_DATE: '2026-10-13T00:00:00Z',
}

// Every git and gh call here is async: the suite runs 15 reviews on one Node
// event loop, so a synchronous `git clone` of a large tree would freeze the
// other 14 (no model response handled, no tool call answered) for its duration.
const run = async (
  file: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {},
): Promise<string> => {
  const { stdout } = await promisify(execFile)(file, args, {
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  return stdout
}

const commitSyntheticHead = async (bundle: Bundle, repoDir: string): Promise<void> => {
  const git = (args: string[], stdin?: string) =>
    new Promise<void>((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        { cwd: repoDir, timeout: 120_000, env: { ...process.env, ...SYNTHETIC_COMMIT_ENV } },
        (error) => (error ? reject(error) : resolve()),
      )
      if (stdin !== undefined) {
        child.stdin?.end(stdin)
      }
    })
  await git(['apply', '--index', '-'], bundle.diff)
  await git(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-q', '-m', bundle.title])
  const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: repoDir, env: { ...process.env, ...SYNTHETIC_COMMIT_ENV } })).trim()
  if (head !== bundle.headSha) {
    throw new Error(`simulated head is ${head}, bundle says ${bundle.headSha}`)
  }
}

export const mirrorRoot = (): string | undefined => {
  if (process.env.AGENT_EVAL_MIRROR_DIR) return process.env.AGENT_EVAL_MIRROR_DIR
  const local = join(homedir(), 'delegate-lab', 'mirrors')
  return existsSync(local) ? local : undefined
}

const mirrorPath = (mirrorDir: string, repo: string): string =>
  join(mirrorDir, `${repo.replace('/', '__')}.git`)

// An existing mirror is not proof of a complete one: a clone killed at its
// timeout leaves `git clone`'s child running without the SIGTERM `execFile`
// sends, and the half-written directory stays. Checking that it is a repo with
// a HEAD (the ref itself is what `cat-file`/`fetch` then test) is what tells a
// finished clone from a dead one, so a broken directory is removed and cloned
// again rather than failing every case for that repo for the rest of the run.
export const mirrorLooksComplete = async (mirror: string): Promise<boolean> => {
  try {
    await run('git', ['rev-parse', '--git-dir'], { cwd: mirror, timeout: 30_000 })
    return true
  } catch {
    return false
  }
}

// Cases at concurrency share one mirror directory per repo. Every clone and
// fetch on that directory is chained onto one promise, so two cases never clone
// into the same directory at once and a commit is fetched once. Keyed by the
// mirror path, not by the sha: two shas of one repo still share one directory,
// and the clone is the operation that must not run twice.
const mirrorChains = new Map<string, Promise<void>>()

const ensureMirror = async (mirrorDir: string, repo: string, sha: string): Promise<string> => {
  const mirror = mirrorPath(mirrorDir, repo)
  const previous = mirrorChains.get(mirror) ?? Promise.resolve()
  // A failed earlier job must not poison the chain: the next caller starts from
  // a settled (resolved) promise and tries again.
  const settled = previous.catch(() => {})
  const work = settled.then(async () => {
    if (existsSync(mirror) && !(await mirrorLooksComplete(mirror))) {
      rmSync(mirror, { recursive: true, force: true })
    }
    if (!existsSync(mirror)) {
      mkdirSync(mirrorDir, { recursive: true })
      // Cloned to a partial path and renamed into place, so a clone killed by
      // its timeout never leaves a directory that looks like a mirror.
      const partial = `${mirror}.partial-${process.pid}`
      rmSync(partial, { recursive: true, force: true })
      try {
        await run('gh', ['repo', 'clone', repo, partial, '--', '--bare'], { timeout: 1_800_000 })
        renameSync(partial, mirror)
      } finally {
        rmSync(partial, { recursive: true, force: true })
      }
    }
    try {
      await run('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: mirror })
    } catch {
      await run('git', ['fetch', '-q', 'origin', sha], { cwd: mirror, timeout: 600_000 })
    }
  })
  mirrorChains.set(mirror, work)
  await work
  return mirror
}

// One fresh checkout per attempt: `runAgent` removes it when the attempt ends,
// so two attempts must never share a directory.
export const materializeCheckout = async (
  bundle: Bundle,
  source: ExpectedCase['source'],
  dir: string,
  mirrorDir: string | undefined = mirrorRoot(),
): Promise<{ repo: string; dir: string; sha: string; cache: object }> => {
  const synthetic = source === 'simulated'
  const sha = synthetic ? bundle.baseSha : bundle.headSha
  const git = (args: string[], timeout = 120_000) => run('git', args, { cwd: dir, timeout })
  rmSync(dir, { recursive: true, force: true })
  if (mirrorDir) {
    const mirror = await ensureMirror(mirrorDir, bundle.repo, sha)
    await run('git', ['clone', '-q', '--shared', '--no-checkout', mirror, dir], { timeout: 300_000 })
    await git(['checkout', '-q', sha])
    if (synthetic) await commitSyntheticHead(bundle, dir)
    return { repo: bundle.repo, dir, sha: bundle.headSha, cache: {} }
  }
  await run('gh', ['repo', 'clone', bundle.repo, dir, '--', '--depth=1', '--no-checkout'], { timeout: 300_000 })
  await git(['fetch', '--depth=50', 'origin', sha])
  await git(['checkout', '-q', sha])
  if (synthetic) await commitSyntheticHead(bundle, dir)
  return { repo: bundle.repo, dir, sha: bundle.headSha, cache: {} }
}

// A case's checkout, built once per attempt. The caller owns the scratch root
// and removes it when the suite ends; `runAgent` removes the checkout inside it
// when the attempt ends.
export const buildCheckout = async (
  entry: ReviewCase,
  dir: string,
  mirrorDir: string | undefined = mirrorRoot(),
): Promise<World['checkouts']> => ({
  [entry.request.repo]: await materializeCheckout(entry.request, entry.case.source, dir, mirrorDir),
})

// Fetch every commit the selected cases need into the mirror, once, before the
// first case starts. A runner's token can expire mid-run (the delegate eval hit
// this), and a case that reaches GitHub after that fails only itself, so the
// workflow prefetches and the suite reads the mirror. Returns the repos that
// could not be fetched, for a warning rather than a crash.
export const prefetchMirrors = async (
  entries: ReviewCase[],
  mirrorDir: string | undefined = mirrorRoot(),
): Promise<string[]> => {
  if (!mirrorDir) return []
  const failed: string[] = []
  for (const entry of entries) {
    const bundle = entry.request
    const sha = entry.case.source === 'simulated' ? bundle.baseSha : bundle.headSha
    try {
      await ensureMirror(mirrorDir, bundle.repo, sha)
    } catch (error) {
      failed.push(`${bundle.repo}@${sha.slice(0, 7)}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
    }
  }
  return failed
}

// --- running the suite -------------------------------------------------------

export const PR_REVIEWER_EVAL_OPT_IN = 'PR_REVIEWER_EVAL=1'
export const prReviewerEvalEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.PR_REVIEWER_EVAL === '1'

// A subset is runnable so a short CI job or a local session does not have to pay
// for all 165 runs: `PR_REVIEWER_EVAL_CASES=a,b` narrows the ids,
// `PR_REVIEWER_EVAL_ATTEMPTS` overrides the three attempts per case (a case that
// runs once still fails on a wrong answer, it just cannot see a flake).
export const selectPrReviewerCases = (
  all: ReviewCase[],
  env: NodeJS.ProcessEnv = process.env,
): ReviewCase[] => {
  const ids = (env.PR_REVIEWER_EVAL_CASES ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
  return ids.length === 0 ? all : all.filter((entry) => ids.includes(entry.id))
}

export const prReviewerEvalAttempts = (env: NodeJS.ProcessEnv = process.env): number | undefined => {
  const raw = env.PR_REVIEWER_EVAL_ATTEMPTS
  if (raw === undefined || raw.trim() === '') return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`PR_REVIEWER_EVAL_ATTEMPTS must be a positive integer, got "${raw}"`)
  }
  return n
}

export const PR_REVIEWER_EVAL_CASES = 'PR_REVIEWER_EVAL_CASES'

// How many reviews run at once. A review is ~36 requests over ~2 minutes and the
// workload policy allows 1000 requests a minute, so 15 in flight is ~270 a
// minute: well inside the cap, and the whole 165-run corpus finishes in ~15
// minutes instead of ~108 one case at a time.
export const PR_REVIEWER_EVAL_CONCURRENCY = 15

export const prReviewerEvalConcurrency = (env: NodeJS.ProcessEnv = process.env): number => {
  const raw = env.PR_REVIEWER_EVAL_CONCURRENCY
  if (raw === undefined || raw.trim() === '') return PR_REVIEWER_EVAL_CONCURRENCY
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`PR_REVIEWER_EVAL_CONCURRENCY must be a positive integer, got "${raw}"`)
  }
  return n
}
