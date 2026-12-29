/**
 * The janitor Lambda's entrypoint: step 5 of `docs/bifrost-virtual-keys.md` and,
 * since step 3 of `docs/bifrost-reconciler.md`, the reconciler's as well.
 *
 * The thin shell around `vk-janitor-core.ts`. It assumes the read-only
 * membership role, reads the setup token, reads the four SSM parameters the
 * desired state lives in (`TEMPLATE_PARAMETER_NAME`, `OVERRIDES_PARAMETER_NAME`,
 * `CONFIG_PARAMETER_NAME`, `METADATA_PARAMETER_NAME`), reads the gateway's keys
 * over HTTP, writes the `PUT`s
 * the two loops decide on, and logs what it did. The decisions — marker only,
 * empty group aborts, the once-only retention timer, every read before the first
 * write, diff before write — are in the core so they can be tested without an
 * AWS mock.
 *
 * One function and two jobs, which is decision 3 of the reconciler plan: a
 * second Lambda would have duplicated the VPC attachment, the setup-token read,
 * the directory hop, the network and the tests, for a job that shares the same
 * credential and the same target. Step 4 adds the `rate(5 minutes)` schedule and
 * the deploy's `RequestResponse` invoke (both in
 * `bifrost-vk-janitor.ts` and `scripts/verify-convergence.ts`) and the config
 * half this handler now runs last. What the triggers need from this file is one
 * thing: the summary it returns, so a caller can tell "ran and converged" from
 * "ran and did not" instead of reading a status code and guessing.
 *
 * Two things must not be got wrong here, for the same reasons as the mint:
 *
 * - **It logs neither a key's plaintext nor a request or response body.** The
 *   setup token is a deployment-wide admin credential and a virtual key appears
 *   in both, in plaintext (decision 3). The gateway adapter below does not even
 *   copy `value` out of a response, so no code path here can log what it never
 *   held; the log lines name the owner and the verdict, which is all an
 *   operator needs.
 * - **A failed read is a failed run.** The handler rethrows, so EventBridge
 *   records a failed invocation rather than a silent success, and CloudWatch
 *   has the error line either way. Nothing disables itself (decision 15 of the
 *   reconciler plan).
 *
 * The directory read is `createMembershipDirectory` from `vk-mint-handler.ts`,
 * not a second copy: decision 6 says both jobs make the identical read through
 * the same management-account role, so one adapter is the honest shape.
 *
 * Environment, all set by `deploy-workbench/bifrost-vk-janitor.ts`:
 *
 *   BIFROST_BASE_URL          http://bifrost.workbench.local:8080 — the task,
 *                             via Cloud Map, not the ALB
 *   SETUP_TOKEN_SECRET_NAME   `bifrost/gateway`, the same container the mint
 *                             reads (decision 6)
 *   SETUP_TOKEN_SECRET_JSON_KEY  BIFROST_SETUP_TOKEN
 *   READER_ROLE_ARN           the management-account `bifrost-vk-reader`
 *   READER_SESSION_NAME       `VK_READER_SESSION_NAME`, imported from the role
 *   TEMPLATE_PARAMETER_NAME   `/bifrost/vk-mint-template`, the default shape
 *   OVERRIDES_PARAMETER_NAME  `/bifrost/governance-overrides`, the per-person
 *                             document
 *   CONFIG_PARAMETER_NAME     `/bifrost/config`, the committed gateway file the
 *                             config half converges and the pricing half reads
 *   METADATA_PARAMETER_NAME   `/bifrost/model-metadata-overrides`, the committed
 *                             model metadata the metadata half applies
 */

import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { IdentitystoreClient } from "@aws-sdk/client-identitystore";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";

import {
  GatewayFailure,
  type KeyPage,
  type MembershipDirectory,
  type VirtualKey,
} from "./vk-mint-core";
import type { InferenceIdentitiesDocument } from "./inference-identities";
import {
  createMembershipDirectory,
  SETUP_TOKEN_JSON_KEY,
} from "./vk-mint-handler";
import {
  JanitorFailure,
  reconcileGovernance,
  reconcileVirtualKeys,
  type GovernanceTemplate,
  type JanitorGateway,
  type JanitorResult,
  type ReconcileResult,
} from "./vk-janitor-core";
import type { GovernanceOverrides } from "./governance-desired-state";
import {
  configConvergenceNotRun,
  convergeConfig,
  liveConfigDesiredState,
  type ConfigConvergenceResult,
  type ConfigGateway,
} from "./config-convergence-core";
import {
  refreshPricing,
  servedModels,
  type PricingRefreshGateway,
  type PricingRefreshResult,
} from "./pricing-refresh-core";
import {
  modelMetadataDocument,
  ORPHAN_PAGE_SIZE,
  reconcileModelMetadata,
  type DatasheetEntryView,
  type ModelMetadataGateway,
  type ModelMetadataResult,
} from "./model-metadata";
import {
  reconcilerTrigger,
  summarizeRun,
  type ReconcilerSummary,
} from "./reconciler-summary";
import { VK_JANITOR_PRICING_BARE_MARKER } from "./vk-janitor-contract";

/** The Identity Store and STS calls go to the directory's own region. */
const AWS_REGION = process.env.AWS_REGION ?? "us-west-2";

const requireEnv = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

export type JanitorDeps = {
  /** Reads the setup token out of the shared secret. Throws when it cannot. */
  readSetupToken: () => Promise<string>;
  /**
   * Reads the two governance documents out of SSM: the template and the
   * per-person overrides. Throws when either cannot be read or does not parse.
   */
  readGovernance: () => Promise<{
    template: GovernanceTemplate;
    overrides: GovernanceOverrides;
  }>;
  /**
   * Reads `/bifrost/inference-identities`: the policies and roles the token
   * door mints against, and the document that says which identity keys should
   * exist. Optional so the person-path tests stand alone; absent (or a read
   * that throws), identity keys are skipped and person keys are still
   * reconciled.
   */
  readIdentities?: () => Promise<InferenceIdentitiesDocument>;
  /**
   * Reads `/bifrost/config`, the committed gateway file step 1's digest covers
   * and step 4 converges the live half of.
   *
   * Text rather than parsed JSON, because the parse and the live/boot-only
   * selection belong to `config-convergence-core.ts` and nothing here should be
   * able to disagree about which fields are live. The grant for this parameter
   * landed with step 3 (`bifrost-vk-janitor.ts`, `RECONCILER_PARAMETERS`) and it
   * is exercised from here on, which is the point the plan makes about issuing
   * the permission before the loop that reads it.
   */
  readConfig: () => Promise<string>;
  /** Assumes the reader role and builds the two directory reads. */
  createDirectory: () => Promise<MembershipDirectory>;
  /** The governance half's gateway client, carrying the setup token. */
  createGateway: (setupToken: string) => JanitorGateway;
  /**
   * The config half's gateway client: the same base URL and token, over the
   * routes config convergence writes (`/api/config`, `/api/providers`).
   *
   * Separate from `createGateway` because the two interfaces are deliberately
   * different shapes — the governance half lists every virtual key and updates
   * one, the config half reads and patches providers — and one object pretending
   * to be both would blur which loop may write what.
   */
  createConfigGateway: (
    setupToken: string,
  ) => ConfigGateway & PricingRefreshGateway;
  /**
  /**
   * Reads `/bifrost/model-metadata-overrides`, the committed document the
   * metadata half applies. Text, like `readConfig`, because the parse and the
   * document's shape belong to `model-metadata.ts`.
   */
  readModelMetadata: () => Promise<string>;
  /**
   * The metadata half's gateway client: the datasheet entry routes, over the
   * same base URL and token.
   *
   * A third interface rather than a third method on `createConfigGateway`, for
   * the reason that one is separate from `createGateway`: this half reads and
   * writes a different route family (the datasheet, not the process
   * configuration), and one object pretending to be all three would blur which
   * loop may write what.
   */
  createMetadataGateway: (setupToken: string, deadline?: AbortSignal) => ModelMetadataGateway;
  /**
   * One line per decision; never given a body or a key.
   *
   * A structured entry is written as JSON and a string is written as it stands,
   * because one line is not JSON: the bare-pricing marker is counted by a phrase
   * filter, which reads the token stream of the line the runtime wrote --
   * `<ts>\t<request id>\t<level>\t<message>`. The marker is written raw so that
   * filter never has to parse a document out of a prefixed line.
   */
  log: (entry: Record<string, unknown> | string) => void;
  /** Injectable so a test's retention deadline is deterministic. */
  now: () => Date;
  /** Overridable so a test can prove the shared clock without waiting 95s. */
  gatewayHalvesBudgetMs?: number;
  /** Overridable so a test can prove the failure margin without waiting 25s. */
  gatewayHalvesFailureMarginMs?: number;
};

