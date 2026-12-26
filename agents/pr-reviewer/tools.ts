import { globTool, grepTool, logTool, readFileTool } from '../tools/repo'
import type { Checkouts } from '../tools/repo'
import type { World } from '../types'

// The repo tools over the run's checkout. Exported so an eval binds the same set
// to the world it built rather than a second copy that could drift.
export const prReviewerTools = (world: World) => {
  const checkouts: Checkouts = world.checkouts ?? {}
  return {
    readFile: readFileTool(checkouts),
    grep: grepTool(checkouts),
    glob: globTool(checkouts),
    log: logTool(checkouts),
  }
}
