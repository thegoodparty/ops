import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore'
import { agentCoreSandbox } from './agentcore'

// The remote backend without AWS: a client whose `send` records the command and
// answers it. What is worth proving here is what happens around the shell call
// — quoting, the lease on the box, and the history boundary.

type Sent = { name: string; input: Record<string, unknown> }

const fakeClient = (onCommand?: (command: string) => { exitCode: number; stdout?: string; stderr?: string }) => {
  const sent: Sent[] = []
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input })
      const body = command.input.body as { command?: string } | undefined
      if (body?.command === undefined) return {}
      const answer = onCommand?.(body.command) ?? { exitCode: 0 }
      const stream = (async function* () {
        yield {
          chunk: {
            contentStart: {},
          },
        }
        if (answer.stdout) {
          yield { chunk: { contentDelta: { stdout: answer.stdout } } }
        }
        if (answer.stderr) {
          yield { chunk: { contentDelta: { stderr: answer.stderr } } }
        }
        yield {
          chunk: {
            contentStop: { exitCode: answer.exitCode, status: 'COMPLETED' },
          },
        }
      })()
      return { stream }
    },
  } as unknown as BedrockAgentCoreClient
  return { client, sent }
}

const ARN = 'arn:aws:bedrock-agentcore:us-west-2:394495727159:runtime/agent-sandbox-abc'
const SHA = 'a'.repeat(40)

describe('the AgentCore sandbox', () => {
  it('clones at the pinned commit, then drops the remote', async () => {
    // Public egress plus a live remote would let a command fetch commits newer
    // than the one this run was given, which is the boundary every repo tool
    // kept.
    const { client, sent } = fakeClient()
    const sandbox = await agentCoreSandbox({
      runtimeArn: ARN,
      repos: { 'o/r': SHA },
      client,
      sessionId: 'b'.repeat(36),
    })
    await sandbox.stop()

    const clone = String((sent[0].input.body as { command: string }).command)
    assert.match(clone, new RegExp(`git fetch -q --depth 50 origin '${SHA}'`))
    assert.match(clone, /git remote remove origin/)
    assert.equal(sent[1].name, 'StopRuntimeSessionCommand')
  })

  it('rejects a repo name or sha with shell syntax, and sends no command', async () => {
    // The repo name comes from an agent's prepare. A name with a `;` in it would
    // otherwise run the rest of the string in the box.
    const { client, sent } = fakeClient()
    await assert.rejects(
      () =>
        agentCoreSandbox({
          runtimeArn: ARN,
          repos: { "o/r'; rm -rf / #": SHA },
          client,
          sessionId: 'b'.repeat(36),
        }),
      /not a repo name/,
    )
    const commands = sent.filter((s) => s.name === 'InvokeAgentRuntimeCommandCommand')
    assert.deepEqual(commands, [], 'no command reached the box')
    // The session it had already named is stopped on the failure path.
    assert.equal(sent.filter((s) => s.name === 'StopRuntimeSessionCommand').length, 1)
  })

  it('quotes a repo name and a sha that pass the allowlist', async () => {
    // Defense in depth: the value is single-quoted even after the allowlist, so a
    // future widening of the pattern cannot become a shell injection.
    const { client, sent } = fakeClient()
    await agentCoreSandbox({
      runtimeArn: ARN,
      repos: { 'goodparty.org/ops': SHA },
      client,
      sessionId: 'b'.repeat(36),
    })
    const command = String((sent[0].input.body as { command: string }).command)
    assert.match(command, /'https:\/\/github\.com\/goodparty\.org\/ops\.git'/)
  })

  it('stops the box when the clone fails, since the run has no world to clean', async () => {
    // `prepare` failing leaves nothing that holds the sandbox, so the run's
    // `finally` never runs and the session would bill until the idle timeout.
    const { client, sent } = fakeClient(() => ({ exitCode: 1, stderr: 'not found' }))
    await assert.rejects(
      () =>
        agentCoreSandbox({
          runtimeArn: ARN,
          repos: { 'o/r': SHA },
          client,
          sessionId: 'b'.repeat(36),
        }),
      /could not check out o\/r at/,
    )
    const stops = sent.filter((s) => s.name === 'StopRuntimeSessionCommand')
    assert.equal(stops.length, 1, 'the failed clone stopped its own session')
  })

  it('reports the exit code and both streams', async () => {
    const { client } = fakeClient((command) =>
      command.includes('boom') ? { exitCode: 7, stdout: 'out', stderr: 'err' } : { exitCode: 0 },
    )
    const sandbox = await agentCoreSandbox({
      runtimeArn: ARN,
      repos: {},
      client,
      sessionId: 'b'.repeat(36),
    })
    const result = await sandbox.exec('boom')
    assert.deepEqual(result, { exitCode: 7, stdout: 'out', stderr: 'err' })
    await sandbox.stop()
  })
})
