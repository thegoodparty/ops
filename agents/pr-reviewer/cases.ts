import { DEFAULT_MANIFEST, readManifest, readBundleFile } from '../../delegate/review/eval/expect'
import { isGatedRepo } from '../../delegate/review/gating'
import { ReviewInput } from './agent'

export const loadReviewCases = () => readManifest(DEFAULT_MANIFEST).map((entry) => {
  const request = ReviewInput.parse(readBundleFile(DEFAULT_MANIFEST, entry.bundle))
  const gated = isGatedRepo(request.repo)
  return {
    id: entry.id,
    request,
    source: entry.source,
    // Repo tools are pinned by commit, not by this clock. Bundles carry no capture timestamp.
    world: { instant: '1970-01-01T00:00:00.000Z', pages: {} },
    expect: {
      ...entry.expect,
      touchesDocs: gated && request.changedFiles.some((path) => path === 'docs' || path.startsWith('docs/')),
      checksPlan: gated && request.plan !== undefined,
    },
  }
})
