import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bashTool, MAX_OUTPUT_BYTES, stopBash } from './bash'

// Against a real docker daemon, so these skip rather than fail where there is
// none: the eval CI job and a laptop both have one.
//
// The image is `bash.Dockerfile`, the same one AgentCore runs in production, so
// what is proven here is what an eval depends on: the command sees the mounted
// checkout at the path the prompt names, each call is a fresh bash, a timeout
// kills the command inside the box, and the run's teardown removes everything.

const run = promisify(execFile)
const IMAGE = 'agent-sandbox:local'
const SHA = 'a'.repeat(40)

const ready = async (): Promise<boolean> => {
  try {
    await run('docker', ['info'])
    await run('docker', ['build', '-q', '-t', IMAGE, '-f', join(__dirname, 'bash.Dockerfile'), __dirname])
    return true
  } catch {
    return false
  }
}

describe('the bash tool', () => {
  let available = false
  before(async () => {
    available = await ready()
  })

  // A fetch that writes a file instead of hitting GitHub, so these stay offline
  // and finish in milliseconds. Every case here passes one.
  const localFetch = async (dir: string, _repo: string, sha: string) => {
    await writeFile(join(dir, 'answer.txt'), `${sha}\n`)
  }

  const tool = (runId: string, fetch = localFetch) =>
    bashTool({ repos: { 'o/r': SHA }, runId, fetch })

  it('runs a command in a fresh bash at the workspace', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('fresh')
    try {
      const out = String(await bash.execute!({ command: 'pwd' } as never, {} as never))
      assert.match(out, /exit: 0\n\/workspace/)
      // Not carried over: each call is a new bash process.
      await bash.execute!({ command: 'export FOO=bar' } as never, {} as never)
      const echoed = String(await bash.execute!({ command: 'echo "[$FOO]"' } as never, {} as never))
      assert.match(echoed, /\[\]/)
    } finally {
      await stopBash('fresh')
    }
  })

  it('mounts the checkout at the path the prompt names', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('mount')
    try {
      const out = String(
        await bash.execute!({ command: 'cat /workspace/o/r/answer.txt' } as never, {} as never),
      )
      assert.match(out, new RegExp(`exit: 0\\n${SHA}`))
    } finally {
      await stopBash('mount')
    }
  })

  it('reports a failing command exit code and stderr', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('fail')
    try {
      const out = String(await bash.execute!({ command: 'ls /no/such/path' } as never, {} as never))
      assert.match(out, /exit: 1/)
      assert.match(out, /No such file/)
    } finally {
      await stopBash('fail')
    }
  })

  it('clips output at the context budget, and says it did', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('clip')
    try {
      const out = String(
        await bash.execute!({ command: `seq 1 ${MAX_OUTPUT_BYTES}` } as never, {} as never),
      )
      assert.match(out, /\[truncated\]/)
      assert.equal(out.includes('\n[truncated]'), true)
    } finally {
      await stopBash('clip')
    }
  })

  it('stops a command that runs past its timeout, inside the box', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('timeout')
    try {
      const out = String(
        await bash.execute!({ command: 'sleep 30 && touch /workspace/ran', timeoutMs: 1_000 } as never, {} as never),
      )
      assert.match(out, /exit: 124/)
      assert.match(out, /exceeded 1s/)
      const after = String(await bash.execute!({ command: 'ls /workspace' } as never, {} as never))
      assert.doesNotMatch(after, /ran/)
    } finally {
      await stopBash('timeout')
    }
  })

  it('tears the box down, container and checkout', async (t) => {
    if (!available) return t.skip('no docker daemon')
    let mounted = ''
    const fetch = async (dir: string, _repo: string, sha: string) => {
      mounted = dir
      await localFetch(dir, _repo, sha)
    }
    const bash = tool('teardown', fetch)
    await bash.execute!({ command: 'true' } as never, {} as never)
    assert.notEqual(mounted, '')
    assert.equal(existsSync(mounted), true)
    await stopBash('teardown')
    assert.equal(existsSync(mounted), false, 'the checkout is removed with the box')
  })

  it('starts no box for an agent that never calls bash', async (t) => {
    if (!available) return t.skip('no docker daemon')
    // The box starts on the first command, so building the tool costs a run
    // nothing: a labelled container would exist only if the start were eager.
    const runId = `never-called-${Date.now()}`
    let fetched = 0
    bashTool({
      repos: { 'o/r': SHA },
      runId,
      fetch: async (dir, repo, sha) => {
        fetched += 1
        await localFetch(dir, repo, sha)
      },
    })
    const { stdout } = await run('docker', ['ps', '-a', '--filter', `label=agent-run=${runId}`, '--format', '{{.Names}}'])
    assert.deepEqual(stdout.trim(), '', 'no container was made for an unused tool')
    assert.equal(fetched, 0, 'the checkout was not fetched')
  })
})
