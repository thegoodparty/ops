import { cpSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// The Lambda bundle is one esbuild file, so an agent's `prompt.md` has to be
// copied beside it under the agent's own name for `loadPrompt` to find it.
// Without this the bundle throws at load, before the handler runs, and every
// invocation fails.
const agents = 'agents'
const out = join('dist', 'agent-lambda')
for (const entry of readdirSync(agents, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue
  const prompt = join(agents, entry.name, 'prompt.md')
  if (!existsSync(prompt)) continue
  cpSync(prompt, join(out, entry.name, 'prompt.md'), { recursive: true })
}
