import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * The Delegate Agent Swarm's inference residency rule, checked against the
 * files a deploy actually reads. `agent-swarm/host/` is uploaded to the host
 * verbatim (`agent-swarm/README.md`, "How it deploys"), so these four files are
 * the whole posture:
 *
 * - `global-setup-script.sh` carries the pi harness's `models.json` as a
 *   heredoc. It is the only artifact that reaches the agent container, so it
 *   is the pinned copy; there is no second file to drift from.
 * - `render-env.sh` names the Standard router as the container env floor.
 * - `sync-agent-config.sh` writes the two model profiles (Spot preferred,
 *   Standard its provider-error fallback) and each agent's default profile.
 * - `docker-compose.yml` is what actually passes `FIREWORKS_API_KEY` and
 *   `PI_CODING_AGENT_DIR` into the worker, because compose enumerates env
 *   vars and a key in `.env` that compose does not list never arrives.
 *
 * The rule is `docs/bifrost-gateway.md`, "Inference residency", and it needs
 * BOTH halves. Either one alone is wrong, and each one alone looks configured:
 *
 * 1. the endpoint must be the US host (`https://us.api.fireworks.ai/inference`),
 *    not the global `https://api.fireworks.ai/inference`, and
 * 2. the model id must be a US-only router, not a global model id: either
 *    `accounts/fireworks/routers/<model>-us` or the one allowed US-only Spot
 *    router, `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot`.
 *
 * This mirrors the intent of `deploy-workbench/bifrost/config.test.ts`
 * (`SERVED_MODEL_CLASSES` and `US_FIREWORKS_ROUTER`/`US_FIREWORKS_SPOT_ROUTER`),
 * which enforces the same two halves for the gateway. It reads local files
 * only and needs no network.
 */

const HOST_DIR = path.resolve(__dirname, '..')
const SETUP_SCRIPT = path.join(HOST_DIR, 'global-setup-script.sh')
const RENDER_ENV = path.join(HOST_DIR, 'render-env.sh')
const COMPOSE = path.join(HOST_DIR, 'docker-compose.yml')
const SYNC_AGENT_CONFIG = path.join(HOST_DIR, 'sync-agent-config.sh')

/** A US-only Fireworks router id, and nothing else: not a global model id. */
const US_FIREWORKS_ROUTER = /^accounts\/fireworks\/routers\/[a-z0-9.-]+-us$/

/**
 * The one US-only Spot router this host allows. A Spot id is still a US-only
 * router (`-us-spot`) but does not match US_FIREWORKS_ROUTER; pinning the exact
 * id, as deploy-workbench/bifrost/config.test.ts's US_FIREWORKS_SPOT_ROUTER does,
 * stops a global `-spot` router or an unrelated Spot model slipping in.
 */
const US_FIREWORKS_SPOT_ROUTER = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot'

/** Whether an id is a US-only Fireworks router: Standard or the one allowed Spot router. */
const isUsOnlyFireworksRouter = (id: string): boolean =>
  US_FIREWORKS_ROUTER.test(id) || id === US_FIREWORKS_SPOT_ROUTER

/** The two permitted models, pinned as literals so a silent swap fails a test. */
const US_ROUTER_ID = 'accounts/fireworks/routers/deepseek-v4p1-flash-1214-us'
const US_SPOT_ROUTER_ID = US_FIREWORKS_SPOT_ROUTER

/** The model ids models.json must serve, exactly. */
const SERVED_ROUTER_IDS = [US_ROUTER_ID, US_SPOT_ROUTER_ID]

/** The US-only host, and the global host that must not appear. */
const US_BASE_URL = 'https://us.api.fireworks.ai/inference'
const US_HOST = 'us.api.fireworks.ai'
const GLOBAL_HOST = 'api.fireworks.ai'

/**
 * Every Fireworks host a source mentions, as hostnames. Substring matching is
 * wrong here: `us.api.fireworks.ai` contains `api.fireworks.ai`, so a naive
 * `includes` reports every correct US URL as a global one. The negative
 * lookbehind is what distinguishes the two.
 */
const fireworksHosts = (source: string): string[] =>
  source.match(/(?<![\w.-])api\.fireworks\.ai/g) ?? []

/** The provider id models.json defines. Not the built-in `fireworks`; see the test below. */
const PROVIDER_ID = 'fireworks-us'

