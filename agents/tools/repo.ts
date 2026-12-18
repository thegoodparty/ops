import { tool } from 'ai'
import { z } from 'zod'
import * as git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'
import * as fs from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { diffLines } from 'diff'
import vm from 'node:vm'
import { AsyncLocalStorage } from 'node:async_hooks'

// The code an agent reads, checked out deterministically before the loop runs
// and read with plain Node, no git binary and no shell.
//
// A checkout is the one thing every repo tool needs and the one thing worth doing
// once: `prepare` resolves the commit and fetches it, the tools then read the
// files on disk. An earlier version of this resolved commits inside the tools and
// shelled `gh` on every read, which made a run's cost a function of how curious
// the model was; another shelled `git` for every read, which meant the deployed
// Lambda needed a container image just to have the binary.
//
// `isomorphic-git` is pure JavaScript, so the fetch works in a stock Node Lambda.
// Everything after the fetch is Node's own `fs` and a diff function, which is
// both fast (a grep over omni is under a second) and something a test can drive
// without a subprocess.
//
// The commit a checkout is bound to is resolved by the agent's own `prepare`,
// because that is the only place that knows what the run is about: a bug report
// names an instant, a review names a commit, and both are "read the repo at one
// commit" from here down.

// The shape of a repo identity in an agent's input schema. `<owner>/<name>`,
// which is also the key a checkout is filed under.
export const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, 'expected <owner>/<name>')

// Full 40-char shas only: GitHub's fetch-by-id needs the whole object name, and a
// short sha would fail at fetch time with a confusing error.
export const commitSha = z.string().regex(/^[0-9a-f]{40}$/, 'expected a 40-character commit sha')

// A ref is a commit sha or a branch name here — nothing is ever handed to a
// shell, so a leading dash is not an injection risk the way it was with `git`,
// but it is still not a ref. Reject one so the model gets a clear error.
export const gitRef = z
  .string()
  .min(1)
  .refine((ref) => !/^[\s-]/.test(ref), 'expected a git ref, not an option')

export const MAX_BYTES = 40_000
export const MAX_MATCHES = 40

const clipped = (text: string): string =>
  text.length > MAX_BYTES ? `${text.slice(0, MAX_BYTES)}\n[truncated]` : text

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

const checkouts = new Map<string, Promise<Checkout>>()

// How many distinct checkouts a single process keeps on disk, and how large they
// may be together. A count alone is not enough: a monorepo checkout with a
// depth-50 `.git` pack is a few hundred MB, so a handful of them can fill a
// 2 GB /tmp before the count cap is reached. Dedupe is still on, so an eval that
// asks for the same repo@sha three times pays for one checkout.
export const MAX_CHECKOUTS = 8
export const MAX_CHECKOUT_BYTES = 600 * 1024 * 1024

const dirBytes = async (dir: string): Promise<number> => {
  let total = 0
  const walk = async (d: string) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name)
      if (entry.isDirectory()) await walk(full)
      else total += (await stat(full).catch(() => ({ size: 0 }))).size
    }
  }
  await walk(dir).catch(() => {})
  return total
}

// How much history is fetched behind the checked-out commit. The boundary is the
// whole reason these tools exist: an agent must not read code from after the
// world it was given, but past history is allowed. `log` and `diff` need a parent
// to say anything, so 50 commits are fetched and the checkout is detached at the
// exact sha.
export const HISTORY_DEPTH = 50

const settled = new Map<string, Checkout>()

// Checkouts a live run is holding. A run that fetches A, B and C can push the
// total over the byte cap while fetching C — and evicting A would leave every
// later tool call reading a deleted directory. So each run has a scope: the
// checkouts it asks for while inside it are pinned, eviction skips pinned ones,
// and the pin is dropped when the scope ends.
//
// AsyncLocalStorage rather than an explicit list because `prepare` fetches its
// checkouts and the loop reads them in different places; the scope is the one
// thing that covers both without threading a handle through every call.
const runScopes = new AsyncLocalStorage<Set<string>>()
const pins = new Map<string, number>()

