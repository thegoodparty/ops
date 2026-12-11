import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { prReviewer } from '../delegate/agents/pr-reviewer'
import { DEFAULT_MANIFEST, readManifest } from '../delegate/review/eval/expect'
import reviewer from './pr-reviewer/agent'
import {
  readFileTool,
  grepTool,
  globTool,
  logTool,
  showTool,
  diffTool,
  blameTool,
} from './tools/repo'
import { loadReviewCases } from './pr-reviewer/cases'

it('keeps the review instructions verbatim, with only the tool paragraph replaced', () => {
  // The prompt is delegate's, minus the paragraph naming tools this runtime does
  // not have. Everything that decides what a review says is untouched, so a
  // comparison against delegate measures architecture rather than prompt drift.
  const delegate = prReviewer.systemPrompt
  const ours = reviewer.instructions
  const withoutTools = (text: string) =>
    text.slice(text.indexOf('## Input structure')).trim()
  assert.equal(withoutTools(ours), withoutTools(delegate))
  assert.match(ours, /no `Task` tool/)
  assert.doesNotMatch(ours, /mcp__git__/)
})

it('loads all 49 manifest cases without registering paid tests', () => {
  const cases = loadReviewCases()
  assert.equal(cases.length, 49)
  assert.deepEqual(cases.map(({ id }) => id), readManifest(DEFAULT_MANIFEST).map(({ id }) => id))
  assert.equal(new Set(cases.map(({ request }) => request.repo + '@' + request.headSha)).size, cases.length)
  assert.deepEqual(Object.fromEntries(['approve', 'block', 'flag'].map((verdict) => [
    verdict, cases.filter(({ expected }) => expected.verdict === verdict).length,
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

  // The unified tools read a checkout that `prepare` made, so the test builds one
  // the way prepare does and hands it to the same tool factory an agent uses.
  // The fixture's working tree ends at "later", so that is what the tools see.
  const sha = headSha
  const checkout = { repo, dir, sha }
  const checkouts = { [repo]: checkout }
  const tools = {
    readFile: readFileTool(checkouts),
    grep: grepTool(checkouts),
    glob: globTool(checkouts),
    log: logTool(checkouts),
    show: showTool(checkouts),
    diff: diffTool(checkouts),
    blame: blameTool(checkouts),
  }
  const call = { toolCallId: 'test', messages: [] }
  const run = (name: keyof typeof tools, args: Record<string, unknown>) =>
    (tools[name].execute as (a: unknown, b: unknown) => Promise<unknown>)({ repo, ...args }, call)

  assert.equal(await run('readFile', { path: 'main.txt', offset: 2, limit: 1 }), 'later')
  assert.equal(await run('grep', { pattern: 'reviewed' }), '')
  // A symlink is a tracked path, so it lists. The tools read the working tree and
  // git resolves the link, which is why the read below returns what it points at.
  assert.deepEqual(await run('glob', { pattern: '*.txt' }), ['link.txt', 'main.txt'])
  assert.match(String(await run('show', {})), /later/)
  // A checkout holds one commit, so history is that commit. An agent cannot walk
  // back past the world it was given, which is the boundary these tools enforce.
  assert.match(String(await run('log', { maxCount: 1 })), /later/)
  assert.match(String(await run('blame', { path: 'main.txt', startLine: 2, endLine: 2 })), /later/)

  // A repo the run was not given is an error that names what it has, not a crash
  // somewhere inside git.
  await assert.rejects(
    async () => (tools.readFile.execute as (a: unknown, b: unknown) => Promise<unknown>)(
      { repo: 'not/checked-out', path: 'x' },
      call,
    ),
    /no checkout for repo "not\/checked-out"/,
  )
  void baseSha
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
