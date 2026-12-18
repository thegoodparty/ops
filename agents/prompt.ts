import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// An agent's prompt lives beside its code and is read at import time, so it is
// reviewable as prose and diffable as prose.
//
// Two layouts have to work. Under `tsx` the file is `agents/<id>/prompt.md`. In the
// Lambda bundle esbuild writes one flat file and `build:agents` copies each
// agent's `prompt.md` to `<bundle>/<id>/prompt.md`, so the bundle sits at
// `dist/agent-lambda/` and the prompts beside it at `dist/agent-lambda/<id>/`.
// Reading both means no build step can silently ship an agent whose prompt is
// missing, and a missing one throws at load rather than at the first model call.
export const loadPrompt = (agentId: string, dir: string): string => {
  const beside = join(dir, 'prompt.md')
  const bundled = join(dir, agentId, 'prompt.md')
  const path = existsSync(beside) ? beside : bundled
  if (!existsSync(path)) {
    throw new Error(
      `no prompt for agent "${agentId}". Looked for ${beside} and ${bundled}.`,
    )
  }
  return readFileSync(path, 'utf8')
}
