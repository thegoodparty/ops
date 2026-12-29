import { generateText, stepCountIs, tool } from 'ai'
import { z } from 'zod'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { maxOutputTokensFor, PROVIDER_OPTIONS, resolveModel } from '../providers'
import { globTool, grepTool, logTool, readFileTool } from '../tools/repo'
import type { ResolveModel } from '../providers'
import type { Checkouts } from '../tools/repo'

// The PR reviewer's specialist subagents, ported from delegate
// (`delegate/agents/pr-reviewer-subagents.ts`). Each is a plain `generateText`
// call the orchestrator reaches through the `task` tool: the AI SDK's
// documented subagent pattern (`node_modules/ai/docs/03-agents/06-subagents.mdx`),
// a tool whose execute calls another model with its own context window. No
// framework field; any agent can write the same tool.
//
// Their prompts live beside this file, one markdown file per subagent, kept
// verbatim from delegate except the tool names: ours are `readFile`, `grep`,
// `glob`, `log`, each taking a `repo` argument, where delegate's were
// `Read`/`Grep`/`Glob` and the git MCP tools on a working directory.

export type SubagentName = 'scout' | 'architect' | 'deep-reviewer'

export type SubagentDefinition = {
  name: SubagentName
  description: string
  instructions: string
  model: string
}

// Sonnet, as delegate's subagents run (`claude-sonnet-5-5` there); Bifrost
// serves Sonnet 5.6. Overridable by environment like the judge, so a caller
// with only Anthropic direct can name `anthropic:...` instead.
export const SUBAGENT_MODEL =
  process.env.AGENT_SUBAGENT_MODEL?.trim() || 'bifrost:bedrock/global.anthropic.claude-sonnet-5-6'

const subagentModel = (): string =>
  process.env.AGENT_SUBAGENT_MODEL?.trim() || SUBAGENT_MODEL

// Two layouts, as `loadPrompt` and `POSTMORTEMS_DIR` have: beside this file
// under tsx, and beside the Lambda bundle's one file under `<out>/pr-reviewer/`.
const SUBAGENTS_DIR = existsSync(join(__dirname, 'subagents'))
  ? join(__dirname, 'subagents')
  : join(__dirname, 'pr-reviewer', 'subagents')

const promptFor = (name: SubagentName): string =>
  readFileSync(join(SUBAGENTS_DIR, `${name}.md`), 'utf8')

// Delegate gives each subagent the orchestrator's own step ceiling (`caps.maxSteps`,
// 80 for the reviewer). The same number here: a deep-reviewer reading paths in
// full needs room, and the ceiling is what stops a runaway.
export const SUBAGENT_MAX_STEPS = 80

export const prReviewerSubagents: Record<SubagentName, SubagentDefinition> = {
  scout: {
    name: 'scout',
    description:
      'First-pass scout. Reads the diff from context and skims the checkout, identifies 0-10 suspicious areas worth deep verification, and emits structured leads. Never emits findings itself.',
    instructions: promptFor('scout'),
    model: subagentModel(),
  },
  architect: {
    name: 'architect',
    description:
      'Reviews the design of the whole change the way a staff engineer who operates the system in production would. Runs alongside the scout, applies its own disprove-it pass, and emits only blocker-grade architecture findings.',
    instructions: promptFor('architect'),
    model: subagentModel(),
  },
  'deep-reviewer': {
    name: 'deep-reviewer',
    description:
      'Verifies one scout lead. Reads cited paths in full, applies the category lens, runs a disprove-it falsification pass on each candidate, and emits only blocker-grade findings using the Finding schema.',
    instructions: promptFor('deep-reviewer'),
    model: subagentModel(),
  },
}

export type TaskArgs = {
  description?: string
  subagent_type: string
  prompt: string
}

const TaskInput = z.object({
  description: z.string().optional().describe('A short description of the task.'),
  subagent_type: z.string().describe('The subagent to run: scout, architect or deep-reviewer.'),
  prompt: z.string().describe('The complete task for the subagent.'),
})

// One `task` tool over the run's checkout. Its execute is a separate
// `generateText` call: the subagent gets its own context window, its own model
// and the same four repo tools, and answers in text (the prompts ask for a JSON
// object on the final line, which the orchestrator parses).
export const taskTool = (args: {
  checkouts: Checkouts
  resolveModel?: ResolveModel
  subagents?: Record<string, SubagentDefinition>
  maxSteps?: number
  reportUsage?: (usage: { inputTokens: number; outputTokens: number }) => void
}) => {
  const subagents: Record<string, SubagentDefinition> = args.subagents ?? prReviewerSubagents
  const resolve = args.resolveModel ?? resolveModel
  const repo = Object.keys(args.checkouts)[0]
  const maxSteps = args.maxSteps ?? SUBAGENT_MAX_STEPS
  return tool({
    description:
      'Run one of the review specialist subagents and wait for its answer. The call blocks until the subagent finishes; a long quiet window is normal, not a timeout.',
    inputSchema: TaskInput,
    execute: async ({ subagent_type, prompt }, options) => {
      const definition = subagents[subagent_type]
      if (definition === undefined) {
        return `Unknown subagent "${subagent_type}". Available: ${Object.keys(subagents).join(', ')}`
      }
      try {
        const result = await generateText({
          model: resolve(definition.model),
          providerOptions: PROVIDER_OPTIONS,
          system: definition.instructions,
          prompt,
          tools: repo
            ? {
                readFile: readFileTool(args.checkouts),
                grep: grepTool(args.checkouts),
                glob: globTool(args.checkouts),
                log: logTool(args.checkouts),
              }
            : {},
          stopWhen: stepCountIs(maxSteps),
          maxOutputTokens: maxOutputTokensFor(definition.model),
          ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        })
        const total = result.steps.reduce(
          (sum, step) => ({
            inputTokens: sum.inputTokens + (step.usage.inputTokens ?? 0),
            outputTokens: sum.outputTokens + (step.usage.outputTokens ?? 0),
          }),
          { inputTokens: 0, outputTokens: 0 },
        )
        args.reportUsage?.(total)
        return result.text
      } catch (error) {
        return `Subagent ${subagent_type} failed: ${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}