/**
 * The one field of the Lambda context this handler reads.
 *
 * Structural rather than `aws-lambda`'s `Context`: the handler needs a number
 * and nothing else, and importing the whole runtime type to spell it would tie
 * the tests to a shape they never construct.
 */
export type JanitorContext = {
  /**
   * How long the invocation has left, from the platform's own clock. The real
   * context always has it; an optional method lets a test pass a bare object.
   */
  getRemainingTimeInMillis?: () => number;
};

/**
 * What one invocation did: both halves of the reconciler, in the order they run.
 *
 * Two results rather than a merged one, because the janitor's summary (who was
 * revoked, and the shape of its counts) is already a contract with the run log
 * and with `docs/bifrost-virtual-keys.md`, and folding a second job's counts
 * into it would make "deactivated: 0" ambiguous between the two. Step 4's poll
 * reads `governance.outcome` for "converged".
 */
export type JanitorRun = {
  revocation: JanitorResult;
  governance: ReconcileResult;
  config: ConfigConvergenceResult;
  /**
   * The freshness half: the served models checked for bare catalog rows, after
   * the one forced sync every run makes. It runs on **both** triggers, unlike
   * the config half — that is the point of it, since both an upstream
   * correction and a row published after the last deploy arrive between deploys.
   */
  pricing: PricingRefreshResult;
  /**
   * The model-metadata half: what the committed document asserted, what upstream
   * adopted, and where upstream disagrees. It runs on **both** triggers, like
   * the freshness half and unlike the config half, because the two moments that
   * matter are a deploy (a model just entered the set) and any tick (upstream
   * just published or corrected the row).
   */
  metadata: ModelMetadataResult;
  /**
   * The one field a caller reads. It is what the deploy's poll asserts, and it
   * distinguishes "ran and converged" from "ran and did not converge" — the
   * third state, "never ran", is the caller's own (a throttle it never got past)
   * and cannot be known here.
   */
  summary: ReconcilerSummary;
};

/**
 * The handler, with its AWS and Bifrost dependencies injected.
 *
 * Five jobs, in a fixed order, on one set of reads:
 *
 * 1. **Revocation** (step 5 of `docs/bifrost-virtual-keys.md`): the loop that
 *    deactivates a key whose owner has left `Engineers`.
 * 2. **Governance convergence** (step 3 of `docs/bifrost-reconciler.md`): the
 *    diff-and-apply loop that brings every existing managed key to template
 *    plus override.
 * 3. **Config convergence** (step 4 of `docs/bifrost-reconciler.md`): the same
 *    diff-and-apply shape over the live subset of `config.json`, which is the
 *    half the deploy's invoke exists to run.
 * 4. **Model metadata** (`docs/bifrost-reconciler.md`, "Committed model
 *    metadata"): apply the committed window, output cap and price assertions as
 *    datasheet entry overrides, and retire each one upstream has caught up with.
 * 5. **Pricing freshness**: one forced datasheet pull, then the check that every
 *    served model is described.
 *
 * Revocation first because it is the fail-closed half: a run that has just
 * deactivated a departed owner's key must not then converge that key's
 * governance, and running the other way round would spend a `PUT` on a key
 * about to be deactivated. None of the loops mints, so nothing here grants
 * access. Config convergence comes after governance because it does not depend
 * on the rest and a failure in it must not leave governance half-written.
 *
 * The two model halves are last and in that order deliberately. Metadata runs
 * before the freshness check, so the check sees the rows this run just asserted:
 * with an override in place a model the datasheet cannot describe is no longer
 * bare, and a bare row that survives both is a real fault rather than a model
 * somebody meant to assert.
 *
 * A run that reaches the gateway but fails a read logs one `failed` line and
 * rethrows, so the invocation fails and step 6's alarm can count it. A run that
 * reads an empty group logs `aborted` and returns: the read succeeded and said
 * "nobody", which is a state to look at rather than a failure to retry into a
 * fleet-wide rewrite.
 *
 * The event is read for one thing only, the trigger label (`reconcilerTrigger`):
 * the scheduled rule sends `{action: "reconcile"}` and the deploy sends the same
 * object with `trigger: "deploy"`. Both run the whole reconciler, because a
 * converged state is idempotent and a deploy that also re-converges governance
 * has done something useful rather than something surprising.
 */
