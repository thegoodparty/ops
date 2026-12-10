import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { prReviewer } from '../delegate/agents/pr-reviewer'
import { DEFAULT_MANIFEST, readManifest } from '../delegate/review/eval/expect'
import reviewer, { reviewTools } from './pr-reviewer/agent'
import { loadReviewCases } from './pr-reviewer/cases'
import { REVIEW_DIFF_PATH } from './tools/repo'

it('copies the delegate reviewer system prompt verbatim', () => {
  assert.equal(reviewer.instructions, prReviewer.systemPrompt)
})

it('loads all 49 manifest cases without registering paid tests', () => {
  const cases = loadReviewCases()
  assert.equal(cases.length, 49)
  assert.deepEqual(cases.map(({ id }) => id), readManifest(DEFAULT_MANIFEST).map(({ id }) => id))
  assert.equal(new Set(cases.map(({ request }) => request.repo + '@' + request.headSha)).size, cases.length)
  assert.deepEqual(Object.fromEntries(['approve', 'block', 'flag'].map((verdict) => [
    verdict, cases.filter(({ expect }) => expect.verdict === verdict).length,
  ])), { approve: 15, block: 31, flag: 3 })
})

it('reviews pinned Git objects and reproduces a synthetic head without checking out files', async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), 'review-tools-test-'))
  t.after(() => rmSync(fixture, { recursive: true, force: true }))
  const dir = join(fixture, 'repo')
  const git = (cwd: string, args: string[], env = process.env) =>
    execFileSync('git', args, { cwd, env, stdio: 'pipe' }).toString().trimEnd()
  git(fixture, ['init', '--quiet', '--template=', dir])
  writeFileSync(join(dir, 'main.txt'), 'unchanged\nbase\n')
  writeFileSync(join(fixture, 'outside.txt'), 'not a repository blob')
  symlinkSync('../outside.txt', join(dir, 'link.txt'))
  git(dir, ['add', '.'])
  git(dir, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-m', 'base'])
  const baseSha = git(dir, ['rev-parse', 'HEAD'])
  writeFileSync(join(dir, 'main.txt'), 'unchanged\nreviewed\n')
  const diff = git(dir, ['diff']) + '\n'
  git(dir, ['add', 'main.txt'])
  const title = 'simulated review change'
  git(dir, ['commit', '--no-gpg-sign', '-m', title], {
    ...process.env,
    GIT_AUTHOR_NAME: 'delegate-eval',
    GIT_AUTHOR_EMAIL: 'delegate-eval@goodparty.invalid',
    GIT_AUTHOR_DATE: '2026-10-13T00:00:00Z',
    GIT_COMMITTER_NAME: 'delegate-eval',
    GIT_COMMITTER_EMAIL: 'delegate-eval@goodparty.invalid',
    GIT_COMMITTER_DATE: '2026-10-13T00:00:00Z',
  })
  const headSha = git(dir, ['rev-parse', 'HEAD'])
  writeFileSync(join(dir, 'main.txt'), 'unchanged\nlater\n')
  git(dir, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--no-gpg-sign', '-am', 'later'])

  const repo = 'fixtures/pr-reviewer'
  const config = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.' + dir + '.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://github.com/' + repo + '.git',
  }
  const before = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]))
  Object.assign(process.env, config)
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const input = { repo, baseSha, headSha, oversized: true, bundle: '', reviewMode: '' }
  const call = { toolCallId: 'test', messages: [] }
  const live = reviewTools(input)
  const synthetic = reviewTools(input, { diff, synthetic: { title, patch: diff } })
  for (const tools of [live, synthetic]) {
    assert.equal(await tools.Read.execute!({ path: 'main.txt', offset: 2, limit: 1 }, call), 'reviewed')
    assert.equal(await tools.Read.execute!({ path: 'link.txt' }, call), '../outside.txt')
    assert.equal(await tools.Grep.execute!({ pattern: 'reviewed' }, call), 'main.txt:2:reviewed')
    assert.deepEqual(await tools.Glob.execute!({ pattern: '*.txt' }, call), ['link.txt', 'main.txt'])
    assert.match(String(await tools.Read.execute!({ path: REVIEW_DIFF_PATH }, call)), /[+]reviewed/)
    assert.match(String(await tools.Grep.execute!({ pattern: '+reviewed', path: REVIEW_DIFF_PATH }, call)), /[+]reviewed/)
    assert.match(String(await tools.mcp__git__git_diff.execute!({ from: baseSha }, call)), /[+]reviewed/)
    assert.match(String(await tools.mcp__git__git_show.execute!({ ref: baseSha, path: 'main.txt' }, call)), /base/)
    assert.match(String(await tools.mcp__git__git_log.execute!({ maxCount: 1 }, call)), /simulated review change/)
    assert.match(String(await tools.mcp__git__git_blame.execute!({ path: 'main.txt', startLine: 2 }, call)), /reviewed/)
  }
})

it('owns its case corpus rather than reading delegate’s', () => {
  // A port that read its cases out of the thing it is meant to replace would move
  // whenever that thing moved, and no two runs would be about the same PRs. The
  // corpus is copied in, so this agent's grade is its own.
  const owned = join(__dirname, 'pr-reviewer', 'cases')
  const manifest = JSON.parse(readFileSync(join(owned, 'manifest.json'), 'utf8')) as {
    id: string
    bundle: string
  }[]
  assert.equal(manifest.length, 49)
  for (const entry of manifest) {
    assert.ok(existsSync(join(owned, entry.bundle)), `${entry.id} has no bundle beside the manifest`)
  }
})
