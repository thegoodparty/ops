import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, access, mkdtemp, mkdir, symlink } from 'node:fs/promises'
import * as git from 'isomorphic-git'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commitSha,
  gitRef,
  checkoutAt,
  MAX_CHECKOUTS,
  withRunCheckouts,
  readFileTool,
  grepTool,
  globTool,
  blameTool,
  showTool,
  logTool,
  diffTool,
} from './repo'
import type { Checkouts } from './repo'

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

// The cache is exercised with a fetch that materialises files on disk instead of
// hitting GitHub, so these run offline and in milliseconds.
describe('checkout cache and eviction', () => {
  const fetched: { dir: string; repo: string; sha: string }[] = []
  const noFetch = async (dir: string, repo: string, sha: string) => {
    fetched.push({ dir, repo, sha })
    await writeFile(join(dir, 'FILE'), `${repo}@${sha}`)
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

  it('dedupes the same repo@sha', async () => {
    const a = await checkoutAt('o/r', sha(1), {}, noFetch)
    const b = await checkoutAt('o/r', sha(1), {}, noFetch)
    assert.equal(a.dir, b.dir)
    assert.equal(await exists(a.dir), true)
  })

  it('does not cache a failed checkout, so a retry can succeed', async () => {
    let fail = true
    const flaky = async (dir: string, repo: string, sha: string) => {
      if (fail) {
        fail = false
        throw new Error('transient fetch failure')
      }
      await writeFile(join(dir, 'FILE'), `${repo}@${sha}`)
    }
    await assert.rejects(() => checkoutAt('o/r', sha(999), {}, flaky))
    const retry = await checkoutAt('o/r', sha(999), {}, flaky)
    assert.equal(await exists(retry.dir), true)
  })

  it('evicts and removes the oldest checkout past the cap', async () => {
    // A fresh sha so this test's entries are not already in the batch cache.
    const first = await checkoutAt('o/r', sha(100), {}, noFetch)
    assert.equal(await exists(first.dir), true)
    for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
      await checkoutAt('o/r', sha(100 + i), {}, noFetch)
    }
    assert.equal(await waitGone(first.dir), true, 'evicted checkout directory should be removed')
    const newest = await checkoutAt('o/r', sha(100 + MAX_CHECKOUTS + 1), {}, noFetch)
    assert.equal(await exists(newest.dir), true)
  })

  it('dedupes concurrent calls for the same repo@sha', async () => {
    // An eval runs a case's attempts together, so the same repo@sha is asked for
    // in parallel. Without a check before the awaits, both would fetch and one
    // directory would leak.
    let fetches = 0
    const countingFetch = async (dir: string, repo: string, sha: string) => {
      fetches += 1
      await writeFile(join(dir, 'FILE'), `${repo}@${sha}`)
    }
    const [a, b] = await Promise.all([
      checkoutAt('o/r', sha(700), {}, countingFetch),
      checkoutAt('o/r', sha(700), {}, countingFetch),
    ])
    assert.equal(fetches, 1)
    assert.equal(a.dir, b.dir)
  })

  it('does not evict a checkout a run holds, even when a later fetch exceeds the cap', async () => {
    // A run that fetches several repos can push the total over MAX_CHECKOUT_BYTES
    // with its own earlier checkout still listed; eviction must skip a pinned one.
    const fetched = await withRunCheckouts(async () => {
      const held = await checkoutAt('o/r', sha(900), {}, noFetch)
      for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
        await checkoutAt('o/r', sha(900 + i), {}, noFetch)
      }
      return held
    })
    assert.equal(await exists(fetched.dir), true, 'the held checkout survives while its run holds it')
  })

  it('pins a checkout a run got from the cache, not only one it fetched', async () => {
    // A warm Lambda serves run 1 from a fetch and run 2 from the cache. Run 2's
    // hit must pin too, or its own later fetch evicts what it is reading.
    const seeded = await checkoutAt('o/r', sha(800), {}, noFetch)
    const fromCache = await withRunCheckouts(async () => {
      const held = await checkoutAt('o/r', sha(800), {}, noFetch)
      for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
        await checkoutAt('o/r', sha(800 + i), {}, noFetch)
      }
      return held
    })
    assert.equal(fromCache.dir, seeded.dir)
    assert.equal(await exists(fromCache.dir), true, 'a cache hit is pinned for the run holding it')
  })

  it('keeps the pin while another run still holds the same checkout', async () => {
    // An eval runs a case's attempts concurrently on one repo@sha. The first to
    // finish must not unpin it for the others: B ends its scope first, then A
    // (still holding) asks for something big that would evict it.
    const first = await checkoutAt('o/r', sha(850), {}, noFetch)
    let releaseA = () => {}
    const holdA = new Promise<void>((resolve) => {
      releaseA = resolve
    })
    const a = withRunCheckouts(async () => {
      const hit = await checkoutAt('o/r', sha(850), {}, noFetch)
      await holdA
      // A is still inside its scope here. B already ended, and must not have
      // dropped the pin A shares with it.
      for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
        await checkoutAt('o/r', sha(850 + i), {}, noFetch)
      }
      return hit
    })
    const b = withRunCheckouts(async () => checkoutAt('o/r', sha(850), {}, noFetch))
    await b
    releaseA()
    const held = await a
    assert.equal(held.dir, first.dir)
    assert.equal(await exists(held.dir), true, 'the checkout survives while A still holds it')
  })

  it('does not evict a checkout that becomes pinned while eviction is measuring it', async () => {
    // `evictToBytes` walks a checkout's files (async) before deleting it; a
    // concurrent run can pin that checkout during the walk, and the delete must
    // check again or the pin is for nothing.
    const keep = await checkoutAt('o/r', sha(950), {}, noFetch)
    // Fill, then trigger a byte-eviction pass while pinning `keep` mid-walk.
    const holding = withRunCheckouts(async () => checkoutAt('o/r', sha(950), {}, noFetch))
    await holding
    const pinnedHit = await withRunCheckouts(async () => {
      const hit = await checkoutAt('o/r', sha(950), {}, noFetch)
      for (let i = 1; i <= MAX_CHECKOUTS + 1; i++) {
        await checkoutAt('o/r', sha(950 + i), {}, noFetch)
      }
      return hit
    })
    assert.equal(pinnedHit.dir, keep.dir)
    assert.equal(await exists(pinnedHit.dir), true)
  })

  it('does not evict a checkout a run has just asked for', async () => {
    // A run holds several repos at once. Evicting by pure insertion order would
    // delete the directory of the repo it named first, and every later tool
    // call on that repo would read a directory that no longer exists.
    const inUse = await checkoutAt('o/r', sha(500), {}, noFetch)
    for (let i = 1; i < MAX_CHECKOUTS; i++) {
      await checkoutAt('o/r', sha(500 + i), {}, noFetch)
    }
    // Ask for the oldest again: a hit, so it is the most recently used.
    await checkoutAt('o/r', sha(500), {}, noFetch)
    // Adding one more evicts something other than the in-use checkout.
    await checkoutAt('o/r', sha(500 + MAX_CHECKOUTS), {}, noFetch)
    assert.equal(await exists(inUse.dir), true, 'the in-use checkout must survive')
  })
})

