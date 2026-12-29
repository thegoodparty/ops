import * as aws from "@pulumi/aws";

/**
 * The Bifrost image the workbench account runs, and the ECR repository it is
 * mirrored into. Phase 0 item 3 of `docs/bifrost-gateway.md`.
 *
 * The image is upstream's OSS release, not one we build. The delegate worker
 * is built here and pushed with the commit sha as its tag
 * (`.github/workflows/deploy.yml`); Bifrost has no source in this repo, so the
 * equivalent pin is the upstream digest, and the mirror in
 * `.github/workflows/deploy-workbench.yml` copies it into the account's ECR.
 *
 * Why mirror at all, rather than pull from Docker Hub at task start: the
 * gateway is a component every harness depends on, so its image should not be
 * fetched from a public registry on every Fargate task start, and a public
 * tag can be repointed. The mirror is reproducible (pinned by digest) and is
 * what the derived gateway image is built `FROM` (`pg-password-image.ts`); the
 * task itself runs that derivative, not the mirror directly, because it needs
 * `aws-cli` to resolve its database password.
 *
 * These constants are the single source of truth for the pin. The workflow
 * duplicates the upstream reference because GitHub Actions cannot import a
 * TypeScript module, and `bifrost-image.test.ts` fails if the two drift.
 */

/** The ECR repository the mirror pushes into, in this account. */
export const BIFROST_REPOSITORY_NAME = "bifrost";

/** The upstream repository and release tag the digest below was resolved from. */
export const BIFROST_UPSTREAM_REPOSITORY = "maximhq/bifrost";
export const BIFROST_UPSTREAM_TAG = "v2.10.0";

