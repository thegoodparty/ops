import { describe, it, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bashTool, MAX_OUTPUT_BYTES, readAgentCoreStream, stopBash } from './bash'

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

  it('can read git history in a checkout the host made', async (t) => {
    if (!available) return t.skip('no docker daemon')
    // The docker box bind-mounts a checkout the host user owns while the
    // container runs as root, and alpine's git refuses a repo owned by another
    // uid unless safe.directory says otherwise. The AgentCore path clones
    // inside the box, so only this backend had the problem.
    // A real repo, created the way isomorphic-git leaves one. On OrbStack the
    // bind mount shows up root-owned, so this does not reproduce the CI runner's
    // uid mismatch; the assertion is that git history is readable at all, and the
    // system-wide safe.directory in the image is what makes it so on ext4.
    const fetch = async (dir: string) => {
      await run('git', ['init', '-q', dir], { cwd: '/' })
      await run('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: dir })
    }
    const bash = tool('git-read', fetch)
    try {
      const out = String(await bash.execute!({ command: 'cd /workspace/o/r && git log --oneline -1' } as never, {} as never))
      assert.match(out, /exit: 0\n[a-f0-9]+ first/)
      assert.doesNotMatch(out, /dubious ownership/)
    } finally {
      await stopBash('git-read')
    }
  })

  it('reports a failing command exit code and stderr', async (t) => {
    if (!available) return t.skip('no docker daemon')
    const bash = tool('fail')
    try {
      const out = String(await bash.execute!({ command: 'ls /no/such/path' } as never, {} as never))
      assert.match(out, /exit: [12]\n/)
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
        await bash.execute!({ command: 'sleep 37 && touch /workspace/ran', timeoutMs: 1_000 } as never, {} as never),
      )
      assert.match(out, /exit: 124/)
      assert.match(out, /exceeded 1s/)
      const after = String(await bash.execute!({ command: 'ls /workspace' } as never, {} as never))
      assert.doesNotMatch(after, /ran/)
      // The whole group is killed, not only the bash the timeout started: a
      // backgrounded child would otherwise keep the exec pipe open and the box
      // busy, which is the state the timeout exists to avoid.
      // Anchored, and with a duration nothing else uses: the container's own
      // `sleep infinity` is PID 1, and an unanchored grep matches its own line.
      const stragglers = String(
        await bash.execute!({ command: "ps -eo args | grep -c '^sleep 37' || true" } as never, {} as never),
      )
      assert.match(stragglers.trim(), /\n0$/)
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

// The production path's response reading, without AWS. This is the only coverage
// the AgentCore branch gets before its first real call: the event stream's
// shape is what the SDK hands back, and a dropped error type would turn a
// refusal into an empty success the model reads as "printed nothing".
describe('reading an AgentCore command response', () => {
  const events = (...list: Record<string, unknown>[]) =>
    (async function* () {
      for (const event of list) yield event
    })() as AsyncIterable<never>

  it('collects both streams and the exit code', async () => {
    const result = await readAgentCoreStream(
      events(
        { chunk: { contentStart: {} } },
        { chunk: { contentDelta: { stdout: 'out' } } },
        { chunk: { contentDelta: { stderr: 'err' } } },
        { chunk: { contentStop: { exitCode: 7, status: 'COMPLETED' } } },
      ),
      60_000,
    )
    assert.deepEqual(result, { exitCode: 7, stdout: 'out', stderr: 'err' })
  })

  it('says when the command timed out', async () => {
    const result = await readAgentCoreStream(
      events({ chunk: { contentStop: { exitCode: 124, status: 'TIMED_OUT' } } }),
      60_000,
    )
    assert.match(result.stderr, /exceeded 60s and was killed/)
  })

  it('reports an exit code of -1 when no stop event arrives', async () => {
    const result = await readAgentCoreStream(events({ chunk: { contentDelta: { stdout: 'x' } } }), 1_000)
    assert.equal(result.exitCode, -1)
    assert.equal(result.stdout, 'x')
  })

  it('throws on every error event type, rather than reading it as an empty success', async () => {
    const types = [
      'accessDeniedException',
      'internalServerException',
      'resourceNotFoundException',
      'serviceQuotaExceededException',
      'throttlingException',
      'validationException',
      'runtimeClientError',
    ]
    for (const type of types) {
      await assert.rejects(
        () => readAgentCoreStream(events({ [type]: { message: 'no' } }), 1_000),
        /AgentCore refused the command: no/,
        type,
      )
    }
  })
})
