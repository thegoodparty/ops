import type { Agent } from './types'

// The registry is built from the files in `agents/` rather than filled by
// imports: a file that exports a default agent is an agent, and nothing else
// has to be edited to add one. `agents/index.ts` does the importing, because
// TypeScript cannot enumerate a directory.

const registry = new Map<string, Agent<unknown, unknown>>()

export const registerAgent = <Input, Output>(
  agent: Agent<Input, Output>,
): Agent<Input, Output> => {
  if (registry.has(agent.id)) {
    throw new Error(
      `agent id "${agent.id}" is defined twice. Ids are also the Lambda name and the S3 prefix, so two agents cannot share one.`,
    )
  }
  registry.set(agent.id, agent as Agent<unknown, unknown>)
  return agent
}

export const getAgent = (id: string): Agent<unknown, unknown> => {
  const agent = registry.get(id)
  if (!agent) {
    const known = [...registry.keys()].sort().join(', ') || '(none)'
    throw new Error(`no agent "${id}". Known: ${known}`)
  }
  return agent
}

export const listAgents = (): Agent<unknown, unknown>[] =>
  [...registry.values()].sort((a, b) => a.id.localeCompare(b.id))
