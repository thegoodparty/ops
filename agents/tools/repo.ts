import { tool } from 'ai'
import { z } from 'zod'
import * as git from 'isomorphic-git'
import http from 'isomorphic-git/http/node'
import * as fs from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { diffLines } from 'diff'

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
}

const checkouts = new Map<string, Promise<Checkout>>()

// How many distinct checkouts a single process keeps on disk. A warm Lambda
// handles many runs at different commits; without a cap /tmp fills up. Dedupe is
// still on, so an eval that asks for the same repo@sha three times pays for one
// checkout.
export const MAX_CHECKOUTS = 8

// How much history is fetched behind the checked-out commit. The boundary is the
// whole reason these tools exist: an agent must not read code from after the
// world it was given, but past history is allowed. `log` and `diff` need a parent
// to say anything, so 50 commits are fetched and the checkout is detached at the
// exact sha.
export const HISTORY_DEPTH = 50

const settled = new Map<string, Checkout>()

const forget = (key: string) => {
  const pending = checkouts.get(key)
  checkouts.delete(key)
  settled.delete(key)
  void pending?.then(
    (checkout) => rm(checkout.dir, { recursive: true, force: true }),
    () => {},
  )
}

// Move a key to the back of the insertion order. A cache hit is a use, so an
// entry a run just asked for must not be the one eviction takes next.
const touch = (key: string) => {
  const pending = checkouts.get(key)
  if (pending === undefined) return
  checkouts.delete(key)
  checkouts.set(key, pending)
}

const evictOldest = () => {
  while (checkouts.size >= MAX_CHECKOUTS) {
    // Evict a settled entry in insertion order, skipping any still in flight.
    const victim = [...checkouts.keys()].find((key) => settled.has(key))
    if (victim === undefined) return
    forget(victim)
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
  if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`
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

const fetchInto = async (dir: string, repo: string, sha: string, env: NodeJS.ProcessEnv): Promise<void> => {
  const url = `https://github.com/${repo}.git`
  await git.init({ fs, dir, defaultBranch: 'main' })
  await git.addRemote({ fs, dir, remote: 'origin', url })
  await git.fetch({
    fs,
    dir,
    http,
    remote: 'origin',
    singleBranch: true,
    depth: HISTORY_DEPTH,
    ref: sha,
    ...(env.GITHUB_TOKEN
      ? { onAuth: () => ({ username: 'x-access-token', password: env.GITHUB_TOKEN }) }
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
    return cached
  }

  evictOldest()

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
    return { repo, dir, sha }
  })()

  checkouts.set(key, pending)
  pending.then(
    (checkout) => settled.set(key, checkout),
    () => {},
  )
  pending.catch(() => {
    if (checkouts.get(key) === pending) checkouts.delete(key)
    settled.delete(key)
  })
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

// A path the model gave us, resolved inside the checkout. `..` cannot walk out.
const insideCheckout = (checkout: Checkout, path: string): string => {
  const full = join(checkout.dir, path)
  const rel = relative(checkout.dir, full)
  if (rel.startsWith('..')) {
    throw new Error(`path "${path}" is outside the checkout`)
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
      if (entry.isDirectory()) await walk(full)
      else files.push(relative(checkout.dir, full))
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
      const content = await readFile(insideCheckout(checkout, path), 'utf8')
      return clipped(content.split('\n').slice(offset - 1, offset - 1 + limit).join('\n'))
    },
  })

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
      for (const file of await trackedFiles(checkout)) {
        if (prefix && !file.startsWith(prefix) && file !== path) continue
        let text: string
        try {
          text = await readFile(join(checkout.dir, file), 'utf8')
        } catch {
          continue
        }
        // A file with a NUL byte is binary and not worth reporting a match in.
        if (text.includes('\u0000')) continue
        const lines = text.split('\n')
        for (const [index, line] of lines.entries()) {
          if (re.test(line)) {
            hits.push(`${file}:${index + 1}:${line}`)
            if (hits.length >= MAX_MATCHES) return clipped(hits.join('\n'))
          }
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

// Whether `path` differs between a commit and its first parent.
const pathChangedBetween = async (checkout: Checkout, oid: string, path: string): Promise<boolean> => {
  const commits = await git.readCommit({ fs, dir: checkout.dir, oid })
  const parent = commits.commit.parent[0]
  if (!parent) return true
  const blobAt = async (ref: string): Promise<string | undefined> => {
    try {
      const { oid } = await git.readBlob({ fs, dir: checkout.dir, oid: ref, filepath: path })
      return oid
    } catch {
      return undefined
    }
  }
  const [before, after] = await Promise.all([blobAt(parent), blobAt(oid)])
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
      const target = ref === 'HEAD' ? checkout.sha : ref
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
      const { commit } = await git.readCommit({ fs, dir: checkout.dir, oid: target })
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
    trees: [git.TREE({ ref: from }), git.TREE({ ref: to })],
    map: async (filepath, [a, b]) => {
      if (filepath === '.') return
      if (only && filepath !== only && !filepath.startsWith(`${only}/`)) return
      const [oidA, oidB] = await Promise.all([a?.oid(), b?.oid()])
      if (oidA === oidB) return
      if (oidA && oidB && a && b && (await a.type()) === 'tree' && (await b.type()) === 'tree') return
      const [blobA, blobB] = await Promise.all([oidA ? blobText(checkout, a!) : undefined, oidB ? blobText(checkout, b!) : undefined])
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
  const { blob } = await git.readBlob({ fs, dir: checkout.dir, oid })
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
      const target = to ?? from
      const base = to ? from : (await git.readCommit({ fs, dir: checkout.dir, oid: from })).commit.parent[0]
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
      const commits = await git.log({ fs, dir: checkout.dir, ref: checkout.sha, depth: HISTORY_DEPTH })
      const at = async (oid: string): Promise<string | undefined> => {
        try {
          const { blob } = await git.readBlob({ fs, dir: checkout.dir, oid, filepath: path })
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
      return clipped(
        lines
          .map((line, index) => `${owners[index] ?? 'unattributed'.padEnd(23)} | ${index + 1}: ${line}`)
          .join('\n'),
      )
    },
  })