export const withRunCheckouts = async <T>(body: () => Promise<T>): Promise<T> => {
  const pinned = new Set<string>()
  try {
    return await runScopes.run(pinned, body)
  } finally {
    // Decrement, not delete: two concurrent runs (an eval's attempts) can hold
    // the same repo@sha, and the first to finish must not unpin it for the other.
    for (const key of pinned) {
      const count = (pins.get(key) ?? 1) - 1
      if (count > 0) pins.set(key, count)
      else pins.delete(key)
    }
  }
}

const pin = (key: string) => {
  const scope = runScopes.getStore()
  if (!scope || scope.has(key)) return
  scope.add(key)
  pins.set(key, (pins.get(key) ?? 0) + 1)
}

const evictable = (key: string): boolean => settled.has(key) && !pins.has(key)

// Drop an entry and delete its directory. Awaited so a caller that evicts to
// free space waits for the space; the fire-and-forget version left the bytes on
// disk while the next fetch already needed the room.
const forget = async (key: string): Promise<void> => {
  const pending = checkouts.get(key)
  checkouts.delete(key)
  settled.delete(key)
  if (pending) {
    await pending.then(
      (checkout) => rm(checkout.dir, { recursive: true, force: true }),
      () => {},
    )
  }
}

// Move a key to the back of the insertion order. A cache hit is a use, so an
// entry a run just asked for must not be the one eviction takes next.
const touch = (key: string) => {
  const pending = checkouts.get(key)
  if (pending === undefined) return
  checkouts.delete(key)
  checkouts.set(key, pending)
}

const evictOldest = async () => {
  while (checkouts.size > MAX_CHECKOUTS) {
    // Evict a settled, unpinned entry in insertion order, skipping any still in
    // flight and any a live run holds.
    const victim = [...checkouts.keys()].find(evictable)
    if (victim === undefined) return
    await forget(victim)
  }
}

// Drop the oldest settled checkouts until the total on disk is under the cap.
const evictToBytes = async () => {
  let total = 0
  for (const checkout of settled.values()) total += await dirBytes(checkout.dir)
  while (total > MAX_CHECKOUT_BYTES) {
    const victim = [...checkouts.keys()].find(evictable)
    if (victim === undefined) return
    const entry = settled.get(victim)
    if (entry) total -= await dirBytes(entry.dir)
    // `dirBytes` is a recursive walk that yields; a concurrent run can have
    // pinned this checkout in the meantime. Re-check before deleting, or the pin
    // is for nothing.
    if (!evictable(victim)) continue
    await forget(victim)
  }
}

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
// a test passes its own so the cache can be exercised without the network.
export type FetchDir = (dir: string, repo: string, sha: string, env: NodeJS.ProcessEnv) => Promise<void>

// Bounded because a stalled fetch would hang `prepare` until the Lambda kills
// the invocation, leaving no failure record. `git.fetch` has no signal of its
// own, so the http client is wrapped: every request it makes carries the
// timeout, and the abort surfaces as a rejected fetch, which `prepare` reports
// as a failed run.
export const FETCH_TIMEOUT_MS = 180_000

const httpWithTimeout = (ms: number) => ({
  request: (req: Parameters<typeof http.request>[0]) =>
    http.request({ ...req, signal: AbortSignal.timeout(ms) }),
})

const fetchInto = async (dir: string, repo: string, sha: string, env: NodeJS.ProcessEnv): Promise<void> => {
  const url = `https://github.com/${repo}.git`
  await git.init({ fs, dir, defaultBranch: 'main' })
  await git.addRemote({ fs, dir, remote: 'origin', url })
  await git.fetch({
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
  })
  await git.checkout({ fs, dir, ref: sha, force: true })
}

