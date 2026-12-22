import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * The swarm's model catalogue overlay and model profiles, checked against the
 * files a deploy reads.
 *
 * The swarm runs two US-only Fireworks routers of the same model: Standard and
 * Spot. agent-swarm's catalogue is models.dev's `fireworks-ai` section, which
 * lists neither a `fireworks-us` provider nor those ids, so its console could
 * not see the models at all: the runtime page said "No reasoning effort applies
 * to this model", the effort picker offered nothing, a `reasoning_effort` PATCH
 * was rejected and the context window fell back to 200k instead of 1M. The
 * agents think regardless: pi clamps its default level through this model's
 * `thinkingLevelMap` and sends adaptive thinking at `high` (see the level test
 * below, and `global-setup-script.sh` for the fields).
 *
 * The fix is an overlay row (`PUT /api/models-catalog/overlay`) per router,
 * written by `sync-agent-config.sh` on every deploy. These tests pin the halves
 * that can silently stop working:
 *
 * 1. the `models.json` heredoc in `global-setup-script.sh` still carries the
 *    thinking fields, and they still resolve to a real effort level, and
 * 2. the rows `sync-agent-config.sh` sends are DERIVED from that heredoc rather
 *    than restated beside it, so editing the model's `thinkingLevelMap`
 *    cannot leave a stale effort list behind in the console, and
 * 3. the row an earlier pin left behind is pruned once the upserts land, while
 *    both of the current routers are kept, and
 * 4. the profiles and runtime defaults are written through the operator API:
 *    Standard and Spot profiles (Spot listing Standard as its provider-error
 *    fallback), the seeded `pi-regular` tier profile pointed at Spot, and each
 *    agent's runtime PATCHed to the Spot profile.
 *
 * Everything here reads local files and runs the shell the deploy runs; no
 * network, no swarm.
 */

const HOST_DIR = path.resolve(__dirname, '..')
const SETUP_SCRIPT = path.join(HOST_DIR, 'global-setup-script.sh')
const SYNC_AGENT_CONFIG = path.join(HOST_DIR, 'sync-agent-config.sh')
const RENDER_ENV = path.join(HOST_DIR, 'render-env.sh')

const US_ROUTER_ID = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-us'
const US_SPOT_ROUTER_ID = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot'
const PROVIDER_ID = 'fireworks-us'

/** pi's thinking levels, in pi's order (`@earendil-works/pi-ai`'s `EXTENDED_THINKING_LEVELS`). */
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The provider effort tokens models.dev uses, i.e. the keys of agent-swarm's
 * `EFFORT_VALUE_MAP` (`packages/model-catalog` in the pinned upstream tag).
 * `off` in the model's `thinkingLevelMap` maps to `none` here: the console's
 * `off` is its own normalized level, and a literal `"off"` in
 * `reasoning_options.values` would be dropped without a word.
 */
const MODELS_DEV_EFFORT_TOKENS = ['none', 'low', 'medium', 'high', 'xhigh', 'max']

const read = (file: string): string => fs.readFileSync(file, 'utf8')

/** The `models.json` heredoc out of the setup script, as the worker receives it. */
const modelsJsonSource = (source = read(SETUP_SCRIPT)): string => {
  const match = source.match(/^cat >"\$PI_MODELS_TMP" <<'PI_MODELS_JSON'\n([\s\S]*?)\nPI_MODELS_JSON$/m)
  assert.ok(match, 'global-setup-script.sh has no PI_MODELS_JSON heredoc')
  return match[1]
}

type ThinkingModel = {
  id: string
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  thinkingLevelMap?: Record<string, string | null>
  compat?: Record<string, boolean>
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
}

type ModelsJson = {
  providers: Record<string, { models?: ThinkingModel[] }>
}

const servedModels = (source = read(SETUP_SCRIPT)): ThinkingModel[] => {
  const config = JSON.parse(modelsJsonSource(source)) as ModelsJson
  return config.providers[PROVIDER_ID]?.models ?? []
}

const servedModel = (id = US_ROUTER_ID, source = read(SETUP_SCRIPT)): ThinkingModel => {
  const found = servedModels(source).find((model) => model.id === id)
  assert.ok(found, `models.json does not define ${PROVIDER_ID}/${id}`)
  return found
}

/** The provider effort tokens a `thinkingLevelMap` maps its levels onto, de-duplicated in map order. */
const effortTokens = (map: Record<string, string | null>): string[] => [
  ...new Set(Object.values(map).filter((token): token is string => token !== null)),
]

/**
 * The level pi actually runs with, given the level it asks for by default and
 * `clampThinkingLevel`/`getSupportedThinkingLevels` from `@earendil-works/pi-ai`:
 * a level the map sends to `null` is unavailable, and clamping walks forward
 * through pi's level order before it walks back.
 */
const effectiveThinkingLevel = (map: Record<string, string | null>, requested: string): string => {
  const supported = PI_THINKING_LEVELS.filter((level) => map[level] !== null)
  if (supported.includes(requested)) return requested
  const from = PI_THINKING_LEVELS.indexOf(requested)
  for (let i = from; i < PI_THINKING_LEVELS.length; i += 1) {
    if (supported.includes(PI_THINKING_LEVELS[i])) return PI_THINKING_LEVELS[i]
  }
  for (let i = from - 1; i >= 0; i -= 1) {
    if (supported.includes(PI_THINKING_LEVELS[i])) return PI_THINKING_LEVELS[i]
  }
  return 'off'
}

/** The model every agent's container env floor names, as `render-env.sh` writes it: `<provider>/<id>`. */
const deployedModel = (): string => {
  const match = read(RENDER_ENV).match(/^LEAD_MODEL_OVERRIDE=(.+)$/m)
  assert.ok(match, 'render-env.sh does not set LEAD_MODEL_OVERRIDE')
  return match[1].trim()
}

/**
 * The body of a `name() { ... }` shell function, closing brace included. The
 * deploy runs this text, so a test that runs it too cannot pass on a function
 * the deploy no longer has.
 */