const read = (file: string): string => fs.readFileSync(file, 'utf8')

/**
 * Every file under `host/`, so the whole-file checks are not limited to the
 * three the other tests name. A new script that reintroduces a global id is
 * then caught without this test having to know about it.
 */
const hostFiles = (): string[] => {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      // A test that asserts the rule has to be able to quote the forbidden
      // shapes, so test files are not themselves scanned. They are inert: no
      // deploy executes them.
      else if (!entry.name.endsWith('.test.ts')) out.push(full)
    }
  }
  walk(HOST_DIR)
  return out
}

/**
 * The `models.json` heredoc out of the setup script. Extracted rather than
 * kept as a second file because the setup script is the only artifact that
 * reaches the container: a checked-in `models.json` beside it would be dead
 * config that could disagree with what is deployed.
 */
const modelsJsonSource = (): string => {
  const source = read(SETUP_SCRIPT)
  const match = source.match(/<<'PI_MODELS_JSON'\n([\s\S]*?)\nPI_MODELS_JSON\n/)
  assert.ok(match, 'global-setup-script.sh has no PI_MODELS_JSON heredoc')
  return match[1]
}

type Model = {
  id: string
  api?: string
  reasoning?: boolean
  input?: string[]
  cost?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow?: number
  maxTokens?: number
}

type ModelsConfig = {
  providers: Record<string, { baseUrl?: string; apiKey?: string; api?: string; models?: Model[] }>
}

const loadModels = (): ModelsConfig => JSON.parse(modelsJsonSource()) as ModelsConfig

const provider = (config: ModelsConfig, name: string) => {
  const found = config.providers[name]
  assert.ok(found, `models.json has no ${name} provider`)
  return found
}

/** Every Fireworks-looking model id a file mentions, in any quoting style. */
const fireworksIds = (source: string): string[] =>
  source.match(/accounts\/fireworks\/[A-Za-z0-9./_-]+/g) ?? []

