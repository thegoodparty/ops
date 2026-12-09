import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadCase } from './case'
import { assertCasesAreGradable, summarize } from './eval'
import { evaluate, loadCases } from './evaluate'

// A case is a directory. These tests build real ones in a temp directory, so
// what they assert is what a person's `case.json` will actually do.

const writeCase = async (
  root: string,
  name: string,
  body: unknown,
  pages: Record<string, string> = {},
) => {
  const dir = join(root, name)
  await mkdir(join(dir, 'pages'), { recursive: true })
  await writeFile(join(dir, 'case.json'), JSON.stringify(body))
  for (const [slug, html] of Object.entries(pages)) {
    await writeFile(join(dir, 'pages', `${slug}.html`), html)
  }
  return dir
}

const ticket = { id: '86a7x3', title: 'incumbent shows wrong end date' }

describe('a case', () => {
  it('loads its instant, ticket and expectation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    const dir = await writeCase(root, 'one', {
      id: 'one',
      instant: '2026-11-14T18:00:00Z',
      ticket,
      expected: { resolved: false },
    })
    const loaded = await loadCase(dir)
    assert.equal(loaded.case.id, 'one')
    assert.equal(new Date(loaded.case.instant).toISOString(), '2026-11-14T18:00:00.000Z')
    assert.deepEqual(loaded.case.expected, { resolved: false })
  })

  it('serves a captured page, and reports a missing one as absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    const dir = await writeCase(
      root,
      'two',
      { id: 'two', instant: '2026-11-14T18:00:00Z', ticket, expected: {} },
      { 'elected-official-1234': '<html>end date 2027</html>' },
    )
    const loaded = await loadCase(dir)
    assert.equal(
      await loaded.page('elected-official-1234'),
      '<html>end date 2027</html>',
    )
    // Absent rather than thrown: "this case does not carry that page" is a fact
    // about the world the tool should report, not a crash.
    assert.equal(await loaded.page('never-captured'), undefined)
  })

  it('rejects a case whose instant has no time zone', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    const dir = await writeCase(root, 'bad', {
      id: 'bad',
      instant: '2026-11-14 18:00:00',
      ticket,
      expected: {},
    })
    await assert.rejects(() => loadCase(dir), /is not a case/)
  })
})

describe('grading', () => {
  it('refuses a case with no expectation instead of grading against nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    await writeCase(root, 'draft', {
      id: 'draft',
      instant: '2026-11-14T18:00:00Z',
      ticket,
    })
    const cases = await loadCases(root)
    assert.throws(() => assertCasesAreGradable(cases), /would grade against nothing/)
  })

  it('counts a case that matched on every attempt', () => {
    const summary = summarize([
      { id: 'a', judgments: [1, 1, 1], expected: 1, passed: true },
      { id: 'b', judgments: [1, 2, 1], expected: 1, passed: false },
    ])
    assert.equal(summary.passed, 1)
    assert.equal(summary.failed, 1)
  })
})

describe('evaluate', () => {
  it('runs every case three times and passes only when all three match', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    await writeCase(root, 'stable', {
      id: 'stable',
      instant: '2026-11-14T18:00:00Z',
      ticket,
      expected: { resolved: false },
    })

    let runs = 0
    const summary = await evaluate<{ resolved: boolean }>({
      definition: {
        agent: {
          id: 'x',
          description: '',
          instructions: '',
          model: '',
          input: {} as never,
          output: {} as never,
        } as never,
        casesDir: root,
        judge: (output) => output,
      },
      runOne: async () => {
        runs += 1
        return {
          status: 'complete' as const,
          output: { resolved: false },
          usage: { inputTokens: 0, outputTokens: 0 },
          steps: 1,
        }
      },
    })

    assert.equal(runs, 3, 'three attempts per case')
    assert.equal(summary.passed, 1)
    assert.equal(summary.outcomes[0]?.judgments.length, 3)
  })

  it('fails a case if any attempt disagrees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cases-'))
    await writeCase(root, 'flaky', {
      id: 'flaky',
      instant: '2026-11-14T18:00:00Z',
      ticket,
      expected: { resolved: false },
    })

    let attempt = 0
    const summary = await evaluate<{ resolved: boolean }>({
      definition: {
        agent: {} as never,
        casesDir: root,
        judge: (output) => output,
      },
      runOne: async () => {
        attempt += 1
        return {
          status: 'complete' as const,
          output: { resolved: attempt === 2 },
          usage: { inputTokens: 0, outputTokens: 0 },
          steps: 1,
        }
      },
    })

    assert.equal(summary.failed, 1)
    assert.equal(summary.passed, 0)
  })
})