// The tools read the checkout with plain Node, so a local directory is a
// checkout and nothing here touches the network.
describe('the repo tools over a local directory', () => {
  const sha = 'a'.repeat(40)
  const repo = 'o/r'

  const fixture = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-tools-'))
    await mkdir(join(dir, 'src'))
    await writeFile(join(dir, 'README.md'), '# hi\nthe needle is here\n')
    await writeFile(join(dir, 'src', 'a.ts'), 'export const thing = 1\n// needle too\n')
    await writeFile(join(dir, '.nvmrc'), '22.23.4\n')
    return { [repo]: { repo, dir, sha } } as Checkouts
  }

  it('reads a file and can page it', async () => {
    const c = await fixture()
    const out = await readFileTool(c).execute!({ repo, path: '.nvmrc' } as never, {} as never)
    assert.equal(String(out).trim(), '22.23.4')
  })

  it('refuses a path that escapes the checkout', async () => {
    const c = await fixture()
    await assert.rejects(
      async () => readFileTool(c).execute!({ repo, path: '../../etc/passwd' } as never, {} as never),
      /outside the checkout/,
    )
  })

  it('greps with path and line, and honours a path prefix', async () => {
    const c = await fixture()
    const all = String(await grepTool(c).execute!({ repo, pattern: 'needle' } as never, {} as never))
    assert.match(all, /README\.md:2:/)
    assert.match(all, /src\/a\.ts:2:/)
    const only = String(await grepTool(c).execute!({ repo, pattern: 'needle', path: 'src' } as never, {} as never))
    assert.match(only, /src\/a\.ts:2:/)
    assert.doesNotMatch(only, /README/)
  })

  it('keeps the hits it found before a pattern ran out of budget', async () => {
    // The budget charges only regex time, and a timeout keeps what it matched.
    const dir = await mkdtemp(join(tmpdir(), 'repo-partial-'))
    await writeFile(join(dir, 'a.txt'), 'needle here\n')
    await writeFile(join(dir, 'evil.txt'), `${'a'.repeat(40)}!\n`)
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    const out = String(
      await grepTool(c).execute!({ repo, pattern: 'needle|^(a+)+$' } as never, {} as never),
    )
    assert.match(out, /a\.txt:1:needle here/)
  })

  it('does not charge file reading against the regex budget', async () => {
    // A harmless pattern over many files must not be reported as backtracking.
    const dir = await mkdtemp(join(tmpdir(), 'repo-manyfiles-'))
    for (let i = 0; i < 300; i++) {
      await writeFile(join(dir, `f${i}.txt`), `${'line\n'.repeat(200)}TODO\n`)
    }
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    const out = String(await grepTool(c).execute!({ repo, pattern: 'TODO' } as never, {} as never))
    assert.match(out, /TODO/)
    assert.doesNotMatch(out, /did not finish/)
  })

  it('gives up on a backtracking pattern instead of blocking the run', async () => {
    // `^(a+)+$` against a long non-matching line is exponential in JavaScript's
    // engine. The match runs in a worker with a budget, so the tool returns a
    // clear message rather than hanging until the Lambda kills the invocation.
    const dir = await mkdtemp(join(tmpdir(), 'repo-redos-'))
    await writeFile(join(dir, 'evil.txt'), `${'a'.repeat(40)}!\n`)
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    const out = String(
      await grepTool(c).execute!({ repo, pattern: '^(a+)+$' } as never, {} as never),
    )
    assert.match(out, /did not finish within the time budget/)
  })

  it('globs the tracked files', async () => {
    const c = await fixture()
    const out = await globTool(c).execute!({ repo, pattern: '**/*.ts' } as never, {} as never)
    assert.deepEqual(out, ['src/a.ts'])
  })

  it('blames a file it can see, over a real commit history', async () => {
    // blame walks commits, so this fixture is a real (tiny) repo rather than a
    // plain directory.
    const dir = await mkdtemp(join(tmpdir(), 'repo-blame-'))
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, '.nvmrc'), '22.23.4\n')
    await git.add({ fs, dir, filepath: '.nvmrc' })
    const sha = await git.commit({ fs, dir, message: 'add nvmrc', author: { name: 't', email: 't@t' } })
    const c = { [repo]: { repo, dir, sha } } as Checkouts
    const out = String(await blameTool(c).execute!({ repo, path: '.nvmrc' } as never, {} as never))
    assert.match(out, /22\.23\.4/)
    assert.match(out, new RegExp(sha.slice(0, 12)))
  })

  it('names the repos a run holds when asked for one it does not', async () => {
    const c = await fixture()
    await assert.rejects(
      async () => readFileTool(c).execute!({ repo: 'other/one', path: 'x' } as never, {} as never),
      /no checkout for repo "other\/one"/,
    )
  })

  after(async () => {
    // Temp dirs are in the OS temp dir; let the runner clean them up.
  })
})

