import { Worker } from 'node:worker_threads'

// A regex the model wrote, run off the main thread with a time budget.
//
// `new RegExp(pattern).test(line)` is JavaScript's backtracking engine, so a
// catastrophically backtracking pattern like `^(a+)+$` against a committed line
// blocks the event loop. Repo content is untrusted and a prompt injection can
// steer the model into writing one. The run's AbortSignal cannot fire while the
// loop is blocked, so the invocation is simply killed — no record, and the async
// retry repeats it.
//
// A worker cannot be interrupted from outside, so it is terminated when the
// budget expires. That ends the match whatever it was doing.

export const GREP_TIMEOUT_MS = 5_000

export type GrepRequest = {
  dir: string
  files: string[]
  pattern: string
  maxMatches: number
}

export type GrepHit = { file: string; line: number; text: string }

export type GrepResult = { hits: GrepHit[]; timedOut: boolean }

// The worker body, as plain JavaScript so it runs without a loader: this package
// is CommonJS and `node:worker_threads` does not put a `.ts` file through tsx.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')

const main = async () => {
  const { dir, files, pattern, maxMatches } = workerData
  const re = new RegExp(pattern)
  const hits = []
  for (const file of files) {
    let text
    try {
      text = await readFile(join(dir, file), 'utf8')
    } catch {
      continue
    }
    if (text.includes('\\u0000')) continue
    const lines = text.split('\\n')
    for (let index = 0; index < lines.length; index++) {
      if (re.test(lines[index])) {
        hits.push({ file, line: index + 1, text: lines[index] })
        if (hits.length >= maxMatches) {
          parentPort.postMessage({ hits, timedOut: false })
          return
        }
      }
    }
  }
  parentPort.postMessage({ hits, timedOut: false })
}

main().catch((error) => {
  parentPort.postMessage({ error: String(error) })
})
`

// Returns the hits, or `timedOut: true` if the budget ran out. A worker is
// spawned per call: the cost is milliseconds and the alternative is a
// long-lived worker whose state a previous pattern can affect.
export const grepInWorker = (request: GrepRequest): Promise<GrepResult> =>
  new Promise((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: request,
    })
    const timer = setTimeout(() => {
      void worker.terminate()
      resolve({ hits: [], timedOut: true })
    }, GREP_TIMEOUT_MS)
    worker.once('message', (message: GrepResult | { error: string }) => {
      clearTimeout(timer)
      void worker.terminate()
      if ('error' in message) reject(new Error(message.error))
      else resolve(message)
    })
    worker.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
