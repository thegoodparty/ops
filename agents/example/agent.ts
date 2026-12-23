import { z } from 'zod'
import { defineAgent } from '../types'
import { loadPrompt } from '../prompt'
import { modelFor } from '../providers'
import { refAt } from '../checkout'
import { sandboxFor } from '../sandbox'
import { bashTool } from '../tools/bash'
import type { World } from '../types'

const PROMPT = loadPrompt('example', __dirname)

const REPO = 'thegoodparty/ops'

export const ExampleInput = z.object({ prompt: z.string() })

export const ExampleOutput = z.object({ response: z.string() })

// The live tool set, exported so an eval binds the same one to the sandbox it
// made rather than a second, hand-written copy that could drift from it.
export const exampleTools = (world: World) => ({
  bash: bashTool(world.sandbox ?? noSandbox()),
})

// An agent whose tools are read as a run must not fall through to a bash tool
// with nothing behind it: a tool that silently answers "exit: -1" would be read
// by the model as "the command failed" and answered as fact.
const noSandbox = () => ({
  exec: () => {
    throw new Error('this run has no sandbox: prepare did not create one')
  },
  stop: async () => {},
})

export default defineAgent({
  id: 'example',
  description:
    'Answers a question about a repository by reading the code checked out for the run.',
  instructions: PROMPT,
  model: modelFor('example', 'bifrost:bedrock/global.anthropic.claude-sonnet-5-6'),
  input: ExampleInput,
  prepare: async (input, ctx) => {
    const repos = { [REPO]: await refAt(REPO, ctx.instant) }
    return { input, world: { sandbox: await sandboxFor({ repos, runId: ctx.runId }) } }
  },
  output: ExampleOutput,
  tools: exampleTools,
})
