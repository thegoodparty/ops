import { z } from 'zod'
import { defineAgent } from '../types'
import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { BundleSchema, ReviewModelOutputSchema } from './schema'
import { onComplete } from './on-complete'
import { prepareReview } from './prepare'
import { prReviewerTools } from './tools'

const PROMPT = loadPrompt('pr-reviewer', __dirname)

// What a run is asked about: the PR's whole input bundle, as delegate builds it
// and as a case commits it. The bundle is already everything the agent may know
// — the model has no network and no token, so a field absent here is invisible to
// it — and a live dispatch builds one from GitHub before invoking the agent.
export const ReviewInput = BundleSchema
export type ReviewInput = z.infer<typeof ReviewInput>

export default defineAgent({
  id: 'pr-reviewer',
  description:
    'Reviews a pull request at its pinned head commit and decides whether it must block: findings, plan consistency, and whether a human must look.',
  instructions: PROMPT,
  model: modelFor('pr-reviewer', 'bifrost:bedrock/global.anthropic.claude-opus-5-6'),
  input: ReviewInput,
  prepare: (input, ctx) => prepareReview(input, { checkouts: ctx.world.checkouts }),
  output: ReviewModelOutputSchema,
  tools: prReviewerTools,
  // Delegate's maxTurns was 80. The framework counts the answering step as one
  // too, and the prompt has no Task tool to burn steps on, so the same ceiling
  // leaves room for a long single-agent review.
  maxSteps: 80,
  onComplete,
})