const shellFunction = (source: string, name: string): string => {
  const start = source.indexOf(`${name}() {`)
  assert.ok(start >= 0, `sync-agent-config.sh no longer defines ${name}()`)
  const end = source.indexOf('\n}\n', start)
  assert.ok(end >= 0, `${name}() is not closed by a bare } on its own line`)
  return source.slice(start, end + 3)
}

/**
 * The block that builds the rows and PUTs them, and prunes stale ones.
 * Extracted rather than described so the test exercises the real control flow,
 * including what happens when the write fails.
 */
const overlayBlock = (source: string): string => {
  const start = source.indexOf('# The heredoc body out of')
  assert.ok(start >= 0, 'sync-agent-config.sh no longer reads the models.json heredoc')
  // The block is the outer if/else that ends just before the restart section
  // header (`\n# --- restart agents`), which sits between the overlay and the
  // model profiles.
  const end = source.indexOf('\n# --- restart agents', start)
  assert.ok(end >= 0, 'the overlay block is not closed before the restart section')
  return source.slice(start, end)
}

const hasTool = (tool: string): boolean =>
  spawnSync('bash', ['-c', `command -v ${tool}`], { stdio: 'ignore' }).status === 0

const missingTools = ['bash', 'awk', 'jq'].filter((tool) => !hasTool(tool))
const skip = missingTools.length ? `needs ${missingTools.join(', ')} on PATH` : false

const SETUP_SCRIPT_EXIT = 0

type OverlayRun = {
  status: number | null
  stdout: string
  stderr: string
  /** One parsed body per PUT, in the order the block sent them. */
  bodies: Record<string, unknown>[]
  /** One raw body per PUT, for the idempotency check. */
  raws: string[]
  /** One parsed body per DELETE, in the order the block sent them. */
  deletes: Record<string, unknown>[]
}

/** The default served catalogue: both routers the heredoc defines, nothing else. */
const currentCatalog = (): unknown => ({
  providers: {
    [PROVIDER_ID]: { models: { [US_ROUTER_ID]: {}, [US_SPOT_ROUTER_ID]: {} } },
  },
})

/**
 * Runs the deploy's overlay block against a copy of the setup script, with
 * `api` stubbed to record the body instead of reaching the swarm. `setup`
 * replaces `global-setup-script.sh` for the mutation test, and `catalog` is
 * what a GET of the served catalogue answers, so the prune can be exercised.
 */
const runOverlay = (
  opts: { setup?: string; apiFails?: boolean; catalog?: unknown } = {},
): OverlayRun => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-catalog-overlay-'))
  try {
    const setup = path.join(dir, 'global-setup-script.sh')
    fs.writeFileSync(setup, opts.setup ?? read(SETUP_SCRIPT))
    const bodyFile = path.join(dir, 'bodies.jsonl')
    const deleteFile = path.join(dir, 'deletes.jsonl')
    const catalogFile = path.join(dir, 'catalog.json')
    fs.writeFileSync(catalogFile, JSON.stringify(opts.catalog ?? currentCatalog()))
    const harness = path.join(dir, 'harness.sh')
    fs.writeFileSync(
      harness,
      [
        'set -euo pipefail',
        // The same value render-env.sh writes, so a hard-coded id in the script
        // would not satisfy the assertion below.
        `LEAD_MODEL=${deployedModel()}`,
        'api() {',
        '  case "$1" in',
        `    PUT) jq -c . >>${JSON.stringify(bodyFile)} ;;`,
        `    DELETE) jq -c . >>${JSON.stringify(deleteFile)} ;;`,
        `    GET) cat ${JSON.stringify(catalogFile)} ;;`,
        '  esac',
        `  return ${opts.apiFails ? 22 : 0}`,
        '}',
        shellFunction(read(SYNC_AGENT_CONFIG), 'model_catalog_overlay_body'),
        overlayBlock(read(SYNC_AGENT_CONFIG)),
      ].join('\n'),
      { mode: 0o755 },
    )
    const result = spawnSync('bash', [harness], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
    })
    const raws = (fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '')
      .split('\n')
      .filter((line) => line.trim() !== '')
    const deletes = (fs.existsSync(deleteFile) ? fs.readFileSync(deleteFile, 'utf8') : '')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      raws,
      bodies: raws.map((line) => JSON.parse(line) as Record<string, unknown>),
      deletes,
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

type ApiCall = {
  kind: 'status' | 'request'
  method: string
  path: string
  status?: string
  body?: Record<string, unknown>
}

type ProfileRun = {
  status: number | null
  stdout: string
  stderr: string
  calls: ApiCall[]
}

/**
 * Runs the deploy's model-profile and agent-runtime steps (`sync_model_profiles`
 * and `sync_agent_runtime`) against a stubbed API that records every call.
 * `existing` names the profiles a GET reports 200 for; every other GET answers
 * 404 (create). `failOn` makes the matching call return curl's exit 22, so the
 * fatal path can be checked.
 */