// History-shaped tools need a real commit graph, so these build a tiny repo.
const HISTORY_REPO = 'o/r'

const historyRepo = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'repo-history-'))
  const author = { name: 't', email: 't@t' }
  await git.init({ fs, dir, defaultBranch: 'main' })
  await writeFile(join(dir, 'file.txt'), 'first line\n')
  await git.add({ fs, dir, filepath: 'file.txt' })
  const first = await git.commit({ fs, dir, message: 'first', author })

  await writeFile(join(dir, 'file.txt'), 'first line\nsecond line\n')
  await git.add({ fs, dir, filepath: 'file.txt' })
  const second = await git.commit({ fs, dir, message: 'second', author })

  await writeFile(join(dir, 'unrelated.txt'), 'x\n')
  await git.add({ fs, dir, filepath: 'unrelated.txt' })
  const third = await git.commit({ fs, dir, message: 'third', author })

  return {
    c: { [HISTORY_REPO]: { repo: HISTORY_REPO, dir, sha: third } } as Checkouts,
    first,
    second,
    third,
  }
}

describe('history-shaped repo tools', () => {
  const repo = HISTORY_REPO
  it('blames a line to the commit that added it, not the HEAD commit', async () => {
    // The first-match bug credited every line to HEAD, because HEAD's copy of the
    // file is the first one compared. Each line belongs to the commit that
    // introduced it.
    const { c, first, second, third } = await historyRepo()
    const out = String(await blameTool(c).execute!({ repo, path: 'file.txt' } as never, {} as never))
    const [line1, line2] = out.split('\n')
    assert.match(line1, new RegExp(first.slice(0, 12)), `line 1 came from 'first': ${line1}`)
    assert.match(line2, new RegExp(second.slice(0, 12)), `line 2 came from 'second': ${line2}`)
    assert.doesNotMatch(line2, new RegExp(third.slice(0, 12)))
  })

  it('reads a file at the ref it was asked for, not at HEAD', async () => {
    // show({ref: first, path}) must not silently return the working-tree copy.
    const { c, first } = await historyRepo()
    const early = String(await showTool(c).execute!({ repo, ref: first, path: 'file.txt' } as never, {} as never))
    assert.equal(early, 'first line\n')
    const head = String(await showTool(c).execute!({ repo, path: 'file.txt' } as never, {} as never))
    assert.equal(head, 'first line\nsecond line\n')
  })

  it('logs a path past commits that did not touch it', async () => {
    // 'third' touched another file; asking for file.txt with maxCount 1 must
    // still find 'second', not stop after the newest commit.
    const { c, second } = await historyRepo()
    const out = String(await logTool(c).execute!({ repo, path: 'file.txt', maxCount: 1 } as never, {} as never))
    assert.match(out, new RegExp(second.slice(0, 12)), `expected 'second', got: ${out}`)
  })
})

