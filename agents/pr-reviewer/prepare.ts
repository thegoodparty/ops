import { generateText } from 'ai'
import { buildReviewPrompt } from '../../delegate/agents/pr-reviewer'
import { selectPostmortems } from '../../delegate/review/postmortems'
import { INLINE_DIFF_LIMIT, promptDiff } from '../../delegate/review/prompt-diff'
import type { Bundle } from '../../delegate/review/schema'
import type { Prepared } from '../types'
import { resolveModel } from '../providers'
import { REVIEW_DIFF_PATH } from '../tools/repo'
import type { ReviewPrompt } from './agent'

const POSTMORTEM_SELECTOR = {
  model: process.env.AGENT_MODEL ?? 'bedrock:anthropic.claude-sonnet-5-5',
  system: 'You choose which past post-mortems a code reviewer reads. Answer with only the JSON object you are asked for.',
}

export const prepareReview = async (bundle: Bundle): Promise<Prepared<ReviewPrompt>> => {
  const postmortems = await selectPostmortems(bundle, {
    // Strip incident identifiers in both live and eval runs so a replay cannot be shown its own answer.
    redact: true,
    ask: async (prompt) => (await generateText({
      model: resolveModel(POSTMORTEM_SELECTOR.model),
      system: POSTMORTEM_SELECTOR.system,
      prompt,
      maxOutputTokens: 2_048,
      abortSignal: AbortSignal.timeout(60_000),
    })).text,
  })
  const oversized = bundle.diff.length > INLINE_DIFF_LIMIT && promptDiff(bundle.diff).oversized
  return {
    input: {
      reviewMode: 'This shadow run has no Task tool. Use the supplied tools to perform the scout, architecture and deep review checks directly. Do not invent subagent results.',
      repo: bundle.repo,
      baseSha: bundle.baseSha,
      headSha: bundle.headSha,
      oversized,
      bundle: buildReviewPrompt(bundle, { postmortems, diffPath: oversized ? REVIEW_DIFF_PATH : undefined }),
    },
  }
}