// A checkout at one commit, with its recent past, written to disk.
export const checkoutAt = async (
  repo: string,
  sha: string,
  env: NodeJS.ProcessEnv = process.env,
  fetch: FetchDir = fetchInto,
): Promise<Checkout> => {
  const key = `${repo}@${sha}`
  const cached = checkouts.get(key)
  if (cached) {
    touch(key)
    pin(key)
    return cached
  }

  // Register the fetch before any await, so a concurrent call for the same key
  // finds this promise and dedupes instead of starting a second fetch whose
  // directory nothing would ever evict. Eviction runs after, and only touches
  // settled entries, so it cannot evict this one.
  const pending = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-repo-'))
    try {
      await fetch(dir, repo, sha, env)
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw new Error(
        `could not check out ${repo} at ${sha}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return { repo, dir, sha, cache: {} }
  })()

  checkouts.set(key, pending)
  // A checkout this run asks for is pinned for the run's lifetime, so eviction
  // cannot delete it while the run is still reading it.
  pin(key)
  pending.then(
    (checkout) => settled.set(key, checkout),
    () => {},
  )
  pending.catch(() => {
    if (checkouts.get(key) === pending) checkouts.delete(key)
    settled.delete(key)
  })
  await evictOldest()
  await evictToBytes()
  return pending
}

// The checkouts a run was given, keyed by repo. A tool call names the repo it
// wants, because a run can hold more than one and the model should say which.
export type Checkouts = Record<string, Checkout>

const describe = (key: string, checkouts: Checkouts) => {
  const checkout = checkouts[key]
  if (!checkout) {
    throw new Error(
      `no checkout for repo "${key}". This run has: ${Object.keys(checkouts).join(', ') || '(none)'}.`,
    )
  }
  return checkout
}

const repoRef = (checkouts: Checkouts) =>
  z.enum(Object.keys(checkouts) as [string, ...string[]])

// Resolve a ref the model wrote to a full commit sha in this checkout.
//
// `HEAD` maps to the checked-out commit, `~N` walks first parents, and a short
// id is expanded. Nothing here hands a string to a shell: `gitRef` already
// refused a leading dash, and this only ever compares or walks.
export const resolveCommit = async (checkout: Checkout, ref: string): Promise<string> => {
  if (ref === 'HEAD') return checkout.sha
  const tilde = ref.match(/^(.+?)(~\d*)?$/)
  const base = tilde?.[1] ?? ref
  const steps = tilde?.[2] ? Number(tilde[2].slice(1) || 1) : 0
  // A full sha or an unambiguous prefix resolves by oid; a branch or tag name
  // resolves as a ref. Both are only looked up, never handed to a shell.
  let resolved: string | undefined = await git
    .expandOid({ fs, dir: checkout.dir, cache: checkout.cache, oid: base })
    .catch(() => undefined)
  if (!resolved) {
    resolved = await git.resolveRef({ fs, dir: checkout.dir, ref: base }).catch(() => undefined)
  }
  if (!resolved) {
    throw new Error(`could not resolve "${ref}" in ${checkout.repo} at ${checkout.sha.slice(0, 12)}`)
  }
  for (let i = 0; i < steps; i++) {
    const { commit } = await git.readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid: resolved })
    const parent = commit.parent[0]
    if (!parent) throw new Error(`"${ref}" walks past the root commit`)
    resolved = parent
  }
  return resolved
}

// A path the model gave us, resolved inside the checkout. `..` cannot walk out,
// and a symlink committed to the repo cannot carry the read outside either:
// `readFile` follows links, and isomorphic-git writes a committed symlink as a
// real one, so a link to /proc/self/environ would otherwise read the Lambda's
// environment.
const insideCheckout = async (checkout: Checkout, path: string): Promise<string> => {
  const full = join(checkout.dir, path)
  const rel = relative(checkout.dir, full)
  if (rel.startsWith('..')) {
    throw new Error(`path "${path}" is outside the checkout`)
  }
  const [realRoot, realTarget] = await Promise.all([
    realpath(checkout.dir),
    realpath(full).catch(() => full),
  ])
  if (relative(realRoot, realTarget).startsWith('..')) {
    throw new Error(`path "${path}" escapes the checkout through a symlink`)
  }
  return full
}

// Every file in the checkout, minus `.git`. Read from disk once per wall-clock
// minute so a model that globs five times does not walk the tree five times.
const fileCache = new Map<string, { at: number; files: string[] }>()
const FILE_CACHE_MS = 60_000

const trackedFiles = async (checkout: Checkout): Promise<string[]> => {
  const cached = fileCache.get(checkout.dir)
  if (cached && Date.now() - cached.at < FILE_CACHE_MS) return cached.files
  const files: string[] = []
  const walk = async (dir: string) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full)
        continue
      }
      // Only regular files. A committed symlink is listed as a file by the
      // dirent and followed by `readFile`, so grep/glob must not see it.
      if (entry.isFile()) files.push(relative(checkout.dir, full))
    }
  }
  await walk(checkout.dir)
  files.sort()
  fileCache.set(checkout.dir, { at: Date.now(), files })
  return files
}

export const readFileTool = (checkouts: Checkouts) =>
  tool({
    description:
      'Read a repo-relative file at the checked-out commit. Lines are one-based; use offset and limit for a large file.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      path: z.string(),
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(2_000).optional(),
    }),
    execute: async ({ repo, path, offset = 1, limit = 2_000 }) => {
      const checkout = describe(repo, checkouts)
      const content = await readFile(await insideCheckout(checkout, path), 'utf8')
      return clipped(content.split('\n').slice(offset - 1, offset - 1 + limit).join('\n'))
    },
  })

// One budget for the regex work in a whole grep, not one per file: a pattern that
// backtracks on every file would otherwise cost that budget per file. Only the
// time spent inside `matchLines` is charged — file reads and VM setup are not
// the regex, and a large checkout would otherwise spend the budget on I/O and
// then fail a harmless pattern on a one-millisecond timeout.
export const GREP_BUDGET_MS = 5_000

const matchLines = (re: RegExp, lines: string[], budgetMs: number): number[] => {
  const context = vm.createContext({ re, lines, hits: [] as number[] })
  vm.runInContext(
    'for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hits.push(i)',
    context,
    { timeout: budgetMs },
  )
  return vm.runInContext('hits', context) as number[]
}

export const grepTool = (checkouts: Checkouts) =>
  tool({
    description:
      'Search tracked files at the checked-out commit with a regular expression. Returns path, line and text.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      pattern: z.string().min(1),
      path: z.string().optional(),
    }),
    execute: async ({ repo, pattern, path }) => {
      const checkout = describe(repo, checkouts)
      const re = new RegExp(pattern)
      const prefix = path ? (path.endsWith('/') ? path : `${path}/`) : ''
      const hits: string[] = []
      let spent = 0
      for (const file of await trackedFiles(checkout)) {
        if (prefix && !file.startsWith(prefix) && file !== path) continue
        const remaining = GREP_BUDGET_MS - spent
        if (remaining <= 0) {
          return clipped(`${hits.join('\n')}\n[stopped: the regex used its ${GREP_BUDGET_MS}ms budget]`.trim())
        }
        let text: string
        try {
          text = await readFile(join(checkout.dir, file), 'utf8')
        } catch {
          continue
        }
        // A file with a NUL byte is binary and not worth reporting a match in.
        if (text.includes('\u0000')) continue
        const lines = text.split('\n')
        // The match runs through `vm.runInContext` with a timeout. JavaScript's
        // regex engine backtracks, so `^(a+)+$` blocks the event loop and the
        // run's abort signal cannot fire while it is blocked. The host context
        // interrupts a script that exceeds its timeout, in the same thread.
        let matched: number[]
        const started = Date.now()
        try {
          matched = matchLines(re, lines, remaining)
        } catch (error) {
          if ((error as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            // Keep what was already found: the earlier files did match.
            const note = `the pattern did not finish within the time budget; simplify it (avoid nested quantifiers like (a+)+)`
            return clipped([...hits, note].join('\n'))
          }
          throw error
        }
        spent += Date.now() - started
        for (const index of matched) {
          hits.push(`${file}:${index + 1}:${lines[index]}`)
          if (hits.length >= MAX_MATCHES) return clipped(hits.join('\n'))
        }
      }
      return clipped(hits.join('\n'))
    },
  })

export const globTool = (checkouts: Checkouts) =>
  tool({
    description: 'List tracked file paths at the checked-out commit matching a glob, for example **/package.json.',
    inputSchema: z.object({ repo: repoRef(checkouts), pattern: z.string().min(1) }),
    execute: async ({ repo, pattern }) => {
      const checkout = describe(repo, checkouts)
      const { matchesGlob } = await import('node:path')
      return (await trackedFiles(checkout)).filter((file) => matchesGlob(file, pattern)).slice(0, 200)
    },
  })

export const logTool = (checkouts: Checkouts) =>
  tool({
    description:
      'Commit history at the checked-out commit, newest first, bounded to the last 50 commits. Nothing newer than the checked-out commit is reachable.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      path: z.string().optional(),
      maxCount: z.number().int().min(1).max(50).optional(),
    }),
    execute: async ({ repo, path, maxCount = 20 }) => {
      const checkout = describe(repo, checkouts)
      // With a path, walk the whole fetched history before capping the result:
      // `git log -n N -- path` stops after N *matching* commits, and limiting
      // the walk to N first would answer "no history" for a file the last N
      // commits did not touch.
      const entries = await git.log({
        fs,
        dir: checkout.dir,
        cache: checkout.cache,
        ref: checkout.sha,
        depth: path ? HISTORY_DEPTH : maxCount,
      })
      const lines: string[] = []
      for (const entry of entries) {
        if (lines.length >= maxCount) break
        if (path) {
          // `log -- path` only keeps commits that touched the path. Compare the
          // blob id of the path between this commit and its parent.
          const changed = await pathChangedBetween(checkout, entry.oid, path)
          if (!changed) continue
        }
        const { commit } = entry
        lines.push(
          `${entry.oid.slice(0, 12)} ${commit.committer.timestamp ? new Date(commit.committer.timestamp * 1000).toISOString() : ''} ${commit.message.split('\n')[0]}`.trim(),
        )
      }
      return clipped(lines.join('\n'))
    },
  })

// Whether `path` differs between a commit and its first parent. A directory is
// compared by the list of its files, since `readBlob` only reads files and would
// otherwise report "unchanged" for every commit that touched something in it.
const pathChangedBetween = async (checkout: Checkout, oid: string, path: string): Promise<boolean> => {
  const commits = await git.readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid })
  const parent = commits.commit.parent[0]
  if (!parent) return true
  // The parent may be older than the fetched window (a depth-50 fetch stops
  // mid-history). Compare against an object we do not have would report the
  // boundary commit as touching every path, so treat its parent as unknown and
  // report "unchanged" — the commit is not in the fetched history's changes.
  const parentKnown = await git
    .readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid: parent })
    .then(() => true, () => false)
  if (!parentKnown) return false
  const dir = path.replace(/\/+$/, '')
  const stateAt = async (ref: string): Promise<string> => {
    try {
      const { oid } = await git.readBlob({ fs, dir: checkout.dir, cache: checkout.cache, oid: ref, filepath: dir })
      return `file:${oid}`
    } catch {
      // Not a file. A directory's whole content is one tree oid, so `readTree`
      // answers "did this directory change" in one call — a `walk` over the repo
      // per commit would be a full-tree walk of a monorepo times the history.
      try {
        const { oid } = await git.readTree({ fs, dir: checkout.dir, cache: checkout.cache, oid: ref, filepath: dir })
        return `dir:${oid}`
      } catch {
        return 'absent'
      }
    }
  }
  const [before, after] = await Promise.all([stateAt(parent), stateAt(oid)])
  return before !== after
}

export const showTool = (checkouts: Checkouts) =>
  tool({
    description:
      'The patch the checked-out commit introduced, or a file at a given ref. The fastest way to learn what a fix changed.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      ref: gitRef.optional(),
      path: z.string().optional(),
    }),
    execute: async ({ repo, ref = 'HEAD', path }) => {
      const checkout = describe(repo, checkouts)
      const target = await resolveCommit(checkout, ref)
      if (path) {
        // Read the file at `target`, not from the working tree: a `ref` here is
        // the point of the call, and a ref that resolved to the checked-out
        // commit would return the same bytes for both sides of a comparison.
        const { blob } = await git.readBlob({
          fs,
          dir: checkout.dir,
          oid: target,
          filepath: path,
        })
        return clipped(Buffer.from(blob).toString('utf8'))
      }
      const { commit } = await git.readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid: target })
      const message = commit.message
      const parent = commit.parent[0]
      const patch = parent ? await diffTree(checkout, parent, target) : '(root commit)'
      return clipped(`${message}\n\n${patch}`)
    },
  })

// A unified-ish diff between two commits: for every changed path, its old and
// new lines. Uses the `diff` package for the line comparison rather than a
// hand-rolled algorithm. `only` limits the diff to one path (or a path prefix).
const diffTree = async (checkout: Checkout, from: string, to: string, only?: string): Promise<string> => {
  const changes: { path: string; before?: string; after?: string }[] = []
  await git.walk({
    fs,
    dir: checkout.dir,
    cache: checkout.cache,
    trees: [git.TREE({ ref: from }), git.TREE({ ref: to })],
    map: async (filepath, [a, b]) => {
      // `walk`'s map prunes a subtree only on `null`; `undefined` still descends.
      // Every return below is deliberate about which one it means.
      if (filepath === '.') return
      // Normalise a trailing slash: `path: 'agents/tools/'` would otherwise
      // become `agents/tools//`, no file matches, and the diff reads as "no
      // changes" for a directory that did change.
      const dir = only?.replace(/\/+$/, '')
      if (dir && filepath !== dir && !filepath.startsWith(`${dir}/`)) {
        // An ancestor of the filter must still be walked through to reach it;
        // anything else outside it is pruned.
        return dir.startsWith(`${filepath}/`) ? undefined : null
      }
      const [oidA, oidB] = await Promise.all([a?.oid(), b?.oid()])
      // Identical in both trees: neither a changed file nor a changed subtree,
      // so there is nothing below it to look at.
      if (oidA === oidB) return null
      const [typeA, typeB] = await Promise.all([a?.type(), b?.type()])
      // A directory is not a change of its own: its files are walked separately.
      // A tree that exists on only one side (an added or removed directory)
      // would otherwise be handed to `readBlob` and throw, so descend — its
      // files appear as added or deleted entries of their own.
      if (typeA === 'tree' || typeB === 'tree') return
      const [blobA, blobB] = await Promise.all([
        typeA ? blobText(checkout, a!) : undefined,
        typeB ? blobText(checkout, b!) : undefined,
      ])
      changes.push({ path: filepath, before: blobA, after: blobB })
    },
  })
  const out: string[] = []
  for (const change of changes.sort((x, y) => x.path.localeCompare(y.path))) {
    out.push(`--- ${change.path}`)
    if (change.before !== undefined && change.after !== undefined) {
      for (const part of diffLines(change.before, change.after)) {
        const prefix = part.added ? '+' : part.removed ? '-' : ' '
        for (const line of part.value.replace(/\n$/, '').split('\n')) out.push(`${prefix}${line}`)
      }
    } else if (change.after !== undefined) {
      out.push('(added)')
    } else {
      out.push('(deleted)')
    }
  }
  return out.join('\n')
}

