import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateText } from 'ai'
import { resolveModel } from '../providers'
import { INLINE_DIFF_LIMIT, promptDiff } from './prompt-diff'
import { buildReviewPrompt } from './prompt-builder'
import { selectPostmortems } from './postmortems'
import { checkoutAt } from '../tools/repo'
import type { Bundle } from './schema'
import type { SelectedPostmortem } from './postmortems'
import type { Prepared, World } from '../types'

// The review diff, when it is too large to inline, is written into the checkout
// under this name so the agent reads it with the same `readFile`/`grep` tools as
// any other file, rather than the prompt handing it a special path.
export const REVIEW_DIFF_PATH = '.agent-review.diff'

// The selector is a plain call, not an agent: it reads nothing, has no tools
// and answers with JSON. Its model is Sonnet through the same Bifrost workload
// identity as the reviewer — the proxy, not a key in this process — and is
// overridable by environment like the judge, so the agent's own AGENT_MODEL
// does not silently change the thing that picks the post-mortems, and a
// caller with only Anthropic direct can name `anthropic:...` instead.
export const POSTMORTEM_SELECTOR_MODEL =
  process.env.AGENT_SELECTOR_MODEL?.trim() || 'bifrost:bedrock/global.anthropic.claude-sonnet-5-6'

const selectorModel = (): string => process.env.AGENT_SELECTOR_MODEL?.trim() || POSTMORTEM_SELECTOR_MODEL

export const selectForBundle = async (
  bundle: Bundle,
  // Redaction strips PR links, numbers and commit shas from a post-mortem so a
  // replay cannot be shown its own answer. Live reviews keep them: they are how
  // a post-mortem points at the failing change, so `prepare` passes false and
  // the eval suite passes true.
  options: { ask?: (prompt: string) => Promise<string>; redact?: boolean } = {},
): Promise<SelectedPostmortem[]> =>
  selectPostmortems(bundle, {
    redact: options.redact ?? false,
    ask:
      options.ask ??
      (async (prompt) =>
        (
          await generateText({
            model: resolveModel(selectorModel()),
            system:
              'You choose which past post-mortems a code reviewer reads. Answer with only the JSON object you are asked for.',
            prompt,
            maxOutputTokens: 2_048,
            timeout: 60_000,
          })
        ).text),
  })

// What the model reads: the assembled bundle as one string. Object fields would
// be serialised again by `runAgent`, and the bundle's XML is already the prompt.
export type ReviewPrompt = string
// Ordinary code that turns a review request into the model's context. A failure
// here fails the run: a bundle missing its diff or a checkout is a review with
// nothing to read, which would come back confident and wrong.
export const prepareReview = async (
  bundle: Bundle,
  options: {
    checkouts?: World['checkouts']
    postmortems?: SelectedPostmortem[]
    redactPostmortems?: boolean
  } = {},
): Promise<Prepared<ReviewPrompt>> => {
  const oversized = bundle.diff.length > INLINE_DIFF_LIMIT && promptDiff(bundle.diff).oversized
  // A caller's checkout wins: an eval supplies the tree the case pins, and a
  // live run fetches the PR's head. Either way `runAgent` removes it at the end.
  const checkouts = options.checkouts ?? {
    [bundle.repo]: await checkoutAt(bundle.repo, bundle.headSha),
  }
  const checkout = checkouts[bundle.repo]
  if (oversized && checkout) {
    await writeFile(join(checkout.dir, REVIEW_DIFF_PATH), promptDiff(bundle.diff).inline)
  }
  const postmortems =
    options.postmortems ??
    (await selectForBundle(bundle, { redact: options.redactPostmortems ?? false }))
  const input = buildReviewPrompt(bundle, {
    postmortems,
    ...(oversized ? { diffPath: REVIEW_DIFF_PATH } : {}),
  })
  return {
    input,
    ...(Object.keys(checkouts).length > 0 ? { world: { checkouts } } : {}),
  }
}