export const createJanitorHandler =
  (deps: JanitorDeps) =>
  async (event: unknown, context?: JanitorContext): Promise<JanitorRun> => {
    const trigger = reconcilerTrigger(event);
    // Armed here, before anything else runs, and not after the config half: the
    // platform's timeout covers the whole invocation, so revocation, governance
    // and config spend from the same clock the two model halves do
    // (`gatewayHalvesBudgetMs`).
    const halvesBudgetMs = gatewayHalvesBudgetMs({
      configuredMs: deps.gatewayHalvesBudgetMs,
      failureMarginMs: deps.gatewayHalvesFailureMarginMs,
      remainingMs: context?.getRemainingTimeInMillis?.(),
    });
    const gatewayHalvesDeadline =
      halvesBudgetMs > 0
        ? AbortSignal.timeout(halvesBudgetMs)
        : AbortSignal.abort();
    let revocation: JanitorResult;
    let governance: ReconcileResult;
    let config: ConfigConvergenceResult;
    let pricing: PricingRefreshResult;
    let metadata: ModelMetadataResult;
    try {
      let directory: MembershipDirectory;
      try {
        directory = await deps.createDirectory();
      } catch {
        throw new JanitorFailure(
          "membership-unavailable",
          "could not assume the directory role",
        );
      }

      let setupToken: string;
      try {
        setupToken = await deps.readSetupToken();
      } catch {
        throw new JanitorFailure(
          "gateway-unavailable",
          "could not read the setup token",
        );
      }

      const gateway = deps.createGateway(setupToken);
      // Read before revocation so an identity key whose role left the document
      // is revoked in the same run rather than after a permission error. A
      // failed read is not fatal: the person loop is the fail-closed control
      // and keeps running.
      let identities: InferenceIdentitiesDocument | undefined;
      try {
        identities = deps.readIdentities ? await deps.readIdentities() : undefined;
      } catch {
        identities = undefined;
      }
      revocation = await reconcileVirtualKeys({
        directory,
        gateway,
        now: deps.now(),
        identities,
      });

      // The revocation half is logged the moment it returns, before the
      // convergence half can throw. "Who was revoked, when and why" is the
      // audit trail the retention window exists to make reviewable, and it must
      // not be lost because the run failed one step later: on the next tick those
      // keys carry their deletion timer, so they are counted as
      // `already-inactive` and their names never appear again.
      if (revocation.outcome === "aborted") {
        // The group read succeeded and returned nobody. Decision 6: do nothing
        // and say so. Convergence reads the same group and would abort for the
        // same reason, so it is not run at all — the one line is the record.
        //
        // The config half still runs. It reads no group and writes no
        // governance: it converges the process's own configuration to the file
        // the deploy just applied, which is exactly the job a deploy's invoke
        // is making, and skipping it here would make an unrelated directory
        // read decide whether a config change landed.
        deps.log({
          event: "vk-janitor",
          outcome: "aborted",
          reason: revocation.abortReason,
          members: revocation.memberCount,
        });
        governance = abortedReconcile();
        config = await runConfigConvergence(deps, setupToken, trigger);
        metadata = await runModelMetadata(deps, setupToken, gatewayHalvesDeadline);
        pricing = await runPricingRefresh(
          deps,
          setupToken,
          config.pricingSync.outcome === "synced",
          gatewayHalvesDeadline,
        );
        return finishRun(
          deps,
          trigger,
          revocation,
          governance,
          config,
          metadata,
          pricing,
        );
      }
      logRevocation(deps, revocation);

      // The desired state, read after the revocation half has already decided
      // and written. Revocation is the fail-closed job and must not wait on a
      // parameter: a deploy that has not written `/bifrost/governance-overrides`
      // yet, or a parameter somebody deleted, would otherwise leave a departed
      // person's key active for as long as it took to notice. Convergence fails
      // the run on the same read, which is decision 15's "report it, do not
      // disable" — the alarm counts it and nothing keeps a working key active.
      let governanceDocuments: {
        template: GovernanceTemplate;
        overrides: GovernanceOverrides;
      };
      try {
        governanceDocuments = await deps.readGovernance();
      } catch {
        throw new JanitorFailure(
          "desired-state-unavailable",
          "could not read the governance documents",
        );
      }

      governance = await reconcileGovernance({
        directory,
        gateway,
        template: governanceDocuments.template,
        overrides: governanceDocuments.overrides,
        identities,
      });
      // Logged the moment it returns, for the same reason `logRevocation` is:
      // the governance loop has already written to the gateway, and the halves
      // after it can throw. A per-key line lost to a later failure is a change
      // nobody can see afterwards — the next tick finds those keys already
      // converged and counts them as `unchanged`, so the names never appear
      // again.
      logConvergence(deps, governance);

      config = await runConfigConvergence(deps, setupToken, trigger);
      // The same clock the earlier phases spent from. A slow revocation or
      // config half leaves these halves a signal that is already expired, which
      // is a named `metadata-deadline`/`config-unavailable` inside the
      // function's timeout rather than a run the platform kills.
      metadata = await runModelMetadata(deps, setupToken, gatewayHalvesDeadline);
      pricing = await runPricingRefresh(
        deps,
        setupToken,
        config.pricingSync.outcome === "synced",
        gatewayHalvesDeadline,
      );
    } catch (error) {
      deps.log({
        event: "vk-janitor",
        outcome: "failed",
        reason: failureReason(error),
        trigger,
        // Nobody read the summary on a failed invocation: the platform reports
        // the throw as a `FunctionError`, and the deploy's poll reads that. The
        // line is here so a scheduled tick's failure says which attempt it was.
      });
      throw error;
    }

    return finishRun(
      deps,
      trigger,
      revocation,
      governance,
      config,
      metadata,
      pricing,
    );
  };

/**
 * The config half: the parameter's text, the live subset, and the loop.
 *
 * **The deploy is the only trigger for this half, and that is decision 16 read
 * literally.** The plan bounds config convergence at one deploy ("it waits for a
 * tick or a deploy", and for config it is the deploy), and decision 4 gives the
 * scheduled rule governance and revocation only. Running it on the tick as well
 * would be a different bound than the one the plan promises, and it would make a
 * person's dashboard edit disappear within five minutes without anybody having
 * deployed anything — a privacy decision dressed as an optimisation.
 *
 * A scheduled tick therefore returns `not-run` rather than skipping the call
 * silently, so the summary says which halves ran. A deploy that gets `not-run`
 * back is a failed run (`reconciler-summary.ts`), which cannot happen here but is
 * where the guarantee lives.
 */
const runConfigConvergence = async (
  deps: JanitorDeps,
  setupToken: string,
  trigger: ReconcilerSummary["trigger"],
): Promise<ConfigConvergenceResult> => {
  if (trigger !== "deploy") return configConvergenceNotRun();

  let text: string;
  try {
    text = await deps.readConfig();
  } catch {
    throw new JanitorFailure(
      "desired-state-unavailable",
      "could not read /bifrost/config",
    );
  }
  const result = await convergeConfig({
    gateway: deps.createConfigGateway(setupToken),
    desired: liveConfigDesiredState(text),
  });
  // Logged here rather than in `finishRun`, for the reason `logRevocation` and
  // `logConvergence` are: the sections it names have already been written to the
  // gateway, and the freshness half after it can throw. A `changed` count lost to
  // a later failure is a change nobody can see afterwards — the next tick reads
  // the sections as converged.
  logConfig(deps, result);
  // The one failure this loop reports instead of throwing, so that the log above
  // happens first: the sections were written before the sync was attempted, and
  // a refused sync must not be the reason their names never appear (finding on
  // this PR; `PricingSyncResult` in `config-convergence-core.ts`).
  if (result.pricingSync.outcome === "failed") {
    throw new JanitorFailure(
      "pricing-sync-failed",
      "could not force a pricing sync",
    );
  }
  return result;
};

/**
 * The freshness half: what the workbench set serves, whether the catalog can
 * describe it, and the one forced sync every run makes.
 *
 * **On both triggers, unlike the config half.** Decision 16 bounds *config
 * convergence* at one deploy, and a tick still has no business rewriting a
 * person's dashboard edit. This is the opposite kind of work: it converges the
 * gateway to something outside the repository (upstream's datasheet), it forces
 * a sync and then reads every served model on every run, and the window it
 * closes is the one a deploy cannot — a price or a row that moves after the last
 * apply.
 *
 * The model set is read from `/bifrost/config`, the same parameter the config
 * half reads on a deploy. On a tick that is one extra `GetParameter`, which is
 * what makes the check about *what this deployment serves* rather than about
 * every unpriced model in the gateway's whole catalog.
 */
