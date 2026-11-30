---
title: Airbyte Credential Exposure
date: 2026-11-20
source: https://goodparty.clickup.com/90132012119/v/dc/2ky4jq2q-20493/2ky4jq2q-207733
---

# Airbyte Credential Exposure

## Lessons

- Storing the value a vendor's API returned for a credential without a test call that returns 200 replaces the working secret with a record identifier and breaks every feature that vendor backs, from the moment the new value reaches a task until someone sends the real token (BallotReady key replaced by a `gid://ballot-factory/...` record ID in `GP_API_PROD`).
- Connecting an ingestion service with the application database's master user, or with a long-lived SSH key to the jump box, turns one vendor's breach of that connection into access to every system the credential reaches (Airbyte's destinations holding `gpuser` on the gp-api prod DB).
- Storing a vendor's credentials in a hosted third-party ingestion service instead of our own secrets store puts all of them in reach of an external breach and forces a rotation across every consumer at once (Airbyte Cloud org credentials, 23 systems).
- Reading a credential only when a task starts makes a rotated secret invisible to the tasks already running and forces a redeploy that an empty commit cannot confirm, which stretches the outage until a release train happens to carry the new value (gp-api on `GP_API_PROD`, omni #3977 and #3978).

## Post-mortem

_Draft started 2026-11-20. Items marked TBD still need data._

### Overview

**Ticket:** [DATA-2836](https://goodparty.clickup.com/t/90132012119/DATA-2836) (incident) · [ENG-11721](https://goodparty.clickup.com/t/90132012119/ENG-11721) (BallotReady outage) · [Tracker](https://goodparty.clickup.com/90132012119/v/dc/2ky4jq2q-179253/2ky4jq2q-207073)

**Scope:** credentials we stored in Airbyte were exposed in Airbyte's 2026-11-16 breach. Rotating them caused a prod outage of BallotReady-backed features. The metrics below are for that outage.

| Users Impacted | TBD |
| ---| --- |
| Impact Duration | 3h07m |
| Time to Detect | 1h43m |
| Time to Resolve | 1h24m |

### Participants

*   The incident lead
*   A teammate who relayed the vendor notice
*   A second engineer
*   Six owners who picked up systems in parallel

### Timeline

| Time (UTC) | Event |
| ---| --- |
| 2026-11-16 (time TBD) | Airbyte detects unauthorized access to its systems, takes Airbyte Cloud offline |
| 2026-11-20 03:14PM | A teammate posts Airbyte's notice in #incident-airbyte-breach: credentials stored in our org were impacted |
| 2026-11-20 03:17PM | That teammate asks the incident lead to take over and keep a per-system inventory |
| 2026-11-20 03:21PM | Tracker doc created; owners pick up systems in parallel (the incident lead and six system owners) |
| 2026-11-20 03:28PM | The incident lead flags that Airbyte reached the gp-api prod DB as master user `gpuser` through the jump box |
| 2026-11-20 05:36PM | Prod gp-api tasks start on a normal release, holding the old BallotReady key |
| 2026-11-20 06:55PM | `GP_API_PROD` updated with the value received from BallotReady (later found to be the key's record ID, not the token) |
| 2026-11-20 08:00PM | BallotReady rejects the old key; prod `GET /v1/elections/race-by-position` starts returning 500 (approximate) |
| 2026-11-20 09:19PM | Release train E2E fails on dev from the same 500s; prod promotion skipped |
| 2026-11-20 09:38PM | A second engineer opens [PR #3977](https://github.com/thegoodparty/omni/pull/3977) (empty commit) to redeploy gp-api on the new secret |
| 2026-11-20 09:43PM | Grafana route-errors alert fires; ENG-11721 filed with BallotReady 401s in the logs |
| 2026-11-20 (time TBD) | The incident lead tests the stored value against BallotReady: 401 in every format. It decodes to `gid://ballot-factory/...`, a record ID. BallotReady sends the real token; it returns 200 and is stored in `GP_API_PROD` and `GP_API_DEV` |
| 2026-11-20 10:45PM | The incident lead opens [PR #3978](https://github.com/thegoodparty/omni/pull/3978) (empty commit); its preview returns 200 and E2E passes |
| 2026-11-20 10:52PM | Release train for [PR #3964](https://github.com/thegoodparty/omni/pull/3964) deploys dev gp-api, which loads the corrected key |
| 2026-11-20 10:55PM | PR #3978 merged, PR #3977 closed |
| 2026-11-20 11:07PM | Same train promotes gp-api to prod; prod loads the corrected key and the outage ends |
| 2026-11-20 11:46PM | `race-by-position` confirmed 200 on dev and prod |

### Root Cause Analysis - [Five Whys](https://en.wikipedia.org/wiki/Five_whys)

1. **Why did we have to revoke and rotate every credential across 23 systems?** On 2026-11-20 Airbyte told us that unauthorized access to its systems, starting 2026-11-16, impacted credentials stored in our org, and asked us to rotate all of them and review access logs back to 2026-11-16.
2. **Why did one vendor breach expose so much?** Airbyte held long-lived credentials for every source and destination, several with broad access: the prod app DB master user, a jump-box SSH key, vendor API keys, S3 IAM keys and Google OAuth grants.
3. **Why were they broad and long-lived?** We have no least-privilege or rotation rule for integration credentials. Each was set up with whatever worked and left in place.
4. **Why did rotation take a full day and cause a prod outage?** We have no inventory of where each credential is stored and what reads it. Consumers were found by hand (Airflow, gp-api secrets, unused Databricks copies), and nothing required testing a new credential before storing it. The BallotReady key's record ID was stored instead of its token, and prod lost BallotReady features for about 3 hours.
5. **Why is there no inventory or runbook?** Integration credentials have no owner. Whoever builds an integration creates and stores its credential, and nothing tracks it afterward.

### Recommended Actions

1. **Move ingestion off Airbyte Cloud** so source credentials stay in our own infrastructure. Open a ticket to choose between:
    *   **Self-hosted Airbyte** in our AWS account, with credentials in our own secrets store.
    *   **Our own pipelines in Airflow**, as already done for BallotReady and L2. Each must cover incrementality, fail-safe behavior, run reporting, recovery and backfill, backups, and third-party SDKs.
2. **Add a credential inventory and rotation runbook** listing, for each credential, where it is stored, what reads it, and how to restart its consumers. Make "test call returns 200" a required step before storing a new credential and before revoking the old one. Start from the [tracker](https://goodparty.clickup.com/90132012119/v/dc/2ky4jq2q-179253/2ky4jq2q-207073) inventory.
3. **Use least-privilege credentials for every source we bring back:** a read-only DB user instead of `gpuser`, no SSH access to the jump box, and per-integration vendor keys where the vendor allows it.
