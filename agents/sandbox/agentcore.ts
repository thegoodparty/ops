import {
  BedrockAgentCoreClient,
  InvokeAgentRuntimeCommandCommand,
  StopRuntimeSessionCommand,
} from '@aws-sdk/client-bedrock-agentcore'
import { randomUUID } from 'node:crypto'
import type { ExecResult, Sandbox } from './types'

// AgentCore Runtime. One session is one microVM, and the session exists as soon
// as a command names it — there is no create call. The runtime itself is an
// image in ECR provisioned once by Pulumi; the ARN of it is the only value this
// adapter needs.
//
// The box has the internet here, unlike the Docker backend, so the checkout is a
// clone inside the session rather than a mount. That is also why production is
// the backend that needs an egress decision: see the runtime's network
// configuration in deploy-infrastructure/agents/sandbox.ts.

// AgentCore requires a session ID of at least 33 characters. A uuid is 36.
const newSessionId = (): string => randomUUID()

const WORKSPACE = '/workspace'

// The values interpolated into the clone command are quoted, not trusted. They
// come from an agent's `prepare`, which is ordinary code, and a repo name with a
// `;` in it would otherwise run whatever followed it in the box.
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

// `<owner>/<name>` and a 40-char sha, which is what `repoName` and `commitSha`
// already enforce. Re-checked here because this is the layer that pastes them
// into a shell, and the check has to be at the paste.
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA_PATTERN = /^[0-9a-f]{40}$/

export type AgentCoreSandboxOptions = {
  // The runtime ARN provisioned once for every agent's bash tool.
  runtimeArn: string
  // `<owner>/<name>` -> commit sha, cloned into the session at the same path the
  // Docker backend mounts.
  repos: Record<string, string>
  client?: BedrockAgentCoreClient
  sessionId?: string
}

export const agentCoreSandbox = async (options: AgentCoreSandboxOptions): Promise<Sandbox> => {
  const client = options.client ?? new BedrockAgentCoreClient({})
  const sessionId = options.sessionId ?? newSessionId()

  const exec = async (command: string, execOptions?: { timeoutMs?: number }): Promise<ExecResult> => {
    const timeout = Math.ceil((execOptions?.timeoutMs ?? 60_000) / 1000)
    const response = await client.send(
      new InvokeAgentRuntimeCommandCommand({
        agentRuntimeArn: options.runtimeArn,
        runtimeSessionId: sessionId,
        contentType: 'application/json',
        accept: 'application/vnd.amazon.eventstream',
        body: { command, timeout },
      }),
    )

    let stdout = ''
    let stderr = ''
    let exitCode = -1
    let status = 'COMPLETED'
    // The response carries exceptions as events on the same stream as the output,
    // so a loop that only looks for `chunk` would see an empty result and no
    // error — which would read to the model as "the command printed nothing".
    for await (const event of response.stream ?? []) {
      if (event.chunk?.contentDelta?.stdout) stdout += event.chunk.contentDelta.stdout
      if (event.chunk?.contentDelta?.stderr) stderr += event.chunk.contentDelta.stderr
      if (event.chunk?.contentStop) {
        exitCode = event.chunk.contentStop.exitCode ?? -1
        status = event.chunk.contentStop.status ?? 'COMPLETED'
      }
      const failure =
        event.accessDeniedException ??
        event.internalServerException ??
        event.resourceNotFoundException ??
        event.serviceQuotaExceededException ??
        event.throttlingException ??
        event.validationException ??
        event.runtimeClientError
      if (failure) {
        throw new Error(
          `AgentCore refused the command: ${failure.message ?? JSON.stringify(failure)}`,
        )
      }
    }
    if (status === 'TIMED_OUT') {
      stderr += `${stderr ? '\n' : ''}the command exceeded ${Math.ceil((execOptions?.timeoutMs ?? 60_000) / 1000)}s and was killed`
    }
    return { exitCode, stdout, stderr }
  }

  // The box is only stopped by the run's `finally`, which never runs if the
  // clone below throws — `prepare` failing leaves no world to clean. So this
  // function stops what it made before rethrowing.
  const stop = async () => {
    await client
      .send(
        new StopRuntimeSessionCommand({
          agentRuntimeArn: options.runtimeArn,
          runtimeSessionId: sessionId,
        }),
      )
      .catch(() => {})
  }

  try {
    for (const [repo, sha] of Object.entries(options.repos)) {
      if (!REPO_PATTERN.test(repo)) {
        throw new Error(`not a repo name: ${repo}. Expected <owner>/<name>.`)
      }
      if (!SHA_PATTERN.test(sha)) {
        throw new Error(`not a commit sha: ${sha}. Expected 40 lowercase hex characters.`)
      }
      const dir = `${WORKSPACE}/${repo}`
      // Public repositories only: there is no GitHub token in the deployed
      // Lambda, so an authenticated clone would need a credential put into the
      // box, which is a decision this tool has not made. The failure is named so
      // a private repo reads as "not supported here" rather than "not found".
      //
      // The remote is removed after the checkout. The boundary every repo tool
      // kept is "nothing newer than the commit this run was given", and a live
      // remote plus public egress would let `git fetch` cross it.
      const clone = await exec(
        [
          `mkdir -p ${shellQuote(dir)}`,
          `cd ${shellQuote(dir)}`,
          `git init -q`,
          `git remote add origin ${shellQuote(`https://github.com/${repo}.git`)}`,
          `git fetch -q --depth 50 origin ${shellQuote(sha)}`,
          `git checkout -q FETCH_HEAD`,
          `git remote remove origin`,
        ].join(' && '),
        { timeoutMs: 180_000 },
      )
      if (clone.exitCode !== 0) {
        throw new Error(
          `could not check out ${repo} at ${sha} in the sandbox (public repositories only): ${
            clone.stderr || clone.stdout
          }`,
        )
      }
    }
  } catch (error) {
    await stop()
    throw error
  }

  return { exec, stop }
}
