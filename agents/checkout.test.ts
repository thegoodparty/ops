import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commitSha,
  checkoutAt,
  removeCheckouts,
  withCheckoutCleanup,
  withTimeout,
} from './checkout'

const sha = (n: number) => n.toString(16).padStart(40, '0')

describe('repo input schemas', () => {
  it('requires a full 40-character commit sha', () => {
    assert.equal(commitSha.safeParse('a'.repeat(40)).success, true)
    assert.equal(commitSha.safeParse('a'.repeat(7)).success, false)
    assert.equal(commitSha.safeParse('a'.repeat(39)).success, false)
    assert.equal(commitSha.safeParse('A'.repeat(40)).success, false)
  })
})

// A fetch that materialises a file instead of hitting GitHub, so these run
// offline and in milliseconds.
const noFetch = async (dir: string, _repo: string, sha: string) => {
  await writeFile(join(dir, 'FILE'), sha)
}
const exists = async (path: string) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

describe('checkout', () => {
  it('writes a fresh directory per call and returns it', async () => {
    // No cache: two calls for the same repo@sha are two directories. The run
    // that owns each one deletes it.
    const a = await checkoutAt('o/r', sha(1), {}, noFetch)
    const b = await checkoutAt('o/r', sha(1), {}, noFetch)
    assert.notEqual(a.dir, b.dir)
    assert.equal(await exists(a.dir), true)
    await removeCheckouts({ a, b })
    assert.equal(await exists(a.dir), false)
    assert.equal(await exists(b.dir), false)
  })

  it('removes the directory when the fetch fails, and the error says why', async () => {
    let fetchedInto = ''
    const failing = async (dir: string) => {
      fetchedInto = dir
      throw new Error('transient fetch failure')
    }
    await assert.rejects(() => checkoutAt('o/r', sha(2), {}, failing), /could not check out o\/r/)
    assert.notEqual(fetchedInto, '', 'the fetch was given a directory')
    assert.equal(await exists(fetchedInto), false, 'a failed fetch leaves no directory behind')
  })

  it('removes checkouts made by a prepare phase that then throws', async () => {
    let made = ''
    await assert.rejects(
      () =>
        withCheckoutCleanup(async () => {
          const checkout = await checkoutAt('o/r', sha(3), {}, noFetch)
          made = checkout.dir
          throw new Error('the second checkout failed')
        }),
      /the second checkout failed/,
    )
    assert.notEqual(made, '')
    assert.equal(await exists(made), false, 'a failed prepare leaves no directory behind')
  })

  it('times out a promise that never settles, and clears the timer when it does', async () => {
    await assert.rejects(() => withTimeout(new Promise(() => {}), 10, 'fetch timed out'), /fetch timed out/)
    assert.equal(await withTimeout(Promise.resolve('done'), 50, 'fetch timed out'), 'done')
  })
})
