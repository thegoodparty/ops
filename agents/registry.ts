import type { Agent } from './types'

// The registry is built from the files in `agents/` rather than filled by
// imports: a file that exports a default agent is an agent, and nothing else has
// to be edited to add one. `agents/codegen.ts` does the importing, because
// TypeScript cannot enumerate a directory.

// Every generic is `any` here and nowhere else. A registry holds agents with
// different request, input and output shapes, so there is no common type to name;
// `getAgent` hands back the erased agent and the caller is the one that knows
// which id it asked for.
type AnyAgent = Agent<any, any, any>

const registry = new Map<string, AnyAgent>()

export const registerAgent = <Intake, Input, Output>(
  agent: Agent<Intake, Input, Output>,
): Agent<Intake, Input, Output> => {
  if (registry.has(agent.id)) {
    throw new Error(
      `agent id "${agent.id}" is defined twice. Ids are also the Lambda name and the S3 prefix, so two agents cannot share one.`,
    )
  }
  registry.set(agent.id, agent as AnyAgent)
  return agent
}

export const getAgent = (id: string): AnyAgent => {
  const agent = registry.get(id)
  if (!agent) {
    const known = [...registry.keys()].sort().join(', ') || '(none)'
    throw new Error(`no agent "${id}". Known: ${known}`)
  }
  return agent
}

export const listAgents = (): AnyAgent[] =>
  [...registry.values()].sort((a, b) => a.id.localeCompare(b.id))
