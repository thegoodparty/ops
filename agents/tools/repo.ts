import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { World } from '../types'

const execFileAsync = promisify(execFile)
const MAX_BYTES = 40_000
const MAX_MATCHES = 40

const git = async (cwd: string, args: string[], env: NodeJS.ProcessEnv) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env,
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
