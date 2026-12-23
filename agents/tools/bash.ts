import { tool } from 'ai'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { fetchInto } from './repo'
import type { FetchDir } from './repo'

// The one repo-facing tool: a shell command in a small Linux box with a
// repository checked out at one commit. `cat`, `rg`, `find`, `git log` are
// things a shell already does, and a model is better at using a shell it has
// read a million examples of than at guessing the shape of a bespoke grep tool.
//
// The box is the same image in two places — `bash.Dockerfile`, alpine with bash,
// git and ripgrep. Where it runs is one environment variable:
//
//   AGENT_SANDBOX_RUNTIME_ARN  an AgentCore Runtime session (production)
//   (unset)                    a local docker container (laptop, evals)
//
// Nothing else differs, so a run and a case drive the same code.

const run = promisify(execFile)

export const MAX_OUTPUT_BYTES = 40_000
const WORKSPACE = '/workspace'
const image = () => process.env.AGENT_SANDBOX_IMAGE ?? 'agent-sandbox:local'
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const DEFAULT_TIMEOUT_MS = 60_000

type ExecResult = { exitCode: number; stdout: string; stderr: string }

type Box = {
  exec: (command: string, timeoutMs: number) => Promise<ExecResult>
  stop: () => Promise<void>
}

const clipped = (text: string): string =>
  text.length > MAX_OUTPUT_BYTES ? `${text.slice(0, MAX_OUTPUT_BYTES)}\n[truncated]` : text

const timeoutNote = (timeoutMs: number): string =>
  `the command exceeded ${Math.ceil(timeoutMs / 1000)}s and was killed`

// A box that has to be stopped when the run ends. Keyed by run so `stopBash`
// can end it: the tool cannot own the teardown, because it does not know when
// the agent is done and a `finally` there would close the box between commands.
const boxes = new Map<string, () => Promise<void>>()

export const stopBash = async (runId: string): Promise<void> => {
  const stop = boxes.get(runId)
  boxes.delete(runId)
  await stop?.().catch(() => {})
}

const checkRepos = (repos: Record<string, string>): void => {
  for (const [repo, sha] of Object.entries(repos)) {
    if (!REPO_PATTERN.test(repo)) throw new Error(`not a repo name: ${repo}. Expected <owner>/<name>.`)
    if (!SHA_PATTERN.test(sha)) {
      throw new Error(`not a commit sha: ${sha}. Expected 40 lowercase hex characters.`)
    }
  }
}

// ---- local: docker ---------------------------------------------------------

// The timeout runs inside the box, by coreutils' timeout, rather than by
// killing the host-side `docker exec`: a killed client leaves the command
// running, and the next call finds the box busy with work the run gave up on.
// busybox's timeout leaves a signal status where GNU reports 124, so the status
// is normalized here and the reason goes in stderr where the model reads it.
const dockerExecScript =
  'secs=$1; shift; timeout -k 5 "$secs" bash -lc "$1"; rc=$?; ' +
  'if [ $rc -eq 124 ] || [ $rc -eq 143 ]; then printf "the command exceeded %ss and was killed\\n" "$secs" >&2; exit 124; fi; ' +
  'exit $rc'