const runProfileSync = (
  opts: {
    existing?: string[]
    failOn?: { method: string; path: string }
    statusOverride?: { path: string; status: string }
  } = {},
): ProfileRun => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-profile-sync-'))
  try {
    const callFile = path.join(dir, 'calls.jsonl')
    const existing = new Set(opts.existing ?? [])
    const source = read(SYNC_AGENT_CONFIG)
    // The profile names and models are read from the script under test, never
    // restated here, so a test cannot pass on values the deploy no longer uses.
    const constant = (name: string, file = source, fileLabel = 'sync-agent-config.sh'): string => {
      const match = file.match(new RegExp(`^${name}=(\\S*)$`, 'm'))
      assert.ok(match, `${fileLabel} does not set ${name}`)
      return match[1]
    }
    const profileStatus = (name: string): string => {
      if (opts.statusOverride?.path === `/api/model-profiles/${name}`) {
        return opts.statusOverride.status
      }
      return existing.has(name) ? '200' : '404'
    }
    const statusCases = [
      `    "/api/model-profiles/${constant('PROFILE_STANDARD')}") echo ${profileStatus(constant('PROFILE_STANDARD'))} ;;`,
      `    "/api/model-profiles/${constant('PROFILE_SPOT')}") echo ${profileStatus(constant('PROFILE_SPOT'))} ;;`,
      '    *) echo 404 ;;',
    ]
    const failMethod = opts.failOn?.method ?? ''
    const failPath = opts.failOn?.path ?? ''
    const harness = path.join(dir, 'harness.sh')
    fs.writeFileSync(
      harness,
      [
        'set -euo pipefail',
        // Agent ids as the README's Agents table records them, the same ones
        // sync-agent-config.sh reads out of .env on the host, and the .env
        // values render-env.sh writes.
        `LEAD=${LEAD_AGENT_ID}`,
        `CODER=${CODER_AGENT_ID}`,
        `REVIEWER=${REVIEWER_AGENT_ID}`,
        'HARNESS=pi',
        `LEAD_MODEL=${constant('LEAD_MODEL_OVERRIDE', read(RENDER_ENV), 'render-env.sh')}`,
        `WORKER_MODEL=${constant('WORKER_MODEL_OVERRIDE', read(RENDER_ENV), 'render-env.sh')}`,
        `PROFILE_STANDARD=${constant('PROFILE_STANDARD')}`,
        `PROFILE_SPOT=${constant('PROFILE_SPOT')}`,
        `PROFILE_TIER_REGULAR=${constant('PROFILE_TIER_REGULAR')}`,
        `STANDARD_MODEL=${constant('STANDARD_MODEL')}`,
        `SPOT_MODEL=${constant('SPOT_MODEL')}`,
        'record() { jq -c "$@" >>' + JSON.stringify(callFile) + '; }',
        'api() {',
        '  local method=$1 path=$2 body',
        '  shift 2',
        '  body="$(cat)"',
        `  record -n --arg method "$method" --arg path "$path" --argjson body "$body" '{kind: "request", method: $method, path: $path, body: $body}'`,
        `  if [[ ${JSON.stringify(failMethod)} == "$method" && ${JSON.stringify(failPath)} == "$path" ]]; then`,
        '    return 22',
        '  fi',
        '  return 0',
        '}',
        'api_status() {',
        '  local path=$1',
        '  case "$path" in',
        ...statusCases,
        '  esac',
        '}',
        shellFunction(source, 'model_profile_body'),
        shellFunction(source, 'upsert_model_profile'),
        shellFunction(source, 'sync_model_profiles'),
        shellFunction(source, 'sync_agent_runtime'),
        'sync_model_profiles',
        'sync_agent_runtime',
      ].join('\n'),
      { mode: 0o755 },
    )
    const result = spawnSync('bash', [harness], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
    })
    const calls = (fs.existsSync(callFile) ? fs.readFileSync(callFile, 'utf8') : '')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as ApiCall)
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      calls,
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** The three agent ids render-env.sh and the README's Agents table record. */
const LEAD_AGENT_ID = '9f8efd62-469d-4067-9dca-24d72b13864b'
const CODER_AGENT_ID = '458bcd6d-4384-4366-83fa-63072ef55eab'
const REVIEWER_AGENT_ID = 'a0799d09-6816-445a-957d-1339b672d38b'
const AGENT_IDS = [LEAD_AGENT_ID, CODER_AGENT_ID, REVIEWER_AGENT_ID]

describe('agent-swarm model reasoning facts', () => {
  it('marks the served models as reasoning, with a thinkingLevelMap on pi`s levels', () => {
    // fireworks-residency.test.ts pins `reasoning: true` for the residency
    // rule; what matters here is that the rest of the thinking configuration is
    // still there, because pi reads all of it and the console mirrors it.
    for (const id of [US_ROUTER_ID, US_SPOT_ROUTER_ID]) {
      const model = servedModel(id)
      assert.equal(model.reasoning, true, `${id} must still be a reasoning model`)
      const map = model.thinkingLevelMap
      assert.ok(map, `models.json must carry a thinkingLevelMap for ${id}`)
      assert.deepEqual(
        Object.keys(map).sort(),
        [...PI_THINKING_LEVELS].sort(),
        'thinkingLevelMap must name exactly pi`s thinking levels, or pi cannot map the one it resolves',
      )
    }
  })

  it('maps every level onto a provider effort token the console understands', () => {
    // models.dev semantics: these values go to the provider as its own effort
    // vocabulary, and agent-swarm's EFFORT_VALUE_MAP maps only these tokens
    // (`none` → its normalized `off`). A literal `off`, or any other word,
    // would be dropped from the console's level list silently, leaving the
    // picker with fewer levels than the model has.
    for (const id of [US_ROUTER_ID, US_SPOT_ROUTER_ID]) {
      const map = servedModel(id).thinkingLevelMap!
      for (const [level, token] of Object.entries(map)) {
        if (token === null) continue
        assert.ok(
          MODELS_DEV_EFFORT_TOKENS.includes(token),
          `${level} maps to "${token}", which is not a models.dev effort token; ` +
            `use one of ${MODELS_DEV_EFFORT_TOKENS.join('/')}`,
        )
      }
      assert.ok(
        Object.values(map).includes(null),
        'at least one level must be unmapped: this model does not take every level',
      )
      assert.ok(
        effortTokens(map).length >= 2,
        'the model must accept more than one effort level',
      )
    }
  })

  it('resolves a real thinking level from pi`s default, not "off"', () => {
    // This is why the symptom was the console's and not the agent's: pi sends
    // no thinkingLevel option here, agent-swarm passes none, so pi falls back
    // to its own default (medium). This model maps medium to null, and
    // clampThinkingLevel walks forward to the next supported level.
    for (const id of [US_ROUTER_ID, US_SPOT_ROUTER_ID]) {
      const map = servedModel(id).thinkingLevelMap!
      const effective = effectiveThinkingLevel(map, 'medium')
      assert.notEqual(effective, 'off', 'the swarm must never run this model with thinking off')
      assert.equal(effective, 'high', 'the default session level for this model is high')
      assert.equal(map[effective], 'high', 'and it travels as the provider token "high"')
    }
  })

  it('runs adaptive thinking, which is what the anthropic-messages transport needs', () => {
    // `compat.forceAdaptiveThinking` is what makes pi send
    // `thinking: {type:"adaptive"}` with the effort alongside it, instead of an
    // anthropic `budget_tokens` block the Fireworks router does not accept.
    for (const id of [US_ROUTER_ID, US_SPOT_ROUTER_ID]) {
      const compat = servedModel(id).compat
      assert.ok(compat, `models.json must carry a compat block for ${id}`)
      assert.equal(compat.forceAdaptiveThinking, true)
      assert.equal(compat.allowEmptySignature, true)
    }
  })
})

