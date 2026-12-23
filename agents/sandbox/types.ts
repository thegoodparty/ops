// The box a run's bash tool runs in. One image, two places: docker on a laptop
// or in an eval, AgentCore Runtime in production.
//
// The interface is deliberately two methods. Everything a model does to a repo it
// does through a shell, so the adapter's whole job is "run this string, give me
// the exit code and the output" and "tear it down". A method per filesystem
// operation would be the four tools this replaces, once per backend.

export type ExecResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type Sandbox = {
  // A fresh bash per call: no shell history, no environment carried between
  // commands. State is the filesystem, which is what a repo is anyway.
  exec: (command: string, options?: { timeoutMs?: number }) => Promise<ExecResult>
  // Idempotent. Called from the run's `finally`, so it must not throw when the
  // box is already gone.
  stop: () => Promise<void>
}
