import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { World } from '../types'

const execFileAsync = promisify(execFile)
const MAX_BYTES = 200_000
const MAX_MATCHES = 200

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
  const { stdout } = await execFileAsync(
    'gh',
    ['api', `repos/${repo}/commits?per_page=100`, '--paginate', '--jq', '.[] | "\(.sha) \(.commit.committer.date)"'],
    { env, maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  )
  const limit = new Date(instant).getTime()
  const first = stdout
    .split('\n')
    .map((line) => line.split(' '))
    .find(([sha, date]) => sha && date && new Date(date).getTime() <= limit)
  if (!first?.[0]) {
    throw new Error(
      `no commit on ${repo}'s default branch is at or before ${instant}. The case predates the repo's reachable history.`,
    )
  }
  return first[0]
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
    .slice(0, 500)

export const grepCommitted = async (
  dir: string,
  pattern: string,
  env: NodeJS.ProcessEnv,
) => {
  try {
    const stdout = await git(dir, ['grep', '-n', '-I', '--no-color', '-e', pattern], env)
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
  const stdout = await git(dir, ['show', '--stat', '--patch', 'HEAD'], env)
  return stdout.length > MAX_BYTES ? `${stdout.slice(0, MAX_BYTES)} [truncated]` : stdout
}

export type RepoOptions = { repo?: string }

export const repoTools = (world: World, options: RepoOptions = {}) => {
  const repo = options.repo ?? 'thegoodparty/omni'
  let dir: Promise<string> | undefined
  const ready = () =>
    (dir ??= refAt(repo, world.instant).then((sha) => checkoutAt(repo, sha)))

  return {
    listFiles: tool({
      description: 'List tracked files under a path in the repo.',
      inputSchema: z.object({ path: z.string().describe('a directory or file prefix') }),
      execute: async ({ path }) => listFiles(await ready(), path, process.env),
    }),
    grep: tool({
      description:
        'Search the source and return file, line and text. Use it to find the code that renders a value, or every place a field is written.',
      inputSchema: z.object({ pattern: z.string().describe('a regular expression') }),
      execute: async ({ pattern }) => grepCommitted(await ready(), pattern, process.env),
    }),
    readFile: tool({
      description: 'Read one file. Prefer a targeted file over a directory.',
      inputSchema: z.object({ path: z.string().describe('a repo-relative path') }),
      execute: async ({ path }) => readFileAt(await ready(), path, process.env),
    }),
    diff: tool({
      description:
        'The patch the newest commit introduced, which is the fastest way to learn what a fix changed and what it forgot to change.',
      inputSchema: z.object({}),
      execute: async () => diffOfCommit(await ready(), process.env),
    }),
  }
}