describe('agent-swarm model catalogue overlay', () => {
  it('sends a row for each of the two models the swarm runs', { skip }, () => {
    const run = runOverlay()
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    const [provider, ...rest] = deployedModel().split('/')
    assert.equal(run.bodies.length, 2, 'the overlay must upsert both served routers')
    assert.deepEqual(
      run.bodies.map((body) => body.modelId),
      [rest.join('/'), `${rest.join('/')}-spot`],
      'the rows are the Standard router from render-env.sh and its Spot sibling',
    )
    assert.equal(run.bodies[0].provider, provider)
    assert.equal(run.bodies[0].modelId, US_ROUTER_ID)
    assert.equal(run.bodies[1].provider, provider)
    assert.equal(run.bodies[1].modelId, US_SPOT_ROUTER_ID)
  })

  it('carries reasoning facts derived from the models.json heredoc', { skip }, () => {
    const run = runOverlay()
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    for (const [index, id] of [US_ROUTER_ID, US_SPOT_ROUTER_ID].entries()) {
      const body = run.bodies[index]
      const model = servedModel(id)
      const options = body.reasoningOptions as { type: string; values?: string[] }[]
      assert.ok(Array.isArray(options), `the row for ${id} must carry reasoningOptions`)
      assert.equal(options.length, 1)
      assert.equal(options[0].type, 'effort', 'the console reads only `type: "effort"` values')
      // Exactly the heredoc`s own tokens, in its order: the map`s non-null values.
      assert.deepEqual(options[0].values, effortTokens(model.thinkingLevelMap!))
      assert.equal(body.reasoning, true)
    }
  })

  it('gives the console the real context window and output limit', { skip }, () => {
    // Without the row agent-swarm falls back to a 200k window and no output
    // limit, so a session looks nearly full at a fifth of the model.
    const run = runOverlay()
    for (const [index, id] of [US_ROUTER_ID, US_SPOT_ROUTER_ID].entries()) {
      const body = run.bodies[index]
      const model = servedModel(id)
      assert.equal(body.contextWindow, model.contextWindow)
      assert.equal(body.contextWindow, 1000000)
      assert.equal(body.maxOutput, model.maxTokens)
      assert.equal(body.maxOutput, 384000)
    }
  })

  it('follows the heredoc when the model`s levels change', { skip }, () => {
    // The anti-drift test the whole design is for: edit the model`s
    // thinkingLevelMap, and the rows the deploy sends change with it. A second
    // hand-written level list in the script would keep sending the old one.
    const setup = read(SETUP_SCRIPT)
    const mutated = setup.replaceAll('"medium": null', '"medium": "medium"')
    assert.notEqual(mutated, setup, 'the heredoc no longer maps medium to null; update this test')
    const run = runOverlay({ setup: mutated })
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    for (const [index, id] of [US_ROUTER_ID, US_SPOT_ROUTER_ID].entries()) {
      const options = run.bodies[index]?.reasoningOptions as { values?: string[] }[]
      assert.deepEqual(options[0].values, effortTokens(servedModel(id, mutated).thinkingLevelMap!))
      assert.ok(
        options[0].values?.includes('medium'),
        `a level the heredoc gains must reach the console for ${id}`,
      )
    }
  })

  it('states no effort tokens of its own', () => {
    // The derivation above is only worth having if nothing beside it restates
    // the list. `none`, `low`, `high` and `max` may appear as prose, but a
    // quoted list of them would be the copy this test exists to prevent.
    const source = read(SYNC_AGENT_CONFIG)
    assert.ok(
      source.includes('thinkingLevelMap'),
      'the overlay row must read the level list out of models.json',
    )
    assert.ok(
      !/\[\s*"(none|low|high|max)"\s*,/.test(source),
      'sync-agent-config.sh must not restate the model`s effort tokens as a list',
    )
  })

  it('expires never, because models.dev will never list this model', { skip }, () => {
    // `expiresWhenUpstreamMatches` deletes the row once an upstream catalog
    // row for the same provider/id matches every fact. models.dev has no
    // `fireworks-us` section at all, so the condition is unreachable; leaving
    // it at the endpoint's default would label a permanent row as temporary.
    const run = runOverlay()
    for (const body of run.bodies) {
      assert.equal(body.expiresWhenUpstreamMatches, false)
      assert.ok(
        body.reason,
        'the endpoint requires a reason, and it is what a reviewer reads in the overlay table',
      )
    }
  })

  it('carries the US-only prices, derived from the heredoc`s cost blocks', { skip }, () => {
    // agent-swarm reads an overlay row's `pricing` in `toCatalogModel`, which
    // copies it into the served catalogue's `cost`, so the runtime page and the
    // model picker print the real per-1M rates for the models the swarm runs.
    // Deriving them from the heredoc keeps Standard at the published 2026-12-18
    // 1214 US row and Spot at exactly half (docs/bifrost-fireworks-model-metadata.md)
    // instead of a second hand-kept copy that could drift back to the global price.
    const run = runOverlay()
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    for (const [index, id] of [US_ROUTER_ID, US_SPOT_ROUTER_ID].entries()) {
      const body = run.bodies[index]
      const heredocCost = servedModel(id).cost
      assert.ok(heredocCost, 'models.json must keep a cost block; this row derives from it')
      assert.deepEqual(body.pricing, {
        input: heredocCost.input,
        output: heredocCost.output,
        cache_read: heredocCost.cacheRead,
        cache_write: heredocCost.cacheWrite,
      })
      // pi's `cacheRead`/`cacheWrite` are camelCase; models.dev's overlay field is
      // snake_case. A camelCase key here would pass validation as an unknown field
      // and silently leave the console with no cache rate.
      const pricing = body.pricing as Record<string, number>
      for (const key of Object.keys(pricing)) {
        assert.ok(
          ['input', 'output', 'cache_read', 'cache_write'].includes(key),
          `${key} is not an overlay pricing field`,
        )
      }
    }
    const standard = run.bodies[0].pricing as Record<string, number>
    const spot = run.bodies[1].pricing as Record<string, number>
    assert.equal(standard.input, 0.1875)
    assert.equal(standard.output, 0.75)
    assert.equal(spot.input, 0.09375)
    assert.equal(spot.output, 0.375)
  })

  it('records, beside the price, that it cannot change accounting', () => {
    // The honest half, and the reason the README calls the price display-only.
    // `applyOverlayPricingRows` feeds overlay prices to `buildModelsDevSeedRows`,
    // which enumerates a fixed set of provider sections and has no
    // `fireworks-us` case, so these rows contribute no `pricing` table rows and
    // a pi session of this model still lands at `costSource: 'unpriced'`. That
    // is an upstream property this repo cannot test; what it CAN pin is that the
    // script keeps saying so next to the field, naming the code path that drops
    // it, so nobody reads `pricing: {...}` as "the swarm now prices this".
    const source = read(SYNC_AGENT_CONFIG)
    assert.ok(source.includes("pricing:"), 'the overlay row must keep its price')
    assert.match(
      source,
      /buildModelsDevSeedRows/,
      'the script must name the projection that drops a fireworks-us price',
    )
    assert.match(
      source,
      /costSource: 'unpriced'|costSource: "unpriced"/,
      'the script must say a session stays unpriced',
    )
    assert.match(source, /display only/i)
  })

  it('is an upsert that can be repeated unchanged', { skip }, () => {
    // The script runs on every deploy. PUT is keyed on (provider, modelId), so
    // repeating it updates one row instead of adding another, and the body must
    // not carry a timestamp or anything else that would differ run to run.
    const first = runOverlay()
    const second = runOverlay()
    assert.deepEqual(first.raws, second.raws)
    assert.equal(SETUP_SCRIPT_EXIT, first.status)
    assert.match(read(SYNC_AGENT_CONFIG), /api PUT \/api\/models-catalog\/overlay/)
  })

  it('prunes the row an earlier pin left behind and keeps both current routers', { skip }, () => {
    // Why this exists: the upsert only ever adds, and the row carries
    // `expiresWhenUpstreamMatches: false`, so a release bump would leave the
    // retired router in the picker at the retired price with no test failing.
    // Every id served under `fireworks-us` is an overlay row (models.dev has no
    // such section), so the served catalogue is where a stale row is visible,
    // and the keep set is both routers the heredoc defines.
    const retired = 'accounts/fireworks/routers/deepseek-v4p1-flash-1017-us'
    const run = runOverlay({
      catalog: {
        providers: {
          [PROVIDER_ID]: {
            models: { [US_ROUTER_ID]: {}, [US_SPOT_ROUTER_ID]: {}, [retired]: {} },
          },
        },
      },
    })
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    assert.deepEqual(run.deletes, [{ provider: PROVIDER_ID, modelId: retired }])
    assert.match(run.stdout, /pruned the retired row/)
  })

  it('never prunes either of the two current routers', { skip }, () => {
    // A keep set of only Standard (the old one-id rule) would delete Spot on
    // every deploy, right after writing its row. `currentCatalog` holds exactly
    // Standard and Spot, so a prune here would be that bug.
    const run = runOverlay()
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    assert.deepEqual(run.deletes, [])
  })

  it('says so when the catalogue cannot be read, and still applies the upserts', { skip }, () => {
    // The prune is housekeeping, so it must never be what fails a sync: the rows
    // were already written and the agents are about to be pointed at them. It
    // must also never be skipped in silence, which is how the retired row comes
    // back.
    const run = runOverlay({ catalog: 'not a catalogue' })
    assert.equal(run.status, SETUP_SCRIPT_EXIT, run.stderr)
    assert.deepEqual(run.deletes, [])
    assert.match(run.stderr, /could not read the catalogue/)
    assert.match(run.stderr, /delete it from the model catalogue overlay/)
    assert.deepEqual(
      run.bodies.map((body) => body.modelId),
      [US_ROUTER_ID, US_SPOT_ROUTER_ID],
      'the upserts still happened',
    )
  })

  it('reports a failed write and leaves the rest of the sync running', { skip }, () => {
    // A catalogue row is not what makes the agents run, so this cannot be the
    // step that takes a deploy down the way an empty .env value can. The
    // failure still has to be loud: silence is how this went unnoticed.
    const run = runOverlay({ apiFails: true })
    assert.equal(run.status, 0, 'a failed overlay write must not fail the sync')
    assert.equal(
      (run.stderr.match(/model catalogue overlay: the upsert failed/g) ?? []).length,
      2,
      'both failed upserts are reported',
    )
    assert.match(run.stderr, /the agents still run/)
    assert.match(run.stderr, /Re-run this script to retry/)
  })

  it('says so when the heredoc is gone, instead of sending nothing quietly', { skip }, () => {
    const run = runOverlay({ setup: read(SETUP_SCRIPT).replace(/<<'PI_MODELS_JSON'/, "<<'GONE'") })
    assert.equal(run.status, 0)
    assert.equal(run.bodies.length, 0, 'nothing may be sent without a model to describe')
    assert.match(run.stderr, /model catalogue overlay:/)
  })
})

describe('agent-swarm model profiles and agent runtimes', () => {
  it('creates Standard first, then Spot with the Standard fallback, then points pi-regular at Spot', { skip }, () => {
    // agent-swarm v2.21.1: POST /api/model-profiles takes name, harness, model,
    // allowCustomModel, description and fallbacks (src/http/model-profiles.ts).
    // Creating Spot before Standard 400s "Unknown fallback profile". Spot must
    // carry allowCustomModel (the catalog does not list the router), and the
    // Spot fallback must name the Standard profile, same harness.
    const run = runProfileSync()
    assert.equal(run.status, 0, run.stderr)
    const requests = run.calls.filter((call) => call.kind === 'request')
    assert.deepEqual(
      requests.slice(0, 2).map((call) => `${call.method} ${call.path}`),
      ['POST /api/model-profiles', 'POST /api/model-profiles'],
      'a fresh swarm gets both profiles created, Standard before Spot',
    )
    const [standard, spot] = requests.slice(0, 2).map((call) => call.body!)
    assert.equal(standard.name, 'pi-deepseek-standard')
    assert.equal(standard.harness, 'pi')
    assert.equal(standard.model, `${PROVIDER_ID}/${US_ROUTER_ID}`)
    assert.equal(standard.allowCustomModel, true)
    assert.deepEqual(standard.fallbacks, [])
    assert.ok(standard.description, 'the profile carries a description')

    assert.equal(spot.name, 'pi-deepseek-spot')
    assert.equal(spot.harness, 'pi')
    assert.equal(spot.model, `${PROVIDER_ID}/${US_SPOT_ROUTER_ID}`)
    assert.equal(spot.allowCustomModel, true)
    assert.deepEqual(spot.fallbacks, ['pi-deepseek-standard'])
    assert.ok(spot.description, 'the profile carries a description')

    const regular = requests[2]
    assert.equal(regular.method, 'PATCH')
    assert.equal(regular.path, '/api/model-profiles/pi-regular')
    assert.equal(regular.body?.model, `${PROVIDER_ID}/${US_SPOT_ROUTER_ID}`)
    assert.equal(regular.body?.allowCustomModel, true)
    assert.deepEqual(regular.body?.fallbacks, ['pi-deepseek-standard'])

    // Each agent's runtime PATCH sends the Spot profile, never a raw model,
    // and never allow_custom_model (that field belongs to the profile API).
    const runtimes = requests.slice(3)
    assert.equal(runtimes.length, AGENT_IDS.length)
    assert.deepEqual(
      runtimes.map((call) => call.path),
      AGENT_IDS.map((id) => `/api/agents/${id}/runtime`),
    )
    // The ids are the ones the README and render-env.sh pin.
    for (const id of AGENT_IDS) {
      assert.ok(read(RENDER_ENV).includes(`_AGENT_ID=${id}`), `render-env.sh does not pin ${id}`)
    }
    for (const call of runtimes) {
      assert.equal(call.method, 'PATCH')
      assert.deepEqual(call.body, { harness_provider: 'pi', profile: 'pi-deepseek-spot' })
      assert.equal('model' in call.body!, false, 'a raw model would clear the default profile')
    }
  })

  it('updates existing profiles with PATCH, stripping the fixed create-only fields', { skip }, () => {
    // PATCH /api/model-profiles/{name} does not take name or harness: the name
    // and harness are fixed, and the update schema rejects unknown fields.
    const run = runProfileSync({ existing: ['pi-deepseek-standard', 'pi-deepseek-spot'] })
    assert.equal(run.status, 0, run.stderr)
    const requests = run.calls.filter((call) => call.kind === 'request')
    assert.deepEqual(
      requests.slice(0, 2).map((call) => `${call.method} ${call.path}`),
      [
        'PATCH /api/model-profiles/pi-deepseek-standard',
        'PATCH /api/model-profiles/pi-deepseek-spot',
      ],
    )
    for (const call of requests.slice(0, 2)) {
      assert.equal('name' in call.body!, false, 'PATCH must not send name')
      assert.equal('harness' in call.body!, false, 'PATCH must not send harness')
      assert.equal(call.body?.allowCustomModel, true)
    }
    assert.deepEqual(requests[1].body?.fallbacks, ['pi-deepseek-standard'])
    assert.equal(requests[1].body?.model, `${PROVIDER_ID}/${US_SPOT_ROUTER_ID}`)
  })

  it('fails the script when a profile write fails, instead of leaving the old model silently', { skip }, () => {
    // Unlike the catalogue overlay, the profiles are what makes the agents run
    // the new model: a failed create or update must fail the deploy.
    const run = runProfileSync({ failOn: { method: 'POST', path: '/api/model-profiles' } })
    assert.notEqual(run.status, 0, 'a failed profile create must fail the script')
    assert.ok(
      !run.calls.some((call) => call.kind === 'request' && call.path.endsWith('/runtime')),
      'no agent runtime is PATCHed after a failed profile write',
    )
  })

  it('fails the script when a profile GET answers something other than 200 or 404', { skip }, () => {
    const run = runProfileSync({
      statusOverride: { path: '/api/model-profiles/pi-deepseek-spot', status: '500' },
    })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /GET answered HTTP 500/)
  })

  it('fails the script when an agent runtime PATCH fails', { skip }, () => {
    // The runtime PATCH runs checkProfileForAgent and 400s {error, check} if a
    // row fails; with set -euo pipefail that must stop the deploy.
    const run = runProfileSync({
      failOn: { method: 'PATCH', path: `/api/agents/${REVIEWER_AGENT_ID}/runtime` },
    })
    assert.notEqual(run.status, 0, 'a failed runtime PATCH must fail the script')
  })

  it('checks the error path through the script`s own set -euo pipefail', () => {
    const source = read(SYNC_AGENT_CONFIG)
    assert.match(source, /^set -euo pipefail$/m)
    // The Standard profile model must match the env floor render-env.sh writes,
    // which the script itself checks before writing anything.
    assert.match(
      source,
      new RegExp(`^STANDARD_MODEL="${deployedModel()}"$`, 'm'),
      'STANDARD_MODEL must be the env-floor model render-env.sh writes',
    )
    // Both profile writes and the runtime PATCH are top-level calls, not run
    // inside a fallback, so a failure reaches set -e.
    assert.match(source, /^sync_model_profiles$/m)
    assert.match(source, /^sync_agent_runtime$/m)
  })

  it('restarts the agents before the profile and runtime defaults are written', () => {
    // models.json is written at container start by the setup hook reading the
    // saved SETUP_SCRIPT. The agents must reload it (the restart) before
    // sync_agent_runtime points their default at pi-deepseek-spot, or a task
    // claimed in between asks pi for a router the running worker does not have
    // (pi cannot resolve the default model; that is not a provider-error class,
    // so it would not hop either).
    const source = read(SYNC_AGENT_CONFIG)
    const restartIdx = source.indexOf('if ((restart == 1)); then\n  touch "$RESTART_MARKER"')
    assert.ok(restartIdx >= 0, 'sync-agent-config.sh no longer has the restart block')
    const profilesIdx = source.indexOf('\nsync_model_profiles\n')
    const runtimeIdx = source.indexOf('\nsync_agent_runtime\n')
    assert.ok(profilesIdx >= 0, 'sync-agent-config.sh no longer calls sync_model_profiles')
    assert.ok(runtimeIdx >= 0, 'sync-agent-config.sh no longer calls sync_agent_runtime')
    assert.ok(
      restartIdx < profilesIdx,
      'the agent restart must run before sync_model_profiles',
    )
    assert.ok(
      restartIdx < runtimeIdx,
      'the agent restart must run before sync_agent_runtime (which points agents at Spot)',
    )
    // The restart runs in the script body after the overlay, not inside the
    // function definitions that come after it.
    assert.ok(
      restartIdx > source.indexOf('# --- model catalogue overlay'),
      'the restart must come after the setup script is saved and MCP servers installed',
    )
    assert.ok(
      restartIdx < source.indexOf('sync_model_profiles() {'),
      'the restart must run before the model profile functions are defined/called',
    )
  })

  it('persists a pending restart across runs with a marker touched before and removed after', () => {
    // A restart that fails or is interrupted must not be lost: a re-run sees
    // SETUP_SCRIPT unchanged and would otherwise leave restart=0 while the
    // new commit's profile/runtime writes succeed, leaving agents defaulting to
    // Spot on a models.json that does not list it.
    const source = read(SYNC_AGENT_CONFIG)
    assert.match(source, /^RESTART_MARKER=\.restart-pending$/m)
    // The marker check sits beside `restart=0`, before the setup-script diff.
    const markerCheck = source.indexOf('if [[ -e "$RESTART_MARKER" ]]; then')
    const restartInit = source.indexOf('\nrestart=0\n')
    const setupCheck = source.indexOf("if api GET '/api/config?scope=global&key=SETUP_SCRIPT'")
    assert.ok(restartInit >= 0 && setupCheck >= 0)
    assert.ok(markerCheck > restartInit && markerCheck < setupCheck)
    assert.match(
      source.slice(markerCheck, markerCheck + 120),
      /restart=1/,
      'a pending restart marker must set restart=1',
    )
    // Inside the restart block the marker is touched before the restart and
    // removed only after it succeeds (set -e exits on failure, leaving it).
    const blockStart = source.indexOf('if ((restart == 1)); then\n  touch "$RESTART_MARKER"')
    const blockEnd = source.indexOf('\nfi\n', blockStart)
    assert.ok(blockStart >= 0 && blockEnd >= 0, 'the restart block is missing its marker touch/rm')
    const block = source.slice(blockStart, blockEnd)
    const touchIdx = block.indexOf('touch "$RESTART_MARKER"')
    const composeIdx = block.indexOf('docker compose restart lead worker-coder worker-reviewer')
    const rmIdx = block.indexOf('rm -f "$RESTART_MARKER"')
    assert.ok(touchIdx >= 0, 'the restart block must touch the pending-restart marker')
    assert.ok(composeIdx > touchIdx, 'the marker must be touched before the restart')
    assert.ok(rmIdx > composeIdx, 'the marker must be removed only after the restart succeeds')

    // The marker must also be written where `restart=1` is decided, not only at
    // the restart block: a failure or interrupt between saving SETUP_SCRIPT (or
    // an MCP install POST) and the restart block would otherwise lose the
    // pending restart, because `restart` lives only in memory.
    const saveStart = source.indexOf("if api GET '/api/config?scope=global&key=SETUP_SCRIPT'")
    const saveEnd = source.indexOf('\nfi\n', saveStart)
    assert.ok(saveStart >= 0 && saveEnd > saveStart)
    const saveBlock = source.slice(saveStart, saveEnd)
    const saveTouch = saveBlock.indexOf('touch "$RESTART_MARKER"')
    const savePut = saveBlock.indexOf('api PUT /api/config')
    const saveFlagMatch = saveBlock.match(/^\s*restart=1$/m)
    assert.ok(saveTouch >= 0, 'the setup-script save branch must touch the pending-restart marker')
    assert.ok(savePut > saveTouch, 'the marker must be touched before the setup-script PUT')
    assert.ok(
      saveFlagMatch && saveFlagMatch.index! > savePut,
      'restart=1 must follow the save, after the marker touch',
    )

    const installMcp = shellFunction(source, 'install_mcp')
    const mcpTouch = installMcp.indexOf('touch "$RESTART_MARKER"')
    const mcpPost = installMcp.indexOf('api POST "/api/mcp-servers/$server/install"')
    const mcpFlagMatch = installMcp.match(/^\s*restart=1$/m)
    assert.ok(mcpTouch >= 0, 'the MCP install path must touch the pending-restart marker')
    assert.ok(mcpPost > mcpTouch, 'the marker must be touched before the MCP install POST')
    assert.ok(mcpFlagMatch && mcpFlagMatch.index! > mcpPost)
  })
})

