import { z } from 'zod'
import * as git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The repository an agent reads, checked out deterministically before the loop
// runs.
//
// A checkout is the one thing every shell command needs and the one thing worth
// doing once: `prepare` resolves the commit and fetches it, and the sandbox then
// mounts it (docker) or clones it (AgentCore). The commit a checkout is bound to
// is resolved by the agent's own `prepare`, because that is the only place that
// knows what the run is about: a bug report names an instant, a review names a
// commit, and both are "read the repo at one commit" from here down.
//
// `isomorphic-git` is pure JavaScript, so the fetch works in a stock Node Lambda
// and in an eval process with no git binary on the path.

// The shape of a repo identity in an agent's input schema. `<owner>/<name>`,
// which is also the key a checkout is filed under.
export const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, 'expected <owner>/<name>')

// Full 40-char shas only: GitHub's fetch-by-id needs the whole object name, and a
// short sha would fail at fetch time with a confusing error.
export const commitSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a 40-character commit sha')

// A repo, checked out at one commit, in a directory the agent's tools read.
export type Checkout = {
  // The repo, as `<owner>/<name>`. It is also the path the agent sees it under, so
  // a prompt can say "the code is in ./thegoodparty/omni" and mean it.
  repo: string
  // Absolute path on disk.
  dir: string
  // The commit the working tree is at. Every tool answers as of this.
  sha: string
  // isomorphic-git's own cache, kept for the life of the checkout. Without it
  // every read re-reads the pack index and reloads the pack, which on a
  // monorepo is a few hundred MB per call. Optional so a hand-built test
  // checkout need not make one.
  cache?: object
}

// How much history is fetched behind the checked-out commit. The boundary is the
// whole reason these tools exist: an agent must not read code from after the
// world it was given, but past history is allowed. `log` and `diff` need a parent
// to say anything, so 50 commits are fetched and the checkout is detached at the
// exact sha.
export const HISTORY_DEPTH = 50

// The commit that was the default branch's tip at an instant.
//
// GitHub's `until` filters by committer date and returns newest first, so this is
// the newest commit *dated* at or before the instant. That is an approximation of
// "what `main` was then": a commit authored earlier but merged later still passes
// the filter, because no REST endpoint answers branch membership at a time. For a
// case pinned within a day of the incident it does not change a verdict, and the
// error is always toward showing code that is slightly too new rather than too
// old.
//
// Unauthenticated: the REST API is read over `fetch` with no shell and no `gh`
// binary. A rate-limited call fails the run rather than silently returning the
// wrong commit.
export const refAt = async (
  repo: string,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'goodparty-ops-agents',
  }
  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN
  if (token) headers.authorization = `Bearer ${token}`
  const url = `https://api.github.com/repos/${repo}/commits?per_page=1&until=${encodeURIComponent(instant)}`
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(60_000) })
  if (!response.ok) {
    throw new Error(`could not read ${repo} at ${instant}: GitHub answered ${response.status}`)
  }
  const commits = (await response.json()) as { sha?: string }[]
  const sha = commits[0]?.sha
  if (!sha) {
    throw new Error(
      `no commit on ${repo}'s default branch is dated at or before ${instant}. The case predates the repo's reachable history.`,
    )
  }
  return sha
}

// How a checkout is fetched. Production fetches over HTTPS with isomorphic-git;
// a test passes its own so the fetch can be driven without the network.
export type FetchDir = (dir: string, repo: string, sha: string, env: NodeJS.ProcessEnv) => Promise<void>

// Bounded because a stalled fetch would hang `prepare` until the Lambda kills
// the invocation, leaving no failure record. The guarantee is the race in
// `withTimeout`: it bounds the whole `git.fetch` call, not a single request, so a
// body that stalls after the headers are covered too. The http wrapper is kept
// as well so a stuck request can still be aborted at the socket.
export const FETCH_TIMEOUT_MS = 180_000

const httpWithTimeout = (ms: number) => ({
  request: (req: Parameters<typeof http.request>[0]) =>
    http.request({ ...req, signal: AbortSignal.timeout(ms) }),
})

// Rejects with `message` if `promise` has not settled in `ms`. The timer is
// cleared on settle, so it neither fires after the promise has answered nor
// keeps the process alive beyond the bound it was given.
export const withTimeout = <T>(promise: Promise<T>, ms: number, message: string): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })

export const fetchInto = async (dir: string, repo: string, sha: string, env: NodeJS.ProcessEnv): Promise<void> => {
  const url = `https://github.com/${repo}.git`
  await git.init({ fs, dir, defaultBranch: 'main' })
  await git.addRemote({ fs, dir, remote: 'origin', url })
  await withTimeout(
    git.fetch({
      fs,
      dir,
      http: httpWithTimeout(FETCH_TIMEOUT_MS),
      remote: 'origin',
      singleBranch: true,
      depth: HISTORY_DEPTH,
      ref: sha,
      ...((env.GITHUB_TOKEN ?? env.GH_TOKEN)
        ? { onAuth: () => ({ username: 'x-access-token', password: (env.GITHUB_TOKEN ?? env.GH_TOKEN)! }) }
        : {}),
    }),
    FETCH_TIMEOUT_MS,
    `fetching ${repo} timed out after ${FETCH_TIMEOUT_MS}ms`,
  )
  await git.checkout({ fs, dir, ref: sha, force: true })
}

// A checkout at one commit, with its recent past, written to a fresh directory.
//
// Fresh every time: nothing is cached between runs and nothing is shared between
// one run's fetches. `runAgent` deletes the directory when the run ends, so the
// only lifetime to reason about is one run's — no cap, no eviction and no
// pinning. What that costs is a second fetch of the same commit when an eval's
// three attempts run together, which is a few seconds against a process-wide
// cache that had to be told which directories were still in use.
// Every directory a run's `checkoutAt` calls made, so a run that fails between
// `prepare` and its `finally` — a `prepare` that checks out one repo and then
// throws on the next — still removes what it made. Ambient rather than passed
// through, because `prepare` is ordinary agent code that calls `checkoutAt`
// with no cleanup hook of its own, and concurrent runs must not see each
// other's directories.
const runCheckouts = new AsyncLocalStorage<Set<string>>()

// Runs `fn` with a scoped list of the directories `checkoutAt` creates inside
// it, and removes them if `fn` throws. A successful call leaves them in place:
// the run that owns them deletes them when it ends.
export const withCheckoutCleanup = async <T>(fn: () => Promise<T> | T): Promise<T> => {
  const dirs = new Set<string>()
  try {
    return await runCheckouts.run(dirs, async () => fn())
  } catch (error) {
    for (const dir of dirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    throw error
  }
}

export const checkoutAt = async (
  repo: string,
  sha: string,
  env: NodeJS.ProcessEnv = process.env,
  fetch: FetchDir = fetchInto,
): Promise<Checkout> => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-repo-'))
  runCheckouts.getStore()?.add(dir)
  try {
    await fetch(dir, repo, sha, env)
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw new Error(
      `could not check out ${repo} at ${sha}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return { repo, dir, sha, cache: {} }
}

// Delete the directories a run's checkouts were fetched into. Called when the
// run ends, whether it answered or failed.
export const removeCheckouts = async (
  checkouts: Record<string, { dir: string }> | undefined,
): Promise<void> => {
  for (const checkout of Object.values(checkouts ?? {})) {
    await rm(checkout.dir, { recursive: true, force: true }).catch(() => {})
  }
}

// The checkouts a run was given, keyed by repo. A sandbox names the repo it
// wants, because a run can hold more than one.
export type Checkouts = Record<string, Checkout>
