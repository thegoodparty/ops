import { tool } from 'ai'
import { z } from 'zod'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, matchesGlob } from 'node:path'
import type { World } from '../types'

const execFileAsync = promisify(execFile)
const MAX_BYTES = 40_000
const MAX_MATCHES = 40

const git = async (cwd: string, args: string[], env: NodeJS.ProcessEnv, timeout?: number) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  })
  return stdout
}

export const refAt = async (
  repo: string,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const limit = new Date(instant).getTime()

  // `until` asks GitHub for commits authored before the instant, so one page
  // reaches as far back as the case needs however busy the repo has been since.
  const { stdout } = await execFileAsync(
    'gh',
    [
      'api',
      `repos/${repo}/commits?per_page=1&until=${encodeURIComponent(instant)}`,
      // Plain field selection, not a quoted template: execFile passes arguments
      // straight through with no shell, so the quoting a person would type in a
      // terminal becomes literal characters here.
      '--jq',
      '.[].sha',
    ],
    { env, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  )
  const sha = stdout.trim().split('\n')[0]
  if (!sha) {
    throw new Error(
      `no commit on ${repo}'s default branch is at or before ${instant}. The case predates the repo's reachable history.`,
    )
  }
  void limit
  return sha
}

const checkouts = new Map<string, Promise<string>>()

export const checkoutAt = async (
  repo: string,
  sha: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> => {
  const key = `${repo}@${sha}`
  const cached = checkouts.get(key)
  if (cached) return cached

  const pending = (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-repo-'))
    await execFileAsync('git', ['init', '--quiet', dir], { env })
    await execFileAsync('git', ['remote', 'add', 'origin', `https://github.com/${repo}.git`], {
      cwd: dir,
      env,
    })
    await execFileAsync('git', ['fetch', '--depth', '1', 'origin', sha], {
      cwd: dir,
      env,
      timeout: 180_000,
    })
    await execFileAsync('git', ['checkout', '--quiet', '--detach', '--force', 'FETCH_HEAD'], {
      cwd: dir,
      env,
    })
    return dir
  })()

  checkouts.set(key, pending)
  return pending
}

export const listFiles = async (dir: string, path: string, env: NodeJS.ProcessEnv) =>
  (await git(dir, ['ls-tree', '-r', '--name-only', 'HEAD', '--', path], env))
    .split('\n')
    .filter((line) => line.length > 0)
    .slice(0, 200)

export const grepCommitted = async (
  dir: string,
  pattern: string,
  env: NodeJS.ProcessEnv,
) => {
  try {
    // `-E`: a pattern with `|` or `+` is a regex the agent wrote, and extended
    // syntax is what makes it mean what it looks like. With basic syntax git
    // treats the whole string literally and often exits non-zero instead.
    const stdout = await git(dir, ['grep', '-n', '-I', '--no-color', '-E', '-e', pattern], env)
    return stdout
      .split('\n')
      .filter((line) => line.length > 0)
      .slice(0, MAX_MATCHES)
      .map((line) => {
        const [file, number, ...rest] = line.split(':')
        return { file: file ?? '', line: Number(number ?? 0), text: rest.join(':') }
      })
  } catch (error) {
    if (error instanceof Error && /exit code 1$/.test(error.message)) return []
    throw error
  }
}

export const readFileAt = async (dir: string, path: string, env: NodeJS.ProcessEnv) => {
  const stdout = await git(dir, ['show', `HEAD:${path}`], env)
  return stdout.length > MAX_BYTES ? `${stdout.slice(0, MAX_BYTES)} [truncated]` : stdout
}

export const diffOfCommit = async (dir: string, env: NodeJS.ProcessEnv) => {
  // `--stat` only, then a bounded patch: a merge commit's patch is the whole
  // repo, and `maxBuffer` turns that into a failure the agent reads as a broken
  // tool rather than as "this commit is too big to read at once".
  const stat = await git(dir, ['show', '--stat', '--format=%s%n%n%b', 'HEAD'], env)
  const names = await git(dir, ['show', '--name-only', '--format=', 'HEAD'], env)
  const files = names.split('\n').filter(Boolean)
  const patch = await git(
    dir,
    ['show', '--patch', '--format=', '--first-parent', '--', ...files.slice(0, 5)],
    env,
  ).catch(() => '[the patch is too large to read; ask for specific files instead]')
  const body = `${stat}\n\n--- patch for the first ${Math.min(5, files.length)} file(s) ---\n${patch}`
  return body.length > MAX_BYTES ? `${body.slice(0, MAX_BYTES)} [truncated]` : body
}

export type RepoOptions = { repo?: string }

// Each tool is its own export so an agent's `tools` list is the whole story: a
// reader sees exactly what the agent can do without opening a bundle.
//
// The checkout is shared per (repo, instant), so an agent that reads six files
// clones once. `ready` is the one piece of state, and it is created per call
// because the world is: two runs at different instants must not share a checkout.
const checkoutFor = (world: World, options: RepoOptions) => {
  const repo = options.repo ?? 'thegoodparty/omni'
  let dir: Promise<string> | undefined
  return () => (dir ??= refAt(repo, world.instant).then((sha) => checkoutAt(repo, sha)))
}

export const listFilesTool = (world: World, options: RepoOptions = {}) => {
  const ready = checkoutFor(world, options)
  return tool({
    description: 'List tracked files under a path in the repo.',
    inputSchema: z.object({ path: z.string().describe('a directory or file prefix') }),
    execute: async ({ path }) => listFiles(await ready(), path, process.env),
  })
}

export const grepTool = (world: World, options: RepoOptions = {}) => {
  const ready = checkoutFor(world, options)
  return tool({
    description:
      'Search the source and return file, line and text. Use it to find the code that renders a value, or every place a field is written.',
    inputSchema: z.object({ pattern: z.string().describe('a regular expression') }),
    execute: async ({ pattern }) => grepCommitted(await ready(), pattern, process.env),
  })
}

export const readFileTool = (world: World, options: RepoOptions = {}) => {
  const ready = checkoutFor(world, options)
  return tool({
    description: 'Read one file. Prefer a targeted file over a directory.',
    inputSchema: z.object({ path: z.string().describe('a repo-relative path') }),
    execute: async ({ path }) => readFileAt(await ready(), path, process.env),
  })
}

export const diffTool = (world: World, options: RepoOptions = {}) => {
  const ready = checkoutFor(world, options)
  return tool({
    description:
      'The patch the newest commit introduced, which is the fastest way to learn what a fix changed and what it forgot to change.',
    inputSchema: z.object({}),
    execute: async () => diffOfCommit(await ready(), process.env),
  })
}

export const repoName = z.string().regex(/^[a-z\d][\w.-]*\/[a-z\d_][\w.-]*$/i)
export const commitSha = z.string().regex(/^[a-f\d]{40}$/)

const reviewPath = z.string().min(1).refine((path) =>
  !path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..'),
)
const reviewRef = z.string().regex(/^(?:[a-f\d]{40}|HEAD)(?:~\d+|\^\d*)?$/)
const lineNumber = z.number().int().positive()
const clipped = (text: string) => text.length > MAX_BYTES ? `${text.slice(0, MAX_BYTES)} [truncated]` : text
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color']

export const REVIEW_DIFF_PATH = '.agent-review.diff'

type PinnedReview = {
  repo: string
  baseSha: string
  headSha: string
  oversized: boolean
}

type ReviewFixture = { diff?: string; synthetic?: { title: string; patch: string } }

const snapshots = new Map<string, Promise<string>>()
const snapshotDirs = new Set<string>()

export const pinnedReviewRepo = (source: PinnedReview, fixture?: ReviewFixture) => {
  const { repo, baseSha, headSha } = source
  const synthetic = fixture?.synthetic
  const key = `${repoName.parse(repo)}@${commitSha.parse(baseSha)}..${commitSha.parse(headSha)}:${synthetic !== undefined}`
  const ready = () => {
    const cached = snapshots.get(key)
    if (cached) return cached
    const pending = (async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'agent-review-'))
      try {
        await git(cwd, ['init', '--quiet', '--template='], process.env)
        await git(cwd, [
          '-c', 'credential.helper=',
          '-c', 'credential.https://github.com.helper=!gh auth git-credential',
          'fetch', '--quiet', '--no-tags', '--depth=50', `https://github.com/${repo}.git`,
          ...new Set(synthetic === undefined ? [headSha, baseSha] : [baseSha]),
        ], { ...process.env, GIT_TERMINAL_PROMPT: '0' }, 180_000)
        if (synthetic !== undefined) {
          // Use the index, not a checkout: repo-controlled files and symlinks never reach the filesystem.
          await git(cwd, ['read-tree', baseSha], process.env)
          execFileSync('git', ['apply', '--cached', '-'], { cwd, input: synthetic.patch, timeout: 60_000, stdio: 'pipe' })
          const tree = (await git(cwd, ['write-tree'], process.env)).trim()
          const timestamp = '2026-10-13T00:00:00Z'
          const author = 'delegate-eval'
          const email = 'delegate-eval@goodparty.invalid'
          const sha = (await git(cwd, ['commit-tree', tree, '-p', baseSha, '-m', synthetic.title], {
            ...process.env,
            GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: timestamp,
            GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: timestamp,
          })).trim()
          if (sha !== headSha) throw new Error(`simulated head is ${sha}, bundle says ${headSha}`)
        }
        await git(cwd, ['update-ref', '--no-deref', 'HEAD', headSha], process.env)
        if (snapshotDirs.size === 0) {
          process.once('exit', () => {
            for (const dir of snapshotDirs) rmSync(dir, { recursive: true, force: true })
          })
        }
        snapshotDirs.add(cwd)
        return cwd
      } catch (error) {
        await rm(cwd, { recursive: true, force: true })
        throw error
      }
    })().catch((error) => {
      snapshots.delete(key)
      throw error
    })
    snapshots.set(key, pending)
    return pending
  }

  const run = async (...args: string[]) => git(await ready(), ['--literal-pathspecs', ...args], process.env, 60_000)
  let patch: Promise<string> | undefined
  const diff = () => patch ??= (fixture?.diff !== undefined
    ? Promise.resolve(fixture.diff)
    : run('diff', ...diffFlags, '--diff-filter=d', baseSha, headSha))
  return {
    run,
    isDiff: (path: string | undefined) => source.oversized && path === REVIEW_DIFF_PATH,
    diff,
  }
}

