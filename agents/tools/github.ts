import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { World } from '../types'

const GH_TIMEOUT_MS = 60_000

const execFileAsync = promisify(execFile)

export type Commit = {
  sha: string
  message: string
  committedAt: string
}

const gh = async (args: string[], env: NodeJS.ProcessEnv): Promise<string> => {
  try {
    const { stdout } = await execFileAsync('gh', args, {
      env,
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    throw new Error(
      `gh ${args.join(' ')} failed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export const listReleases = async (
  repo: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ tag: string; publishedAt: string; name: string }[]> => {
  const stdout = await gh(
    ['release', 'list', '--repo', repo, '--limit', '30', '--json', 'tagName,publishedAt,name'],
    env,
  )
  return (JSON.parse(stdout) as { tagName: string; publishedAt: string; name: string }[]).map(
    (release) => ({
      tag: release.tagName,
      publishedAt: release.publishedAt,
      name: release.name,
    }),
  )
}

export const shippedBy = async (
  repo: string,
  sha: string,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ shipped: boolean; committedAt?: string; reason?: string }> => {
  const stdout = await gh(
    ['api', `repos/${repo}/commits/${sha}`, '--jq', '{committedAt: .commit.committer.date, message: .commit.message}'],
    env,
  )
  const commit = JSON.parse(stdout) as { committedAt: string; message: string }
  const committedAt = new Date(commit.committedAt)
  if (committedAt > new Date(instant)) {
    return {
      shipped: false,
      committedAt: commit.committedAt,
      reason: `the commit is dated ${commit.committedAt}, after the moment this run is about (${instant}). It did not exist yet, so it cannot have been the fix that was deployed.`,
    }
  }
  return { shipped: true, committedAt: commit.committedAt }
}

export const commitsBetween = async (
  repo: string,
  from: string,
  to: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Commit[]> => {
  const stdout = await gh(
    ['api', `repos/${repo}/compare/${from}...${to}`, '--jq', '.commits[] | {sha: .sha, message: .commit.message, committedAt: .commit.committer.date}'],
    env,
  )
  return stdout
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Commit)
}

export const githubTools = (world: World) => ({
  pullRequest: tool({
    description:
      'Read a pull request: its title, body, merge state and head commit. Use the metadata for anything you were not shown.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name, e.g. thegoodparty/omni'),
      number: z.number().describe('the PR number'),
    }),
    execute: async ({ repo, number }) => {
      const stdout = await gh(
        ['pr', 'view', String(number), '--repo', repo, '--json', 'title,body,state,mergedAt,headRefOid,baseRefName'],
        process.env,
      )
      return JSON.parse(stdout) as unknown
    },
  }),

  shipped: tool({
    description:
      'Whether a commit existed and was merged by the moment this run is about. A merge is not a deploy, so read the releasedBy tool too.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name'),
      sha: z.string().describe('the commit that claims to fix the bug'),
    }),
    execute: async ({ repo, sha }) => shippedBy(repo, sha, world.instant),
  }),

  releasedBy: tool({
    description:
      'The release timeline for a repo, newest first. A release published after the moment this run is about had not shipped yet.',
    inputSchema: z.object({ repo: z.string().describe('owner/name') }),
    execute: async ({ repo }) => {
      const releases = await listReleases(repo)
      return releases.map((release) => ({
        ...release,
        shippedByInstant: new Date(release.publishedAt) <= new Date(world.instant),
      }))
    },
  }),

  commitsBetween: tool({
    description: 'Commits between two refs, from the compare endpoint.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name'),
      from: z.string(),
      to: z.string(),
    }),
    execute: async ({ repo, from, to }) => commitsBetween(repo, from, to),
  }),
})