const runPricingRefresh = async (
  deps: JanitorDeps,
  setupToken: string,
  alreadySynced: boolean,
  deadline: AbortSignal,
): Promise<PricingRefreshResult> => {
  let text: string;
  try {
    text = await deps.readConfig();
  } catch {
    throw new JanitorFailure(
      "desired-state-unavailable",
      "could not read /bifrost/config",
    );
  }
  const result = await refreshPricing({
    gateway: deps.createConfigGateway(setupToken),
    models: servedModels(text),
    // A deploy's config half has just forced the same sync; a tick has not.
    alreadySynced,
    // Two bounds, whichever comes first: this half's own cap
    // (`PRICING_REFRESH_BUDGET_MS`) and the run's shared clock for the model
    // halves. One deadline per half rather than one per call, because 1 + N
    // calls each bounded at 60s add up past the function's timeout.
    deadline: AbortSignal.any([
      deadline,
      AbortSignal.timeout(PRICING_REFRESH_BUDGET_MS),
    ]),
  });
  // Logged here rather than in `finishRun` because this is the only place that
  // knows whether a pull was attempted: `synced: 0` is both "the config half
  // pulled a second earlier" (a deploy, and healthy) and "the gateway refused"
  // (a tick, and worth a line).
  //
  // Both branches carry `bareAfter` as a top-level number, because it is the
  // fact a reader wants on the line. The alarm does not filter on it: the phrase
  // filter (`VK_JANITOR_PRICING_FILTER_PATTERN`, `bifrost-vk-janitor.ts`)
  // counts the marker line written below and nothing else.
  if (result.bareAfter > 0) {
    deps.log({
      event: "bifrost-pricing-refresh",
      outcome: "converged",
      bareAfter: result.bareAfter,
      synced: result.synced,
      // What an operator acts on without the gateway: the ids are what
      // `/v1/models` shows, and the sources are the datasheet rows whose
      // absence caused it. Never a price, never a credential.
      ids: result.ids,
      sources: result.sources,
    });
  } else if (!alreadySynced && result.synced === 0) {
    deps.log({
      event: "bifrost-pricing-refresh",
      outcome: "refused-sync",
      bareAfter: 0,
      synced: 0,
      ids: [],
      sources: [],
    });
  }
  // The alarm's own line, written only when a served model is *still* bare after
  // the pull -- the condition the metric is about, and the same one the summary
  // records as `bareAfter > 0`. A bare phrase and not a JSON document on purpose:
  // the filter that counts it is a quoted phrase
  // (`VK_JANITOR_PRICING_FILTER_PATTERN`), so CloudWatch matches a token in the
  // line the runtime wrote, whatever Lambda prefixed it with, instead of asking
  // a JSON filter to find a document inside that prefix.
  if (result.bareAfter === 0) return result;
  deps.log(
    `${VK_JANITOR_PRICING_BARE_MARKER} ${JSON.stringify({
      bareAfter: result.bareAfter,
      ids: result.ids,
      sources: result.sources,
    })}`,
  );
  return result;
};

/**
 * The model-metadata half: the committed document, and the loop that applies,
 * retires or reports each entry.
 *
 * **On both triggers, and that is the difference from the config half.** A
 * metadata entry has two moments: a model just entered the workbench set and
 * upstream has no row for it (a deploy), and upstream just published or
 * corrected the row (any tick). Bounding it at the deploy would leave the
 * assertion standing for the life of the image, which is the opposite of "adopt
 * upstream as it becomes available".
 *
 * It runs before the pricing refresh and after the config half, so the freshness
 * check sees the rows this half just asserted: with an override in place a model
 * the datasheet cannot describe is no longer bare, and a bare row that survives
 * both is a real fault rather than a model somebody meant to assert.
 */
const runModelMetadata = async (
  deps: JanitorDeps,
  setupToken: string,
  deadline: AbortSignal,
): Promise<ModelMetadataResult> => {
  let text: string;
  try {
    text = await deps.readModelMetadata();
  } catch {
    throw new JanitorFailure(
      "desired-state-unavailable",
      "could not read /bifrost/model-metadata-overrides",
    );
  }
  const result = await reconcileModelMetadata({
    gateway: deps.createMetadataGateway(setupToken, deadline),
    document: modelMetadataDocument(text),
    deadline,
  });
  // Logged where it runs, for the same reason the config half is: the next tick
  // reads its own writes, so a change reported only by the run summary would be
  // gone by the time anything failed after it.
  logMetadata(deps, result);
  return result;
};

/** The run's summary and its one log line, after every half has returned. */
const finishRun = (
  deps: JanitorDeps,
  trigger: ReconcilerSummary["trigger"],
  revocation: JanitorResult,
  governance: ReconcileResult,
  config: ConfigConvergenceResult,
  metadata: ModelMetadataResult,
  pricing: PricingRefreshResult,
): JanitorRun => {
  const summary = summarizeRun({
    trigger,
    revocation: {
      outcome: revocation.outcome,
      kept: revocation.kept.length,
      deactivated: revocation.deactivated.length,
      skipped: revocation.skipped.length,
    },
    governance: {
      outcome: governance.outcome,
      changed: governance.changed,
      unchanged: governance.unchanged,
      skipped: governance.skipped.length,
    },
    config: {
      outcome: config.outcome,
      changed: config.changed,
      unchanged: config.unchanged,
      skipped: config.skipped.length,
      // The counted fact of the one write that is not a diff. A deploy forces
      // exactly one pricing sync, so this is 1 on every deploy and 0 on a tick;
      // a reader who sees a converged deploy with 0 here is looking at a run
      // that did not force the sync it was supposed to.
      pricingSyncs: config.pricingSync.outcome === "synced" ? 1 : 0,
    },
    metadata: {
      outcome: metadata.outcome,
      applied: metadata.applied.length,
      removed: metadata.removed.length,
      drift: metadata.drift.length,
      unchanged: metadata.unchanged,
    },
    pricing: {
      outcome: "converged",
      bareAfter: pricing.bareAfter,
      synced: pricing.synced,
    },
  });
  // One line, after the per-key lines: the summary a caller asserts and the one
  // step 6's alarm will count (`outcome`), with the trigger so a throttle-driven
  // pattern and a convergence failure are told apart by whoever reads the log.
  // A separate event name from the governance loop's summary lines above, which
  // are per-loop; this one is the run.
  deps.log({ event: "reconciler-run", ...summary });
  return { revocation, governance, config, pricing, metadata, summary };
};

/** The config half's summary and one line per section it changed. */
const logConfig = (deps: JanitorDeps, result: ConfigConvergenceResult): void => {
  // A run with nothing to converge and nothing missing says so in the counts the
  // per-section lines would not reach; a steady stream of "changed" is the
  // fight worth looking at, so the summary is worth a line only when it is not
  // the empty one. The pricing sync is always worth the line on a deploy: it is
  // the one write whose effect is invisible in the store the loop just read, and
  // `failed` is the whole record of a refused sync, which the caller throws on
  // after this returns.
  const missing = result.skipped.filter((entry) => entry.reason === "not-present");
  if (result.changed > 0 || missing.length > 0 || result.pricingSync.outcome !== "not-run") {
    deps.log({
      event: "bifrost-config-reconciler",
      outcome: result.outcome,
      changed: result.changed,
      unchanged: result.unchanged,
      skipped: result.skipped.length,
      pricingSync: result.pricingSync.outcome,
    });
  }
  for (const entry of result.applied) {
    // The section and the field names that differed. No value, ever: a client
    // config holds nothing secret but a provider's block is where a credential
    // would be if one were ever misplaced, and a field name cannot leak either.
    deps.log({
      event: "bifrost-config-reconciler",
      outcome: "converged",
      section: entry.section,
      fields: entry.fields,
    });
  }
  for (const entry of result.skipped) {
    // The two constant skips (`$schema` has no runtime effect, `governance` holds
    // `env.` references) are the same every tick, so the summary counts them and
    // only a divergence a human has to act on gets a line: a provider or key in
    // the file that the running gateway does not have.
    if (entry.reason !== "not-present") continue;
    deps.log({
      event: "bifrost-config-reconciler",
      outcome: "skipped",
      path: entry.path,
      reason: entry.reason,
    });
  }
};