const dockerBox = async (
  runId: string,
  repos: Record<string, string>,
  fetch: FetchDir,
): Promise<Box> => {
  // A random suffix, not just the run id: eval run ids repeat between runs
  // (`<case>#1`), so two runs at once would collide and the second run's
  // cleanup would kill the first's box mid-command.
  const name = `agent-bash-${randomUUID().slice(0, 12)}`
  const mounts: string[] = []
  const dirs: string[] = []

  const stop = async () => {
    await run('docker', ['rm', '-f', name]).catch(() => {})
    for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    for (const [repo, sha] of Object.entries(repos)) {
      const dir = await mkdtemp(join(tmpdir(), 'agent-repo-'))
      dirs.push(dir)
      await fetch(dir, repo, sha, process.env)
      mounts.push('-v', `${dir}:${WORKSPACE}/${repo}`)
    }
    // --network=none: an eval is hermetic, so a command that reaches for the
    // internet fails where it happened instead of answering differently later.
    await run('docker', [
      'run',
      '-d',
      '--name',
      name,
      // A label so a test can ask whether a box exists at all: the name carries
      // a random suffix and nothing else ties a container back to its run.
      '--label',
      `agent-run=${runId}`,
      '--network=none',
      ...mounts,
      image(),
      'sleep',
      'infinity',
    ])
  } catch (error) {
    await stop()
    throw error
  }

  boxes.set(runId, stop)

  return {
    exec: async (command, timeoutMs) => {
      try {
        const { stdout, stderr } = await run(
          'docker',
          ['exec', '-w', WORKSPACE, name, 'sh', '-c', dockerExecScript, '--', String(Math.ceil(timeoutMs / 1000)), command],
          // A backstop, not the timeout: the in-box timeout is what reports the
          // reason and leaves the box usable. This only bounds a client that a
          // wedged exec could otherwise hold open forever.
          { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs + 30_000 },
        )
        return { exitCode: 0, stdout, stderr }
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string }
        // Over maxBuffer the child is killed and the error has a string code.
        // Clipping is the tool's job, so this is a result and not a throw.
        if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          return {
            exitCode: 0,
            stdout: `${failure.stdout ?? ''}\n[output exceeded the buffer and was cut]`,
            stderr: failure.stderr ?? '',
          }
        }
        if (typeof failure.code !== 'number') throw error
        return { exitCode: failure.code, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
      }
    },
    stop,
  }
}

// ---- production: AgentCore Runtime ----------------------------------------

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

// One InvokeAgentRuntimeCommand response, read into an exit code and two
// streams. Pure, because it is the part with the branches — seven error event
// types, a TIMED_OUT stop, a missing stop — and the only way to exercise them
// before the first real AWS call is to feed it events.
export const readAgentCoreStream = async (
  stream: AsyncIterable<EventStreamEvent> | undefined,
  timeoutMs: number,
): Promise<ExecResult> => {
  let stdout = ''
  let stderr = ''
  let exitCode = -1
  let status = 'COMPLETED'
  for await (const event of stream ?? []) {
    if (event.chunk?.contentDelta?.stdout) stdout += event.chunk.contentDelta.stdout
    if (event.chunk?.contentDelta?.stderr) stderr += event.chunk.contentDelta.stderr
    if (event.chunk?.contentStop) {
      exitCode = event.chunk.contentStop.exitCode ?? -1
      status = event.chunk.contentStop.status ?? 'COMPLETED'
    }
    // Errors arrive as events on the same stream as the output, so a loop that
    // only looked for `chunk` would report "printed nothing" for a refusal.
    const failure =
      event.accessDeniedException ??
      event.internalServerException ??
      event.resourceNotFoundException ??
      event.serviceQuotaExceededException ??
      event.throttlingException ??
      event.validationException ??
      event.runtimeClientError
    if (failure) throw new Error(`AgentCore refused the command: ${failure.message ?? JSON.stringify(failure)}`)
  }
  if (status === 'TIMED_OUT') stderr += `${stderr ? '\n' : ''}${timeoutNote(timeoutMs)}`
  return { exitCode, stdout, stderr }
}

type EventStreamEvent = {
  chunk?: {
    contentDelta?: { stdout?: string; stderr?: string }
    contentStop?: { exitCode?: number; status?: string }
  }
  accessDeniedException?: { message?: string }
  internalServerException?: { message?: string }
  resourceNotFoundException?: { message?: string }
  serviceQuotaExceededException?: { message?: string }
  throttlingException?: { message?: string }
  validationException?: { message?: string }
  runtimeClientError?: { message?: string }
}