type RestartRun = {
  status: number | null
  stdout: string
  stderr: string
  /** Lines recorded by the docker/function stubs, in order. */
  order: string[]
  /** Whether the pending-restart marker exists after the run. */
  markerLeft: boolean
}

/**
 * Runs the script's real restart-marker check, restart block, and the two
 * top-level calls (`sync_model_profiles`, `sync_agent_runtime`) against stubbed
 * `docker` and sync functions, in the order the script defines them. `existing`
 * seeds the marker file before the run; `dockerFails` makes the restart exit
 * non-zero (curl-style 1), checking that a failed restart leaves the marker.
 */
const runRestart = (
  opts: { pendingMarker?: boolean; restart?: boolean; dockerFails?: boolean } = {},
): RestartRun => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-marker-'))
  try {
    const source = read(SYNC_AGENT_CONFIG)
    const markerBlockStart = source.indexOf('\nrestart=0\n') + 1
    const markerBlockEnd = source.indexOf("if api GET '/api/config?scope=global&key=SETUP_SCRIPT'", markerBlockStart)
    assert.ok(markerBlockStart > 0 && markerBlockEnd > markerBlockStart)
    const markerBlock = source.slice(markerBlockStart, markerBlockEnd)
    const restartStart = source.indexOf('if ((restart == 1)); then\n  touch "$RESTART_MARKER"')
    const restartEnd = source.indexOf('\nfi\n', restartStart) + 4
    assert.ok(restartStart >= 0 && restartEnd > restartStart)
    const restartBlock = source.slice(restartStart, restartEnd)
    const orderFile = path.join(dir, 'order.txt')
    const harness = path.join(dir, 'harness.sh')
    fs.writeFileSync(
      harness,
      [
        'set -euo pipefail',
        'LEAD=lead-id',
        'CODER=coder-id',
        'REVIEWER=reviewer-id',
        // The SETUP_SCRIPT diff is the only way restart becomes 1 besides the
        // marker; here the restart flag is seeded directly for the cases.
        `restart=${opts.restart ? 1 : 0}`,
        // Drop the script's own `restart=0` initializer so the seeded value
        // above stands; the marker check that follows it is kept verbatim.
        markerBlock.replace(/^restart=0\n/, ''),
        'docker() {',
        `  echo "docker $*" >> ${JSON.stringify(orderFile)}`,
        `  return ${opts.dockerFails ? 1 : 0}`,
        '}',
        'sync_model_profiles() {',
        `  echo synced >> ${JSON.stringify(orderFile)}`,
        '}',
        'sync_agent_runtime() {',
        `  echo runtime >> ${JSON.stringify(orderFile)}`,
        '}',
        restartBlock,
        'sync_model_profiles',
        'sync_agent_runtime',
      ].join('\n'),
      { mode: 0o755 },
    )
    if (opts.pendingMarker) fs.writeFileSync(path.join(dir, '.restart-pending'), '')
    const result = spawnSync('bash', [harness], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
    })
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      order: fs.existsSync(orderFile)
        ? fs.readFileSync(orderFile, 'utf8').split('\n').filter((line) => line !== '')
        : [],
      markerLeft: fs.existsSync(path.join(dir, '.restart-pending')),
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