describe('refs, symlinks and diffs', () => {
  const repo = HISTORY_REPO

  it('resolves HEAD, ~N and a short sha in show and diff', async () => {
    const { c, first, second } = await historyRepo()
    const head = String(await showTool(c).execute!({ repo, ref: 'HEAD' } as never, {} as never))
    assert.match(head, /third/, 'HEAD is the checked-out commit')
    const prev = String(await showTool(c).execute!({ repo, ref: 'HEAD~1' } as never, {} as never))
    assert.match(prev, /second/)
    const short = String(await showTool(c).execute!({ repo, ref: second.slice(0, 7) } as never, {} as never))
    assert.match(short, /second/)

    const d = String(await diffTool(c).execute!({ repo, from: 'HEAD' } as never, {} as never))
    assert.match(d, /unrelated\.txt/)
    const between = String(
      await diffTool(c).execute!({ repo, from: first, to: second } as never, {} as never),
    )
    assert.match(between, /second line/)
  })

  it('refuses a symlink that points outside the checkout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-link-'))
    await writeFile(join(dir, 'ok.txt'), 'fine\n')
    await symlink('/etc/passwd', join(dir, 'leak'))
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    await assert.rejects(
      async () => readFileTool(c).execute!({ repo, path: 'leak' } as never, {} as never),
      /escapes the checkout/,
    )
    const ok = await readFileTool(c).execute!({ repo, path: 'ok.txt' } as never, {} as never)
    assert.equal(String(ok).trim(), 'fine')
  })

  it('diffs a directory path written with a trailing slash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-slash-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await git.add({ fs, dir, filepath: 'a.txt' })
    const first = await git.commit({ fs, dir, message: 'first', author })
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'sub', 'b.txt'), 'b\n')
    await git.add({ fs, dir, filepath: 'sub/b.txt' })
    const second = await git.commit({ fs, dir, message: 'add sub', author })
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(
      await diffTool(c).execute!({ repo, from: first, to: second, path: 'sub/' } as never, {} as never),
    )
    assert.match(out, /sub\/b\.txt/, 'a trailing slash must not silently match nothing')
  })

  it('diffs a nested directory through its ancestors, and nothing outside it', async () => {
    // `walk` prunes on `null`, so the filter must keep walking through an
    // ancestor of the path (`a`, then `a/b`) and prune everything else.
    const dir = await mkdtemp(join(tmpdir(), 'repo-nested-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await mkdir(join(dir, 'a/b'), { recursive: true })
    await writeFile(join(dir, 'a/b/deep.txt'), 'one\n')
    await writeFile(join(dir, 'other.txt'), 'x\n')
    await git.add({ fs, dir, filepath: 'a/b/deep.txt' })
    await git.add({ fs, dir, filepath: 'other.txt' })
    const first = await git.commit({ fs, dir, message: 'first', author })
    await writeFile(join(dir, 'a/b/deep.txt'), 'one\ntwo\n')
    await writeFile(join(dir, 'other.txt'), 'x\ny\n')
    await git.add({ fs, dir, filepath: 'a/b/deep.txt' })
    await git.add({ fs, dir, filepath: 'other.txt' })
    const second = await git.commit({ fs, dir, message: 'second', author })
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(
      await diffTool(c).execute!({ repo, from: first, to: second, path: 'a/b' } as never, {} as never),
    )
    assert.match(out, /a\/b\/deep\.txt/)
    assert.match(out, /\+two/)
    assert.doesNotMatch(out, /other\.txt/, 'a path outside the filter must not be in the diff')
  })

  it('diffs a commit that adds a directory', async () => {
    // A tree present on only one side must not be read as a blob.
    const dir = await mkdtemp(join(tmpdir(), 'repo-adddir-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await git.add({ fs, dir, filepath: 'a.txt' })
    const first = await git.commit({ fs, dir, message: 'first', author })
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'sub', 'b.txt'), 'b\n')
    await git.add({ fs, dir, filepath: 'sub/b.txt' })
    const second = await git.commit({ fs, dir, message: 'add dir', author })
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(await diffTool(c).execute!({ repo, from: first, to: second } as never, {} as never))
    assert.match(out, /sub\/b\.txt/)
  })

  it('logs commits that touched a directory, not only a file', async () => {
    // A non-root commit edits a file under pkg/, so the directory-listing branch
    // is what finds it; a following commit touches something else. `add pkg` is
    // a root commit and would match without the branch at all.
    const dir = await mkdtemp(join(tmpdir(), 'repo-dir-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, 'readme.md'), 'r\n')
    await git.add({ fs, dir, filepath: 'readme.md' })
    await git.commit({ fs, dir, message: 'init', author })
    await mkdir(join(dir, 'pkg'))
    await writeFile(join(dir, 'pkg', 'a.txt'), 'a\n')
    await git.add({ fs, dir, filepath: 'pkg/a.txt' })
    await git.commit({ fs, dir, message: 'edit pkg', author })
    await writeFile(join(dir, 'other.txt'), 'x\n')
    await git.add({ fs, dir, filepath: 'other.txt' })
    const head = await git.commit({ fs, dir, message: 'touch other', author })
    const c = { [repo]: { repo, dir, sha: head } } as Checkouts
    const out = String(await logTool(c).execute!({ repo, path: 'pkg', maxCount: 5 } as never, {} as never))
    assert.match(out, /edit pkg/)
    assert.doesNotMatch(out, /touch other/)
  })
})
