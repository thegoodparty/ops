import { defineAgent } from '../types'
import { databricksTools } from '../tools/databricks'
import { githubTools } from '../tools/github'
import { grafanaTools } from '../tools/grafana'
import { browserTools } from '../tools/browser'
import { repoTools } from '../tools/repo'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

export const VerdictSchema = z.object({
  resolved: z.boolean(),
  findings: z.array(z.string()),
  evidence: z.array(z.string()),
  needsHuman: z.boolean(),
})

export type Verdict = z.infer<typeof VerdictSchema>

const PROMPT = readFileSync(join(__dirname, 'prompt.md'), 'utf8')

export default defineAgent({
  id: 'inspector',
  description:
    'Decides whether a reported bug is actually fixed for the user, from the end state rather than from the code change.',
  instructions: PROMPT,
  model: 'bedrock:anthropic.claude-opus-5-5',
  input: z.object({
    bugDescription: z.string(),
  }),
  output: VerdictSchema,
  tools: (world) => ({
    ...repoTools(world),
    ...githubTools(world),
    ...databricksTools(world),
    ...grafanaTools(world),
    ...browserTools(world),
  }),
  maxSteps: 20,
})