describe('agent-swarm pending-restart marker', () => {
  it('restarts before the profile and runtime syncs, then clears the marker', () => {
    const run = runRestart({ restart: true })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(run.order, [
      'docker compose restart lead worker-coder worker-reviewer',
      'synced',
      'runtime',
    ])
    assert.equal(run.markerLeft, false, 'the marker must be removed after a successful restart')
  })

  it('keeps the marker when the restart fails so the next run retries it', () => {
    const run = runRestart({ restart: true, dockerFails: true })
    assert.notEqual(run.status, 0, 'a failed docker compose restart must fail the script')
    assert.equal(run.markerLeft, true, 'a failed restart must leave the pending marker')
    assert.deepEqual(
      run.order,
      ['docker compose restart lead worker-coder worker-reviewer'],
      'the profile and runtime syncs must not run after a failed restart (set -e exits first)',
    )
  })

  it('treats a leftover marker from a previous run as a pending restart', () => {
    // A re-run has SETUP_SCRIPT unchanged (restart=0), so only the marker can
    // tell it a restart is still owed. The marker check must set restart=1.
    const run = runRestart({ pendingMarker: true })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /pending restart marker/)
    assert.ok(
      run.order.includes('docker compose restart lead worker-coder worker-reviewer'),
      'the marker must trigger the restart even when SETUP_SCRIPT did not change',
    )
    assert.equal(run.order[0], 'docker compose restart lead worker-coder worker-reviewer')
    assert.equal(run.markerLeft, false)
  })

  it('does not restart or create a marker when nothing is pending', () => {
    const run = runRestart()
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(run.order, ['synced', 'runtime'])
    assert.equal(run.markerLeft, false)
  })

  it('leaves the marker when a failure lands between the setup-script save and the restart', () => {
    // The reviewer's second finding: `restart` lives only in memory, so the
    // marker has to be written where `restart=1` is set (before the
    // SETUP_SCRIPT PUT), not only at the restart block. Fail the MCP lookup
    // that follows the save and the script must exit with the marker on disk,
    // so the next run still restarts even though SETUP_SCRIPT now matches.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restart-save-fail-'))
    try {
      const source = read(SYNC_AGENT_CONFIG)
      const saveStart = source.indexOf("if api GET '/api/config?scope=global&key=SETUP_SCRIPT'")
      const saveEnd = source.indexOf('\nfi\n', saveStart) + 4
      assert.ok(saveStart >= 0 && saveEnd > saveStart)
      const restartInit = source.indexOf('\nrestart=0\n') + 1
      const markerCheckEnd = saveStart
      const prelude = source.slice(restartInit, markerCheckEnd)
      const saveBlock = source.slice(saveStart, saveEnd)
      const setup = path.join(dir, 'global-setup-script.sh')
      fs.writeFileSync(setup, read(SETUP_SCRIPT))
      const harness = path.join(dir, 'harness.sh')
      fs.writeFileSync(
        harness,
        [
          'set -euo pipefail',
          prelude,
          saveBlock,
          // The first thing after the save in the script is an MCP lookup under
          // set -e; stub it to fail like a transient 502.
          "api GET '/api/mcp-servers?scope=swarm' >/dev/null",
        ].join('\n'),
        { mode: 0o755 },
      )
      // Stub api as a function injected into the harness via a sourced file.
      const stub = `api() {
  if [[ "$1 $2" == "GET /api/config?scope=global&key=SETUP_SCRIPT" ]]; then
    printf '{"configs":[{"value":"old"}]}'
    return 0
  fi
  if [[ "$1 $2" == "PUT /api/config" ]]; then cat >/dev/null; return 0; fi
  return 22
}
`
      fs.writeFileSync(harness, stub + fs.readFileSync(harness, 'utf8'))
      const result = spawnSync('bash', [harness], {
        cwd: dir,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', TMPDIR: dir },
      })
      assert.notEqual(result.status, 0, 'the failing MCP lookup must exit the script')
      assert.match(result.stdout ?? '', /setup script: saved as global config/)
      assert.equal(
        fs.existsSync(path.join(dir, '.restart-pending')),
        true,
        'the marker must already be on disk before the setup-script save is attempted',
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
