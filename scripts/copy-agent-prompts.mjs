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
  // A folder an agent reads at run time (the pr-reviewer's post-mortems) sits
  // beside its code, the same way the prompt does, and has to reach the bundle
  // under the agent's own name. `loadDataDir` reads both layouts.
  const data = join(agents, entry.name, 'postmortems')
  if (existsSync(data)) {
    cpSync(data, join(out, entry.name, 'postmortems'), { recursive: true })
  }
  // The pr-reviewer's subagent prompts sit beside its code the same way: one
  // markdown file per subagent, read at run time by `subagents.ts`.
  const subagents = join(agents, entry.name, 'subagents')
  if (existsSync(subagents)) {
    cpSync(subagents, join(out, entry.name, 'subagents'), { recursive: true })
  }
}
