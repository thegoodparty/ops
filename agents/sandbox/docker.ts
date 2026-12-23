import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { checkoutAt, removeCheckouts } from '../checkout'
import type { FetchDir } from '../checkout'
import type { Sandbox } from './types'

// Docker on the machine the agent runs on. This is the eval and laptop backend:
// the checkout is fetched by the same isomorphic-git code the framework already
// had and bind-mounted into the container, so an eval needs no network inside the
// box and no image pull beyond the one already built.
//
// `--network=none` is the difference from the AgentCore backend and it is on
// purpose. The eval is hermetic: a command that reaches for the internet is a
// case that moved, and it fails where it happened rather than producing a
// different answer an hour later.

const run = promisify(execFile)

export const SANDBOX_IMAGE = process.env.AGENT_SANDBOX_IMAGE ?? 'agent-sandbox:local'

const WORKSPACE = '/workspace'

// `<owner>/<name>`, re-checked at the point it becomes a mount path: it comes
// from an agent's `prepare`, and the value is concatenated into a container path.
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/

// The container name is derived from the run so a leaked container is traceable
// to the run that made it, and so two runs on one machine cannot collide.
const containerName = (runId: string): string =>
  `agent-sandbox-${runId.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 60)}`

export type DockerSandboxOptions = {
  // `<owner>/<name>` -> commit sha. Fetched to a directory and mounted.
  repos: Record<string, string>
  runId: string
  // The image. A test or a laptop build passes its own tag.
  image?: string
  // How a checkout is fetched. A test passes its own so the mount can be driven
  // without the network, exactly as the old tool tests did.
  fetch?: FetchDir
}

export const dockerSandbox = async (options: DockerSandboxOptions): Promise<Sandbox> => {
  const name = containerName(options.runId)
  const image = options.image ?? SANDBOX_IMAGE

  // Each repo is fetched first, then mounted under /workspace/<owner>/<name>,
  // which is the path the prompt names and the same path the AgentCore backend
  // clones into.
  const mounts: string[] = []
  const dirs: string[] = []

  const stop = async () => {
    await run('docker', ['rm', '-f', name]).catch(() => {})
    // The fetched checkouts are this sandbox's, so the sandbox removes them.
    // They are not in `world.checkouts`, which the run's own `finally` cleans
    // up: putting the same directories there would hand two owners one delete.
    await removeCheckouts(Object.fromEntries(dirs.map((dir, i) => [String(i), { dir }])))
  }
  try {
    for (const [repo, sha] of Object.entries(options.repos)) {
      if (!REPO_PATTERN.test(repo)) {
        throw new Error(`not a repo name: ${repo}. Expected <owner>/<name>.`)
      }
      const checkout = await checkoutAt(repo, sha, process.env, options.fetch)
      dirs.push(checkout.dir)
      mounts.push('-v', `${checkout.dir}:${WORKSPACE}/${repo}`)
    }

    await run('docker', ['run', '-d', '--name', name, '--network=none', ...mounts, image, 'sleep', 'infinity'])
  } catch (error) {
    // Nothing has a reference to this box if the mount or the run failed, so the
    // sandbox it was making is cleaned up here rather than left for a `finally`
    // that will not run.
    await stop()
    throw error
  }

  return {
    exec: async (command, execOptions) => {
      const timeoutMs = execOptions?.timeoutMs ?? 60_000
      // The timeout is enforced inside the box, by coreutils' timeout, rather
      // than by killing the host-side `docker exec`: a killed client leaves the
      // command running in the container, and the next call would find the box
      // busy doing work the run already gave up on.
      try {
        const { stdout, stderr } = await run(
          'docker',
          [
            'exec',
            '-w',
            WORKSPACE,
            name,
            'sh',
            '-c',
            // busybox's timeout reports the child's signal status (143 for TERM)
            // where GNU timeout reports 124. Normalizing here keeps one contract
            // for the tool, and puts the reason in stderr where the model reads it.
            'secs=$1; shift; timeout -k 5 "$secs" bash -lc "$1"; rc=$?; if [ $rc -eq 124 ] || [ $rc -eq 143 ]; then printf "the command exceeded %ss and was killed\\n" "$secs" >&2; exit 124; fi; exit $rc',
            '--',
            String(Math.ceil(timeoutMs / 1000)),
            command,
          ],
          { maxBuffer: 10 * 1024 * 1024 },
        )
        return { exitCode: 0, stdout, stderr }
      } catch (error) {
        const failure = error as { code?: number | string; stdout?: string; stderr?: string }
        if (typeof failure.code !== 'number') throw error
        return {
          exitCode: failure.code,
          stdout: failure.stdout ?? '',
          stderr: failure.stderr ?? '',
        }
      }
    },
    stop,
  }
}
