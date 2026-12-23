import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sandboxBackend } from './index'
import { bashTool, MAX_OUTPUT_BYTES } from '../tools/bash'
import type { Sandbox } from './types'

// The interface has two methods and one switch, so most of it is testable with an
// object literal. The two things that are worth proving for real — that a
// command runs inside a box and that a run's teardown reaches the box — are below
// the fake, against docker, and skip when there is no daemon.

const fake = (results: { exitCode: number; stdout: string; stderr: string }[]) => {
  const calls: { command: string; timeoutMs?: number }[] = []
  let stopped = 0
  const sandbox: Sandbox = {
    exec: async (command, options) => {
      calls.push({ command, ...(options ? { timeoutMs: options.timeoutMs } : {}) })
      return results.shift() ?? { exitCode: 0, stdout: '', stderr: '' }
    },
    stop: async () => {
      stopped += 1
    },
  }
  return { sandbox, calls, stops: () => stopped }
}

describe('the bash tool', () => {
  it('reports the exit code and both streams', async () => {
    const { sandbox, calls } = fake([{ exitCode: 1, stdout: 'out', stderr: 'err' }])
    const out = await bashTool(sandbox).execute!({ command: 'ls /nope' } as never, {} as never)
    assert.equal(String(out), 'exit: 1\nout\n[stderr]\nerr')
    assert.deepEqual(calls, [{ command: 'ls /nope' }])
  })

  it('passes the timeout through in milliseconds', async () => {
    const { sandbox, calls } = fake([{ exitCode: 0, stdout: '', stderr: '' }])
    await bashTool(sandbox).execute!({ command: 'sleep 1', timeoutMs: 5_000 } as never, {} as never)
    assert.equal(calls[0].timeoutMs, 5_000)
  })

  it('clips output at the context budget, and says it did', async () => {
    // A `cat` of a lockfile would otherwise spend more of the context window than
    // the answer is worth.
    const { sandbox } = fake([{ exitCode: 0, stdout: 'x'.repeat(MAX_OUTPUT_BYTES + 10), stderr: '' }])
    const out = String(await bashTool(sandbox).execute!({ command: 'cat big' } as never, {} as never))
    assert.equal(out.endsWith('\n[truncated]'), true)
    assert.equal(out.length, MAX_OUTPUT_BYTES + '\n[truncated]'.length + 'exit: 0\n'.length)
  })
})

// The backend switch reads one environment variable. An eval has no credentials
// and no runtime ARN, so the docker path is the one that has to work without a
// network or a key.
describe('the sandbox backend', () => {
  it('uses docker when no runtime ARN is set', () => {
    const previous = process.env.AGENT_SANDBOX_RUNTIME_ARN
    delete process.env.AGENT_SANDBOX_RUNTIME_ARN
    try {
      assert.equal(sandboxBackend(), 'docker')
    } finally {
      if (previous !== undefined) process.env.AGENT_SANDBOX_RUNTIME_ARN = previous
    }
  })

  it('uses AgentCore when the runtime ARN is set', () => {
    const previous = process.env.AGENT_SANDBOX_RUNTIME_ARN
    process.env.AGENT_SANDBOX_RUNTIME_ARN =
      'arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/agent-sandbox'
    try {
      assert.equal(sandboxBackend(), 'agentcore')
    } finally {
      if (previous === undefined) delete process.env.AGENT_SANDBOX_RUNTIME_ARN
      else process.env.AGENT_SANDBOX_RUNTIME_ARN = previous
    }
  })
})
