import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, access, mkdtemp, mkdir, symlink, rm } from 'node:fs/promises'
import * as git from 'isomorphic-git'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commitSha,
  checkoutAt,
  removeCheckouts,
  readFileTool,
  grepTool,
  globTool,
  logTool,
  withCheckoutCleanup,
  withTimeout,
} from './repo'
import type { Checkouts } from './repo'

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
    await mkdir(join(dir, '.github', 'workflows'), { recursive: true })
    await writeFile(join(dir, '.github', 'workflows', 'x.yml'), 'name: x\n')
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

  it('globs dotfiles and dot directories, which node:path would skip', async () => {
    const c = await fixture()
    const out = (await globTool(c).execute!({ repo, pattern: '**/*.yml' } as never, {} as never)) as string[]
    assert.deepEqual(out, ['.github/workflows/x.yml'])
    const all = (await globTool(c).execute!({ repo, pattern: '**/*' } as never, {} as never)) as string[]
    assert.equal(all.includes('.nvmrc'), true)
  })

  it('notes a glob result that was capped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-glob-cap-'))
    for (let i = 0; i < 205; i++) {
      await writeFile(join(dir, `f${String(i).padStart(3, '0')}.txt`), 'x\n')
    }
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    const out = (await globTool(c).execute!({ repo, pattern: '**/*.txt' } as never, {} as never)) as string[]
    assert.equal(out.length, 201)
    assert.equal(out[200], '[truncated: showed 200 of 205 paths]')
  })

  it('notes a grep result that was capped', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-grep-cap-'))
    await writeFile(join(dir, 'many.txt'), `${'needle\n'.repeat(60)}`)
    const c = { [repo]: { repo, dir, sha: 'a'.repeat(40) } } as Checkouts
    const out = String(await grepTool(c).execute!({ repo, pattern: 'needle' } as never, {} as never))
    assert.match(out, /\[truncated: matched more than 40 lines/)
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

describe('containment and history boundaries', () => {
  const repo = HISTORY_REPO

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

  it('logs a path past commits that did not touch it', async () => {
    // 'third' touched another file; asking for file.txt with maxCount 1 must
    // still find 'second', not stop after the newest commit.
    const { c, second } = await historyRepo()
    const out = String(await logTool(c).execute!({ repo, path: 'file.txt', maxCount: 1 } as never, {} as never))
    assert.match(out, new RegExp(second.slice(0, 12)), `expected 'second', got: ${out}`)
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
