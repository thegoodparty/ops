import { tool } from 'ai'
import { z } from 'zod'
import type { Sandbox } from '../sandbox/types'

// One tool where there were four. `cat`, `rg`, `find`, `git log` and every
// combination of them are things a shell already does, and a model is better at
// using a shell it has read a million examples of than at guessing the argument
// shape of a bespoke grep tool.
//
// The only thing kept from the old tools is the clipping. A `cat` of a lockfile
// would otherwise put a megabyte in the context window and cost more than the
// answer is worth.

export const MAX_OUTPUT_BYTES = 40_000

// The model is told the checkout is at this path, and every command starts here,
// so a relative path means the same thing in two consecutive calls.
export const SANDBOX_WORKSPACE = '/workspace'

const clipped = (text: string): string =>
  text.length > MAX_OUTPUT_BYTES ? `${text.slice(0, MAX_OUTPUT_BYTES)}\n[truncated]` : text

export const bashTool = (sandbox: Sandbox) =>
  tool({
    description:
      'Run a shell command in a Linux box with the repository checked out at one commit. Each call is a fresh bash: no shell history or exported variables carry between calls, though files you write persist. The working directory is /workspace and the audit trail is the box itself — nothing here survives the run.',
    inputSchema: z.object({
      command: z.string().min(1),
      timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    }),
    execute: async ({ command, timeoutMs }) => {
      const result = await sandbox.exec(command, timeoutMs ? { timeoutMs } : undefined)
      const parts = [
        `exit: ${result.exitCode}`,
        result.stdout ? clipped(result.stdout) : '',
        result.stderr ? `[stderr]\n${clipped(result.stderr)}` : '',
      ].filter(Boolean)
      return parts.join('\n')
    },
  })