/**
 * The model-metadata summary and one line per target it touched.
 *
 * The summary is worth a line whenever the document is not empty: the half's
 * whole job is to be temporary, so "how many entries still apply, and are any of
 * them in drift" is a fact a person should be able to read without diffing two
 * ticks. An empty document prints nothing, because it is the correct steady state
 * and this runs every five minutes. The per-entry lines name the target and the
 * field names, never a value.
 */
const logMetadata = (deps: JanitorDeps, result: ModelMetadataResult): void => {
  const entries =
    result.applied.length +
    result.removed.length +
    result.drift.length +
    result.unchanged;
  if (entries === 0) return;
  deps.log({
    event: "bifrost-model-metadata",
    outcome: result.outcome,
    applied: result.applied.length,
    removed: result.removed.length,
    drift: result.drift.length,
    unchanged: result.unchanged,
  });
  for (const entry of result.applied) {
    deps.log({
      event: "bifrost-model-metadata",
      outcome: "applied",
      provider: entry.provider,
      model: entry.model,
      mode: entry.mode,
      fields: entry.fields,
    });
  }
  for (const entry of result.removed) {
    // Two removals read differently and both are news. `upstream-adopted` is the
    // automatic end of an entry's life: upstream carries the row and agrees, so
    // the override is gone and the entry can be deleted from the committed file
    // in a review. `retired` is a review's own act, confirmed here.
    deps.log({
      event: "bifrost-model-metadata",
      outcome: entry.why ?? "upstream-adopted",
      provider: entry.provider,
      model: entry.model,
      mode: entry.mode,
    });
  }
  for (const entry of result.drift) {
    // Ours stays applied and upstream disagrees. The model name and the fields
    // are the whole message: somebody has to decide whether the file is stale.
    deps.log({
      event: "bifrost-model-metadata",
      outcome: "drift",
      provider: entry.provider,
      model: entry.model,
      mode: entry.mode,
      fields: entry.fields,
    });
  }
};

/** A run's revocation summary and its per-key lines. */
const logRevocation = (deps: JanitorDeps, result: JanitorResult): void => {
  deps.log({
    event: "vk-janitor",
    outcome: "ok",
    members: result.memberCount,
    managedKeys: result.managedKeyCount,
    kept: result.kept.length,
    deactivated: result.deactivated.length,
    skipped: result.skipped.length,
  });
  // One line per key, because "who was revoked, when and why" is the audit
  // trail the deactivation window exists to make reviewable. The name is the
  // owner's email and the reason is a verdict; no key value and no body.
  for (const entry of result.deactivated) {
    deps.log({
      event: "vk-janitor",
      outcome: "deactivated",
      name: entry.name,
      reason: entry.reason,
    });
  }
  for (const entry of result.skipped) {
    // The `already-inactive` skip is the steady state and would be one line per
    // deactivated key per tick; the summary counts it. The open-item-6
    // guard is the one worth a name on every run, because it is a mismatch a
    // human has to fix.
    if (entry.reason !== "owner-not-an-email") continue;
    deps.log({
      event: "vk-janitor",
      outcome: "skipped",
      name: entry.name,
      reason: entry.reason,
    });
  }
};

/** The convergence summary and one line per key it changed or skipped. */
const logConvergence = (deps: JanitorDeps, result: ReconcileResult): void => {
  if (result.outcome === "aborted") {
    deps.log({
      event: "vk-reconciler",
      outcome: "aborted",
      reason: result.abortReason,
      members: result.memberCount,
    });
    return;
  }

  // `changed` is the number decision 6 makes the signal: a run with nothing to
  // do and a run that keeps finding the same difference must not read the same
  // in the log.
  deps.log({
    event: "vk-reconciler",
    outcome: result.outcome,
    members: result.memberCount,
    managedKeys: result.managedKeyCount,
    changed: result.changed,
    unchanged: result.unchanged,
    skipped: result.skipped.length,
    minted: result.minted,
  });
  // One line per key that changed, with the fields that differed. A steady
  // stream of the same names is the fight worth looking at, so the names are as
  // load-bearing here as the count.
  for (const entry of result.applied) {
    deps.log({
      event: "vk-reconciler",
      outcome: "converged",
      name: entry.name,
      fields: entry.fields,
    });
  }
  for (const entry of result.skipped) {
    deps.log({
      event: "vk-reconciler",
      outcome: "skipped",
      name: entry.name,
      reason: entry.reason,
    });
  }
};

/** The convergence result a run reports when it never got that far. */
const abortedReconcile = (): ReconcileResult => ({
  outcome: "aborted",
  abortReason: "group-empty",
  memberCount: 0,
  managedKeyCount: 0,
  changed: 0,
  unchanged: 0,
  applied: [],
  skipped: [],
  minted: 0,
});

/** A failure's reason for the log line: a code, never a body or a key. */
const failureReason = (error: unknown): string =>
  error instanceof JanitorFailure
    ? error.code
    : error instanceof GatewayFailure
      ? `gateway-${error.status}`
      : error instanceof Error
        ? error.name
        : "unknown";

/**
 * The gateway client, over `fetch`, carrying the setup token.
 *
 * The header is `X-Bifrost-Setup-Token`, the OSS setup lock's header at the
 * pinned tag (`bifrost-vk-mint.ts` and `bifrost-gateway.md`, "Protecting the
 * admin surface"). A non-2xx becomes a `GatewayFailure` that carries only the
 * status, so no error path can put a response body — or a key — into a log.
 *
 * `toKey` deliberately does not read `value`: the janitor never needs a
 * plaintext key, and a field it never stores is a field no log line can leak.
 */
export const createJanitorGateway = (args: {
  baseUrl: string;
  setupToken: string;
}): JanitorGateway => {
  const base = args.baseUrl.replace(/\/+$/, "");

  const call = async (
    method: "GET" | "PUT",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: unknown }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-Bifrost-Setup-Token": args.setupToken,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: response.status, json: parsed };
  };

  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};

  const toKey = (value: unknown): VirtualKey => {
    const raw = record(value);
    return {
      id: String(raw.id ?? ""),
      name: String(raw.name ?? ""),
      // Never copied. See the comment above.
      value: null,
      is_active: typeof raw.is_active === "boolean" ? raw.is_active : null,
      expires_at: typeof raw.expires_at === "string" ? raw.expires_at : null,
      delete_after_expire:
        typeof raw.delete_after_expire === "boolean"
          ? raw.delete_after_expire
          : null,
      description: typeof raw.description === "string" ? raw.description : null,
      // The governance the diff reads. Copied as-is rather than reshaped:
      // `differingFields` reads only the fields a `PUT` can set, so passing the
      // runtime-owned numbers through costs nothing and rebuilding them here
      // would be a second place that has to know the wire shape.
      calendar_aligned:
        typeof raw.calendar_aligned === "boolean" ? raw.calendar_aligned : null,
      ...(Array.isArray(raw.budgets) ? { budgets: raw.budgets } : {}),
      ...(Array.isArray(raw.provider_configs)
        ? { provider_configs: raw.provider_configs }
        : {}),
      ...(record(raw.rate_limit) && Object.keys(record(raw.rate_limit)).length > 0
        ? { rate_limit: record(raw.rate_limit) }
        : { rate_limit: null }),
    } as VirtualKey;
  };

  /**
   * `virtual_keys` is `null` rather than `[]` on an empty result, the shape
   * step 3 observed against the deployed gateway; handled explicitly rather
   * than with a `??` that would hide a malformed body.
   */
  const listFrom = (value: unknown): VirtualKey[] =>
    Array.isArray(value) ? value.map(toKey) : [];

  return {
    list: async ({ limit, offset }) => {
      const { status, json: payload } = await call(
        "GET",
        `/api/governance/virtual-keys?limit=${limit}&offset=${offset}`,
      );
      if (status !== 200) throw new GatewayFailure(status);
      const body = record(payload);
      const totalCount =
        typeof body.total_count === "number" ? body.total_count : undefined;
      const page: KeyPage = {
        keys: listFrom(body.virtual_keys),
        ...(totalCount === undefined ? {} : { totalCount }),
      };
      return page;
    },

    update: async (id, requestBody) => {
      const { status, json: payload } = await call(
        "PUT",
        `/api/governance/virtual-keys/${encodeURIComponent(id)}`,
        requestBody,
      );
      if (status !== 200) throw new GatewayFailure(status);
      return toKey(record(payload).virtual_key);
    },
  };
};