/**
 * The OCI image index digest that `maximhq/bifrost:v2.10.0` resolved to on
 * 2026-12-29. This is the multi-arch index, so it pins both the arm64 and the
 * amd64 manifests; the mirror pulls `--platform linux/amd64` for Fargate. The
 * amd64 manifest digest at that time was
 * `sha256:d13bcc4398bb0796c3c9a26f7b4a0516dd9ed61f7e975c189f9b5cfb4b325e96`
 * (the arm64 manifest is `sha256:584b00b0d18fe76e1c062a3174d2c985bbe6c3216923f5fb335384ea1d9c0b5b`).
 *
 * Resolved from the Docker Hub registry API (there is no docker, crane or
 * skopeo here): a pull token from `auth.docker.io`, then a manifest GET on
 * `registry-1.docker.io/v2/maximhq/bifrost/manifests/v2.10.0` with both the OCI
 * index and manifest-list `Accept` headers, reading `Docker-Content-Digest` and
 * re-hashing the body to confirm it. Re-resolving a tag later is the only way to
 * prove the digest a re-push would produce, so a future bump repeats that rather
 * than guessing. The per-platform `v2.10.0-amd64` and `v2.10.0-arm64` tags were
 * cross-checked against the index entries and agree (each per-platform index
 * carries the same platform manifest digest plus an attestation manifest; their
 * own index digests are `sha256:6974de93bc1e30fa3fd0f2871183e59f773bd30dd828c4c4c1610254d4009d41`
 * and `sha256:d50c985d117b210fb02721a5dd20b1cd30d2f518ea575d49711b37813ee6fcc7`).
 * As a control on the method, re-resolving `v2.9.2` returned the digest this
 * file previously held, `sha256:1d0a243bf1d1c3e52c4673e0b8a0fca937774c3172e46023d1b5865cde76352e`.
 *
 * v2.3.1 rather than v2.3.0 is the floor for Bedrock prompt caching: at v2.3.0
 * the Bedrock converter dropped a top-level `cache_control` and instead nested
 * a `cachePoint` inside `toolResult.content`, which Bedrock accepts while
 * caching nothing (maximhq/bifrost#8541, fixed by #8595). The pin kept that fix
 * through v2.4.0, which also added one more of the same kind (a single-text-block
 * tool result now renders like the equivalent string, so a cached prefix holds
 * across turns), and v2.4.0 is the version the migration note below describes.
 * The injector (`core/providers/utils/promptcache.go`) and the converter's
 * cache-point functions (`applyBedrockAutomaticCachePoint`,
 * `isBedrockCacheableBlock`, `newBedrockCachePoint`,
 * `withoutTopLevelCacheControl`, `checkAutomaticCachePointTTL`) are unchanged
 * through v2.7.0 and still present at v2.9.1, so the two injection points in
 * `config.json` mean what they meant.
 *
 * v2.4.0 does carry store migrations, and this is the part a bump has to be
 * careful about. Read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags: no new migration drops a
 * table or a column that v2.3.2 created, and none deletes or rewrites stored
 * rows. The one that is not purely additive is
 * `widen_oauth2_client_id_columns`, which widens
 * `oauth2_authorize_requests.client_id` and `oauth2_refresh_tokens.client_id`
 * from `varchar(255)` to `text` with a hash index — a widening cast that
 * preserves every value, not a rewrite. An older binary reading those columns
 * still works, and this deployment configures no OAuth2 server, so both tables
 * are empty here. So the pin can be rolled back on the previous digest alone.
 *
 * The mechanism that makes "rollback is the previous digest" true rather than
 * merely likely: `framework/migrator` does not refuse a database whose
 * migration ledger is *ahead* of the binary's list
 * (`ValidateUnknownMigrations` defaults to false in both versions, so the
 * unknown-ledger check is skipped), and the forward loop only runs migrations
 * that are not yet recorded. Two of the new migrations are declared
 * non-reversible by their own `Rollback` (`add_relays_tables`, and the log
 * store's `add_relay_logs_table`), which matters only if someone rolls the
 * *schema* back: those tables would be dropped with the relay endpoints and
 * recorded relay calls in them. Rolling back the image does not drop them, and
 * nothing in this deployment creates a relay. The RDS snapshot is still the
 * rollback of last resort for a schema move, per the plan's upgrade procedure.
 *
 * Upgrade cadence: a scheduled agent watches upstream `transports/v*` daily
 * and, when a newer tag exists, opens one reviewed bump PR that updates this
 * digest, the `BIFROST_UPSTREAM` reference in
 * `.github/workflows/deploy-workbench.yml` and the other pin sites together
 * (the test fails if they disagree). It never auto-merges. The reviewed PR
 * still carries the digest resolution and the migration/schema/breaking-change
 * audit; the human merge is what decides when a gateway every harness depends
 * on moves. The upgrade procedure in the plan is an RDS snapshot, a new task
 * definition and a watched `/health`.
 *
 * ## Why v2.7.0, and what was compared
 *
 * v2.4.0 -> v2.7.0 is one jump of three tags (`v2.5.0`, `v2.6.0`, `v2.7.0`; there
 * is no v2.5.2 or v2.6.1, and v2.7.0 is the newest `transports/*` tag in the
 * repository on 2026-12-01: `git tag -l 'transports/v2.*' | sort -V | tail` ends
 * there). The jump is not for a bug: it is the release line that carries
 * **datasheet entry overrides**, the mechanism `bifrost/model-metadata-overrides.json`
 * and the reconciler's model-metadata half exist to use. Read from the source at
 * each tag: `framework/modelcatalog/datasheet/entryoverrides.go` does not exist
 * at v2.4.0 or v2.5.0, is first introduced at v2.6.0, and the management routes
 * this deployment calls are in `transports/bifrost-http/handlers/providers.go` at
 * v2.7.0 (`GET /api/models/datasheet`, `GET /api/models/datasheet/entry`,
 * `PUT /api/models/datasheet/overrides`, `DELETE /api/models/datasheet/overrides/{id}`).
 * v2.7.0 rather than v2.6.0 because it is the newest stable tag and its override
 * surface is a superset: `ParseEntryOverride`'s validation, the pricing-claim
 * conflict check and `GET /api/models/datasheet/entry` are all in v2.7.0, and
 * the earlier tag is missing the last of them.
 *
 * **The config-store migrations between the two versions, reviewed migration by
 * migration.** 30 new config-store migrations and 11 new log-store migrations,
 * read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags (the steps are listed in
 * `configstoreMigrationSteps` / `logstoreMigrationSteps`; none was removed and no
 * existing migration was renumbered). Every one is additive or a widening: not
 * one statement in the new set is `DROP TABLE`, `DROP COLUMN`, `DELETE`,
 * `TRUNCATE` or a row-rewriting `UPDATE`. The two that move anything are
 * `widen_batch_jobs_provider_status_and_endpoint` (`batch_jobs.provider_status`
 * and `.endpoint` to `TEXT`, a preserving cast in a table this deployment does
 * not use) and `add_datasheet_overrides_table`, which **creates**
 * `governance_datasheet_overrides`. That table is the feature: the overrides
 * live in it, the datasheet sync never writes it, and every load merges it over
 * the pristine upstream rows (`entryoverrides.go`, `LoadEntryOverridesFromStore`).
 * Its own `Rollback` refuses, because dropping it would delete the edits; that
 * only matters if someone rolls the *schema* back, which this procedure does not.
 *
 * The tables this deployment holds data in are otherwise unchanged in shape:
 * `governance_model_pricing` and `governance_model_parameters` keep their names
 * and keys, and the pricing columns the 2.5-2.7 line adds arrive by migrations of
 * their own (`add_cache_creation_above_12hr_pricing_columns` and predecessors)
 * rather than by a rewrite of stored rows.
 *
 * Two things a bump can break that the migrations do not cover, both checked
 * because they would fail at boot on the running task:
 *
 * - **The injected `config.json` is still valid at v2.7.0.** Both schemas have
 *   `additionalProperties: false` at the top level, so a key v2.7.0 dropped would
 *   be a boot failure with the gateway refusing its own file. Read from
 *   `transports/config.schema.json` at both tags: every top-level key and every
 *   `client.*` key this file uses still exists, and the additions
 *   (`datasheet_overrides`, `model_routers`, and six `client.*` fields the
 *   deployment does not set) are new rather than renames. `framework.pricing`'s
 *   property set is identical.
 * - **The two `prompt_cache` blocks in `config.json` still mean what they meant.**
 *   Every cache-point function the v2.4.0 note names is still present at v2.7.0
 *   in `core/providers/utils/promptcache.go` (`InjectChatCacheBreakpoints`,
 *   `ChatCachePointsSupported`, `StripChatCachePoints`, `ResponsesBreakpointsAsCacheControl`'s
 *   predecessors included); the release line adds explicit-breakpoint helpers
 *   around them rather than replacing them.
 *
 * **Rollback.** Dropping back to the v2.4.0 digest still works the way the v2.4.0
 * note describes: `ValidateUnknownMigrations` is still `false` by default at
 * v2.7.0 (`framework/migrator/migrator.go`), so an older binary does not refuse a
 * ledger that is ahead of it, and columns and tables it does not know are
 * ignored. Two consequences worth naming: an old binary ignores
 * `governance_datasheet_overrides`, so a rollback silently stops applying the
 * committed model metadata (the rows stay in the table; the feature does not
 * run), and the tables a new migration created are left in place, which is
 * harmless for the relay, skill, RSS and MCP tables this deployment never writes.
 *
 * ## Why v2.9.1, and what was compared
 *
 * v2.7.0 -> v2.9.1 is one jump of three tags (`v2.8.0`, `v2.9.0`, `v2.9.1`; there
 * is no other `transports/v2.*` tag between them, and v2.9.1 is the newest on
 * 2026-12-15: `git tag -l 'transports/v2.*' | sort -V | tail` ends there).
 * v2.9.0 is a security release: Go 1.27.4 (CVE-2026-97054 and the cgo/toolchain
 * fixes), `golang.org/x/net` 0.62.0, `klauspost/compress` 1.20.3 and `brotli`
 * 1.2.8, plus the breaking passthrough default for virtual keys and the
 * session-cookie/WebSocket origin checks. v2.8.0 adds Warp virtual keys, MCP
 * OAuth client identity and governance list sorting; v2.9.1 adds MCP client
 * descriptions, tightens the logging write queue and fixes several Bedrock and
 * Anthropic stream issues. The deployment config is unchanged: it sets no
 * `passthrough` policy and no `batch_s3_config`, uses no management route from a
 * virtual key, sets no `server.base_path` (the `/gateway` prefix v2.9.0 reserves
 * would only refuse one), and its `client.allowed_origins` lists the gateway's
 * exact public origin, which satisfies the origin check without a wildcard.
 *
 * **The config-store and log-store migrations between the two versions, reviewed
 * migration by migration.** 10 new config-store migrations and 3 new log-store
 * migrations, read from `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags (the lists are
 * `configstoreMigrationSteps` / `logstoreMigrationSteps`; none was removed and
 * no existing migration was renumbered). Every statement in the new set is
 * additive or a widening; none is `DROP TABLE`, `DROP COLUMN`, `DELETE` or
 * `TRUNCATE`, and none rewrites a row in a table this deployment holds data in.
 *
 * The config-store additions, in list order:
 * - `add_warp_virtual_key_id_column` — nullable `warp_config.virtual_key_id`;
 *   reversible, no row touched (Warp is unused here).
 * - `add_client_config_mcp_oauth_client_identity_columns` — three nullable
 *   `config_client` columns; reversible.
 * - `add_object_storage_tags_json_column` — nullable
 *   `config_client.object_storage_tags_json`; reversible.
 * - `add_relay_routes_table` — **creates** `config_relay_routes` and copies any
 *   `routes` already embedded in a `config_relays` row into the new table; it
 *   leaves `config_json` in place. No relay exists in this deployment, so both
 *   tables are empty here. Its own `Rollback` would rewrite `config_relays` and
 *   drop the table, so it is destructive only if someone rolls the *schema* back.
 * - `add_relay_grant_routes_column` — adds `routes` to
 *   `governance_virtual_key_relay_grants` and backfills existing grants to
 *   `["*"]` with one `UPDATE`. That table is empty here because no relay is
 *   configured, so it rewrites no row this deployment owns.
 * - `widen_batch_jobs_id_and_batch_id` — widens `batch_jobs.id` and `.batch_id`
 *   from varchar to `TEXT` (metadata-only on Postgres, preserving every value).
 *   `Rollback` refuses (narrowing would truncate stored ids). The batch table is
 *   not used here.
 * - `add_avatar_pricing_columns` — adds two nullable realtime-avatar rate
 *   columns to `governance_model_pricing`, a table this deployment uses;
 *   additive, existing rows keep NULL. `Rollback` refuses because dropping them
 *   would lose operator-set rates; that matters only to a schema rollback.
 * - `add_raw_request_response_mode_column` — nullable
 *   `config_providers.raw_request_response_mode`; reversible.
 * - `add_safeguards_classifier_columns` — nullable `safeguards_classifier` on
 *   `config_client` and `config_providers`; reversible.
 * - `add_mcp_client_description_column` — nullable `description` on
 *   `config_mcp_clients`; reversible.
 *
 * The log-store additions:
 * - `logs_add_object_store_id_column` — adds nullable `object_store_id` to
 *   `logs`, `mcp_tool_logs`, `agent_logs` and `relay_logs`; additive, and its
 *   `Rollback` refuses while any row records a value.
 * - `relay_logs_widen_job_id` — widens `relay_logs.job_id` to `TEXT`
 *   (metadata-only on Postgres); non-rollbackable, and the relay log table is
 *   unused here.
 * - `logs_add_safeguards_column` — nullable `logs.safeguards`; additive, and
 *   its `Rollback` refuses while a recorded verdict exists.
 *
 * The v2.9.0 release notes also name `add_agent_push_config_secret_storage_column`
 * and `normalize_virtual_key_is_active`; neither exists as a migration step in
 * the v2.9.1 source tree (only in the changelog text), so this binary applies
 * neither. That release note lists several earlier changes too; the diff of the
 * migration lists is the source of the 10 + 3 above.
 *
 * The tables this deployment holds data in otherwise keep their names, keys and
 * row contents: `governance_model_pricing` gains two nullable columns,
 * `config_providers` and `config_client` gain nullable settings, `config_keys`
 * and the virtual-key tables are untouched by the new set, and the two log
 * tables gain nullable columns without a rewrite.
 *
 * Three things a bump can break that the migrations do not cover, all re-checked
 * at v2.9.1:
 * - **The injected `config.json` is still valid at v2.9.1.** Both schemas use
 *   `additionalProperties: false` at the top level and none of the keys this
 *   file sets was removed: every top-level, `client.*`, `governance.*` and
 *   `framework.pricing` key still exists. The only additions since v2.7.0 are
 *   five `client.*` fields (`object_storage_tags`, `safeguards_classifier`,
 *   `mcp_oauth_client_name`, `mcp_oauth_client_uri`, `mcp_oauth_logo_uri`) and
 *   `safeguards_classifier`/`raw_request_response_mode` on provider entries, all
 *   unused here; `framework.pricing` and `governance.auth_config` are identical.
 *   `azure_key_config` and `bedrock_key_config` accept the same properties as
 *   before (the Azure endpoint/client/tenant/secret and the Bedrock region), and
 *   `$defs/prompt_cache` and `cache_control_injection_point` are byte-identical,
 *   so the bedrock `prompt_cache` block still means what it meant. Validating
 *   the file with ajv against both tags' schemas gives the identical result at
 *   v2.7.0 and v2.9.1: one pre-existing upstream gap
 *   (`$defs/provider_with_bedrock_config` does not `$ref` `prompt_cache`), which
 *   is not a v2.9.1 regression; the config-file loader parses the field into
 *   `ProviderConfig.PromptCache` for every provider and the schema validator is
 *   a test/editor aid, not a boot gate.
 * - **The `prompt_cache` block still means what it meant.** `PromptCache`,
 *   `PromptCacheConfig` and the two injection points are unchanged in
 *   `core/schemas/provider.go`; `core/providers/utils/promptcache.go` is
 *   byte-identical between the two tags; and every Bedrock cache-point function
 *   the earlier notes name is still present in `core/providers/bedrock/utils.go`
 *   and `core/providers/bedrock/{chat,responses,invoke}.go`.
 * - **The passthrough and Bedrock S3 changes do not reach this deployment's
 *   callers.** `config.json` sets no `passthrough` policy, and no virtual key in
 *   the repo reaches a management route, a non-inference route, or a
 *   method-override header; all harness traffic is inference (`/v1/*`,
 *   `/anthropic/*`, `/openai/*`, `/genai/*`). No `batch_s3_config` or Bedrock S3
 *   media/batch use exists in the repo, and a request without a virtual key is
 *   unchanged.
 *
 * **Rollback.** Dropping back to the v2.7.0 digest still works the way the
 * earlier notes describe: `ValidateUnknownMigrations` remains `false` by default
 * at v2.9.1 (`framework/migrator/migrator.go`), so a v2.7.0 binary does not
 * refuse a ledger ahead of its list and ignores columns and tables it does not
 * know. The added tables are `config_relay_routes` (plus pre-existing relay
 * tables) and the added columns on `config_client`, `config_providers`,
 * `config_mcp_clients`, `warp_config`, `governance_model_pricing`,
 * `governance_virtual_key_relay_grants`, `batch_jobs`, `logs`, `mcp_tool_logs`,
 * `agent_logs` and `relay_logs`; none is populated by this deployment's usage
 * except the two nullable pricing columns (NULL for existing rows) and nullable
 * log columns, which a v2.7.0 binary simply ignores. The relay route/grant
 * backfills touch no row here. The RDS snapshot remains the rollback of last
 * resort for a schema move, per the plan's upgrade procedure.
 *
 * ## Why v2.9.2, and what was compared
 *
 * v2.9.1 -> v2.9.2 is one tag, with no intermediate `transports/v*` tag:
 * `git ls-remote --tags https://github.com/maximhq/bifrost.git
 * 'refs/tags/transports/v*'` sorted numerically puts v2.9.1 immediately before
 * v2.9.2, and v2.9.2 is the newest on 2026-12-19. The bump is for the v2.9.2
 * fixes this deployment wants: the startup `config.json` governance sync no
 * longer deadlocks with the usage dump on Postgres and runs atomically in one
 * transaction, under the `source_of_truth: "config.json"` mode this
 * deployment uses; per-message effort from Pi is forwarded natively on
 * Azure/Foundry and Bedrock InvokeModel for the Claude models in this set
 * instead of failing the request; and the Bedrock, Kimi, Ergo and Claude
 * stream, reasoning-effort, empty tool description, cache-write TTL usage,
 * count-token and tool-schema fixes reach the models in `config.json`. The
 * behavior-changing additions are opt-in or inactive in this config:
 * `on_client_disconnect` defaults to `cancel`, regional-uplift pricing needs an
 * OpenAI regional endpoint (none configured), deferred-tier pricing needs a
 * Vertex deferred-tier request (none configured), Vertex native structured
 * output defaults false, MCP OAuth `return_url` and last-signed-in-user need
 * MCP configuration (none configured), and `"never"` reset duration is not
 * used.
 *
 * **Migrations, reviewed migration by migration.** 6 new config-store
 * migrations and 3 new log-store migrations, read from
 * `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags. No existing migration was
 * removed or renumbered (the old step list is a prefix of the new one in both
 * stores, and `framework/queue/sqlmigrations.go` is unchanged). Every new
 * config-store step is additive and has a rollback that drops only the columns
 * it added; every new log-store step is additive, adds a nullable `inc_number`
 * with a per-table sequence default, leaves existing rows NULL (no backfill),
 * runs in its own bounded lock-wait transaction, and has a rollback that drops
 * the default, sequence and column. None is a widening, destructive
 * (`DROP`/`DELETE`/`TRUNCATE`) or row-rewriting migration, and none touches a
 * lock table.
 *
 * The config-store additions, in list order:
 * - `add_regional_processing_uplift_columns` — nullable
 *   `governance_model_pricing.regional_processing_uplift_multiplier_us` and
 *   `_eu`; existing rows stay NULL until the next datasheet sync, and the
 *   metadata overrides file needs no new key.
 * - `add_mcp_oauth_return_url_columns` — nullable
 *   `mcp_oauth_flows.return_url` and
 *   `config_client.mcp_oauth_return_url_allowlist_json`; MCP is unused here.
 * - `add_vertex_use_native_structured_output_column` — nullable
 *   `config_keys.vertex_use_native_structured_output`; Vertex is unused here.
 * - `add_deferred_tier_pricing_columns` — six nullable deferred-tier rate
 *   columns on `governance_model_pricing`.
 * - `add_on_client_disconnect_json_column` — nullable
 *   `config_providers.on_client_disconnect_json`.
 * - `add_mcp_last_user_credential_columns` — nullable
 *   `config_mcp_clients.last_user_credential`,
 *   `config_client.mcp_last_user_credential`, plus `mcp_oauth_tokens.signed_in_at`
 *   and `mcp_oauth_tokens.stood_in_at`; MCP is unused here.
 *
 * The log-store additions:
 * - `mcp_tool_logs_add_inc_number_column`,
 *   `agent_logs_add_inc_number_column` and
 *   `relay_logs_add_inc_number_column` — nullable `inc_number` plus a sequence
 *   and default on each table, no backfill. The release notes do not list
 *   these three; the source does. Those three tables hold no rows here (only
 *   `logs` is written by this deployment's request logging).
 * - `performanceIndexes` also gains four concurrent btrees built post-startup
 *   in a background goroutine (`framework/logstore/postgres.go`):
 *   `idx_logs_inc_number`, `idx_mcp_logs_inc_number`,
 *   `idx_agent_logs_inc_number` and `idx_relay_logs_inc_number`. The `logs`
 *   table does hold this deployment's rows, so expect one concurrent index
 *   build there; it uses gentle worker/memory settings, rewrites nothing and
 *   does not block writes or reads. `CheckUsageIndexes` waits on it for the
 *   usage sync, not for inference.
 *
 * The only new columns on tables that hold data here are on
 * `governance_model_pricing` (nullable; existing rows NULL), `config_providers`,
 * `config_client` and `config_keys` (nullable settings); the pricing rows and
 * config rows keep their names, keys and values, and the MCP tables are empty.
 *
 * **Config schema.** The injected `config.json` is still valid at v2.9.2.
 * Read `transports/config.schema.json` at both tags: no property path was
 * removed or renamed (the old property-path set is a subset of the new one,
 * with 41 additive paths: the new client MCP fields, SCIM claim fields, vertex
 * key option and provider `on_client_disconnect`/`openai_config` blocks), and
 * `$defs/prompt_cache`, `$defs/cache_control_injection_point` and
 * `$defs/network_config` are byte-identical. Validating with ajv draft
 * 2019-09 (formats off) gives the identical single result at v2.9.1 and
 * v2.9.2: the pre-existing upstream gap that
 * `$defs/provider_with_bedrock_config` does not `$ref` `prompt_cache`, while
 * the loader parses the field into `ProviderConfig.PromptCache`; it is not a
 * v2.9.2 regression. No `config.json` change is required.
 *
 * **Breaking-change audit.** The eight v2.9.2 breaking-change notes do not
 * reach this deployment: the Go SDK nil-context, interface and helper changes
 * do not apply to this TypeScript repo's HTTP callers; the histogram timezone
 * validation and Monday week boundaries have no `/api/logs/histogram/*` caller
 * in the repo (only the gateway dashboard/log charts change weekly buckets);
 * malformed Gemini output and Gemini call-ID changes do not apply because
 * Gemini/Vertex are not configured; OpenAI background-create usage does not
 * apply because there is no OpenAI provider and no `background: true` caller;
 * and `"never"` reset duration is single-node here (service is stop-before-start)
 * and unused by config.json and the virtual-key template. The v2.9.0/v2.9.1
 * constraints this deployment already satisfies still hold: no `passthrough`
 * policy, no `batch_s3_config`/Bedrock S3 use, no `server.base_path`, and
 * `client.allowed_origins` is the exact public origin. Provider and stream
 * changes are compatibility fixes; note the Anthropic chat stream now returns
 * `stop_reason: stop_sequence` when a custom stop sequence matches instead of
 * `end_turn`, and with `disable_content_logging: true` failed-request log rows
 * now keep a trimmed provider error message capped at 2 KB (plus type, code,
 * status, provider and model) instead of dropping it; raw bodies, `param` and
 * the wrapped error are dropped, but a provider message can quote request
 * content. That trade-off is called out in the PR.
 *
 * **Rollback.** Dropping back to the v2.9.1 digest still works:
 * `ValidateUnknownMigrations` remains `false` by default at v2.9.2
 * (`framework/migrator/migrator.go`, unchanged between tags), so a v2.9.1
 * binary does not refuse a ledger ahead of its list and ignores columns and
 * tables it does not know. Every new column is nullable or has a default;
 * v2.9.1 simply ignores the new pricing/config columns, the new log-store
 * `inc_number` columns and the concurrent indexes. The MCP tables are empty so
 * their columns carry no data, and the values written into the new nullable
 * pricing columns (regional uplift/deferred rates) are data this v2.9.1 did not
 * read. The RDS snapshot remains the rollback of last resort for a schema move,
 * per the plan's upgrade procedure.
 *
 * ## Why v2.10.0, and what was compared
 *
 * v2.9.2 -> v2.10.0 is one tag, with no intermediate `transports/v*` tag:
 * `git ls-remote --tags https://github.com/maximhq/bifrost.git
 * 'refs/tags/transports/v*'` sorted numerically puts v2.9.2 immediately before
 * v2.10.0, and v2.10.0 is the newest on 2026-12-29. The bump is for the
 * v2.10.0 fixes and hardening this deployment wants: Go 1.27.5 and upgraded
 * pgx, x/net, go-jose, pion, grpc-gateway and OpenTelemetry exporters; Claude
 * redacted thinking surviving replay through Bedrock Converse, Chat and the
 * Bedrock invoke routes; the Bedrock GPT custom-tool conversion fixes; the
 * config.json virtual-key rotation fix so a removed env or vault reference no
 * longer stops boot; and config/datasheet reloads from the config store so a
 * change saved by another process applies without a restart. The behavior
 * changes in the release line are either inactive here or client-shaped:
 * safeguard thresholds are inactive because `config.json` configures no
 * safeguards; Agent Gateway SigV4, Vertex decisions, Azure Claude file store,
 * ChatGPT passthrough exclusion, OTel metrics batch size and the Typesafe
 * listing have no configured provider or caller in this repo; the Typesafe
 * change only drops the built-in Jev catalog for the Typesafe provider, while
 * `/handlers/inference.go` is byte-identical between the tags; and Azure
 * Claude file storage is header-gated. Failed or cancelled requests served
 * through a deployment alias now price partial usage with the resolved model
 * instead of $0, which can raise the logged cost of a cancelled call.
 *
 * **Migrations, reviewed migration by migration.** 1 new config-store
 * migration and 0 new log-store migrations, read from
 * `framework/configstore/migrations.go` and
 * `framework/logstore/migrations.go` at both tags. No existing migration was
 * removed or renumbered (the v2.9.2 config-store step list is preserved in the
 * same order with the new step appended, and `framework/logstore/migrations.go`,
 * `framework/queue/sqlmigrations.go` and `framework/migrator/migrator.go` are
 * byte-identical between the tags).
 *
 * The config-store addition is `add_safeguard_threshold_columns`: it adds
 * nullable `config_client.safeguards_classifier_threshold` and
 * `safeguards_reviewer_threshold`. Existing rows take NULL, which reviews at
 * the default of 50; the columns are additive, not a rewrite, and its rollback
 * drops only those two columns. It bounds its ACCESS EXCLUSIVE lock wait with
 * the standard migration lock timeout and touches no lock table. This
 * deployment's `config_client` row exists because it stores the client
 * configuration, so the two columns are added to a populated table, but both
 * stay NULL and are ignored unless safeguards are configured (they are not in
 * `config.json`); no row is rewritten or removed.
 *
 * **Config schema.** The injected `config.json` is still valid at v2.10.0.
 * Validating with ajv draft 2019-09 (formats off) gives the identical single
 * result at v2.9.2 and v2.10.0: the pre-existing upstream gap that
 * `$defs/provider_with_bedrock_config` does not `$ref` `prompt_cache`, while
 * the loader parses the field into `ProviderConfig.PromptCache`; it is not a
 * v2.10.0 regression. No key this config sets was removed or renamed. The
 * schema diff adds `client.safeguards_classifier_threshold`,
 * `client.safeguards_reviewer_threshold`, `metrics_max_export_batch_size`,
 * `providers.openai.openai_config.exclude_chatgpt_passthrough_from_limits`,
 * Datadog audit connectors and a shared `$defs/aws_sigv4_config` (plus an
 * Agent Gateway allOf rearrangement); the removed property paths are only that
 * AWS SigV4 `$ref` move and the Agent Gateway allOf rearrangement, none of
 * which this config uses. `$defs/prompt_cache`,
 * `$defs/cache_control_injection_point` and `$defs/network_config` are
 * byte-identical. No `config.json` change is required.
 *
 * **Breaking-change audit.** The v2.10.0 breaking-change notes do not block
 * this deployment: PostgreSQL `verify-ca` hostname checking does not apply
 * because both stores use `ssl_mode: "require"`; native Go plugins are not
 * used; the Go SDK signature and interface changes do not apply to this
 * TypeScript repo's HTTP callers; the Typesafe model-listing change does not
 * apply because no Typesafe provider or `/typesafe` caller is configured; Agent
 * Card URL query forwarding has no Agent Gateway registration here; and the
 * safeguard threshold defaults do not apply because no safeguards classifier or
 * reviewer is configured. Two client-facing response-shape changes are worth
 * naming for harnesses that use them through the gateway: on `/v1/responses`
 * every Claude host now returns each thinking block as its own reasoning item
 * with the text in `summary` and the signature in `encrypted_content`, and
 * streaming custom tool input can arrive in several delta events that a client
 * must concatenate. Neither changes this repo's management API callers or
 * config, and both are upstream wire compatibility changes for the harnesses
 * that use those routes; the Bedrock, Kimi, Ergo, Claude and pricing fixes
 * reach the models in `config.json`.
 *
 * **Rollback.** Dropping back to the v2.9.2 digest still works:
 * `ValidateUnknownMigrations` remains `false` by default at v2.10.0
 * (`framework/migrator/migrator.go`, unchanged between tags), so a v2.9.2
 * binary does not refuse a ledger ahead of its list and ignores columns it does
 * not know. The only new columns are the two nullable `config_client`
 * thresholds; v2.9.2 ignores them, and nothing writes them unless someone tunes
 * safeguards. The RDS snapshot remains the rollback of last resort for a
 * schema move, per the plan's upgrade procedure.
 */
export const BIFROST_UPSTREAM_DIGEST =
  "sha256:b10c0e416b5f893f12e9349bd6468cb9e98fd9c2ca24fdeaa1799c6c117b47fc";

/**
 * The repository, with tag immutability on.
 *
 * Immutable tags are the point of mirroring: once `bifrost:v2.10.0` is here it
 * cannot be repointed at different content. The mirror workflow skips a push
 * when the tag already exists, because an immutable repository rejects a
 * re-push and the workflow runs on every workbench change rather than only on
 * a digest bump.
 *
 * No lifecycle policy yet. This is one image per release and the account is
 * the developer inner loop; a "keep the last N" policy is a one-line addition
 * when the count is actually a problem.
 */
export const createBifrostRepository = (args: { provider: aws.Provider }) =>
  new aws.ecr.Repository(
    "bifrostRepository",
    {
      name: BIFROST_REPOSITORY_NAME,
      imageTagMutability: "IMMUTABLE",
      forceDelete: false,
    },
    { provider: args.provider },
  );