const blobText = async (checkout: Checkout, entry: { oid: () => Promise<string> }): Promise<string> => {
  const oid = await entry.oid()
  const { blob } = await git.readBlob({ fs, dir: checkout.dir, cache: checkout.cache, oid })
  return Buffer.from(blob).toString('utf8')
}

export const diffTool = (checkouts: Checkouts) =>
  tool({
    description: 'Changes between two refs, or a commit against its parent when only one is given.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      from: gitRef,
      to: gitRef.optional(),
      path: z.string().optional(),
    }),
    execute: async ({ repo, from, to, path }) => {
      const checkout = describe(repo, checkouts)
      const target = await resolveCommit(checkout, to ?? from)
      const base = to
        ? await resolveCommit(checkout, from)
        : (await git.readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid: target })).commit.parent[0]
      if (!base) return clipped('(root commit, nothing to diff against)')
      return clipped(await diffTree(checkout, base, target, path))
    },
  })

// Line-level blame over the fetched history. Not a perfect `git blame`: it walks
// the commits newest-first and attributes each line to the first commit where
// that exact text appears, so a line that was moved reports the move. That is
// enough to answer "who last touched this" for a recent change, which is what a
// bounded history can honestly offer; anything older reports as unattributed.
export const blameTool = (checkouts: Checkouts) =>
  tool({
    description:
      'Which of the last 50 commits last changed each line of a file. A line older than the fetched history reports as unattributed.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      path: z.string(),
    }),
    execute: async ({ repo, path }) => {
      const checkout = describe(repo, checkouts)
      const commits = await git.log({ fs, dir: checkout.dir, cache: checkout.cache, ref: checkout.sha, depth: HISTORY_DEPTH })
      const at = async (oid: string): Promise<string | undefined> => {
        try {
          const { blob } = await git.readBlob({ fs, dir: checkout.dir, cache: checkout.cache, oid, filepath: path })
          return Buffer.from(blob).toString('utf8')
        } catch {
          return undefined
        }
      }
      const head = await at(checkout.sha)
      if (head === undefined) return `${path} does not exist at the checked-out commit`
      const lines = head.split('\n')
      const owners: (string | undefined)[] = new Array(lines.length).fill(undefined)
      // Walk newest to oldest. A line is attributed to the OLDEST commit in the
      // unbroken run that still contains it, and stops being tracked the first
      // time a commit does not have it — so a line added at HEAD is HEAD's, and
      // one that was present throughout the fetched history stays unattributed
      // because the commit that introduced it is older than the window.
      const alive = lines.map(() => true)
      for (const entry of commits) {
        const text = await at(entry.oid)
        const seen = text === undefined ? new Set<string>() : new Set(text.split('\n'))
        const label = `${entry.oid.slice(0, 12)} ${entry.commit.committer.timestamp ? new Date(entry.commit.committer.timestamp * 1000).toISOString().slice(0, 10) : ''}`
        for (const [index, line] of lines.entries()) {
          if (!alive[index]) continue
          if (!seen.has(line)) {
            alive[index] = false
            continue
          }
          owners[index] = label
        }
      }
      // A line still alive at the oldest fetched commit was there before the
      // window: the commit that introduced it is not in the history we have, so
      // it is unattributed rather than owned by the boundary commit. That
      // commit is the shallow root, so it exists only when the window is
      // truncated.
      const oldest = commits[commits.length - 1]
      if (oldest) {
        const { commit } = await git.readCommit({ fs, dir: checkout.dir, cache: checkout.cache, oid: oldest.oid })
        if (commit.parent.length > 0) {
          for (const [index, still] of alive.entries()) {
            if (still) owners[index] = undefined
          }
        }
      }
      return clipped(
        lines
          .map((line, index) => `${owners[index] ?? 'unattributed'.padEnd(23)} | ${index + 1}: ${line}`)
          .join('\n'),
      )
    },
  })
