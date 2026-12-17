import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, chmod, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitSha, gitRef, checkoutAt, MAX_CHECKOUTS } from './repo'

const sha = (n: number) => n.toString(16).padStart(40, '0')

describe('repo input schemas', () => {
  it('rejects a ref that starts with a dash', () => {
    assert.equal(gitRef.safeParse('-e').success, false)
    assert.equal(gitRef.safeParse('--output=/tmp/x').success, false)
    assert.equal(gitRef.safeParse(' -e').success, false)
  })

  it('accepts an ordinary ref', () => {
    assert.equal(gitRef.safeParse('HEAD~1').success, true)
    assert.equal(gitRef.safeParse('abc1234').success, true)
    assert.equal(gitRef.safeParse('main').success, true)
  })

  it('requires a full 40-character commit sha', () => {
    assert.equal(commitSha.safeParse('a'.repeat(40)).success, true)
    assert.equal(commitSha.safeParse('a'.repeat(7)).success, false)
    assert.equal(commitSha.safeParse('a'.repeat(39)).success, false)
    assert.equal(commitSha.safeParse('A'.repeat(40)).success, false)
  })
})

// checkoutAt only shells `git`; a stub on PATH lets us exercise the cache without
// touching the network. Every git subcommand succeeds, so a checkout is just the
// mkdtemp directory checkoutAt made.
describe('checkout cache and eviction', () => {
  let binDir = ''
  const fakeGit = async () => {
    binDir = await mkdtemp(join(tmpdir(), 'fake-git-'))
    const script = join(binDir, 'git')
    await writeFile(script, '#!/bin/sh\nexit 0\n')
    await chmod(script, 0o755)
    return { ...process.env, PATH: `${binDir}:${process.env.PATH}` }
  }
  const exists = async (path: string) => {
    try {
      await access(path)
      return true
    } catch {
      return false
    }
  }
  const waitGone = async (path: string) => {
    for (let i = 0; i < 100; i++) {
      if (!(await exists(path))) return true
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return false
  }

  after(async () => {
    if (binDir) await rm(binDir, { recursive: true, force: true })
  })

  it('dedupes the same repo@sha', async () => {
    const env = await fakeGit()
    const a = await checkoutAt('o/r', sha(1), env)
    const b = await checkoutAt('o/r', sha(1), env)
    assert.equal(a.dir, b.dir)
    assert.equal(await exists(a.dir), true)
  })

  it('does not cache a failed checkout, so a retry can succeed', async () => {
    const env = await fakeGit()
    const marker = join(binDir, 'failed-once')
    const script = join(binDir, 'git')
    await writeFile(script, `#!/bin/sh\nif [ "$1" = fetch ] && [ ! -f '${marker}' ]; then touch '${marker}'; exit 1; fi\nexit 0\n`)
    await chmod(script, 0o755)
    await assert.rejects(() => checkoutAt('o/r', sha(999), env))
    const retry = await checkoutAt('o/r', sha(999), env)
    assert.equal(await exists(retry.dir), true)
  })

  it('evicts and removes the oldest checkout past the cap', async () => {
    const env = await fakeGit()
    const first = await checkoutAt('o/r', sha(100), env)
    assert.equal(await exists(first.dir), true)
    for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
      await checkoutAt('o/r', sha(100 + i), env)
    }
    assert.equal(await waitGone(first.dir), true, 'evicted checkout directory should be removed')
    const newest = await checkoutAt('o/r', sha(100 + MAX_CHECKOUTS + 1), env)
    assert.equal(await exists(newest.dir), true)
  })

  it('does not evict a checkout a run has just asked for', async () => {
    // A run holds several repos at once. Evicting by pure insertion order would
    // delete the directory of the repo it named first, and every later tool
    // call on that repo would run git in a directory that no longer exists.
    const env = await fakeGit()
    const inUse = await checkoutAt('o/r', sha(500), env)
    // Fill the cache to the cap with other entries.
    for (let i = 1; i < MAX_CHECKOUTS; i++) {
      await checkoutAt('o/r', sha(500 + i), env)
    }
    // Ask for the oldest again: a hit, so it is the most recently used.
    await checkoutAt('o/r', sha(500), env)
    // Adding one more evicts something other than the in-use checkout.
    await checkoutAt('o/r', sha(500 + MAX_CHECKOUTS), env)
    assert.equal(await exists(inUse.dir), true, 'the in-use checkout must survive')
  })
})