const agentCoreBox = async (
  runId: string,
  runtimeArn: string,
  repos: Record<string, string>,
): Promise<Box> => {
  const { BedrockAgentCoreClient, InvokeAgentRuntimeCommandCommand, StopRuntimeSessionCommand } =
    await import('@aws-sdk/client-bedrock-agentcore')
  const client = new BedrockAgentCoreClient({})
  // AgentCore needs a session id of at least 33 characters; a uuid is 36.
  const sessionId = randomUUID()

  const exec = async (command: string, timeoutMs: number): Promise<ExecResult> => {
    const response = await client.send(
      new InvokeAgentRuntimeCommandCommand({
        agentRuntimeArn: runtimeArn,
        runtimeSessionId: sessionId,
        contentType: 'application/json',
        accept: 'application/vnd.amazon.eventstream',
        body: { command, timeout: Math.ceil(timeoutMs / 1000) },
      }),
    )
    return readAgentCoreStream(response.stream as AsyncIterable<EventStreamEvent> | undefined, timeoutMs)
  }

  const stop = async () => {
    await client
      .send(new StopRuntimeSessionCommand({ agentRuntimeArn: runtimeArn, runtimeSessionId: sessionId }))
      .catch(() => {})
  }

  try {
    for (const [repo, sha] of Object.entries(repos)) {
      const dir = `${WORKSPACE}/${repo}`
      // Public repositories only. The Docker path's fetch uses GH_TOKEN when it
      // is set (a rate limit), and an agent's own secret can carry one; none is
      // passed into the box, because a token inside a box that runs
      // model-directed commands is a credential an injection could spend. Every
      // repo these agents read is public, so an unauthenticated clone works.
      //
      // The commit boundary is not enforced here. The box has public egress (the
      // clone needs GitHub), so a command can `git fetch <url>` or `curl` the raw
      // file at a newer commit. Only the Docker backend, which has no network,
      // holds that line. The prompt says the checkout is at the run's commit; a
      // review that depends on the boundary needs an egress-restricted runtime.
      const clone = await exec(
        [
          `mkdir -p ${shellQuote(dir)}`,
          `cd ${shellQuote(dir)}`,
          `git init -q`,
          `git remote add origin ${shellQuote(`https://github.com/${repo}.git`)}`,
          `git fetch -q --depth 50 origin ${shellQuote(sha)}`,
          `git checkout -q FETCH_HEAD`,
        ].join(' && '),
        180_000,
      )
      if (clone.exitCode !== 0) {
        throw new Error(`could not check out ${repo} at ${sha} (public repositories only): ${clone.stderr || clone.stdout}`)
      }
    }
  } catch (error) {
    await stop()
    throw error
  }

  boxes.set(runId, stop)
  return { exec, stop }
}

// ---- the tool --------------------------------------------------------------

export type BashToolOptions = {
  // `<owner>/<name>` -> commit sha, at the commit this run was given.
  repos: Record<string, string>
  // The run this box belongs to, so `stopBash` can end it.
  runId: string
  // How a checkout is fetched. A test passes its own so no network is needed.
  fetch?: FetchDir
}

export const bashTool = (options: BashToolOptions) => {
  checkRepos(options.repos)
  // The box starts on the first command, not here: an agent that never calls
  // bash should not pay for a container or a session.
  let box: Promise<Box> | undefined
  const start = () => {
    if (!box) {
      const runtimeArn = process.env.AGENT_SANDBOX_RUNTIME_ARN?.trim()
      box = runtimeArn
        ? agentCoreBox(options.runId, runtimeArn, options.repos)
        : dockerBox(options.runId, options.repos, options.fetch ?? fetchInto)
    }
    return box
  }

  return tool({
    description:
      'Run a shell command in a Linux box that has the repository checked out at one commit. Each call is a fresh bash: no shell history or exported variables carry between calls, though files you write persist. The working directory is /workspace and the repository is at /workspace/<owner>/<name>. Nothing here survives the run.',
    inputSchema: z.object({
      command: z.string().min(1),
      timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    }),
    execute: async ({ command, timeoutMs }) => {
      const result = await (await start()).exec(command, timeoutMs ?? DEFAULT_TIMEOUT_MS)
      return [
        `exit: ${result.exitCode}`,
        result.stdout ? clipped(result.stdout) : '',
        result.stderr ? `[stderr]\n${clipped(result.stderr)}` : '',
      ]
        .filter(Boolean)
        .join('\n')
    },
  })
}
