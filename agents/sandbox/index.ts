import { agentCoreSandbox } from './agentcore'
import { dockerSandbox } from './docker'
import type { Sandbox } from './types'

// Which box a run gets. The interface is the same either way, so an agent's
// `prepare` asks for a sandbox and never learns which backend it got.
//
// The switch is one environment variable, and it is the ARN of the runtime
// Pulumi deploys. Unset — a laptop, an eval, CI — means docker, which needs no
// AWS credentials at all. That is the whole reason the eval job stays offline.
//
//   AGENT_SANDBOX_RUNTIME_ARN  AgentCore Runtime in production
//   (unset)                    docker on this machine

export const sandboxBackend = (): 'agentcore' | 'docker' =>
  process.env.AGENT_SANDBOX_RUNTIME_ARN?.trim() ? 'agentcore' : 'docker'

export const sandboxFor = async (options: {
  repos: Record<string, string>
  runId: string
}): Promise<Sandbox> => {
  const runtimeArn = process.env.AGENT_SANDBOX_RUNTIME_ARN?.trim()
  if (runtimeArn) {
    return agentCoreSandbox({ runtimeArn, ...options })
  }
  return dockerSandbox(options)
}

export type { ExecResult, Sandbox } from './types'
