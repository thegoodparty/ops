import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dockerSandbox } from './docker'
import { bashTool } from '../tools/bash'

// Against a real docker daemon, so these skip rather than fail where there is
// none: the eval CI job and a laptop both have one, a bare container does not.
//
// The image is built from `agents/sandbox/Dockerfile`, which is the same file
// AgentCore runs. What is proven here is what an eval depends on: the image
// starts, a command sees the mounted checkout, the working directory is the one
// the prompt names, and a fresh bash per call means state has to be a file.

const run = promisify(execFile)
const IMAGE = 'agent-sandbox:test'

const dockerAvailable = async (): Promise<boolean> => {
  try {
    await run('docker', ['info'])
    return true
  } catch {
    return false
  }
}

const built = async (): Promise<boolean> => {
  if (!(await dockerAvailable())) return false
  try {
    await run('docker', ['build', '-q', '-t', IMAGE, join(__dirname)])
    return true
  } catch {
    return false
  }
}

describe('the docker sandbox', () => {
  let ready = false
  before(async () => {
    ready = await built()
  })

  it('runs a command in a fresh bash at the workspace', async (t) => {
    if (!ready) return t.skip('no docker daemon')
    const sandbox = await dockerSandbox({ repos: {}, runId: 'fresh-bash', image: IMAGE })
    try {
      assert.equal((await sandbox.exec('pwd')).stdout.trim(), '/workspace')
      // Not carried over: each call is a new bash process.
      await sandbox.exec('export FOO=bar')
      assert.equal((await sandbox.exec('echo "[$FOO]"')).stdout.trim(), '[]')
    } finally {
      await sandbox.stop()
    }
  })

  it('reports a failing command exit code and stderr', async (t) => {
    if (!ready) return t.skip('no docker daemon')
    const sandbox = await dockerSandbox({ repos: {}, runId: 'exit-code', image: IMAGE })
    try {
      const result = await sandbox.exec('ls /no/such/path')
      assert.notEqual(result.exitCode, 0)
      assert.match(result.stderr, /No such file/)
    } finally {
      await sandbox.stop()
    }
  })

  it('mounts a checkout at the path the prompt names', async (t) => {
    if (!ready) return t.skip('no docker daemon')
    // A fetch that writes a file instead of hitting GitHub, so the test stays
    // offline. The repo key is the mount path under /workspace.
    let mounted = ''
    const fetch = async (dir: string, _repo: string, sha: string) => {
      mounted = dir
      await writeFile(join(dir, 'answer.txt'), `${sha}\n`)
    }
    const sandbox = await dockerSandbox({
      repos: { 'o/r': 'a'.repeat(40) },
      runId: 'mount',
      image: IMAGE,
      fetch,
    })
    try {
      const out = String(
        await bashTool(sandbox).execute!({ command: 'cat /workspace/o/r/answer.txt' } as never, {} as never),
      )
      assert.match(out, /exit: 0\n[a]{40}/)
    } finally {
      await sandbox.stop()
    }
    // The mounted checkout is the sandbox's to remove: nothing else holds it.
    assert.notEqual(mounted, '')
    assert.equal(existsSync(mounted), false)
  })

  it('stops a command that runs past its timeout, inside the box', async (t) => {
    if (!ready) return t.skip('no docker daemon')
    const sandbox = await dockerSandbox({ repos: {}, runId: 'timeout', image: IMAGE })
    try {
      const result = await sandbox.exec('sleep 30 && touch /workspace/ran', { timeoutMs: 1_000 })
      assert.equal(result.exitCode, 124)
      assert.match(result.stderr, /exceeded 1s/)
      // Killed, not orphaned: the box is still usable and the command is gone,
      // so the work after the sleep never happened.
      const after = await sandbox.exec('ls /workspace')
      assert.doesNotMatch(after.stdout, /ran/)
    } finally {
      await sandbox.stop()
    }
  })
})
