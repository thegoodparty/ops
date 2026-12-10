import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { z } from 'zod'
import { BundleSchema, ReviewOutputSchema } from '../../delegate/review/schema'
import { defineAgent } from '../types'
import {
  commitSha,
  gitBlameTool,
  gitDiffTool,
  gitLogTool,
  gitShowTool,
  globPinnedTool,
  grepPinnedTool,
  pinnedReviewRepo,
  readPinnedFileTool,
  repoName,
} from '../tools/repo'
import { prepareReview } from './prepare'

const PinnedRefs = z.object({ repo: repoName, baseSha: commitSha, headSha: commitSha })
// What a run is asked about: the PR, at its pinned commits.
export const ReviewInput = BundleSchema.extend(PinnedRefs.shape)
type ReviewInput = z.infer<typeof ReviewInput>
export type ReviewPrompt = z.infer<typeof ReviewPromptSchema>

// What the model reads: the assembled prompt plus the review mode the shadow run
// is in. `prepare` produces it, and the tools need it because a checkout is bound
// to a commit.
export const ReviewPromptSchema = PinnedRefs.extend({
  reviewMode: z.string(),
  oversized: z.boolean(),
  bundle: z.string(),
})

export const reviewTools = (input: ReviewPrompt, fixture?: Parameters<typeof pinnedReviewRepo>[1]) => {
  const repo = pinnedReviewRepo(input, fixture)
  return {
    Read: readPinnedFileTool(repo),
    Grep: grepPinnedTool(repo),
    Glob: globPinnedTool(repo),
    mcp__git__git_log: gitLogTool(repo),
    mcp__git__git_show: gitShowTool(repo),
    mcp__git__git_diff: gitDiffTool(repo),
    mcp__git__git_blame: gitBlameTool(repo),
  }
}

export default defineAgent({
  id: 'pr-reviewer',
  description: 'Finds merge-blocking defects in a pull request at its pinned head commit.',
  instructions: loadPrompt('pr-reviewer', __dirname),
  model: modelFor('pr-reviewer', 'bedrock:anthropic.claude-opus-5-5'),
  input: ReviewInput,
  prepare: prepareReview,
  output: ReviewOutputSchema,
  tools: (_world, prompt) => reviewTools(prompt),
  maxSteps: 80,
})