describe('agent-swarm inference residency', () => {
  it('is valid JSON, so agent-swarm can compose it', () => {
    // agent-swarm reads this file with JSON.parse in writeSessionModelsJson. A
    // comment here (models.json is JSONC to pi) would make agent-swarm drop the
    // provider blocks it composes, so the rationale lives in the setup script's
    // comment and this file has to stay plain JSON.
    assert.doesNotThrow(() => JSON.parse(modelsJsonSource()))
  })

  it('points the one provider at the US-only endpoint', () => {
    const config = loadModels()
    const configured = provider(config, PROVIDER_ID)
    assert.equal(
      configured.baseUrl,
      US_BASE_URL,
      `the ${PROVIDER_ID} provider must point at the US-only endpoint`,
    )
    assert.equal(
      new URL(configured.baseUrl).host,
      'us.api.fireworks.ai',
      'the Fireworks endpoint must be the US-only host, not the global api.fireworks.ai',
    )
  })

  it('serves exactly the two US-only 1214 routers: Standard and Spot', () => {
    const config = loadModels()
    const configured = provider(config, PROVIDER_ID)
    const models = configured.models ?? []
    assert.equal(
      models.length,
      2,
      'the swarm serves exactly the Standard and Spot US-only routers; adding another is a residency and cost decision, not a convenience',
    )
    assert.deepEqual(
      models.map((model) => model.id),
      SERVED_ROUTER_IDS,
      'models.json must serve the Standard router first and the Spot router second',
    )
    assert.equal(new URL(configured.baseUrl ?? '').host, 'us.api.fireworks.ai')
    for (const model of models) {
      assert.ok(
        isUsOnlyFireworksRouter(model.id),
        `the served id ${model.id} must be a US-only router (accounts/fireworks/routers/<model>-us) or the allowed -us-spot router`,
      )
      // The wire shape pi needs to drive it through the Anthropic Messages API.
      assert.equal(model.api, 'anthropic-messages')
      assert.equal(model.reasoning, true)
      assert.deepEqual(model.input, ['text', 'image'])
      assert.equal(model.contextWindow, 1000000)
      assert.equal(model.maxTokens, 384000)
    }
    assert.equal(models[0].id, US_ROUTER_ID)
    assert.equal(models[1].id, US_SPOT_ROUTER_ID)
  })

  it('serves the Spot model with the same thinking and compat block as Standard', () => {
    const models = provider(loadModels(), PROVIDER_ID).models ?? []
    const standard = models.find((model) => model.id === US_ROUTER_ID)!
    const spot = models.find((model) => model.id === US_SPOT_ROUTER_ID)!
    const fields = ['thinkingLevelMap', 'inputLimits', 'compat'] as const
    for (const field of fields) {
      assert.deepEqual(
        (spot as Record<string, unknown>)[field],
        (standard as Record<string, unknown>)[field],
        `the Spot entry must carry the same ${field} as Standard`,
      )
    }
  })

  it('prices Standard at the published US row and Spot at exactly half', () => {
    // The published 2026-12-18 US row for 1214 is $0.1875 in / $0.00375 cached
    // / $0.75 out per 1M tokens (1.25x the 1214 release's published $0.15 /
    // $0.003 / $0.60, not the older 1.5x policy figures of $0.225 / $0.0045 /
    // $0.90), see docs/bifrost-fireworks-model-metadata.md. Fireworks Spot is
    // 50% of Standard: $0.09375 / $0.001875 / $0.375 per 1M (9.375e-8 per input
    // token, as deploy-workbench/bifrost/model-metadata-overrides.json asserts).
    // pi's catalogue carries no 1214 row at all, and the figures it does carry
    // for the family (.3 / .006 / 1.2 on the -1017 entries) are the global rate
    // of the previous release, so copying them would misprice by a third either
    // way.
    const models = provider(loadModels(), PROVIDER_ID).models ?? []
    const standard = models.find((model) => model.id === US_ROUTER_ID)!
    const spot = models.find((model) => model.id === US_SPOT_ROUTER_ID)!
    assert.deepEqual(standard.cost, {
      input: 0.1875,
      output: 0.75,
      cacheRead: 0.00375,
      cacheWrite: 0,
    })
    assert.deepEqual(spot.cost, {
      input: 0.09375,
      output: 0.375,
      cacheRead: 0.001875,
      cacheWrite: 0,
    })
    assert.equal(spot.cost?.input, standard.cost!.input / 2)
    assert.equal(spot.cost?.output, standard.cost!.output / 2)
    assert.equal(spot.cost?.cacheRead, standard.cost!.cacheRead / 2)
  })

  it('leaves the built-in fireworks provider with no usable credential', () => {
    // In pi 1.5.0 a `models` entry on a built-in provider is ADDED to that
    // provider's catalog rather than substituted for it, so declaring only the
    // US router under `fireworks` still leaves every global Fireworks model
    // selectable and runnable. The containment that works is a separate
    // provider id plus a built-in `fireworks` block whose apiKey names a
    // variable nothing sets: pi then answers "No API key found for fireworks"
    // and no global-id model can be resolved. Pointing that block at the US
    // host is belt-and-braces, so a future change that does give it a key
    // still cannot reach the global endpoint.
    const config = loadModels()
    const legacy = provider(config, 'fireworks')
    assert.equal(
      legacy.models,
      undefined,
      'the built-in fireworks provider must not declare models; that would make global ids selectable again',
    )
    assert.match(
      legacy.apiKey ?? '',
      /^\$[A-Z][A-Z0-9_]*$/,
      'the built-in fireworks block must resolve its key from an environment variable',
    )
    const referenced = (legacy.apiKey ?? '').slice(1)
    // The name must be one nothing provides. If a real key var were used here,
    // pi would try that many attempts against every global Fireworks model.
    for (const file of [SETUP_SCRIPT, COMPOSE, RENDER_ENV]) {
      assert.ok(
        !new RegExp(`^\\s*${referenced}:`, 'm').test(read(file)),
        `the built-in fireworks provider's key variable ${referenced} is provided by ${path.basename(file)}`,
      )
    }
    assert.ok(
      !read(COMPOSE).includes(`${referenced}:`),
      `${referenced} must not be passed into the container either`,
    )
    assert.equal(
      legacy.baseUrl,
      US_BASE_URL,
      'even the disabled built-in block must not name the global host',
    )
  })

  it('has no environment variable that could satisfy the built-in fireworks provider', () => {
    // The mechanism above is subtle and worth pinning, because the plausible
    // alternative reading ("an unresolved $VAR falls through to the provider's
    // own FIREWORKS_API_KEY") is false but easy to believe: pi 1.5.0's
    // resolveConfigValueOrThrow THROWS when a models.json reference does not
    // resolve, and composeApiKeyAuth resolves rawKey instead of delegating to
    // the provider's inherited auth, so the real key is never consulted.
    //
    // What this test can state without spawning pi is the property that makes
    // that true: the only Fireworks key in the container is FIREWORKS_API_KEY,
    // and the disabled block does not name it. Behaviour was verified out of
    // band by setting FIREWORKS_API_KEY and running a global id, which fails
    // with "No API key found for fireworks" and sends no request.
    const compose = read(COMPOSE)
    const keyNames = [...compose.matchAll(/^\s+(FIREWORKS[A-Z0-9_]*):/gm)].map((m) => m[1])
    assert.deepEqual(
      [...new Set(keyNames)],
      ['FIREWORKS_API_KEY'],
      'the container must receive exactly one Fireworks key variable',
    )
    const legacyKey = provider(loadModels(), 'fireworks').apiKey
    assert.notEqual(
      legacyKey,
      '$FIREWORKS_API_KEY',
      'the disabled built-in provider must not reference the real key; that is the whole containment',
    )
  })

  it('keeps the container env floor on the Standard US-only router', () => {
    // The env override is the floor when no profile resolution happens. Each
    // agent's default is the Spot profile (the test below), so this stays
    // Standard rather than Spot.
    const source = read(RENDER_ENV)
    for (const key of ['LEAD_MODEL_OVERRIDE', 'WORKER_MODEL_OVERRIDE']) {
      const match = source.match(new RegExp(`^${key}=(.+)$`, 'm'))
      assert.ok(match, `render-env.sh does not set ${key}`)
      assert.equal(match[1].trim(), `${PROVIDER_ID}/${US_ROUTER_ID}`)
    }
    // The harness is what reads models.json at all.
    assert.match(source, /^HARNESS_PROVIDER=pi$/m)
  })

  it('creates both profiles (Standard first) with the right models and spot->standard fallback', () => {
    // agent-swarm v2.21.1 model profiles (runbooks/model-tiers.md, "Model
    // profiles" and "Fallbacks on provider errors"): the Spot profile lists the
    // Standard profile as its fallback and its model must exist first, or POST
    // /api/model-profiles answers 400 "Unknown fallback profile".
    const source = read(SYNC_AGENT_CONFIG)
    const standard = source.match(/^PROFILE_STANDARD=(\S+)$/m)
    const spot = source.match(/^PROFILE_SPOT=(\S+)$/m)
    assert.equal(standard?.[1], 'pi-deepseek-standard')
    assert.equal(spot?.[1], 'pi-deepseek-spot')
    assert.equal(
      source.match(/^STANDARD_MODEL="?([^"\n]+)"?$/m)?.[1],
      `${PROVIDER_ID}/${US_ROUTER_ID}`,
    )
    assert.equal(
      source.match(/^SPOT_MODEL="?([^"\n]+)"?$/m)?.[1],
      `${PROVIDER_ID}/${US_SPOT_ROUTER_ID}`,
    )
    assert.match(
      source,
      /upsert_model_profile "\$PROFILE_STANDARD"/,
      'sync-agent-config.sh must create/update the Standard profile',
    )
    assert.match(
      source,
      /upsert_model_profile "\$PROFILE_SPOT"/,
      'sync-agent-config.sh must create/update the Spot profile',
    )
    assert.ok(
      source.indexOf('upsert_model_profile "$PROFILE_STANDARD"') <
        source.indexOf('upsert_model_profile "$PROFILE_SPOT"'),
      'Standard must be written before Spot, or creating Spot with an unknown fallback 400s',
    )
    // The fallbacks list on Spot names Standard, in JSON, through jq.
    assert.match(source, /fallbacks="\$\(jq -cn --arg p "\$PROFILE_STANDARD" '\[\$p\]'\)"/)
    // Create is POST /api/model-profiles; update is PATCH /api/model-profiles/{name}.
    assert.match(source, /api POST \/api\/model-profiles/)
    assert.match(source, /api PATCH "\/api\/model-profiles\/\$name"/)
    assert.match(source, /api_status "\/api\/model-profiles\/\$name"/)
    // The profile body uses the v2.21.1 field name allowCustomModel, not the
    // PATCH /runtime snake_case allow_custom_model.
    assert.match(source, /allowCustomModel: true/)
  })

  it('points the seeded pi-regular tier profile at Spot with Standard fallback', () => {
    // panel-waves-tick.ts sends modelTier: 'regular'; on pi that resolves
    // through the seeded 'regular' group to pi-regular, whose seed model is
    // openrouter/... which this swarm cannot run.
    const source = read(SYNC_AGENT_CONFIG)
    assert.match(source, /^PROFILE_TIER_REGULAR=pi-regular$/m)
    assert.match(
      source,
      /api PATCH "\/api\/model-profiles\/\$PROFILE_TIER_REGULAR"/,
      'sync-agent-config.sh must PATCH the seeded pi-regular profile (PATCH only: it is a seed)',
    )
  })

  it('PATCHes each agent runtime with the spot profile, not a raw model', () => {
    // A raw-model task has no resolvedProfile so it never hops; PATCH `model`
    // sets MODEL_OVERRIDE and clears MODEL_PROFILE. The runtime body must send
    // `profile` and harness_provider only, and the profile check on the PATCH
    // fails the deploy (set -euo pipefail) rather than leaving the old model.
    const source = read(SYNC_AGENT_CONFIG)
    assert.match(
      source,
      /PATCH "\/api\/agents\/\$agent\/runtime"/,
      'sync-agent-config.sh no longer PATCHes the agent runtime; re-check how the default profile is set',
    )
    assert.match(
      source,
      /'\{harness_provider: \$h, profile: \$p\}'/,
      'the runtime PATCH must send harness_provider and profile',
    )
    assert.doesNotMatch(
      source,
      /\{harness_provider: \$h, model: \$m/,
      'the runtime PATCH must not send a raw model (it clears the default profile)',
    )
    assert.match(
      source,
      /for pair in "lead:\$LEAD" "coder:\$CODER" "reviewer:\$REVIEWER";/,
      'all three agents must get the Spot profile as their default',
    )
  })

  it('keeps the tier and overlay scripts off global model ids', () => {
    // Both routers the profiles name are US-only: the Spot router id does not
    // match the `-us` regex, so this pins the allowlist for the whole directory.
    const source = read(SYNC_AGENT_CONFIG)
    for (const id of fireworksIds(source)) {
      assert.ok(isUsOnlyFireworksRouter(id), `${id} is not a US-only router id`)
    }
    assert.ok(source.includes(US_SPOT_ROUTER_ID))
  })

  it('passes the key and the agent dir into the worker', () => {
    // compose enumerates env vars, so a key render-env.sh writes into .env and
    // compose does not list never reaches the container.
    const source = read(COMPOSE)
    assert.match(source, /^\s+FIREWORKS_API_KEY: \$\{FIREWORKS_API_KEY\}$/m)
    assert.match(source, /^\s+PI_CODING_AGENT_DIR: \$\{PI_CODING_AGENT_DIR:-\/workspace\/personal\/\.pi\}$/m)
  })

  it('gives no container an Anthropic key', () => {
    // There is no Anthropic consumer left in the swarm: every agent runs the
    // Fireworks US router, and agent-swarm readies a pi worker from
    // FIREWORKS_API_KEY alone (upstream desplega-ai/agent-swarm#3096; true from
    // 2.13.0 through the 2.19.3 pin). An
    // ANTHROPIC_API_KEY here would only let a task pin an Anthropic model and
    // bill ~9x. This asserts absence, so a re-add fails the suite rather than
    // waiting for the next deploy to reach the host.
    const compose = read(COMPOSE)
    assert.doesNotMatch(
      compose,
      /^\s+(?:-\s+)?ANTHROPIC_API_KEY[=:]/m,
      'docker-compose.yml passes ANTHROPIC_API_KEY to a container; the swarm has no Anthropic consumer',
    )
    // render-env.sh is the other half: a required key missing from the secret
    // stops render-env, so naming it there would break the host on a secret
    // that no longer carries it.
    const required = read(RENDER_ENV).match(/^REQUIRED_KEYS=\(\n([\s\S]*?)^\)/m)
    assert.ok(required, 'render-env.sh no longer declares REQUIRED_KEYS; re-check what it requires')
    assert.doesNotMatch(
      required[1],
      /^\s*ANTHROPIC_API_KEY$/m,
      'render-env.sh requires ANTHROPIC_API_KEY; the swarm has no Anthropic consumer',
    )
  })

  it('marks both US routers as custom models in the profiles', () => {
    // agent-swarm's model catalog (models.dev's `fireworks-ai` section) lists no
    // US-only router, so a profile created without allowCustomModel: true 400s
    // on "Unknown model". The overlay rows sync-agent-config.sh writes list
    // both, and allowCustomModel stays as the belt to that brace: without it
    // the profile write fails and the agents keep their old profile.
    const source = read(SYNC_AGENT_CONFIG)
    assert.match(
      source,
      /model_profile_body\(\) \{[\s\S]*?allowCustomModel: true/,
      'sync-agent-config.sh must send allowCustomModel: true in the profile body',
    )
    assert.match(
      source,
      /'\{model: \$m, allowCustomModel: true, fallbacks: \$f\}'/,
      'the pi-regular PATCH must send allowCustomModel: true too',
    )
  })

  it('writes models.json where the worker can read it', () => {
    // The setup script runs as root before the privilege drop, so $HOME there
    // is root's and a file under it is invisible to the non-root worker. The
    // path is one explicit value, and compose must name the same one.
    const setup = read(SETUP_SCRIPT)
    const match = setup.match(/^PI_AGENT_DIR=(.+)$/m)
    assert.ok(match, 'global-setup-script.sh does not pin PI_AGENT_DIR')
    const dir = match[1].trim()
    assert.equal(
      dir,
      '/workspace/personal/.pi',
      'the pi agent dir must be the single explicit value compose also names',
    )
    assert.ok(
      read(COMPOSE).includes(`PI_CODING_AGENT_DIR: \${PI_CODING_AGENT_DIR:-${dir}}`),
      'docker-compose.yml must default PI_CODING_AGENT_DIR to the same path the setup script writes',
    )
    // Evidence it writes there, owned by the worker.
    assert.ok(
      new RegExp(`mv -f "\\$PI_MODELS_TMP" "\\$PI_AGENT_DIR/models.json"`).test(setup),
      'the setup script must rename models.json into the agent dir',
    )
    assert.match(setup, /^chown worker:worker "\$PI_MODELS_TMP"$/m)
    // The block runs as root against a path on the worker's own volume, so a
    // symlink planted there would let root chown/`install -d` an arbitrary
    // target. It must refuse a non-directory before touching it.
    assert.match(
      setup,
      /if \[ -L "\$PI_AGENT_DIR" \] \|\| \{ \[ -e "\$PI_AGENT_DIR" \] && \[ ! -d "\$PI_AGENT_DIR" \]; \}; then/,
      'the setup script must refuse a symlink or non-directory at the agent dir before writing there as root',
    )
  })

  it('mentions no Fireworks model id that is not a US-only router', () => {
    // The whole directory, not just the three files above: a new script that
    // reintroduces a global id is a regression wherever it lands. The disabled
    // `fireworks` block names no model, so it contributes none.
    for (const file of hostFiles()) {
      const name = path.relative(HOST_DIR, file)
      for (const id of fireworksIds(fs.readFileSync(file, 'utf8'))) {
        assert.ok(
          isUsOnlyFireworksRouter(id),
          `${name} mentions "${id}", which is not a US-only router id; use accounts/fireworks/routers/<model>-us or ${US_FIREWORKS_SPOT_ROUTER}`,
        )
      }
    }
  })

  it('names the US host everywhere and the global host nowhere', () => {
    // The failure this catches is the one the ops docs warn about: a base URL
    // that quietly reverts to the global host, which is a global request with
    // no error and no visible difference in the logs.
    let sawUsHost = false
    for (const file of hostFiles()) {
      const name = path.relative(HOST_DIR, file)
      const source = fs.readFileSync(file, 'utf8')
      for (const host of fireworksHosts(source)) {
        assert.equal(
          host,
          US_HOST,
          `${name} names the Fireworks host "${host}"; the swarm must stay on ${US_HOST}`,
        )
      }
      if (source.includes(US_BASE_URL)) sawUsHost = true
    }
    assert.ok(sawUsHost, `no file under host/ names ${US_BASE_URL}`)
  })
})
