import { globTool, grepTool, logTool, readFileTool } from '../tools/repo'
import { taskTool } from './subagents'
import type { Checkouts } from '../tools/repo'
import type { World } from '../types'

// The repo tools over the run's checkout, plus the `task` tool that spawns the
// specialist subagents (scout, architect, deep-reviewer). Exported so an eval
// binds the same set to the world it built rather than a second copy that
// could drift.
export const prReviewerTools = (
  world: World,
  _prompt?: unknown,
  options?: { reportUsage?: (usage: { inputTokens: number; outputTokens: number }) => void },
) => {
  const checkouts: Checkouts = world.checkouts ?? {}
  return {
    readFile: readFileTool(checkouts),
    grep: grepTool(checkouts),
    glob: globTool(checkouts),
    log: logTool(checkouts),
    task: taskTool({ checkouts, reportUsage: options?.reportUsage }),
  }
}