/**
 * The config half's client, over the same `fetch` and the same setup-token
 * header as `createJanitorGateway`, on the routes config convergence uses.
 *
 * A separate function from the governance client rather than one object with
 * both sets of methods: they speak to different route families and return
 * different shapes, and the two are never used interchangeably. What they do
 * share is the transport and the credential, which is the setup token's own
 * story (`bifrost-gateway.md`, "Protecting the admin surface").
 *
 * `getProvider` answers `null` for a `404` rather than throwing, and so does
 * `listProviderKeys`: a provider the running gateway does not have is not an
 * outage. It is a boot-only change, and convergence names it as skipped instead
 * of pretending to have written it — on both routes, because a provider answers
 * the same way whether you ask for it or for its keys. Every other non-2xx is a
 * `GatewayFailure` carrying only the status, so no error path can put a response
 * body into a log.
 */
/**
 * How long one admin call may take before it is abandoned.
 *
 * Sixty seconds is the gateway's own bound on the datasheet fetch it performs
 * for `POST /api/pricing/force-sync` (`SyncFromURL`'s client timeout), so a
 * client-side bound above it would only wait for something the gateway has
 * already given up on; below it, this would abandon pulls the gateway would have
 * completed. It also keeps a stalled call well inside the function's 120s
 * timeout (`bifrost/vk-janitor-contract.ts`), so a hung pull cannot consume the
 * budget the rest of the run needs.
 */
export const GATEWAY_REQUEST_TIMEOUT_MS = 60_000;

/**
 * How long the freshness half may spend on the gateway, from its first call.
 *
 * A per-call bound is not a bound on the run. A tick forces one sync and then
 * reads one `GET /api/models/details` per served model (fourteen in `config.json`),
 * and each of those calls is abandoned after its own 60s. Fifteen of those add up
 * past the function's 120s timeout (`VK_JANITOR_TIMEOUT_SECONDS`), and a run that
 * overruns is killed by the platform: no `failed` line to read, counted toward
 * the three-in-a-row `Errors` alarm, indistinguishable from a crash. The deadline
 * turns the same slowness into the named failure a refused read already gives
 * (`config-unavailable`).
 *
 * Forty-five seconds is this half's own cap, and it is a cap rather than the
 * bound: the two model halves share one `GATEWAY_HALVES_BUDGET_MS` clock armed at
 * handler entry, and this signal is combined with it, so the pricing half gets
 * whichever expires first. The two can therefore never sum past the shared clock
 * — which is the property the earlier "105s of the 120" arithmetic assumed and
 * did not hold, because the metadata half was only bounded per call. A metadata
 * half that used the whole budget leaves this one an already-expired signal, and
 * that is a named `config-unavailable` rather than a platform kill. A healthy
 * tick needs a handful of seconds for the pull plus fourteen local searches, so
 * this is slack, not a target.
 */
/**
 * The two model halves' shared bound, measured from the invocation's own clock.
 *
 * 95s of the invocation's 120s covers the metadata half and the pricing half
 * together. The clock is armed at handler entry, not when the halves start
 * (`gatewayHalvesDeadline`), because the platform's timeout covers the whole
 * invocation: a slow revocation, governance or config half spends from the same
 * 95s, so it cannot leave a stalled model half running past the platform kill.
 * The remaining 25s covers cold start, the failure line and the summary reply.
 * `PRICING_REFRESH_BUDGET_MS` is the freshness half's own, shorter cap.
 */
export const GATEWAY_HALVES_BUDGET_MS = 95_000;

export const PRICING_REFRESH_BUDGET_MS = 45_000;

/**
 * How much of the model halves' budget has to be left for a failure to be
 * reported when the platform hands the handler its own remaining time.
 *
 * `getRemainingTimeInMillis()` counts from the invocation's own deadline, which
 * includes the harness writing the `failed` line and the platform recording the
 * error. Spending that last stretch inside a gateway wait would trade a named
 * failure for the kill this whole budget exists to avoid, so the clock is
 * capped at 95s and then clamped to `remaining - 25s`. Below the floor there is
 * no budget to hand a half at all: the clock is already expired, which is the
 * named `metadata-deadline` / `config-unavailable` rather than a kill.
 */
export const GATEWAY_HALVES_FAILURE_MARGIN_MS = 25_000;

/**
 * The shared clock's length for this invocation.
 *
 * `configuredMs` is the caller's override (a test's 50ms, or a deployed
 * value); `remainingMs` is Lambda's own countdown when the runtime passes a
 * context. The clock is the smaller of the budget and `remaining - margin`, so
 * a lease that started late, or an invocation already part-spent, shortens it
 * rather than pushing the abort past the platform's deadline. With no context
 * the budget stands alone, which is what the tests and any other caller get.
 *
 * A non-positive result is not an error: it means the invocation has less than
 * the failure margin left, and the caller arms an already-aborted signal so the
 * model halves refuse to start a call with no budget
 * (`pricing-refresh-core.ts`'s `deadline?.aborted` guard, `model-metadata.ts`'s
 * `outOfTime`).
 */
export const gatewayHalvesBudgetMs = (args: {
  configuredMs?: number;
  failureMarginMs?: number;
  remainingMs?: number;
}): number => {
  const budget = args.configuredMs ?? GATEWAY_HALVES_BUDGET_MS;
  if (args.remainingMs === undefined) return budget;
  const margin = args.failureMarginMs ?? GATEWAY_HALVES_FAILURE_MARGIN_MS;
  return Math.min(budget, args.remainingMs - margin);
};

