import { tool } from 'ai'
import { z } from 'zod'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { World } from '../types'

// GitHub, bounded by the run's instant.
//
// GitHub keeps history indefinitely, so nothing is frozen: a case asks for the
// same PR and gets the same answer in a year. What the instant does is fix the
// *view* — which commits a range contains, whether a release had shipped yet, and
// whether a PR had merged. Every tool here applies it, because a tool that
// reported the live answer would tell an agent the fix landed when, at the moment
// it is judging, it had not.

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

const afterInstant = (iso: string | null | undefined, instant: string): boolean =>
  typeof iso === 'string' && new Date(iso) > new Date(instant)

export const pullRequest = (world: World) =>
  tool({
    description:
      'Read a pull request: title, body, merge state and head commit, as of the moment this run is about. A PR that merged after it reports as not yet merged.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name, e.g. thegoodparty/omni'),
      number: z.number().describe('the PR number'),
    }),
    execute: async ({ repo, number }) => {
      const stdout = await gh(
        [
          'pr',
          'view',
          String(number),
          '--repo',
          repo,
          '--json',
          'title,body,state,mergedAt,headRefOid,baseRefName',
        ],
        process.env,
      )
      const pr = JSON.parse(stdout) as {
        state: string
        mergedAt: string | null
        [key: string]: unknown
      }
      // A merge after the instant had not happened yet, and reporting it would let
      // the agent conclude a fix landed when it had not.
      if (afterInstant(pr.mergedAt, world.instant)) {
        return {
          ...pr,
          state: 'OPEN',
          mergedAt: null,
          asOfNote: `this PR merged at ${pr.mergedAt}, after the moment this run is about (${world.instant}). Treat it as not merged.`,
        }
      }
      return pr
    },
  })

// Whether a commit was on the base branch as of the instant.
//
// Two facts matter and the old check only had the first: the commit existed
// (its date is at or before the instant) and it reached the branch. A commit on an
// open PR branch is not shipped, however old it is.
export const shippedBy = async (
  repo: string,
  sha: string,
  instant: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ shipped: boolean; committedAt?: string; reason?: string }> => {
  const [shaOut, dateOut] = await Promise.all([
    gh(['api', `repos/${repo}/commits/${sha}`, '--jq', '.commit.committer.date'], env),
    gh(['api', `repos/${repo}`, '--jq', '.default_branch'], env),
  ])
  const committedAt = shaOut.trim()

  if (new Date(committedAt) > new Date(instant)) {
    return {
      shipped: false,
      committedAt,
      reason: `the commit is dated ${committedAt}, after the moment this run is about (${instant}). It did not exist yet.`,
    }
  }

  const base = dateOut.trim()
  const merged = await gh(
    ['api', `repos/${repo}/commits/${sha}/pulls`, '--jq', '.[] | [.merged_at, .base.ref] | @tsv'],
    env,
  ).catch(() => '')

  const mergedAt = merged
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([, ref]) => ref === base)
    .map(([at]) => at)
    .find((at) => at && at !== 'null')

  if (!mergedAt) {
    return {
      shipped: false,
      committedAt,
      reason: `the commit exists but no merged PR carries it onto ${base}, so it was never in the deployed branch.`,
    }
  }
  if (new Date(mergedAt) > new Date(instant)) {
    return {
      shipped: false,
      committedAt,
      reason: `it merged onto ${base} at ${mergedAt}, after the moment this run is about (${instant}).`,
    }
  }
  return { shipped: true, committedAt }
}

export const shipped = (world: World) =>
  tool({
    description:
      'Whether a commit was merged onto the default branch by the moment this run is about. A merge is not a deploy, so read releasedBy too.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name'),
      sha: z.string().describe('the commit that claims to fix the bug'),
    }),
    execute: async ({ repo, sha }) => shippedBy(repo, sha, world.instant),
  })

export const releasedBy = (world: World) =>
  tool({
    description:
      'The release timeline for a repo, newest first. A release published after the moment this run is about had not shipped yet.',
    inputSchema: z.object({ repo: z.string().describe('owner/name') }),
    execute: async ({ repo }) => {
      const stdout = await gh(
        ['release', 'list', '--repo', repo, '--limit', '30', '--json', 'tagName,publishedAt,name'],
        process.env,
      )
      const releases = JSON.parse(stdout) as { tagName: string; publishedAt: string; name: string }[]
      return releases.map((release) => ({
        tag: release.tagName,
        publishedAt: release.publishedAt,
        name: release.name,
        shippedByInstant: new Date(release.publishedAt) <= new Date(world.instant),
      }))
    },
  })

export const commitsBetween = (world: World) =>
  tool({
    description:
      'Commits between two refs, as of the moment this run is about. A commit made after it is left out.',
    inputSchema: z.object({
      repo: z.string().describe('owner/name'),
      from: z.string(),
      to: z.string(),
    }),
    execute: async ({ repo, from, to }) => {
      const stdout = await gh(
        [
          'api',
          `repos/${repo}/compare/${from}...${to}`,
          '--jq',
          '.commits[] | [.sha, .commit.message, .commit.committer.date] | @tsv',
        ],
        process.env,
      )
      return stdout
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          const [sha, message, committedAt] = line.split('\t')
          return { sha: sha ?? '', message: message ?? '', committedAt: committedAt ?? '' }
        })
        // A moving ref like `main` otherwise returns commits made after the case,
        // which would let the agent see a fix it is supposed to be judging.
        .filter((commit) => new Date(commit.committedAt) <= new Date(world.instant))
    },
  })