type ReviewRepo = ReturnType<typeof pinnedReviewRepo>

export const readPinnedFileTool = (repo: ReviewRepo) => tool({
  description: 'Read a repo-relative file at the reviewed head, or the oversized PR diff. Lines are one-based.',
  inputSchema: z.object({ path: reviewPath, offset: lineNumber.optional(), limit: lineNumber.max(2_000).optional() }),
  execute: async ({ path, offset = 1, limit = 2_000 }) => {
    const content = await (repo.isDiff(path) ? repo.diff() : repo.run('show', `HEAD:${path}`))
    return clipped(content.split('\n').slice(offset - 1, offset - 1 + limit).join('\n'))
  },
})

export const grepPinnedTool = (repo: ReviewRepo) => tool({
  description: 'Search tracked text at the reviewed head using a regular expression. For the oversized diff path, use literal text such as a file name.',
  inputSchema: z.object({ pattern: z.string().min(1), path: reviewPath.optional() }),
  execute: async ({ pattern, path }) => {
    if (repo.isDiff(path)) {
      const matches: string[] = []
      for (const [index, line] of (await repo.diff()).split('\n').entries()) {
        if (line.includes(pattern)) matches.push(`${index + 1}:${line}`)
        if (matches.length === MAX_MATCHES) break
      }
      return clipped(matches.join('\n'))
    }
    try {
      const matches = await repo.run('grep', '-n', '-I', '--no-color', '-E', '-e', pattern, 'HEAD', '--', ...(path ? [path] : []))
      return clipped(matches.split('\n').filter(Boolean).slice(0, MAX_MATCHES).map((line) => line.replace(/^HEAD:/, '')).join('\n'))
    } catch (error) {
      if ((error as { code?: number }).code === 1) return ''
      throw error
    }
  },
})

