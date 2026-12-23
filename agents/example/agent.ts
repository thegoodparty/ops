import { z } from 'zod'
import { defineAgent } from '../types'
import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { refAt } from '../tools/repo'
import { bashTool } from '../tools/bash'
import type { World } from '../types'

const PROMPT = loadPrompt('example', __dirname)

const REPO = 'thegoodparty/ops'

export const ExampleInput = z.object({ prompt: z.string() })

export const ExampleOutput = z.object({ response: z.string() })

// The repo the run reads, at the commit it was given. The sha is the only part a
// tool needs: the checkout itself is made inside the box.
export const exampleRepos = (world: World): Record<string, string> =>
  Object.fromEntries(
    Object.entries(world.checkouts ?? {}).map(([repo, checkout]) => [repo, checkout.sha]),
  )

export const exampleTools = (world: World, _input: unknown, runId: string) => ({
  bash: bashTool({ repos: exampleRepos(world), runId }),
})

export default defineAgent({
  id: 'example',
  description:
    'Answers a question about a repository by reading the code checked out for the run.',
  instructions: PROMPT,
  model: modelFor('example', 'bifrost:bedrock/global.anthropic.claude-sonnet-5-6'),
  input: ExampleInput,
  prepare: async (input, ctx) => ({
    input,
    // The commit is resolved here because this is the only phase that knows what
    // the run is about: an eval pins an instant, a review names a sha. The dir is
    // empty because nothing on the host holds it — the box does.
    world: {
      checkouts: { [REPO]: { repo: REPO, dir: '', sha: await refAt(REPO, ctx.instant) } },
    },
  }),
  output: ExampleOutput,
  tools: exampleTools,
})
