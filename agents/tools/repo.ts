import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchesGlob } from 'node:path'

// A review's diff, when it is too large to inline. Written into the checkout so
// the agent reads it with the same tools as any other file, rather than being
// handed a special case in a prompt.
export const REVIEW_DIFF_PATH = '.agent-review.diff'

// The code an agent reads, checked out deterministically before the loop runs.
//
// A checkout is the one thing every repo tool needs and the one thing worth doing
// once: `prepare` resolves the commit and fetches it, the tools then read the
// working tree with plain git. An earlier version of this resolved commits inside
// the tools and shelled `gh` on every read, which made a run's cost a function of
// how curious the model was.
//
// The commit a checkout is bound to is resolved by the agent's own `prepare`,
// because that is the only place that knows what the run is about: a bug report
// names an instant, a review names a commit, and both are "read the repo at one
// commit" from here down.

const execFileAsync = promisify(execFile)

// The shape of a repo identity in an agent's input schema. `<owner>/<name>`,
// which is also the key a checkout is filed under.
export const repoName = z
  .string()
  .regex(/^[\w.-]+\/[\w.-]+$/, 'expected <owner>/<name>')

export const commitSha = z.string().regex(/^[0-9a-f]{7,40}$/, 'expected a commit sha')

export const MAX_BYTES = 40_000
export const MAX_MATCHES = 40

export const git = async (
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeout?: number,
): Promise<string> => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  })
  return stdout
}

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

// The commit that was the default branch's tip at an instant.
//
// GitHub's `until` filters by committer date and returns newest first, so this is
// the newest commit *dated* at or before the instant. That is an approximation of
// "what `main` was then": a commit authored earlier but merged later still passes
// the filter, because no REST endpoint answers branch membership at a time. For a
// case pinned within a day of the incident it does not change a verdict, and the
// error is always toward showing code that is slightly too new rather than too
// old.
export const refAt = async (
  repo: string,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const { stdout } = await execFileAsync(
    'gh',
    ['api', `repos/${repo}/commits?per_page=1&until=${encodeURIComponent(instant)}`, '--jq', '.[].sha'],
    { env, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  )
  const sha = stdout.trim().split('\n')[0]
  if (!sha) {
    throw new Error(
      `no commit on ${repo}'s default branch is dated at or before ${instant}. The case predates the repo's reachable history.`,
    )
  }
  return sha
}

// A shallow checkout at exactly one commit, with no other object in the store.
//
// Shallow and single-commit on purpose: an agent that can walk history can read a
// commit after the world it was given, and the boundary is the whole reason these
// tools exist. `git log` still works within the commit's own tree.
export const checkoutAt = async (
  repo: string,
  sha: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Checkout> => {
  const key = `${repo}@${sha}`
  const cached = checkouts.get(key)
  if (cached) return cached

  const pending = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-repo-'))
    try {
      await execFileAsync('git', ['init', '--quiet', dir], { env })
      await execFileAsync('git', ['remote', 'add', 'origin', `https://github.com/${repo}.git`], { cwd: dir, env })
      await execFileAsync('git', ['fetch', '--depth', '1', 'origin', sha], { cwd: dir, env, timeout: 180_000 })
      await execFileAsync('git', ['checkout', '--quiet', '--detach', '--force', 'FETCH_HEAD'], { cwd: dir, env })
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw new Error(
        `could not check out ${repo} at ${sha}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return { repo, dir, sha }
  })()

  checkouts.set(key, pending)
  return pending
}

// The checkouts a run was given, keyed by repo. A tool call names the repo it
// wants, because a run can hold more than one and the model should say which.
export type Checkouts = Record<string, Checkout>

const repoRoot = (checkout: Checkout) => {
  const run = (...args: string[]) => git(checkout.dir, ['--literal-pathspecs', ...args])
  return { ...checkout, run }
}

const describe = (key: string, checkouts: Checkouts) => {
  const checkout = checkouts[key]
  if (!checkout) {
    throw new Error(
      `no checkout for repo "${key}". This run has: ${Object.keys(checkouts).join(', ') || '(none)'}.`,
    )
  }
  return repoRoot(checkout)
}

const repoRef = (checkouts: Checkouts) =>
  z.enum(Object.keys(checkouts) as [string, ...string[]])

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
      const root = describe(repo, checkouts)
      const content = await root.run('show', `HEAD:${path}`)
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
      const root = describe(repo, checkouts)
      try {
        const out = await root.run('grep', '-n', '-I', '--no-color', '-E', '-e', pattern, 'HEAD', '--', ...(path ? [path] : []))
        return clipped(
          out
            .split('\n')
            .filter(Boolean)
            .slice(0, MAX_MATCHES)
            .map((line) => line.replace(/^HEAD:/, ''))
            .join('\n'),
        )
      } catch (error) {
        // git grep exits 1 when nothing matched, which is an answer.
        if ((error as { code?: number }).code === 1) return ''
        throw error
      }
    },
  })

export const globTool = (checkouts: Checkouts) =>
  tool({
    description: 'List tracked file paths at the checked-out commit matching a glob, for example **/package.json.',
    inputSchema: z.object({ repo: repoRef(checkouts), pattern: z.string().min(1) }),
    execute: async ({ repo, pattern }) => {
      const root = describe(repo, checkouts)
      const all = (await root.run('ls-tree', '-r', '--name-only', '-z', 'HEAD')).split('\0')
      return all.filter((path) => path && matchesGlob(path, pattern)).slice(0, 200)
    },
  })

export const logTool = (checkouts: Checkouts) =>
  tool({
    description: 'Commit history at the checked-out commit, newest first. Reachable history is one commit, so use it for what that commit changed.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      path: z.string().optional(),
      maxCount: z.number().int().min(1).max(50).optional(),
    }),
    execute: async ({ repo, path, maxCount = 20 }) => {
      const root = describe(repo, checkouts)
      return clipped(await root.run('log', `--max-count=${maxCount}`, 'HEAD', '--', ...(path ? [path] : [])))
    },
  })

export const showTool = (checkouts: Checkouts) =>
  tool({
    description: 'The patch the checked-out commit introduced, or a file at a given ref. The fastest way to learn what a fix changed.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      ref: z.string().optional(),
      path: z.string().optional(),
    }),
    execute: async ({ repo, ref = 'HEAD', path }) => {
      const root = describe(repo, checkouts)
      return clipped(await root.run('show', '--format=%s%n%n%b', path ? `${ref}:${path}` : ref, '--'))
    },
  })

export const diffTool = (checkouts: Checkouts) =>
  tool({
    description: 'Changes between two refs, or a commit against its parent when only one is given.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      from: z.string(),
      to: z.string().optional(),
      path: z.string().optional(),
    }),
    execute: async ({ repo, from, to, path }) => {
      const root = describe(repo, checkouts)
      const args = to
        ? ['diff', from, to, '--', ...(path ? [path] : [])]
        : ['show', '--format=%s%n%n%b', from, '--', ...(path ? [path] : [])]
      return clipped(await root.run(...args))
    },
  })

export const blameTool = (checkouts: Checkouts) =>
  tool({
    description: 'What last modified each line of a file at the checked-out commit.',
    inputSchema: z.object({
      repo: repoRef(checkouts),
      path: z.string(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
    execute: async ({ repo, path, startLine, endLine }) => {
      const root = describe(repo, checkouts)
      const range =
        startLine === undefined && endLine === undefined
          ? []
          : ['-L', `${startLine ?? 1},${endLine ?? startLine}`]
      return clipped(await root.run('blame', ...range, 'HEAD', '--', path))
    },
  })