export const globPinnedTool = (repo: ReviewRepo) => tool({
  description: 'List tracked file paths at the reviewed head matching a glob, for example **/package.json.',
  inputSchema: z.object({ pattern: z.string().min(1) }),
  execute: async ({ pattern }) => (await repo.run('ls-tree', '-r', '--name-only', '-z', 'HEAD'))
    .split('\0').filter((path) => path && matchesGlob(path, pattern)).slice(0, 200),
})

export const gitLogTool = (repo: ReviewRepo) => tool({
  description: 'Show commit history from a ref in the review snapshot. Defaults to the reviewed head.',
  inputSchema: z.object({ path: reviewPath.optional(), ref: reviewRef.optional(), maxCount: lineNumber.max(50).optional() }),
  execute: async ({ path, ref = 'HEAD', maxCount = 20 }) => clipped(await repo.run(
    'log', `--max-count=${maxCount}`, ref, '--', ...(path ? [path] : []),
  )),
})

export const gitShowTool = (repo: ReviewRepo) => tool({
  description: 'Show a commit patch, or a file at a ref in the review snapshot.',
  inputSchema: z.object({ ref: reviewRef, path: reviewPath.optional() }),
  execute: async ({ ref, path }) => clipped(await repo.run(
    'show', ...diffFlags, path ? `${ref}:${path}` : ref, '--',
  )),
})

export const gitDiffTool = (repo: ReviewRepo) => tool({
  description: 'Show changes between two refs in the review snapshot. The target defaults to the reviewed head.',
  inputSchema: z.object({ from: reviewRef, to: reviewRef.optional(), path: reviewPath.optional() }),
  execute: async ({ from, to = 'HEAD', path }) => clipped(await repo.run(
    'diff', ...diffFlags, from, to, '--', ...(path ? [path] : []),
  )),
})

export const gitBlameTool = (repo: ReviewRepo) => tool({
  description: 'Show what last modified each line of a file at the reviewed head.',
  inputSchema: z.object({ path: reviewPath, startLine: lineNumber.optional(), endLine: lineNumber.optional() }),
  execute: async ({ path, startLine, endLine }) => clipped(await repo.run(
    'blame', ...(startLine === undefined && endLine === undefined ? [] : ['-L', `${startLine ?? 1},${endLine ?? startLine}`]),
    'HEAD', '--', path,
  )),
})