export const createConfigGateway = (args: {
  baseUrl: string;
  setupToken: string;
  /** Overridable so a test can prove the abort without waiting a minute. */
  requestTimeoutMs?: number;
}): ConfigGateway & PricingRefreshGateway => {
  const base = args.baseUrl.replace(/\/+$/, "");
  const timeoutMs = args.requestTimeoutMs ?? GATEWAY_REQUEST_TIMEOUT_MS;

  const call = async (
    method: "GET" | "PUT" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    /**
     * The caller's run-level deadline, when it has one. Two bounds apply,
     * whichever comes first: this call's own `timeoutMs`, and the deadline.
     */
    deadline?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> => {
    // Every request here is bounded. The pricing sync is the one that matters:
    // it makes the gateway fetch and parse a multi-megabyte datasheet, and
    // without a client-side bound a pull stalled behind a saturated task would
    // run until the Lambda's own timeout killed the invocation -- which counts
    // as a failed run and, three in a row, pages as "the reconciler is not
    // converging". With the bound it is a refused sync instead: reported, and
    // retried on the next tick.
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-Bifrost-Setup-Token": args.setupToken,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // Every call is bounded, and the freshness half adds a second bound on top:
      // the run's deadline (`PRICING_REFRESH_BUDGET_MS`), so a read that starts
      // with little budget left is abandoned with it instead of spending another
      // 60s the invocation does not have.
      signal: deadline
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), deadline])
        : AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: response.status, json: parsed };
  };

  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};

  return {
    getConfig: async () => {
      const { status, json: payload } = await call("GET", "/api/config");
      if (status !== 200) throw new GatewayFailure(status);
      return record(payload);
    },

    putConfig: async (body) => {
      const { status } = await call("PUT", "/api/config", body);
      if (status !== 200) throw new GatewayFailure(status);
    },

    getProvider: async (provider) => {
      const { status, json: payload } = await call(
        "GET",
        `/api/providers/${encodeURIComponent(provider)}`,
      );
      if (status === 404) return null;
      if (status !== 200) throw new GatewayFailure(status);
      return record(payload);
    },

    putProvider: async (provider, body) => {
      const { status } = await call(
        "PUT",
        `/api/providers/${encodeURIComponent(provider)}`,
        body,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    listProviderKeys: async (provider) => {
      const { status, json: payload } = await call(
        "GET",
        `/api/providers/${encodeURIComponent(provider)}/keys`,
      );
      // The same `404` `getProvider` answers `null` for, and it has to be the
      // same answer here. Both routes are namespaced under the provider, so a
      // provider the running gateway does not have is a `404` on the provider
      // and on its key list; throwing on the second and not the first would
      // make a provider that should be `not-present` fail the whole invocation
      // (`config-convergence-core.ts`), which is the deploy-time shape of the
      // boot-only change this loop is meant to name rather than fail on.
      if (status === 404) return null;
      if (status !== 200) throw new GatewayFailure(status);
      const keys = record(payload).keys;
      return Array.isArray(keys) ? keys.map(record) : [];
    },

    putProviderKey: async (provider, keyId, body) => {
      const { status } = await call(
        "PUT",
        `/api/providers/${encodeURIComponent(provider)}/keys/${encodeURIComponent(keyId)}`,
        body,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    listRoutingRules: async () => {
      // `GET /api/routing/rules` without `limit`, `offset` or `search` takes the
      // non-paginated branch (`getRoutingRules` in
      // `transports/bifrost-http/handlers/routing.go` at v2.10.0) and returns
      // every rule with `total_count` equal to its length. A response whose
      // `total_count` says there are more rules than it returned is completed
      // page by page with `limit`/`offset` rather than read as the whole set:
      // treating a partial page as all rules would try to recreate every
      // declared rule (or skip pruning undeclared ones) on every deploy. A body
      // with no `rules` array is a refusal, not an empty list, for the same
      // reason.
      const { status, json: payload } = await call("GET", "/api/routing/rules");
      if (status !== 200) throw new GatewayFailure(status);
      const body = record(payload);
      if (!Array.isArray(body.rules)) throw new GatewayFailure(status);
      const rules = body.rules.map(record);
      const total =
        typeof body.total_count === "number" ? body.total_count : rules.length;
      if (rules.length >= total) return rules;
      const all = [...rules];
      while (all.length < total) {
        const query = new URLSearchParams({
          limit: "100",
          offset: String(all.length),
        });
        const page = await call(
          "GET",
          `/api/routing/rules?${query.toString()}`,
        );
        if (page.status !== 200) throw new GatewayFailure(page.status);
        const pageRules = record(page.json).rules;
        if (!Array.isArray(pageRules) || pageRules.length === 0) {
          throw new GatewayFailure(page.status);
        }
        all.push(...pageRules.map(record));
      }
      return all;
    },

    createRoutingRule: async (body) => {
      const { status } = await call("POST", "/api/routing/rules", body);
      // `201 Created` is the route's success answer (`createRoutingRule` in
      // `transports/bifrost-http/handlers/routing.go` at v2.10.0); accept any 2xx
      // so a later change to 200 does not fail a converge.
      if (status < 200 || status >= 300) throw new GatewayFailure(status);
    },

    updateRoutingRule: async (id, body) => {
      const { status } = await call(
        "PUT",
        `/api/routing/rules/${encodeURIComponent(id)}`,
        body,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    deleteRoutingRule: async (id) => {
      const { status } = await call(
        "DELETE",
        `/api/routing/rules/${encodeURIComponent(id)}`,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    forcePricingSync: async (deadline?: AbortSignal) => {
      // `POST`, and a body the endpoint does not read: `forceSyncPricing` at the
      // pinned tag takes no input and answers `{"status":"success","message":
      // "pricing synced successfully"}`. Only the status is read, so a change to
      // that body cannot break the loop.
      const { status } = await call(
        "POST",
        "/api/pricing/force-sync",
        undefined,
        deadline,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    listModelDetails: async (provider, query, deadline?: AbortSignal) => {
      // `GET /api/models/details` takes `provider`, a `query` it matches
      // fuzzily, and a `limit` that defaults to 20. The query is the model's own
      // id, so the row this asks for is the first exact match; the caller filters
      // on name and provider because the match is fuzzy and a near miss must not
      // read as "the catalog has this row".
      const search = new URLSearchParams({ provider, query, limit: "20" });
      const { status, json: payload } = await call(
        "GET",
        `/api/models/details?${search.toString()}`,
        undefined,
        deadline,
      );
      if (status !== 200) throw new GatewayFailure(status);
      const models = record(payload).models;
      return Array.isArray(models) ? models.map(record) : [];
    },
  };
};

/**
 * The metadata half's client, over the datasheet entry routes.
 *
 * A third adapter rather than more methods on `createConfigGateway`, for the
 * reason that one is separate from `createJanitorGateway`: a different route
 * family, a different response shape, and a loop that may write where the config
 * loop may not. What all three share is the transport and the setup token, which
 * is the setup token's own story (`bifrost-gateway.md`, "Protecting the admin
 * surface").
 *
 * Three answers are decisions rather than errors, and all three are about the
 * catalog rather than about the gateway:
 *
 * - `GET .../entry` answers `404` when the target has neither a pricing row nor
 *   an override. That is "nothing here yet", which is exactly the state the
 *   metadata half applies an override for, so it is `null` rather than a throw.
 * - `DELETE .../overrides/{id}` answers `404` when the override is already gone,
 *   which is the outcome the caller wanted. `"absent"` says so instead of
 *   failing a run that has nothing left to do.
 * - Everything else non-2xx is a `GatewayFailure` carrying only the status, so
 *   no error path can put a response body in a log.
 *
 * The apply body is deliberately narrow: the target, `is_custom`, the
 * `pricing_patch` the document asserts and (when carried) its `params_patch`.
 * The route refuses unknown fields (`DisallowUnknownFields`), which is a second
 * wall behind the document's own validation, and it computes the baseline
 * itself so the drift report is against whatever upstream said at the moment of
 * the write.
 */
export const createMetadataGateway = (args: {
  baseUrl: string;
  setupToken: string;
  /** Overridable so a test can prove the abort without waiting a minute. */
  requestTimeoutMs?: number;
  /** The run's shared deadline for the model halves, when the caller has one. */
  deadline?: AbortSignal;
}): ModelMetadataGateway => {
  const base = args.baseUrl.replace(/\/+$/, "");
  const timeoutMs = args.requestTimeoutMs ?? GATEWAY_REQUEST_TIMEOUT_MS;

  const call = async (
    method: "GET" | "PUT" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
    deadline?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> => {
    const signals = [AbortSignal.timeout(timeoutMs), deadline, args.deadline].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "X-Bifrost-Setup-Token": args.setupToken,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      // The per-call bound, this call's deadline and the run's shared clock, all
      // at once: this half runs on every tick and before the freshness half, so a
      // stalled call would hold the whole invocation until the Lambda's 120s
      // kill -- a failed run that pages three in a row -- and the halves after it
      // would never run.
      signal: AbortSignal.any(signals),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { status: response.status, json: parsed };
  };

  const record = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};

  return {
    getDatasheetEntry: async (provider, model, mode, deadline) => {
      const search = new URLSearchParams({ provider, model, mode });
      const { status, json: payload } = await call(
        "GET",
        `/api/models/datasheet/entry?${search.toString()}`,
        undefined,
        deadline,
      );
      if (status === 404) return null;
      if (status !== 200) throw new GatewayFailure(status);
      return record(payload) as DatasheetEntryView;
    },

    saveOverride: async (body, deadline) => {
      const { status } = await call(
        "PUT",
        "/api/models/datasheet/overrides",
        body,
        deadline,
      );
      if (status !== 200) throw new GatewayFailure(status);
    },

    deleteOverride: async (id, deadline) => {
      const { status } = await call(
        "DELETE",
        `/api/models/datasheet/overrides/${encodeURIComponent(id)}`,
        undefined,
        deadline,
      );
      if (status === 404) return "absent";
      if (status !== 200) throw new GatewayFailure(status);
      return "deleted";
    },

    listOverrides: async (deadline) => {
      // `GET /api/models/datasheet?overridden_only=true`, paged to the end. The
      // route caps `limit` at 500, and it reports the total before paging, so
      // the loop stops on a short page *or* on the count it has already read --
      // a deleted row between two pages must not make this spin.
      const overrides: Array<{
        id: string;
        provider: string;
        model: string;
        mode: string;
      }> = [];
      let offset = 0;
      for (;;) {
        const search = new URLSearchParams({
          overridden_only: "true",
          limit: String(ORPHAN_PAGE_SIZE),
          offset: String(offset),
        });
        const { status, json: payload } = await call(
          "GET",
          `/api/models/datasheet?${search.toString()}`,
          undefined,
          deadline,
        );
        if (status !== 200) throw new GatewayFailure(status);
        const body = record(payload);
        const entries = Array.isArray(body.entries) ? body.entries : [];
        for (const raw of entries) {
          const entry = record(raw);
          for (const value of Array.isArray(entry.overrides)
            ? entry.overrides
            : []) {
            const row = record(value);
            if (typeof row.id !== "string" || row.id === "") continue;
            overrides.push({
              id: row.id,
              provider: typeof row.provider === "string" ? row.provider : "",
              model: typeof row.model === "string" ? row.model : "",
              mode: typeof row.mode === "string" ? row.mode : "",
            });
          }
        }
        offset += entries.length;
        const total =
          typeof body.total_count === "number" ? body.total_count : undefined;
        if (entries.length === 0) break;
        if (total !== undefined && offset >= total) break;
      }
      return overrides;
    },
  };
};

/**
 * The real dependency set. Clients are built inside each function rather than
 * at module load, so importing this module (in a test, or in a bundler) does
 * not construct one.
 */
export const handler = createJanitorHandler({
  readSetupToken: async () => {
    const secrets = new SecretsManagerClient({ region: AWS_REGION });
    const response = await secrets.send(
      new GetSecretValueCommand({
        SecretId: requireEnv("SETUP_TOKEN_SECRET_NAME"),
      }),
    );
    const raw = response.SecretString;
    if (!raw) throw new Error("the setup-token secret has no string value");
    const parsed: unknown = JSON.parse(raw);
    const token =
      typeof parsed === "object" && parsed !== null
        ? (parsed as Record<string, unknown>)[
            process.env.SETUP_TOKEN_SECRET_JSON_KEY ?? SETUP_TOKEN_JSON_KEY
          ]
        : undefined;
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("the setup-token secret has no BIFROST_SETUP_TOKEN");
    }
    return token;
  },

  createDirectory: async () => {
    const sts = new STSClient({ region: AWS_REGION });
    const assumed = await sts.send(
      new AssumeRoleCommand({
        RoleArn: requireEnv("READER_ROLE_ARN"),
        // Imported from the role's own module and passed in as configuration,
        // so CloudTrail records every directory read under one name.
        RoleSessionName: requireEnv("READER_SESSION_NAME"),
      }),
    );
    const credentials = assumed.Credentials;
    if (
      !credentials?.AccessKeyId ||
      !credentials.SecretAccessKey ||
      !credentials.SessionToken
    ) {
      throw new Error("the reader role returned no credentials");
    }
    return createMembershipDirectory({
      client: new IdentitystoreClient({
        region: AWS_REGION,
        credentials: {
          accessKeyId: credentials.AccessKeyId,
          secretAccessKey: credentials.SecretAccessKey,
          sessionToken: credentials.SessionToken,
        },
      }),
    });
  },

  readGovernance: async () => {
    const ssm = new SSMClient({ region: AWS_REGION });
    const read = async (name: string): Promise<unknown> => {
      const response = await ssm.send(
        new GetParameterCommand({ Name: requireEnv(name) }),
      );
      const value = response.Parameter?.Value;
      if (!value) throw new Error(`${name} has no value`);
      return JSON.parse(value) as unknown;
    };

    // Both documents in one dependency, so a run either has the whole desired
    // state or fails before it has written anything. The template's shape and
    // the overrides' are validated at apply time (decision 10), so what is read
    // here is trusted to have been reviewed; a malformed one still fails the
    // run rather than converging to a guess.
    return {
      template: (await read("TEMPLATE_PARAMETER_NAME")) as GovernanceTemplate,
      overrides: (await read(
        "OVERRIDES_PARAMETER_NAME",
      )) as GovernanceOverrides,
    };
  },

  readIdentities: async () => {
    const ssm = new SSMClient({ region: AWS_REGION });
    const response = await ssm.send(
      new GetParameterCommand({ Name: requireEnv("IDENTITIES_PARAMETER_NAME") }),
    );
    const value = response.Parameter?.Value;
    if (!value) throw new Error("IDENTITIES_PARAMETER_NAME has no value");
    return JSON.parse(value) as InferenceIdentitiesDocument;
  },

  createGateway: (setupToken: string) =>
    createJanitorGateway({
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      setupToken,
    }),

  readConfig: async () => {
    const ssm = new SSMClient({ region: AWS_REGION });
    const response = await ssm.send(
      new GetParameterCommand({ Name: requireEnv("CONFIG_PARAMETER_NAME") }),
    );
    const value = response.Parameter?.Value;
    if (!value) throw new Error("CONFIG_PARAMETER_NAME has no value");
    return value;
  },

  createConfigGateway: (setupToken: string) =>
    createConfigGateway({
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      setupToken,
    }),

  readModelMetadata: async () => {
    const ssm = new SSMClient({ region: AWS_REGION });
    const response = await ssm.send(
      new GetParameterCommand({ Name: requireEnv("METADATA_PARAMETER_NAME") }),
    );
    const value = response.Parameter?.Value;
    if (!value) throw new Error("METADATA_PARAMETER_NAME has no value");
    return value;
  },

  createMetadataGateway: (setupToken: string, deadline?: AbortSignal) =>
    createMetadataGateway({
      deadline,
      baseUrl: requireEnv("BIFROST_BASE_URL"),
      setupToken,
    }),

  log: (entry) =>
    console.log(typeof entry === "string" ? entry : JSON.stringify(entry)),

  now: () => new Date(),
});
