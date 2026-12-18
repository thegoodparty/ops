import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, access, mkdtemp, mkdir, symlink, rm } from 'node:fs/promises'
import * as git from 'isomorphic-git'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commitSha,
  gitRef,
  checkoutAt,
  removeCheckouts,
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
  it('blames a repeated line to the commit that added it, not to the older one that already had one', async () => {
    // `}` appears in both commits. Blame by text membership would credit HEAD's
    // new `}` to the commit that already had one.
    const dir = await mkdtemp(join(tmpdir(), 'repo-repeated-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, 'f.js'), 'function a() {\n}\n')
    await git.add({ fs, dir, filepath: 'f.js' })
    const first = await git.commit({ fs, dir, message: 'a', author })
    await writeFile(join(dir, 'f.js'), 'function a() {\n}\nfunction b() {\n}\n')
    await git.add({ fs, dir, filepath: 'f.js' })
    const second = await git.commit({ fs, dir, message: 'b', author })
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(await blameTool(c).execute!({ repo, path: 'f.js' } as never, {} as never))
    const [line1, line2, line3, line4] = out.split('\n')
    assert.match(line1, new RegExp(first.slice(0, 12)))
    assert.match(line2, new RegExp(first.slice(0, 12)), `the original } is the first commit's: ${line2}`)
    assert.match(line3, new RegExp(second.slice(0, 12)))
    assert.match(line4, new RegExp(second.slice(0, 12)), `the new } is the second commit's: ${line4}`)
  })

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

  it('records both sides when a path changes from a file to a directory', async () => {
    // `walk` sees a blob on one side and a tree on the other; descending to the
    // tree must not lose the file's deletion.
    const dir = await mkdtemp(join(tmpdir(), 'repo-swap-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    await writeFile(join(dir, 'docs'), 'file content\n')
    await git.add({ fs, dir, filepath: 'docs' })
    const first = await git.commit({ fs, dir, message: 'docs file', author })
    await git.remove({ fs, dir, filepath: 'docs' })
    await rm(join(dir, 'docs'))
    await mkdir(join(dir, 'docs'))
    await writeFile(join(dir, 'docs', 'x.md'), 'x\n')
    await git.add({ fs, dir, filepath: 'docs/x.md' })
    const second = await git.commit({ fs, dir, message: 'docs dir', author })
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(
      await diffTool(c).execute!({ repo, from: first, to: second } as never, {} as never),
    )
    assert.match(out, /--- docs\n\(deleted\)/, 'the file side is recorded as deleted')
    assert.match(out, /docs\/x\.md/)
  })

  it('diffs a submodule bump as its pointers instead of throwing', async () => {
    // A gitlink (mode 160000) is a commit in another repository: readBlob on it
    // throws, and the whole diff would fail rather than showing the other files.
    const dir = await mkdtemp(join(tmpdir(), 'repo-submodule-'))
    const author = { name: 't', email: 't@t' }
    await git.init({ fs, dir, defaultBranch: 'main' })
    const blobOid = (await git.hashBlob({ object: 'a\n' })).oid
    const build = async (commitOid: string) =>
      git.writeTree({
        fs,
        dir,
        tree: [
          { path: 'a.txt', mode: '100644', type: 'blob', oid: blobOid },
          { path: 'sub', mode: '160000', type: 'commit', oid: commitOid },
        ],
      } as never)
    const t1 = await build('b'.repeat(40))
    const first = await git.commit({ fs, dir, message: 'one', tree: t1, author, parent: [] } as never)
    const t2 = await build('c'.repeat(40))
    const second = await git.commit({ fs, dir, message: 'bump sub', tree: t2, author, parent: [first] } as never)
    // No checkout: it cannot create a submodule's directory, and the diff reads
    // the trees, not the working tree.
    const c = { [repo]: { repo, dir, sha: second } } as Checkouts
    const out = String(
      await diffTool(c).execute!({ repo, from: first, to: second } as never, {} as never),
    )
    assert.match(out, /sub/)
    assert.match(out, /Subproject commit/)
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
