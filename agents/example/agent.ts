import { z } from 'zod'
import { defineAgent } from '../types'
import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import {
  blameTool,
  checkoutAt,
  diffTool,
  globTool,
  grepTool,
  logTool,
  readFileTool,
  refAt,
  showTool,
} from '../tools/repo'
import type { Checkouts } from '../tools/repo'
import type { World } from '../types'

const PROMPT = loadPrompt('example', __dirname)

const REPO = 'thegoodparty/ops'

export const ExampleInput = z.object({ prompt: z.string() })

export const ExampleOutput = z.object({ response: z.string() })

// The repo tools over the run's checkout. Exported so an eval binds the same set
// to the world it was given rather than a second, hand-written copy that could
// drift from the live agent.
export const exampleTools = (world: World) => {
  const checkouts: Checkouts = world.checkouts ?? {}
  return {
    readFile: readFileTool(checkouts),
    grep: grepTool(checkouts),
    glob: globTool(checkouts),
    log: logTool(checkouts),
    show: showTool(checkouts),
    diff: diffTool(checkouts),
    blame: blameTool(checkouts),
  }
}

export default defineAgent({
  id: 'example',
  description:
    'Answers a question about a repository by reading the code checked out for the run.',
  instructions: PROMPT,
  model: modelFor('example', 'fireworks:accounts/fireworks/routers/deepseek-v4p1-flash-1214-us'),
  input: ExampleInput,
  prepare: async (input, ctx) => {
    const checkouts: Checkouts = {
      [REPO]: await checkoutAt(REPO, await refAt(REPO, ctx.instant)),
    }
    return { input, world: { checkouts } }
  },
  output: ExampleOutput,
  tools: exampleTools,
})
