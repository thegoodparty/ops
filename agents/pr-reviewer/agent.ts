import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { z } from 'zod'
import { BundleSchema, ReviewOutputSchema } from '../../delegate/review/schema'
import { defineAgent } from '../types'
import {
  blameTool,
  commitSha,
  diffTool,
  globTool,
  grepTool,
  logTool,
  readFileTool,
  repoName,
  showTool,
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

export default defineAgent({
  id: 'pr-reviewer',
  description: 'Finds merge-blocking defects in a pull request at its pinned head commit.',
  instructions: loadPrompt('pr-reviewer', __dirname),
  model: modelFor('pr-reviewer', 'bedrock:anthropic.claude-opus-5-5'),
  input: ReviewInput,
  prepare: (input) =>
    prepareReview(input, { checkout: { repo: input.repo, sha: input.headSha } }),
  output: ReviewOutputSchema,
  // The same repo tools every agent gets. `prepare` checked the PR's repo out at
  // its head commit, so a read is a read of the working tree.
  tools: (world) => {
    const checkouts = world.checkouts ?? {}
    return {
      readFile: readFileTool(checkouts),
      grep: grepTool(checkouts),
      glob: globTool(checkouts),
      log: logTool(checkouts),
      show: showTool(checkouts),
      diff: diffTool(checkouts),
      blame: blameTool(checkouts),
    }
  },
  maxSteps: 80,
})
