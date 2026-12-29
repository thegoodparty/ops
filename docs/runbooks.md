# Runbooks

Each entry answers one alarm or one failure whose steps are not obvious, usually
within the hour it first fires. An entry that has never been run is a guess with
a heading, so the ones marked **rehearsed** have been walked through at least
once and say when.

- [Google Workspace → Identity Center group sync: credentials](./google-group-sync-credentials.md) — the manual Google setup, the service-account key, the secret and its 90-day rotation.
- [GCP phase 0: the deploy identity for Pulumi in `ops`](./gcp-phase-0-runbook.md) — the two Google Cloud projects, the workload identity pool and provider, the deploy service account and its binding, the two repository variables, the probe result and the undo sequence. **Performed** 2026-12-07; no alarm of its own, but it is what `deploy-gcp` fails against when its credential breaks.
- [The Foundry (Azure) fallback](#the-foundry-azure-fallback-making-it-usable-rotating-it-and-putting-it-back) — swapping the sentinel for a real credential, the `--force-new-deployment` rotation, the network allowlist re-pin, and the hand-minted key the fallback actually uses. Below; no alarm of its own.
- [A role assignment was written by the deploy service principal](#a-role-assignment-was-written-by-the-deploy-service-principal) — the Foundry `roleAssignments/write` Activity Log alert: the one-time OTP verification that has to happen **before** the first apply, what a legitimate write looks like, and how to prove the `caller` filter matches. Below; its alarm is `foundry-role-assignment-write`.

---

## The Bifrost reconciler is not converging

**Alarm:** `bifrost-vk-janitor-not-converging` (`deploy-workbench/bifrost-vk-janitor.ts`).
**Metric:** `AWS/Lambda` `Errors`, `Sum` over three consecutive five-minute periods, threshold 1.
**Email:** the `bifrost-vk-janitor-not-converging` SNS topic, subscribed to `aws-workbench@goodparty.org`.

**What it means.** The `bifrost-vk-janitor` Lambda has failed three scheduled
runs in a row, so for at least fifteen minutes it has not converged either the
gateway's live configuration or the governance of the virtual keys whose owners
are still in the `Engineers` group. Nothing has broken yet; what has broken is
the assurance that what Bifrost serves matches what the repo says. A run fails
by throwing a `JanitorFailure`, so the alarm counts the runs, not the changes:
**three failures means three attempts that got nowhere, which usually means one
cause repeating**, not three things going wrong.

**What it does not mean.** It is not the alarm for a *throttled* invoke. A
`TooManyRequestsException` (429) is a scheduling collision between the five-
minute rule and the deploy's invoke, the deploy's poll retries it, and the plan
keeps the two signals separate (`docs/bifrost-reconciler.md`, the
`reservedConcurrentExecutions` section). A throttle is not counted by this
alarm, and a run that never started is not a run that failed.

### 1. Confirm it is real, and read the last failure

```sh
aws cloudwatch get-metric-statistics \
  --namespace AWS/Lambda --metric-name Errors \
  --dimensions Name=FunctionName,Value=bifrost-vk-janitor \
  --start-time "$(date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Sum --region us-west-2
```

Three consecutive nonzero periods confirm the alarm. Then read the failure
itself — the handler rethrows the real error, so the log line names a stage:

```sh
aws logs tail /aws/lambda/bifrost-vk-janitor --since 1h --region us-west-2
```

The `JanitorFailure` message carries a machine-readable code and a human
sentence, and each code points at a different cause:

| Where the log says | What it means | Where to look |
|---|---|---|
| `membership-unavailable` | the cross-account read to the management account failed ("could not assume the directory role") | the `bifrost-vk-reader` trust in `deploy/components/bifrost-vk-reader.ts` and this function's role |
| `gateway-unavailable` | the setup token could not be read ("could not read the setup token") | `BIFROST_SETUP_TOKEN` in the `bifrost/gateway` secret |
| `desired-state-unavailable` | a governance document, `/bifrost/config` or `/bifrost/model-metadata-overrides` is absent or unreadable | `aws ssm get-parameter --name /bifrost/governance-overrides` (and `... --name /bifrost/model-metadata-overrides`); a bad *parse* is a red `deploy-workbench` run, not this alarm, so suspect a **deleted** parameter |
| `config-unavailable` | the gateway's live config, or one served model's catalog row, could not be read — including a read abandoned at the run's shared clock | the gateway call section below |
| `convergence-failed` | everything was read, and a write or the convergence itself failed | the gateway call section below, then `vk-janitor-core.ts` |
| `pricing-sync-failed` | a `deploy-workbench` apply forced a pricing sync and the gateway refused it | the gateway call section below, then `POST /api/pricing/force-sync` by hand (`bifrost-gateway.md`, "Model metadata and pricing freshness") |
| `metadata-unavailable` | a committed model-metadata entry's datasheet row could not be read | the gateway call section below; the model and the route are in the reconciler log line |
| `metadata-override-failed` | a `PUT` or `DELETE` on `/api/models/datasheet/overrides` was refused, so a model is still served without the values this deployment asserts. **The message names the model** | check the image is `v2.7.0` or later (the pin is `v2.10.0`; `deploy-workbench/bifrost-image.ts`; the route does not exist below `v2.6.0`), then the gateway call section below. `GET /api/models/datasheet?overridden_only=true` shows what the gateway holds |
| `metadata-deadline` | the metadata half ran out of the run's shared budget (`GATEWAY_HALVES_BUDGET_MS`, armed at handler entry and shortened by Lambda's own remaining time) | check gateway latency, then `GET /api/models/datasheet?overridden_only=true`. A run that reaches this with an empty document means an earlier phase (revocation, governance, config) spent the clock, so check those first |

A bare pricing row is **not** in that table: it is a state outside this
repository, so it does not fail the run and does not hold this alarm open. It has
its own alarm, below.

### 2. The two causes that are not this alarm's fault

- **The gateway task is not running.** A stopped or hot-looping task makes every
  run fail identically. Check the service before touching the reconciler:
  `aws ecs describe-services --cluster bifrost --services bifrost --region us-west-2`.
  If the task is down, fix that; the alarm clears on the next successful run.
- **A parameter was deleted out of band.** Pulumi writes both governance
  parameters on every apply, so the durable fix is a redeploy, not a console
  edit: a console edit is overwritten by the next apply (`deploy-workbench/bifrost/governance-overrides.json`
  says so in its own comment).

### 3. What this alarm is not allowed to do

**Do not disable or raise the alarm to clear it.** Nothing in this design
disables the reconciler automatically (decision 15 of
`docs/bifrost-reconciler.md`), and the alarm is the only thing watching a job
that runs unattended every five minutes. If it is firing because a change was
bad, the fix is to revert the change — reverting the committed file converges
the running task back within one interval, which is success criterion 6 of that
plan.

**Do not widen the reconciler's permissions to make a run pass.** The
reconciler can never grant access: it applies desired state to keys that already
exist and creates none (criterion 8, decision 7). A run that fails on a
permission boundary is describing that invariant working, and the answer is to
fix the read it needs, not to hand it a write.

### 4. Escalate

If the cause is not in the table above, or three more runs fail after a
redeploy, this is a gateway or a cross-account problem rather than a reconciler
problem. `docs/bifrost-reconciler.md` records the design and its decisions, and
`docs/bifrost-virtual-keys.md` records what the keys are for. Both are the
places a fix belongs; this entry is the triage.

**Status:** not rehearsed. Written with step 6, which built the alarm, so the
steps above have been read against the code but not yet run against a real
failure.

---

## The reconciler reports a bare model

**Alarm:** `bifrost-vk-janitor-pricing-bare` (metric
`Bifrost/Reconciler/ServedModelsBare`, from the reconciler's
`bifrost-pricing-bare` marker line — the same run logs
`bifrost-pricing-refresh` with the counts and ids).

A served model has no context window and no price in Bifrost's model catalog, so
`/v1/models` lists it **bare**, `gp-pi` falls back to its own defaults (128K, $0),
and every request on that model logs at $0. The reconciler reports it and keeps
running: this is a gap in a table outside this repository, not a failure of the
reconciler, so it gets its own alarm rather than holding
`bifrost-vk-janitor-not-converging` open for as long as the gap lasts.

**The alarm is on six consecutive five-minute periods**, half an hour of the same
gap, so a single tick — or a datasheet that is mid-publish — is not a page.

1. Read the last line that carries the ids and the rows:
   `aws logs tail /aws/lambda/bifrost-vk-janitor --since 1h --region us-west-2`
   and look for `bifrost-pricing-bare` (the alarm's marker, with `bareAfter`,
   `ids` and `sources`) and the `"event":"bifrost-pricing-refresh"` line it
   follows, which is the run summary. `bareAfter` is how many served ids are
   affected, `ids` is what `/v1/models` shows, and `sources` is the datasheet
   row whose absence caused it.
2. Check the datasheet itself: `https://getbifrost.ai/datasheet` for the entry
   named in `sources`, and try it with a cache-busting query — a stale CDN edge
   answers the old body, and `force-sync` cannot tell that apart from a row that
   does not exist (`bifrost-gateway.md`, "Model metadata and pricing freshness").
3. The run's own pull already happened, so a manual `POST /api/pricing/force-sync`
   is only worth trying when step 2 shows the row and step 1 shows the gateway
   without it.
4. The three outcomes, in order of preference: upstream publishes the row (nothing
   to do here), the model leaves the workbench set (`bifrost/config.json`), or —
   while waiting — the reconciler asserts the values itself from
   `bifrost/model-metadata-overrides.json` with `is_custom: true`, which is the
   supported way to serve a model the datasheet does not describe.
5. To remove an assertion, deleting its entry is not enough: the stored override
   keeps applying. Move the target to the document's `retired` list
   (`{ provider, model, mode, reason }`) in the same PR. The reconciler deletes
   every stored override on a named target and logs `retired`; any other override
   is left alone, on purpose.

**Do not** silence this alarm to clear it. A bare model is a wrong price on every
request on it, and the ids in the log line are the fix.

---

## The Bifrost gateway is saturated or not serving

**Alarms:** `bifrost-gateway-cpu-saturation`, `bifrost-gateway-memory-pressure`,
`bifrost-gateway-alb-5xx`, `bifrost-gateway-no-running-task`, all in
`deploy-workbench/alarms.ts`.
**Email:** the `bifrost-gateway-health` SNS topic, subscribed to
`aws-workbench@goodparty.org`.

Four alarms, one topic, because they are four ways of answering the same
question — is the gateway serving? — and the triage below is the same until step
3. Which one fired tells you where to start, so start there.

| Alarm | What it counted | Where to look first |
|---|---|---|
| `bifrost-gateway-cpu-saturation` | `AWS/ECS` `CPUUtilization`, `Maximum` ≥ 90% in 3 of the last 6 five-minute periods | step 1 |
| `bifrost-gateway-memory-pressure` | `AWS/ECS` `MemoryUtilization`, `Maximum` ≥ 85% in all of the last 6 | step 2 |
| `bifrost-gateway-alb-5xx` | `AWS/ApplicationELB` `HTTPCode_ELB_5XX_Count` ≥ 30 in one five-minute period | step 3 |
| `bifrost-gateway-no-running-task` | `ECS/ContainerInsights` `RunningTaskCount` < 1, or unpublished, for 4 consecutive periods | step 4 |

### 1. CPU saturation: requests are queueing inside the task

Sustained pinning, not a spike: the alarm needs fifteen of the last thirty
minutes above 90%, so it does not fire on the normal densification bursts that
have always been single five-minute buckets.

```sh
aws cloudwatch get-metric-statistics \
  --namespace AWS/ECS --metric-name CPUUtilization \
  --dimensions Name=ServiceName,Value=bifrost Name=ClusterName,Value=bifrost \
  --start-time "$(date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Maximum Average --region us-west-2
```

Then find out *who*, from the container's own log group:

```sh
aws logs tail /aws/ecs/bifrost --since 1h --region us-west-2
```

Bifrost logs the request shape (model, tokens, duration), so a single caller
dominating the window is visible there. If it is one caller, throttle or ask
them to back off. If it is everyone, the task is undersized: raise `TASK_CPU`
(and `BIFROST_CONTAINER_CPU` with it) in `deploy-workbench/ecs.ts`. That is a
PR, not a console change — the task definition is Pulumi's.

**Do not raise the alarm's threshold to make it quiet.** The alarm measures the
state users feel. A rescued threshold means the next incident is silent, which
is the exact failure this alarm was built to end.

### 2. Memory pressure: a leak, not load

The threshold is 85% held for the whole thirty minutes, and normal operation is
under a third of that, so a reading this high is not traffic. Graph 24 hours to
tell a climb from a step:

```sh
aws cloudwatch get-metric-statistics \
  --namespace AWS/ECS --metric-name MemoryUtilization \
  --dimensions Name=ServiceName,Value=bifrost Name=ClusterName,Value=bifrost \
  --start-time "$(date -u -d '-24 hours' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 900 --statistics Maximum --region us-west-2
```

A steady climb is a leak: restarting the task reclaims the memory and buys time,
but the fix is in Bifrost, and a restart is a short outage
(`DEPLOYMENT_MINIMUM_HEALTHY_PERCENT` is 0, so a deploy stops the task before it
starts the replacement). A step that holds is a cache that grew and is not
shrinking; that is worth watching, not necessarily worth acting on. Raising
`TASK_MEMORY` hides either. **Do not** — find out which one it is first.

### 3. ALB-generated 5XX: the shape every outage here has had

This is the alarm that catches the failure where the application logs nothing.
`HTTPCode_ELB_5XX_Count` counts responses the **load balancer** generated —
it gave up on the task — while `HTTPCode_Target_5XX_Count` stays at zero
because Bifrost never returned an error. Thirty in five minutes is above every
routine deploy's stop-before-start gap, so unless a deploy is in flight this is
real.

Check, in this order:

1. **Was a deploy or task replacement in flight?** `gh run list --workflow=deploy-workbench.yml --limit 5`.
   A deploy's 503 gap is by design and lands well under 30.
2. **Was the task pinned?** The CPU alarm above answers this directly; if
   `CPUUtilization` reached 100% in the same five minutes, this is step 1's
   problem and the 5XX is its symptom.
3. **Was the task running?** If `bifrost-gateway-no-running-task` fired too, go
   to step 4 — the 5XX is that outage.
4. Otherwise the container's log group around the burst:
   `aws logs tail /aws/ecs/bifrost --since 30m --region us-west-2`.

A `504` instead of `503` means the task accepted the connection and did not
answer in time, which is saturation rather than absence. `HTTPCode_ELB_504_Count`
is zero across this gateway's whole history, so seeing one is new information
and worth saying so in the incident.

### 4. No running task

Twenty minutes with no task, or no `RunningTaskCount` datapoint at all. Both
mean the same thing: nothing is registered behind the load balancer and every
caller is getting a 503. The window is more than twice the longest deploy gap
measured over 47 deploys — one or two five-minute buckets, 8 minutes continuous
at one-minute resolution — so a normal merge cannot have caused it.

```sh
aws ecs describe-services --cluster bifrost --services bifrost --region us-west-2 \
  --query 'services[0].{desired:desiredCount,running:runningCount,pending:pendingCount,events:events[0:10]}'
```

Read `events[]`. The deployment circuit breaker rolls back a revision that
cannot become healthy, so a service stuck here is usually a task that starts and
then dies — the events name the stopped reason, and the container's log group
has the last words before it went. The one case with no events at all is a
service that was scaled to zero by hand, which the deploy pipeline will not have
done: check `git log` on `deploy-workbench/ecs.ts` before assuming a bug.

A three-hour version of this happened on 2026-10-26 and nothing paged; that
outage is why this alarm exists.

**Status:** not rehearsed. Written with the alarms, so the commands above were
checked against the account but have not yet been run against a real firing.

---

## The Bifrost usage export is failing or has stopped running

**Alarms:** `bifrost-usage-export-failed` and `bifrost-usage-export-never-ran`
(`deploy-workbench/usage-export.ts`).
**Metrics:** `AWS/Lambda` `Errors` (one five-minute period, threshold 1) and
`Invocations` (one **one-day** period, `LessThanThreshold` 1, missing data
treated as breaching). Both publish to the `bifrost-usage-export-alerts` topic,
subscribed to `aws-workbench@goodparty.org`.

**What it means.** The export Lambda reads the gateway's `logs` table and writes
one Parquet object per run for the finance mart. `-failed` means a run started
and threw; `-never-ran` means a day passed with no invocation at all, which is a
different failure: a disabled or deleted rule, a schedule expression that
stopped matching, or a function removed by a bad apply.

**The two are separate on purpose.** `Errors` publishes nothing when a function
is never invoked, so `-failed` is structurally blind to a dead job. Do not
"simplify" the pair into one alarm.

### 1. Which alarm, and when

- **`-never-ran` fires up to a day late.** One day is the alarm's period, so it
  cannot evaluate a day until that day closes. A missed 09:00 run is noticed at
  the earliest the following night. That lag is accepted; if it ever needs to be
  tighter, the answer is a heartbeat metric, not a shorter period.
- **Expect one `-never-ran` page on the day this stack is first applied.** The
  function exists from the apply, nothing invokes it until the 09:00 rule fires,
  and `treatMissingData: breaching` reads that first empty day as a failure. It
  is a false page with a known cause, and it clears itself after the first run.
  Do not "fix" it with `notBreaching`, which would blind the alarm to a deleted
  function for good; if it becomes annoying, the fix is to acknowledge it once
  or to have the deploy invoke the export after the bootstrap provisions.
- **`-never-ran` does not mean the monthly run is due.** The daily rule is
  expected every day. The 90-day run on the 1st is additional.
- **A missed monthly run is not alarmed on its own, and that is an accepted
  gap.** Both
  alarms are per function, so a day whose daily run succeeded looks healthy even
  if the 09:30 monthly run never fired. A monthly run that *threw* raises
  `-failed`, so the uncovered case is a monthly rule that stopped firing while
  the daily one kept working. If you are debugging "the 90-day window has not run
  since a certain date", check the rule before the code:

  ```sh
  aws events list-rules --region us-west-2 \
    --query "Rules[?Name=='bifrost-usage-export-monthly'].{name:Name,schedule:ScheduleExpression,state:State}"
  ```

```sh
aws cloudwatch describe-alarms --region us-west-2 \
  --alarm-name-prefix bifrost-usage-export \
  --query 'MetricAlarms[].{name:AlarmName,state:StateValue,reason:StateReason}'

aws events list-rules --region us-west-2 \
  --query "Rules[?starts_with(Name,'bifrost-usage-export')].{name:Name,schedule:ScheduleExpression,state:State}"
```

A rule whose `state` is `DISABLED` explains `-never-ran` completely.

### 2. The run itself

```sh
aws logs tail /aws/lambda/bifrost-usage-export --since 2d --region us-west-2
```

A successful run logs one line: the window, the row count, the byte count and
the object key. **It never logs a row**, so an absence of per-person data in that
log group is correct and not a sign of truncation.

The failures worth recognising:

- **`not a timestamptz` / `not a decimal`** — a column type changed under the
  export. The value is in the message; the fix is on this side, in
  `deploy-workbench/bifrost/usage-export-core.ts`.
- **`secret ... has no non-empty password`** — the bootstrap has not run, or its
  secret was cleared. See section 4.
- **`AccessDenied` on `s3:PutObject`** — the function's role or the bucket policy
  was edited. The policy admits a role in the **management** account by
  `aws:PrincipalArn`; a role in this account is the wrong one.
- **`password authentication failed for user "bifrost_usage_export"`** — the
  secret and the database disagree. Usually a rotated secret with no matching
  `ALTER ROLE`; see section 4.

### 3. Did anything land?

```sh
aws s3api list-objects-v2 --bucket goodparty-workbench-bifrost-usage \
  --prefix bifrost/logs/ --region us-west-2 \
  --query 'reverse(sort_by(Contents,&LastModified))[0:5].{key:Key,size:Size,when:LastModified}'
```

One object per run, named for the run instant, none overwritten. A gap is a
missed run; a zero-byte object would be a bug, because an empty window writes a
valid empty Parquet file rather than nothing.

### 4. Rotation, and the bootstrap

The export's password lives in `bifrost/usage-export`, written by the bootstrap
Lambda. The deploy invokes that function after every apply and it **no-ops** once
the secret holds a password, so a deploy cannot rotate a working credential.

To rotate deliberately:

1. If the bootstrap's resource has already been removed, restore it (`git revert`
   the PR that removed it) and run `Deploy workbench` once. The secret still holds
   a password, so this provisions nothing.
2. Clear the password, keeping the container: `aws secretsmanager put-secret-value
   --secret-id bifrost/usage-export --secret-string '{}' --region us-west-2`.
   This needs Secrets Manager write in this account, which is `/breakglass` plus an
   approval in `#sensitive-access-requests`.
3. Run `Deploy workbench`. The step sees no password, generates one, alters the
   role and writes it.
4. Confirm the next scheduled run succeeds, then remove the bootstrap again with
   the same PR that removed it the first time.

Do not force-delete the secret: Pulumi owns the container, and a missing one makes
the next refresh recreate it empty.

**Status:** not rehearsed. Written with the alarms; the commands were checked
against the account but have not been run against a real firing.

---

## The Foundry (Azure) fallback: making it usable, rotating it, and putting it back

**No alarm of its own.** This is the procedure for the second provider on the
Bifrost gateway — Microsoft Foundry on Azure — and it is here because the
provider shipped **configured and deliberately unreachable**: it is in
`deploy-workbench/bifrost/config.json`, its credential is the sentinel
`PLACEHOLDER-not-a-credential` in `bifrost/gateway`, and no managed virtual key
may name it. Four operations live here, in the order somebody would need them:

**Amended 2026-12-15.** The engineer made the Azure provider a managed one:
`vk-mint-template.json` now carries an `azure` entry
(`allowed_models: ["Microsoft-Decision-1.1"]`, `key_ids: ["*"]`,
`budgets: [{ "max_limit": 100, "reset_duration": "1M" }]`) for every
Lambda-managed key, and `UNMANAGED_PROVIDERS` is empty. `Microsoft-Decision-1.1`
is the model name clients name; the Azure deployment serving it is
`decision-1-1` (Azure rejects `Microsoft` as a reserved word in a resource
name), and the gateway key aliases the model name to that deployment wire id.
The old hand-minted-key procedure below is kept for an on-call key outside the
janitor (the description below says why), and its model name is still
`Microsoft-Decision-1.1`; the sentinel swap, rotation and EIP re-pin steps are
unchanged.

**Amended 2026-12-16 — a second decisions deployment, `gpt-6-luna`.** The
`azure` entry's `allowed_models` is now
`["Microsoft-Decision-1.1", "gpt-6-luna-decisions"]` (budgets unchanged:
`$100/month`). `gpt-6-luna` is the only model Microsoft's Decisions API
supports; the Azure deployment is `gpt-6-luna`, served on the gateway under
`gpt-6-luna-decisions` (a name pi's catalogue knows only as a classifier) with
`gpt-6-luna` as the alias `model_name`, and format `OpenAI` and version
`2026-09-22`. Both deployments
answer the gateway's `/v1/decisions` route — `Microsoft-Decision-1.1` on Azure's
System One shape (`/providers/microsoft/v1/systemone`) and `gpt-6-luna` on
OpenAI's decisions shape (`/openai/v1/decisions`). Its 250,000 TPM `GlobalStandard`
quota allocation is **confirmed in Foundry** (2026-12-16), and standard-tier
deployments assume that allocation going forward (plan §3.2b, §10 item 7): no
quota caveat applies, and the `deploy-azure` apply creates the deployment when
`createDeployments` is on.

1. [Swap the sentinel for a real credential](#1-swap-the-sentinel-for-a-real-credential)
2. [Rotate the client secret](#2-rotate-the-client-secret)
3. [Re-pin the network allowlist](#3-re-pin-the-network-allowlist)
4. [Mint a hand-minted key and smoke-test the fallback](#4-mint-a-hand-minted-key-and-smoke-test-the-fallback)

Plan and reasoning: [`foundry-backup-provider.md`](./foundry-backup-provider.md).
The resource itself: `deploy-azure/` (stack `organization/azure/main`), the
account `goodparty-foundry` in `rg-foundry`. Both `vk-mint-template.json` and
`governance-overrides.json` decide which provider entries a managed key carries;
the validator refuses an entry naming a provider in `UNMANAGED_PROVIDERS` (empty
today), and the managed-key guard's call chain is owned in `.github/CODEOWNERS`.

**The account is reachable only from the gateway's NAT address.** Its network
ACL is `defaultAction: Deny` with one `ipRules` entry, filled from the
workbench stack's `natEgressIp` output. Every step below that expects a 401 or a
200 from Azure will get a **403 from the network layer** if the address moved
and nobody re-pinned it — so if a credential you know is right is refused, go to
step 3 before you go looking for a credential fault.

### 1. Swap the sentinel for a real credential

The credential is an Entra service principal (`AZURE_TENANT_ID`,
`AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`), stored in `bifrost/gateway`. The task
definition resolves those three into the gateway container's environment, and
`config.json` references them; the endpoint is a literal in `config.json` and is
not part of this.

**The app registration is the stack's, and the secret is not.** Since step 4c of
the plan the app registration, its service principal and its
`Foundry User` grant are `deploy-azure/runtime.ts`'s
(§7.1 item 14), so two of the three values come from the stack rather than from a
portal blade:

```sh
cd deploy-azure
pulumi stack select organization/azure/main
pulumi stack output foundryRuntimeClientId     # AZURE_CLIENT_ID
pulumi stack output foundryRuntimeTenantId     # AZURE_TENANT_ID
```

The third, `AZURE_CLIENT_SECRET`, exists nowhere in Pulumi state or in this
repository — deliberately (§7.2 of the plan). Mint it on the app registration the
stack created, and mint it as an **append** so an existing credential keeps
working until this one has been proven:

```sh
cd deploy-azure
CLIENT_ID="$(pulumi stack output foundryRuntimeClientId)"
az ad app credential reset --id "$CLIENT_ID" --display-name "bifrost-$(date +%Y%m%d)" --append
```

That prints `appId`, `password` and `tenant` — **the `password` is the secret and
it is shown once**. The CLI does not print the `keyId` of the credential it just
created (`keyId` is commented out of the command's own result, in
`_reset_credential`), so if you need the id — you do for step 2's rotation — read
it back from the list, newest first:

```sh
az ad app credential list --id "$CLIENT_ID" \
  --query 'sort_by(@, &endDateTime)[-1].{keyId:keyId,displayName:displayName,end:endDateTime}' -o table
```

**You need:** an AWS session that can write Secrets Manager in the workbench
account (`024901689212`), which `WorkbenchAccess` deliberately cannot — use
`/breakglass` in Slack first ([`sheriff.md`](./sheriff.md)). And the three
values above. The gateway's own management API is reachable at
`https://bifrost.workbench.goodparty.org`; steps 2 and 4 set `$GW` and `$TOKEN`
for it.

Write a mode-600 file with all three, and **only** those three:

```sh
umask 077
cat > ~/.azure-foundry.env <<'EOF'
AZURE_TENANT_ID=<tenant id>
AZURE_CLIENT_ID=<client id>
AZURE_CLIENT_SECRET=<client secret>
EOF
chmod 600 ~/.azure-foundry.env
```

Check what the script will do before it does it. `--dry-run` prints key names,
never values. **`--force` is required here, and that is the trap:** `collect_human`
skips any key already present when `FORCE == 0`, so against a `bifrost/gateway`
that already holds the sentinel the script reports `already set, keeping` three
times, writes nothing, and `--check` still passes — no signal at all that the
real credential was never stored:

```sh
cd deploy-workbench/bifrost
./fill-secrets.sh --env-file ~/.azure-foundry.env --force --dry-run
```

You should see all three on a `dry run: would write … to bifrost/gateway`
line. **If a key is missing from that line, stop**: it is in `HUMAN_KEYS` but
not in the `collect_human` call, which is the failure that pair of lists exists
to prevent, and nothing has been written. Then write it:

```sh
./fill-secrets.sh --env-file ~/.azure-foundry.env --force
```

`--force` also regenerates `BIFROST_ADMIN_PASSWORD`, `BIFROST_SETUP_TOKEN` and
`OAUTH2_PROXY_COOKIE_SECRET`, which is why the restart below is required rather
than merely advisable; step 2 explains the setup-token window that opens
between the write and the restart.

`fill-secrets.sh` fetches the existing secret and merges, so the five keys
already there are preserved. **Never** hand-write the secret with
`put-secret-value` unless you have read §9 step 6 of the plan and are happy
reproducing the merge: `put-secret-value` replaces the whole `SecretString`, and
a payload holding only the three `AZURE_*` keys would drop
`BIFROST_ENCRYPTION_KEY` — which loses every stored provider key with it.

Delete the file when you are done:

```sh
rm -f ~/.azure-foundry.env
```

**The write alone changes nothing that is running.** The gateway read the
credential when its task started, so the running task still holds the sentinel
(or the previous secret) until it restarts. Either wait for the next deploy, or
force it:

```sh
aws ecs update-service --cluster bifrost --service bifrost \
  --force-new-deployment --region us-west-2
```

Confirm, in this order:

```sh
# the task is running the new revision and the deployment settled
aws ecs describe-services --cluster bifrost --services bifrost --region us-west-2 \
  --query 'services[0].{desired:desiredCount,running:runningCount,deployments:deployments[].status}'

# the key is present in the secret by *name* (never print the value)
aws secretsmanager get-secret-value --secret-id bifrost/gateway --region us-west-2 \
  --query SecretString --output text | jq 'keys'
```

`--check` is the same assertion without reading values, and it now fails until
all three keys are present:

```sh
./fill-secrets.sh --check     # exit 0 and "Every required key is present."
```

The gateway log group should show a healthy boot and `azure` in the provider
list. Check the list explicitly, since it is the assertion that the provider
exists at all:

```sh
TOKEN=$(aws secretsmanager get-secret-value --secret-id bifrost/gateway \
  --region us-west-2 --query SecretString --output text | jq -r .BIFROST_SETUP_TOKEN)
GW=https://bifrost.workbench.goodparty.org
curl -sS "$GW/api/providers" -H "X-Bifrost-Setup-Token: $TOKEN" \
  | jq '.providers[] | select(.name == "azure") | {name, keys: [.keys[].name], models}'
```

A missing provider here, with a healthy
task, means the boot config did not move — check
`BIFROST_CONFIG_VERSION` on the running task
(`aws ecs describe-task-definition`) against
`deploy-workbench/bifrost/config.json`'s digest, and read the plan's
classification paragraph if they disagree. A provider present but with no
key means the `env.AZURE_*` references resolved to nothing, which is
the secret, not the file.

### 2. Rotate the client secret

**The trap, stated because it is the whole reason this step exists.** The
credential is read when the task starts. Rotating it in Entra changes no
`config.json`, moves no SSM parameter and registers no task revision, so the
running task keeps using the old value and **the first cold start after the
rotation is an outage with no deploy to blame**. There is no per-request
credential refresh for the Azure adapter at the pinned tag. So a rotation is
always two acts: write the new secret, then force the task.

1. In Entra, add the **new** client secret to the service principal. Keep the
   old one until step 4 passes with the new one — that overlap is the entire
   point of a client secret over an API key. **The app registration is Pulumi's
   since step 4c, and the secret is not**, so this is an append on the app the
   stack created; the stack does not see it and an apply does not revert it
   (`ignoreChanges: ["password"]`, plan §7.3). `$CLIENT_ID` is the value step 1
   read from `pulumi stack output foundryRuntimeClientId` — if this is a new
   shell, set it again. Note the `keyId` from the `credential list` command above:
   step 4 needs it to delete the right credential after a rotation that ran more
   than once.
2. Write the new value. `--force` is the only route that rewrites an existing
   key, and it is broader than it sounds: it regenerates
   `BIFROST_ADMIN_PASSWORD`, `BIFROST_SETUP_TOKEN` and
   `OAUTH2_PROXY_COOKIE_SECRET` too. Nothing breaks inference, and all three are
   re-read at container start, which the forced redeploy below provides —
   **but `BIFROST_SETUP_TOKEN` has a window.** The mint and the janitor read
   that token from the same secret and fail closed against a gateway holding
   the old one, so a janitor tick between the write and the redeploy can fail.
   That is a red alarm nobody has to act on; the janitor is idempotent and the
   next tick succeeds. Accept the failed tick rather than hand-editing the
   secret.

   ```sh
   cd deploy-workbench/bifrost
   umask 077
   cat > ~/.azure-foundry.env <<'EOF'
   AZURE_TENANT_ID=<tenant id>
   AZURE_CLIENT_ID=<client id>
   AZURE_CLIENT_SECRET=<new client secret>
   EOF
   chmod 600 ~/.azure-foundry.env
   ./fill-secrets.sh --env-file ~/.azure-foundry.env --force --dry-run   # check first
   ./fill-secrets.sh --env-file ~/.azure-foundry.env --force
   rm -f ~/.azure-foundry.env
   ```

   `--force` is not optional, and a rotation without it is the silent failure
   this whole step exists for: `collect_human` keeps an existing key when
   `FORCE == 0`, so the run reports `already set, keeping` and rewrites nothing
   while `--check` still passes.
3. Force the task:

```sh
aws ecs update-service --cluster bifrost --service bifrost \
  --force-new-deployment --region us-west-2
```

4. Call an Azure model through a hand-minted key (step 4) and confirm it
   succeeds. **Only then** delete the old secret in Entra, **by its `keyId`** —
   not "the oldest one":

   ```sh
   az ad app credential list --id "$CLIENT_ID" --query '[].{keyId:keyId,displayName:displayName,end:endDateTime}' -o table
   az ad app credential delete --id "$CLIENT_ID" --key-id <the old keyId>
   ```

If the smoke call fails with a 401, the running task did not restart: check
`deployments[].rolloutState` and the task's started-at time.

**This procedure is written, and it has never been run end to end here.** That
is worth saying in the rotation step rather than in a footnote, because the
ordering above is the part a rotation gets wrong and the failure it guards — a
running task serving on a credential nobody remembers is stale — is silent until
the next cold start. The reasoning is checked against the repository: the
credential is read when the task starts (`NewAzureProvider` builds the clients
at boot, `azidentity.NewClientSecretCredential` is reached on the first request
thereafter), `fill-secrets.sh --force` is the only path that rewrites an
existing key, and `--force-new-deployment` is what rolls the task. What has not
happened is a rotation carried through those four steps against the live
gateway. Treat them as reviewed, not exercised, until one is.

Two related claims are in the same state, and neither is settled by a green
smoke call:

- **`ignoreChanges: ["password"]` has not been shown to work against the minted
  secret.** The hand-minted credential exists now, so the check is a `pulumi
  preview` on `organization/azure/main` reporting **no changes**; nobody has run
  it since the mint. It will be seen at the next `deploy-azure` apply, or when
  previews are wired for this stack (step 8 of the plan). Until one of those
  happens, "an apply will not plan to remove the credential" is the mechanism's
  design, not an observation — see the plan's §7.2 and §7.3, which say the same.
- **The cleanup below has not been rehearsed either.** The `keyId` lookup and
  the delete are ordinary `az` calls, but the sequence that matters is "delete
  the old one only after the new one has served a request", and that is exactly
  what a first rotation is for.

### 3. Re-pin the network allowlist

The Foundry account allows exactly one address: the workbench VPC's NAT gateway
elastic IP. It is read at apply time from the workbench stack's `natEgressIp`
output, so **the fix is an apply, not a console edit** — a console edit is
overwritten by the next one.

The address moves when the NAT gateway is recreated. Nothing watches it: the
StackReference is resolved on `deploy-azure`'s apply and never again, so a moved
NAT leaves the ACL stale until that workflow runs. Symptom: an Azure request
fails at the network layer with a 403 that reads like a credential fault.

Find out whether it actually moved:

```sh
# the account's current allowlist
az cognitiveservices account show -n goodparty-foundry -g rg-foundry \
  --query properties.networkAcls.ipRules

# the address the NAT actually has now
aws ec2 describe-nat-gateways --region us-west-2 \
  --query 'NatGateways[?State==`available`].NatGatewayAddresses[].PublicIp'
```

If they disagree, re-run the Azure deploy. The workflow is dispatched by hand
for exactly this case:

```sh
gh workflow run deploy-azure.yml --ref main
```

Then re-check `ipRules` and make one Azure call (step 4) before closing. If the
apply itself fails on the account, check `pulumi preview` output first: the
account's ACL is a preserved property of the upgrade in
`deploy-azure/foundry.ts`, and an allowlist that silently emptied is a 403 at
the network layer, not an auth error.

### 4. Mint a hand-minted key and smoke-test the fallback

**Since 2026-12-15 the Lambda-managed template carries Azure**, with a $100/month
cap on the azure provider entry, so a managed key already reaches Azure. This
section still exists for a key outside the janitor — a key created by hand in
the dashboard carries no Lambda marker, so the janitor never touches it, which
is what keeps it out of a job that deactivates things; and on-call may want one
with no expiry behind the janitor's reconciliation. It is no longer the only
access path.

**The key is a credential.** It is not the service principal and does not
replace it; it is what a client presents to the gateway. One key, held by
whoever is on call, with an owner and an expiry.

1. Get the setup token. Every non-public `/api` call needs it, because
   dashboard auth is off (`config.json`'s `governance.auth_config.is_enabled`
   is `false`) and the OSS setup lock is the operator proof of control.

```sh
TOKEN=$(aws secretsmanager get-secret-value --secret-id bifrost/gateway \
  --region us-west-2 --query SecretString --output text | jq -r .BIFROST_SETUP_TOKEN)
GW=https://bifrost.workbench.goodparty.org
```

2. Create the key, with an Azure provider config that names **exactly** the
   models `utils/foundry-models.ts` serves — two today, `Microsoft-Decision-1.1`
   and `gpt-6-luna-decisions`; `Microsoft-Decision-1.1` is deployed as
   `decision-1-1` (until 2026-12-15 it was `gpt-6.2-sol`) and
   `gpt-6-luna-decisions` is aliased to the `gpt-6-luna` deployment.
   An empty `allowed_models` is deny-by-default, so it must name them:

```sh
curl -sS -X POST "$GW/api/governance/virtual-keys" \
  -H "X-Bifrost-Setup-Token: $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "name": "oncall-foundry",
    "description": "hand-minted Foundry fallback key; no lambda-managed marker on purpose. Owner: <who>. Expires: <date>.",
    "is_active": true,
    "provider_configs": [
      { "provider": "azure", "allowed_models": ["Microsoft-Decision-1.1", "gpt-6-luna-decisions"], "key_ids": ["*"] }
    ]
  }' | jq '{name, description, is_active, provider_configs}'
```

**`allowed_models` stays the bare deployment name, and that is not the same thing
as the model the request names.** The list holds model ids, the form
`deploy-workbench/bifrost/config.json` writes the Azure key's `models` in and the
form `vk-mint-template.json` uses for every provider
([`bifrost-virtual-keys.md`](./bifrost-virtual-keys.md), "The key, as the Lambda
sends it"). The provider prefix is a property of the *request*: at the pinned tag
the handler splits a known `provider/` prefix off `model` into `req.Provider`
and the bare name (`ParseModelString` in `core/schemas/utils.go`, called from
`ToBifrostChatRequest`), and governance matches the allowlist against that bare
name. The one branch in `IsModelAllowedForProvider` that would accept a
provider-prefixed allowlist entry requires the provider's own model list to
carry the prefixed form, which Azure's does not — `config.json` gives it
`["Microsoft-Decision-1.1", "gpt-6-luna-decisions"]`. That is read from the pinned tag
rather than exercised. **Verified 2026-12-10, before the 2026-12-15 swap:** the
key that worked was scoped to `gpt-6.2-sol` while the request named
`azure/gpt-6.2-sol`. A prefixed entry was not tried, and this page does not say
to use one.

**The description must not start with the Lambda marker.** A key that does is
one the janitor will converge and eventually deactivate, which is the opposite
of what this key is for.

3. Store the returned key value in the on-call password manager, not in a shell
   history or a repository. Nothing in this deployment stores it for you.

4. **Smoke-test before anything is pointed at it.** A fallback whose credential
   was never exercised is a fallback nobody knows is broken.

**Amended 2026-12-15 — the model is `Microsoft-Decision-1.1` now, deployed as
`decision-1-1`, which answers `/v1/decisions`, not `/v1/chat/completions`.**
Its `config.json` models entry is `["Microsoft-Decision-1.1"]` with an alias
whose `model_id` is `decision-1-1`, its `access` is the System One decisions
shape (`questions` array with `type: predicate | choice | score`), and the old
`azure/gpt-6.2-sol` chat smoke test is kept below only as what was verified on
2026-12-10. The decision smoke test (verified shape from the Bifrost v2.7.0
OpenAPI schema and Microsoft's `use-foundry-models-microsoft-decision` page; the
live call on this deployment has **not** been run yet):

```sh
curl -sS -X POST "$GW/v1/decisions" \
  -H "Authorization: Bearer $FOUNDRY_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "azure/Microsoft-Decision-1.1",
    "input": "Customer says: I was charged twice for the same order.",
    "questions": [
      { "type": "choice", "name": "team", "instructions": "Which team should handle this?",
        "choices": [{ "value": "billing", "description": "Charges, invoices, refunds" }, { "value": "technical", "description": "Bugs and outages" }] }
    ]
  }' | jq '{model, answers, usage}'
```

A success is `answers[0].choice` with `probabilities` and a non-empty `usage`.
The hostname is the same Foundry account endpoint; the gateway's model entry is
`Microsoft-Decision-1.1` (aliased to the `decision-1-1` deployment), so the
prefixed form `azure/Microsoft-Decision-1.1` is the one to send (the same
prefix rule as below). The Azure deployment's `format` is `Microsoft` (not
`OpenAI`), and a deployment declared `OpenAI` is rejected by Azure.

**Amended 2026-12-16 — `gpt-6-luna` on the same `/v1/decisions` route, but
Azure's OpenAI decisions shape (`/openai/v1/decisions`).** Its `config.json`
models entry is now `["Microsoft-Decision-1.1", "gpt-6-luna-decisions"]`, with
`gpt-6-luna-decisions` aliased to the deployment wire id `gpt-6-luna` and
`model_name` `gpt-6-luna` (the catalogue name and datasheet row). Bifrost's Azure provider picks
the route by model family: an OpenAI decisions model is sent to
`/openai/v1/decisions` through OpenAI's handler, everything else to
`/providers/microsoft/v1/systemone`
(`core/providers/azure/azure.go:781-845` at the pinned tag; `gpt-6-luna` is in
`openAIDecisionModelPrefixes` via `DefaultSupportsDecisions`). The gateway route
is unchanged: `POST "$GW/v1/decisions"` with `"model": "azure/gpt-6-luna-decisions"` (the
`azure/` prefix rule still applies because the gateway resolves `provider/model`
and the key's allowlist holds the bare name `gpt-6-luna-decisions`). Azure's Decisions API
documents `gpt-6-luna` as its only supported model and the request's `model` as
the deployment name; the `questions` shape is the same `{ type, name,
instructions, choices|levels }` shape (types `predicate | choice | score`).
**Not yet live-verified:** the shape is read from Microsoft's
Decisions API page (`learn.microsoft.com/azure/foundry/openai/how-to/decisions`,
read 2026-12-16) and Bifrost's pinned source, not exercised. The deployment is
created by this change's `deploy-azure` apply, and the smoke call below is to be
run after that deploy lands, not before. Recall that East US 2 is excluded from
the Decisions API rollout, while the stack deploys in `westus3`; the catalogue
lists `westus3` for `gpt-6-luna`.

```sh
curl -sS -X POST "$GW/v1/decisions" \
  -H "Authorization: Bearer $FOUNDRY_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "azure/gpt-6-luna-decisions",
    "input": "Customer says: I was charged twice for the same order.",
    "questions": [
      { "type": "predicate", "name": "refund_requested",
        "instructions": "Does the customer ask for a refund?" }
    ]
  }' | jq '{model, answers, usage}'
```

A success is an `answers[0]` of type `predicate` with a `probability` and a
non-empty `usage` (`input_tokens`, `output_tokens`, `total_tokens` — OpenAI's
Decisions API reports input tokens only for billing, output 0). A `404
deployment not found` here means the `gpt-6-luna` deployment has not been
created yet (check the `deploy-azure` apply).

**The provider prefix rule, for both:** the allowlist holds the bare model names
(`Microsoft-Decision-1.1`, `gpt-6-luna-decisions`), while the request's `model`
carries the provider prefix (`azure/<name>`); Bifrost strips the known prefix
for provider routing and governance matches the bare name against the key.
`gpt-6-luna-decisions` does not collide with a Bedrock class in `config.json`, but the
prefixed form is still the convention used here (and
`azure/gpt-6-luna-decisions` is what the smoke test sends).

**The chat section that follows is the 2026-12-10 record for `gpt-6.2-sol`,
kept because the prefix/route distinctions it documents still apply to any
model on this gateway and Microsoft-Decision answers the same way.**

**Name the provider in the request, and know which route you are on.** Two
things about this call matter on 2026-12-10's evidence, and only the first of
them was the cause of the failure:

- **the model is `azure/gpt-6.2-sol`, not `gpt-6.2-sol`** (until 2026-12-15;
  the same `azure/` prefix rule applies to `Microsoft-Decision-1.1`). On the
  live gateway on 2026-12-10 a call with `"model": "gpt-6.2-sol"` came back
  `400 could not auto resolve a provider for the request, please specify a
  provider explicitly`, and the same key and body with
  `"model": "azure/gpt-6.2-sol"` succeeded. The likely reason is in
  `config.json`: the Azure key declared the deployment as `gpt-6.2-sol` and the
  Bedrock key declares `global.openai.gpt-6.2-sol`, which is a *different
  string*. That is not the whole story and the page should not pretend it is —
  a pinned-image boot on the same day, against a local gateway and `/v1`,
  resolved the **bare** name to `azure` and failed later on the sentinel
  credential. So resolution of the bare name depends on what the gateway's
  model catalogue holds at the time, and a prefix is the one form that does not.
  Use it.
- **the route is `/v1/chat/completions`** for chat models; Decision 1.1's
  route is `/v1/decisions` (see above). The gateway also answers chat on
  `/openai/v1/chat/completions`, the OpenAI-shaped integration route that
  exists for harnesses pointed at `/openai` with `OPENAI_API_KEY`
  ([`bifrost-gateway.md`](./bifrost-gateway.md), "How a coding harness reaches
  it"). The failing call on 2026-12-10 used that one and got as far as routing,
  so the route is not the cause of that failure, and both paths are behind
  ingress prefixes that forward straight to Bifrost and are gated by the
  virtual key ([`deploy-workbench/ingress.ts`](../deploy-workbench/ingress.ts),
  `INFERENCE_PATH_PATTERNS`). This page uses `/v1` because it is the gateway's
  own unified route, the one `/v1/models` and the rest of this document assume,
  and the one that sets no integration type for the model resolver to prefer an
  "openai" provider from. The prefixed call was verified on the live gateway on
  2026-12-10; which of the two paths it was made on was not recorded, so this
  page does not claim both were exercised.

```sh
curl -sS -X POST "$GW/v1/chat/completions" \
  -H "Authorization: Bearer $FOUNDRY_KEY" \
  -H 'content-type: application/json' \
  -d '{
    "model": "azure/gpt-6.2-sol",
    "messages": [{ "role": "user", "content": "Reply with the single word OK." }],
    "max_tokens": 8
  }' | jq '{id, model, usage, choices: [.choices[].message.content]}'
```

A success is `choices[0].message.content` and a non-empty `usage`. A failure
worth distinguishing:

| Response | Meaning | Where to go |
|---|---|---|
| `provider_blocked` | The key does not carry an Azure `provider_configs` entry — governance refused it before routing looked at the model | step 2 above; re-read the create body |
| `400` `could not auto resolve a provider for the request, please specify a provider explicitly` | Governance allowed the request and routing then found no single provider for the model name — nothing was called, and the key is fine | qualify the model in the request: `azure/Microsoft-Decision-1.1` or `azure/gpt-6-luna-decisions`, as above |
| `401` from Azure | The service principal's secret is wrong or was rotated without a restart | step 2 |
| `403` from Azure, quickly, with no auth detail | The network ACL does not allow the NAT address | step 3 |
| `404` deployment not found | The key names a deployment that does not exist | `utils/foundry-models.ts` and `pulumi stack output` on `organization/azure/main`; for `gpt-6-luna`, check the `deploy-azure` apply created the deployment |
| `429` | Quota, not configuration | `deploy-azure/foundry.ts`'s capacity, or Azure's own quota blade |

**`provider_blocked` and the auto-resolve error are opposites, and telling them
apart is what makes this diagnosable at 3am.** `provider_blocked` is
**governance**: the key is not permitted to reach `azure` at all, so the request
was refused before routing read the model, and the fix is in the key's
`provider_configs` (step 2). The auto-resolve error is **routing**: the key is
permitted, governance allowed the request, and then no provider claimed the
model name, so the fix is in the request's `model` — a `provider/` prefix — and
nothing about the key's Azure entry needs changing. Both refuse without calling
Azure, which is why the two read alike; the layer that refused is the whole
difference, and each has its own file to fix.

One thing that is **not** a workaround at the pinned tag: a `provider` field in
the chat body. The chat handler's routing fields are `model`, `fallbacks` and
`stream` (`BifrostParams` in
`transports/bifrost-http/handlers/inference.go` at `v2.7.0`, unchanged in the fields cited at `v2.9.1`, `v2.9.2` and `v2.10.0`), and the
OpenAI-shaped route's chat body has `model` and `stream` and no `provider`
either, so such a field is at best an unknown parameter forwarded to the
provider. The qualifier is the prefix.

5. Confirm the call was **recorded as costing money**, which is the check that
   the gateway can price an Azure deployment at all. Until it can, an Azure
   request is logged at `$0` in the usage export.

   The rows do not come back from the Lambda: `bifrost-usage-export` returns a
   five-field summary (`rows`, `bytes`, `key`, `windowStart`, `windowEnd`) and
   writes the rows to S3 as Parquet. So the check is the exported object. Invoke
   the function, take the key it returned, and read the row out of the Parquet:

```sh
KEY=$(aws lambda invoke --function-name bifrost-usage-export \
  --region us-west-2 /tmp/usage-export.json >/dev/null && \
  jq -r .key /tmp/usage-export.json)
aws s3 cp "s3://goodparty-workbench-bifrost-usage/$KEY" /tmp/usage.parquet --region us-west-2
npx --no-install tsx -e '
  const { parquetReadObjects } = require("hyparquet");
  const { readFileSync } = require("node:fs");
  const buf = readFileSync("/tmp/usage.parquet");
  // hyparquet wants an ArrayBuffer, and readFileSync returns a Buffer, which is
  // a typed-array *view*. Passing the view raises "First argument to DataView
  // constructor must be an ArrayBuffer" before a row is read, so hand over the
  // bytes it views.
  const file = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  // The INT64 token columns read back as BigInt, which JSON.stringify refuses.
  // Converting only BigInt leaves every other field alone; a token count is
  // exact well inside Number.MAX_SAFE_INTEGER.
  const bigints = (_key, value) =>
    typeof value === "bigint" ? Number(value) : value;
  parquetReadObjects({ file })
    .then((rows) => rows.filter((r) => r.model === "gpt-6.2-sol"))
    .then((rows) => console.log(JSON.stringify(rows, bigints, 2)));
'
```

   Each row carries `cost`, `input_cost`, `output_cost`, `prompt_tokens` and
   `completion_tokens` (`deploy-workbench/bifrost/usage-export-contract.ts`). The
   smoke call is what makes this readable: rows are written `processing` and
   recalculated to `success` with their cost later, so the last few seconds stay
   `processing` until the recalc runs. Re-invoke after a while if the row is not
   `success` yet.

   A present-but-zero `cost` on a non-zero token count is the pricing gap, not a
   failed call: either upstream has caught up since (re-run) or the model needs
   an entry in `deploy-workbench/bifrost/model-metadata-overrides.json`. A
   **missing row** is different — check that the smoke call was inside the
   window and that its virtual key is the one that made it. The filter in the
   snippet above (`r.model === "gpt-6.2-sol"`) is the 2026-12-10 record; for the
   current deployments filter on the model you called (`Microsoft-Decision-1.1`
   or `gpt-6-luna-decisions`), or on the resolved
   deployment wire id.

6. **Revoking it** is `DELETE /api/governance/virtual-keys/{vk_id}`, with the
   same header. Do that when the key's owner changes, on the expiry written into
   its description, and after any incident that put the value somewhere it
   should not be. Rotating a client secret does **not** invalidate this key; only
   this call does.

**What has been verified against the live gateway, and what has not.** The
procedure above was written with step 5 of the plan on 2026-12-10, before the
provider had a credential. It has one now, and part of this page has been
exercised for real — the rest has not, and the split is the useful thing to
carry forward. (Step status lives in the PRs that name it, not here: decision 11
of [`plan-gated-merges.md`](./plan-gated-merges.md).)

**Verified, 2026-12-10, by the engineer against the live gateway:**

- the app registration `deploy-azure/runtime.ts` created, its tenant id and a
  client secret minted on it **authenticate against the Foundry account**. The
  three values went into `bifrost/gateway` and the task rolled, which is step 1
  carried through;
- **a real inference call succeeded** — `gpt-6.2-sol` through the gateway from a
  hand-minted key, addressed as `azure/gpt-6.2-sol` (step 4, and the reason that
  step names the provider);
- **`usage-export` recorded a non-zero `cost` for that call**, so the gateway can
  price an Azure deployment and step 5's check is not a permanent `$0`;
- the role on the runtime identity is **`Foundry User`**, and the call is what
  proves that grant reaches the OpenAI surface at all — the role definition said
  it would, and now a request does.

**Not verified, stated plainly rather than implied:**

- **No rotation has been executed.** Step 2's four acts — append a credential,
  write the merged secret, force a new deployment, smoke, then delete the old
  one by `keyId` — are written and reviewed, never run end to end here. The
  ordering is believed correct and the failure it guards is understood; neither
  is the same as exercised;
- **the `ignoreChanges: ["password"]` check has not been run.** A `pulumi
  preview` on `organization/azure/main` reporting no changes *after* the secret
  was minted is the check, and nobody has observed it. It comes at the next
  `deploy-azure` apply, or when previews are wired for this stack (step 8).
  Until then, "an apply will not plan to remove the hand-minted credential" is
  the mechanism's design, not an observation; the plan's §7.2 and §7.3 say the
  same.

What was run earlier, on 2026-12-10, against the pinned image booted **locally**
with the sentinel, still stands as the negative half: `GET /health` healthy,
`GET /api/providers` listing `azure`, `provider_blocked` from a key with no
`azure` entry, an auth failure rather than a boot failure from a key that has
one, and one reconciler tick that converged a hand-written `azure` entry away
and refused a tampered overrides document. The details are in
[`deploy-workbench/bifrost/README.md`](../deploy-workbench/bifrost/README.md),
"The Azure provider". Step 3, the network allowlist re-pin, is still unrun — the
call above proves the *current* address is allowed, not that the procedure for a
moved one works.

---

## A role assignment was written by the deploy service principal

**Alarm:** `foundry-role-assignment-write` — an Azure Monitor **Activity Log
alert**, not an AWS alarm. It is a declared resource in
[`deploy-azure/alerts.ts`](../deploy-azure/alerts.ts) (stack
`organization/azure/main`) and it notifies through the
`foundry-role-assignment-action-group` action group.
**Condition:** category `Administrative`, operationName
`Microsoft.Authorization/roleAssignments/write`, status `Succeeded`, caller =
the deploy service principal's object id, scoped to `rg-foundry`.
**Email:** the action group's one receiver, `aws-workbench@goodparty.org` by
default (`azure-native:roleAssignmentAlertEmail` overrides it).

**What it means.** Something authenticated as the **deploy service principal**
wrote a role assignment at `rg-foundry` and Azure accepted it. The stack writes
two assignments when it is applied — the Foundry account identity's `Foundry
Owner` and Bifrost's `Foundry User` — so **a mail that arrives within a few
minutes of a `deploy-azure` run on `main` is usually those two**, and the way to
tell is the caller's timestamp beside the workflow run. Anything else is the
case this alert exists for.

**What it does not mean.** It is not a prevention. The assignment is already
written by the time the event exists, and the mail is a report rather than a
refusal. **The control that would prevent it is the `PrincipalId` pin on the
deploy SP's grant, and that pin is deferred by decision (2026-12-10,
[`foundry-backup-provider.md`](./foundry-backup-provider.md) §5.0 and §10 item
5a).** This alert is the compensating control for the window in which the pin is
absent; it detects, and it is not equivalent to the pin. Do not treat "the alert
fired" as "the residual was handled", and do not treat "no mail" as proof that
no assignment was written: the receiver can be unverified (step 0), the filter
can be wrong (step 3), and step 1 item 1's Activity Log query finds the event
either way, without depending on mail at all.

**Why it can fire for something nobody did by hand.** The deploy SP's condition
is ABAC-bounded to two role definitions (Foundry Owner, `Foundry User`) and to
`ServicePrincipal` recipients, but **not to principal ids**. It also holds the
Graph permission `Application.ReadWrite.OwnedBy`, which is enough to create an
app registration and its service principal — directory objects that appear in no
Pulumi state. So a run that has gone wrong can mint a principal, grant it one of
those two roles at `rg-foundry`, and leave both behind after the commit that did
it is reverted: reverting a commit reverts a diff, not a directory object.

### 0. Before the first apply: verify the receiver, or the alert is silent

**This is a prerequisite of the apply, not a follow-up to it.** Microsoft's
action group documentation is explicit: "Email addresses must be verified through
a one-time passcode (OTP) within 30 minutes of saving the action group... If the
passcode expires, open the action group and select Resend. An unverified
receiver can't receive alert or test notifications."

Three consequences, and they are the reason this step is first:

1. **The clock starts when the action group is saved, not when somebody reads
   the mail.** A pipeline apply creates the action group during a `main` run,
   and nobody is reading a group mailbox at 2am. An unverified receiver means the
   alert fires into nothing, which is the worst possible failure for the only
   compensating control: it looks installed.
2. **Verification is per tenant and persists.** Microsoft's page says the
   verification "persists across all past and future action groups within the
   same tenant", so this is a **one-time act per tenant per address**, not a
   per-alert ceremony. Once `aws-workbench@goodparty.org` has been verified, this
   action group and every later one inherit it.
3. **It is addressed to the mailbox, not to a person.** Whoever can read
   `aws-workbench@goodparty.org` completes it, in the 30 minutes after the
   action group first exists.

Because the first apply is what creates the action group, the ordering is:

- **Before merging** the PR that adds `deploy-azure/alerts.ts`, confirm the
  address is already verified. The fastest check, if it is not, is a throwaway
  action group with that receiver, saved in the portal, with the OTP completed
  immediately — it makes the address verified for the tenant, and the
  pipeline-created one later needs no further action. (`Azure portal > Monitor >
  Alerts > Action groups > Create`. The portal's own **Test** button is the
  proof: a test notification that arrives means the receiver is verified.)
- **After the first `main` apply**, if no test had been possible beforehand,
  open the action group in the portal and complete or **Resend** the verification
  within 30 minutes of the apply. Until it completes, treat this alert as **not
  installed** and read step 1 item 1 instead — its Activity Log query finds the
  same events without depending on mail.
- **If the address ever changes** (`azure-native:roleAssignmentAlertEmail`), the
  new address is a new receiver and needs its own one-time verification.

### 1. Read the event, and decide whether it is the stack's own

The commands below use two values, and they are read from the same repository
variables `deploy-azure/deploy.sh` reads rather than copied out of a portal — so
this page and the deployed filter cannot disagree about which object id is being
discussed:

```sh
export AZURE_SUBSCRIPTION_ID="$(gh variable get AZURE_SUBSCRIPTION_ID)"
export DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID="$(gh variable get DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID)"
```

1. **Find the event in the Activity Log.** An alert's mail carries the common
   alert schema (`useCommonAlertSchema` is on), so `caller`, `operationName`,
   `resourceGroup` and the timestamp are in the body — but **the mail is a
   convenience, not the source of truth.** The same events are in the Activity
   Log, and this query finds them whether or not a notification arrived, which
   is what to use while step 0's verification is outstanding:

```sh
# Role-assignment writes at rg-foundry in the last two hours, by anyone: the
# alert's event is one row here. The resource-group filter covers the same
# events the alert's scope does.
az monitor activity-log list --resource-group rg-foundry \
  --start-time "$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --query '[?operationName.value==`Microsoft.Authorization/roleAssignments/write`].{time:eventTimestamp, caller, status:status.value, subStatus:subStatus.value}' \
  -o table
```

   One row with the deploy SP's object id as `caller` and `Succeeded` as
   `status` is the alert's event. A row with `status` `Failed` and `subStatus`
   `AuthorizationFailed` is a write that was **refused**, which records nothing
   for the alert to match — that distinction is what step 3's "no mail" branch
   turns on.

2. **Cross-check against the workflow run**:

```sh
# The last few deploy-azure runs on main, with their times.
gh run list --workflow deploy-azure.yml --branch main --limit 5 \
  --json createdAt,displayTitle,conclusion,url
```

   A write inside a run's window, from the deploy SP, at `rg-foundry`, is almost
   always one of the two assignments the stack declares.

3. **Confirm which assignments exist**, and which principal holds each:

```sh
az role assignment list --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry" \
  --query '[].{role:roleDefinitionName, principalId:principalId, type:principalType, created:createdOn}' \
  -o table
```

Expected, at this scope:

- `Foundry Owner` for the Foundry account's system-assigned identity —
  `pulumi stack output foundryIdentityPrincipalId` (from `cd deploy-azure`).
- `Foundry User` for Bifrost's runtime service principal —
  `pulumi stack output foundryRuntimeServicePrincipalObjectId`.
- **`Role Based Access Control Administrator` for the deploy service principal
  itself** — `gh variable get DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID`. This one is
  expected and is **not** the event: it is the pipeline's own bootstrap grant,
  made once by a human (§7.1's table), and it is at this scope because that is
  what the grant has to be to write the other two. A fourth row, or either of
  the first two against a principal id the stack does not export, is what this
  runbook is for.

**The deploy SP's own grant reads as "any third principal" if you do not expect
it, and the first version of this page said "nothing else" and so sent a
responder at it.** Its `roleDefinitionName` is `Role Based Access Control
Administrator`, its `principalId` is the `DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID`
you exported at the top of step 1, and its `condition` column is populated — the
ABAC clause. Compare the `principalId` against that variable rather than
counting rows.

### 2. If it is not the stack's own, treat it as a live incident

The order matters: cut the authority before you investigate, because the
identity that can do this again is still holding the grant.

1. **Look at what else the run did**, before the log retention window moves —
   the same listing as step 1 item 1, over the same window and scope, with the
   operation filter removed so every successful control-plane write the run
   made is on it:

```sh
az monitor activity-log list --resource-group rg-foundry \
  --start-time "$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --query '[?status.value==`Succeeded`].{time:eventTimestamp, op:operationName.value, caller, status:status.value}' \
  -o table
```

   `Microsoft.Authorization/roleAssignments/write` is the one this alert names.
   **`Microsoft.Graph/*` does not appear here** — Graph writes are directory
   operations and land in the Entra audit log, not the Azure Activity Log — so
   also read `Entra ID > Audit logs`, filtered to the deploy app, for
   `Add application` / `Add service principal` in the same window. An assignment
   to a principal the stack did not create is the pair to look for.

2. **List what the deploy SP itself can still do**, and narrow it:
   `az role assignment list --assignee "$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID"
   --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry" -o table`.
   If the condition has been tampered with, re-issue the bootstrap from
   [`foundry-backup-provider.md`](./foundry-backup-provider.md) §7.1 — and this
   time with the `PrincipalId` clauses §10 item 5a defers, which is the fix.

3. **Delete the assignment and the principal if they are not the stack's**:
   `az role assignment delete --ids <the assignment's id>`, then, if the app
   registration or service principal was created by the run, remove it in Entra.
   Removing the role assignment alone leaves the principal; that is exactly the
   residue this alert exists to surface.

4. **Rotate the deploy app's federated credential** if there is any sign the
   identity was used from outside the pipeline. It is a human bootstrap (§7.1)
   and the change is one credential object, not a code change.

5. **Escalate to the engineer who owns `rg-foundry`** with the Activity Log
   rows, the Entra audit rows, and what was deleted. Do not merge a revert and
   call it handled: the directory objects are the part a revert does not reach.

### 3. Verify the filter with a real trigger, not by reading the resource

Reading the alert's JSON proves the filter is *written*; it proves nothing about
whether `caller` matches the event Azure records. The cheap test below is run
once when the alert is installed and again whenever the filter is edited, and
three things have to hold for it to mean anything: the write must be **made by a
principal whose object id the filter names** (items 1 and 3), that principal
must be **allowed to make the write at all** (item 2), and the assignment it
writes must satisfy the **ABAC condition** on the deploy SP's own grant, because
that condition is what refuses anything else (item 3). An earlier version of this
page had only the first, and a test principal with no role gets
`AuthorizationFailed` at `rg-foundry` — no `Succeeded` event, no mail, and item 4
then reads that silence as a bad filter.

Everything here is done by a human holding `Owner` (via the time-boxed PIM
activation §7.1 describes), except the one write in item 3, which is done **as
the test principal** and is the event the alert has to match. Every role
assignment this step creates and every directory object it creates is named for
the test (`foundry-alert-filter-test`, `foundry-alert-test-recipient`) so item
5's cleanup can be checked against a list rather than from memory.

1. **Create the two throwaway principals.** One writes the test assignment
   (the *writer*), one receives it (the *recipient*). Both are deleted in item
   5:

```sh
cd deploy-azure
# create-for-rbac prints appId/displayName/password/tenant -- there is no
# `clientId` key in its output, and `--query clientId` returns an empty line,
# which is how this command used to hand `az ad sp show --id None` an argument
# and leave TEST_SP_OBJECT_ID empty. So the whole JSON is kept and `appId` and
# `password` are read out of it, because `--query appId` alone would print the
# id and discard the one-time password the sign-in below needs.
#
# No credential flag on either command: `create-for-rbac` mints a password by
# default, and `az ad app create` mints none, which is how the recipient is
# built below. (There is a `--create-password` flag, added in Azure CLI 2.72 --
# it is simply not needed here, and this page should not depend on the reader's
# CLI being that recent.)
TEST_WRITER_JSON="$(az ad sp create-for-rbac --name foundry-alert-filter-test -o json)"
TEST_WRITER_APP_ID="$(printf '%s' "$TEST_WRITER_JSON" | jq -r .appId)"
TEST_SP_PASSWORD="$(printf '%s' "$TEST_WRITER_JSON" | jq -r .password)"

# The recipient never signs in, so it is an app registration plus a service
# principal and no credential at all. `create-for-rbac` cannot do that: it mints
# a password every time, and an unused live secret on a throwaway principal is
# one more thing this page would have to remember to clean up.
TEST_RECIPIENT_APP_ID="$(az ad app create --display-name foundry-alert-test-recipient \
  --query appId -o tsv)"
az ad sp create --id "$TEST_RECIPIENT_APP_ID" >/dev/null

TEST_SP_OBJECT_ID="$(az ad sp show --id "$TEST_WRITER_APP_ID" --query id -o tsv)"
RECIPIENT_OBJECT_ID="$(az ad sp show --id "$TEST_RECIPIENT_APP_ID" --query id -o tsv)"

for id in "$TEST_WRITER_APP_ID" "$TEST_SP_OBJECT_ID" \
  "$TEST_RECIPIENT_APP_ID" "$RECIPIENT_OBJECT_ID"; do
  case "$id" in
    [0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*-[0-9a-f]*) ;;
    *) echo "not a guid: '$id' -- stop" >&2; exit 1 ;;
  esac
done
printf 'writer    appId %s  object %s\nrecipient appId %s  object %s\n' \
  "$TEST_WRITER_APP_ID" "$TEST_SP_OBJECT_ID" \
  "$TEST_RECIPIENT_APP_ID" "$RECIPIENT_OBJECT_ID"
```

   The `for` loop is the check the original one-liner lacked: `create-for-rbac`
   with the wrong query key produces **empty** output rather than an error, and
   everything downstream then runs against `""`. A non-guid here means stop
   before a role assignment is written for a principal that does not exist.

   `--skip-assignment` is deliberately absent. It is deprecated and a no-op:
   since Azure CLI 2.37 `create-for-rbac` creates **no** role assignment unless
   `--role` and `--scopes` are given, which is exactly what this step wants.
   **Do not add them back to "make the write work"** — a subscription-scoped
   `Contributor` grant is far more authority than this test needs, and item 2
   grants the narrow thing the write actually requires.

   `TEST_SP_PASSWORD` holds the writer's one-time password, printed once by the
   command above and unrecoverable afterwards. It stays in this shell for the
   length of the test and nowhere else; item 5 unsets it.

2. **Grant the writer `Role Based Access Control Administrator` at `rg-foundry`,
   with the same ABAC condition the deploy SP holds.** This is the grant the
   first version of this page said was unnecessary, and it is not: Azure RBAC
   requires `Microsoft.Authorization/roleAssignments/write` on the scope, and the
   alert only matches `status` `Succeeded` (`ROLE_ASSIGNMENT_WRITE_STATUS` in
   [`deploy-azure/alerts.ts`](../deploy-azure/alerts.ts)). Without it the write
   is refused and there is no event to match.

   The condition is copied **verbatim** from
   [`foundry-backup-provider.md`](./foundry-backup-provider.md) §7.1 — two role
   definitions and `ServicePrincipal` recipients. Only the assignee changes. A
   hand-written looser condition (one role, or no `PrincipalType` clause) is a
   different control, and the test would then exercise a state the alert's own
   grant does not admit:

```sh
SUBSCRIPTION="$AZURE_SUBSCRIPTION_ID"
RG=rg-foundry
FOUNDRY_OWNER_ID=c883944f-8b7b-4483-af10-35834be79c4a
FOUNDRY_USER_ID=53ca6127-db72-4b80-b1b0-d745d6d5456d
CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$FOUNDRY_OWNER_ID, $FOUNDRY_USER_ID} AND @Request[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {$FOUNDRY_OWNER_ID, $FOUNDRY_USER_ID} AND @Resource[Microsoft.Authorization/roleAssignments:PrincipalType] ForAnyOfAnyValues:StringEqualsIgnoreCase {'ServicePrincipal'}))"

az role assignment create \
  --assignee-object-id "$TEST_SP_OBJECT_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Role Based Access Control Administrator" \
  --scope "/subscriptions/$SUBSCRIPTION/resourceGroups/$RG" \
  --condition "$CONDITION" \
  --condition-version "2.0" \
  --description "foundry-alert-filter-test: temporary, runbook real-trigger test; delete in step 5"
```

3. **Point the alert's caller filter at the writer, apply, and make the write as
   the writer.** The filter is changed **temporarily** — in stack config rather
   than in the committed default — so the change is visible in a diff and undone
   by item 5.

   **Do the setup before the `pulumi config set`, and in this order.** The
   original draft of this page had login and stack select *after* the config
   write, which read top to bottom sets a key with no backend and no stack
   selected. More importantly, bypassing `deploy.sh` bypasses far more than a
   login: it also writes every `azure-native:*` and `azuread:*` key the program
   reads, and `Pulumi.*.yaml` is gitignored, so a local checkout has **none** of
   them. Get this wrong and the failure is not "the alert did not fire" — it is
   `config.require("subscriptionId")` throwing, or, once that is pasted in,
   `createDeployments` defaulting to `false` (`index.ts`) and an apply that plans
   to **delete the live model deployments**.

```sh
export PULUMI_CONFIG_PASSPHRASE="$(aws ssm get-parameter \
  --name pulumi-state-config-passphrase --with-decryption \
  --query Parameter.Value --output text)"
pulumi login s3://goodparty-iac-state
pulumi stack select organization/azure/main

# The same keys `deploy-azure/deploy.sh` sets, with CI's values, because the
# program requires some of them and defaults others in the wrong direction.
# `DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID` is unset first: step 1 exported the real
# one, and leaving it set is what would silently undo the next block.
unset DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID
export AZURE_SUBSCRIPTION_ID="$(gh variable get AZURE_SUBSCRIPTION_ID)"
export AZURE_TENANT_ID="$(gh variable get AZURE_TENANT_ID)"
export AZURE_CLIENT_ID="$(gh variable get AZURE_CLIENT_ID)"
pulumi config set azure-native:subscriptionId "$AZURE_SUBSCRIPTION_ID"
# true, matching `AZURE_CREATE_DEPLOYMENTS: "1"` in deploy-azure.yml. The
# program's default is false, and false deletes the deployments this stack owns.
pulumi config set azure-native:createDeployments true
pulumi config set azure-native:location westus3
pulumi config set azure-native:tenantId "$AZURE_TENANT_ID"
pulumi config set azuread:useOidc true
pulumi config set azuread:useCli true
pulumi config set azuread:clientId "$AZURE_CLIENT_ID"
pulumi config set azuread:tenantId "$AZURE_TENANT_ID"

# Read it back rather than trusting the block: every key above must be present.
pulumi config
```

   Then point the filter at the writer:

```sh
pulumi config set azure-native:deployServicePrincipalObjectId "$TEST_SP_OBJECT_ID"

# --diff, and NO --yes. The plan has to show one change -- the alert's caller --
# and nothing else. An unreviewed --yes here is how the deployments above would
# be deleted if a key were missed.
pulumi up --diff
# read the plan: the activityLogAlert's `caller` moves to the writer's object id,
# every other resource is `same`. Then, and only then:
pulumi up --yes
```

   It changes nothing but the alert, and the plan is the proof of that: every
   other resource is `same`, so the deployments set above are untouched. Never
   approve a plan here that proposes to replace or delete them.

   Run `pulumi up` **directly, not `./deploy.sh`**: `deploy.sh` sets this same
   key from `$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID` whenever that variable is
   non-empty, which puts the real caller back and makes the test look like a
   filter that never matches. `unset` it, as the block above does.

   A local `deploy.sh` run would also only preview (`CI` is not `true`), so it is
   not an apply you could use for this step even with the key handled.

   This is an **apply**, so it needs a `gp-admin` session (`/breakglass`,
   [`sheriff.md`](./sheriff.md)): a `gp-readonly` session can preview but cannot
   write state or take the lock. And do the test when no `deploy-azure` run is in
   flight, because a `main` run sets this key back from the repository variable
   and applies the real filter — mid-test that is indistinguishable from the
   filter being wrong.

   Then sign in **as the writer** and make the one write. It must be one of the
   two admitted role definitions, to a `ServicePrincipal` — `Foundry User` is
   the narrower of the two:

```sh
az login --service-principal --username "$TEST_WRITER_APP_ID" \
  --password "$TEST_SP_PASSWORD" --tenant "$AZURE_TENANT_ID" --allow-no-subscriptions

# --assignee-object-id and --assignee-principal-type, not --assignee: the writer
# holds no Graph permission, so a directory lookup would fail before the write
# did. --role is the definition id rather than the name for the same reason the
# stack uses ids (foundry.ts: "use the role definition ID ... to avoid issues
# during the rename rollout") and because it needs no name resolution at all.
az role assignment create \
  --assignee-object-id "$RECIPIENT_OBJECT_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "/subscriptions/$AZURE_SUBSCRIPTION_ID/providers/Microsoft.Authorization/roleDefinitions/$FOUNDRY_USER_ID" \
  --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry" \
  --description "foundry-alert-test-recipient: temporary, runbook real-trigger test; delete in step 5"
```

   `--allow-no-subscriptions` so the sign-in does not depend on the account
   listing coming back with an entry: the writer holds one grant, at a resource
   group. Every command below passes `--scope` explicitly for the same reason —
   never lean on a selected subscription.

4. **Confirm the mail arrives** at the receiver. A mail means the tenant records
   `caller` as the object id the filter names — the writer's
   `TEST_SP_OBJECT_ID` — which is the fact the whole control rests on. **No mail
   means the filter is wrong**, and the most likely wrongness is the other value
   from the same blade: the app registration's **client id**, which never
   matches. An alert filtered on a client id is created, reads as correctly
   configured, and never fires.

   Two other silences look identical from here and are not the filter, so rule
   them out before changing anything, with step 1 item 1's query:

   - **the receiver is unverified**, so no mail was ever sent (step 0);
   - **the write did not succeed**: the query shows no `Succeeded` row for
     `roleAssignments/write`, and `Failed` / `AuthorizationFailed` in it means
     item 2's grant is what to fix.

5. **Restore the filter, remove the test's grant, and delete both throwaway
   principals** — in that order, and as yourself, because the cleanup deletes
   role assignments the writer is not allowed to delete (its condition admits
   writes of two role definitions to service principals, and its read is scoped
   to `rg-foundry`).

   **The restore goes first, as the only step in this section that has to:** if
   you are interrupted after this item's first block, the alert is pointed back
   at the deploy SP and the only cost is two role assignments and two principals
   to delete later. Skip it and the alert is left matching a throwaway principal
   nobody will look at — and step 1 item 1's query is what says so.

```sh
az login        # back as the human who ran item 2

cd deploy-azure
# `gh variable get` prints exactly what the workflow passes as
# `vars.DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID`, so the restored value is the one CI
# uses rather than a remembered one. The variable has to exist by now: the alert
# only exists because an apply read it.
DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID="$(gh variable get DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID)"
pulumi config set azure-native:deployServicePrincipalObjectId \
  "$DEPLOY_SERVICE_PRINCIPAL_OBJECT_ID"

# Same reviewed apply as item 3: --diff first, --yes only after the plan shows
# the alert's caller moving back and nothing else changing.
pulumi up --diff
pulumi up --yes
```

   Then delete the two role assignments, and only then the principals. **A role
   assignment is an ARM resource, and deleting a principal does not remove it**
   — that is the residue this alert exists to surface, and it applies to this
   test's own grants: skip the deletes and both principals disappear from Entra
   while two grants naming their object ids stay at `rg-foundry` for as long as
   the scope exists. Deleting them while the principals still exist is also what
   lets `az role assignment list` resolve the holders, which is how the check at
   the end of this item distinguishes a miss from a delete that worked.

```sh
# The throwaway Foundry User assignment the writer made...
az role assignment delete --assignee-object-id "$RECIPIENT_OBJECT_ID" \
  --role "/subscriptions/$AZURE_SUBSCRIPTION_ID/providers/Microsoft.Authorization/roleDefinitions/$FOUNDRY_USER_ID" \
  --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry"
# ...and the writer's own temporary administrator grant. `--scope` is what makes
# the command work without a selected subscription.
az role assignment delete --assignee-object-id "$TEST_SP_OBJECT_ID" \
  --role "Role Based Access Control Administrator" \
  --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry"

# Deleting an app registration deletes its service principal with it, which is
# why there is no second delete here.
az ad app delete --id "$TEST_WRITER_APP_ID"
az ad app delete --id "$TEST_RECIPIENT_APP_ID"

unset TEST_WRITER_APP_ID TEST_WRITER_JSON TEST_RECIPIENT_APP_ID TEST_SP_OBJECT_ID
unset TEST_SP_PASSWORD RECIPIENT_OBJECT_ID CONDITION RG SUBSCRIPTION
```

   Last, confirm the assignment list is back to what step 1 item 3 expects: the
   account identity's `Foundry Owner`, the runtime service principal's `Foundry
   User`, and the deploy SP's own conditioned `Role Based Access Control
   Administrator` grant — and nothing from this test.

```sh
az role assignment list --scope "/subscriptions/$AZURE_SUBSCRIPTION_ID/resourceGroups/rg-foundry" \
  --query '[].{role:roleDefinitionName, principalId:principalId, type:principalType, condition:condition}' \
  -o table
```

   Three rows, one of them the deploy SP's own bootstrap grant, and no fourth
   unless the stack declares one. A row for either throwaway principal here
   means a delete above did not take — compare `principalId` against
   `$TEST_SP_OBJECT_ID` and `$RECIPIENT_OBJECT_ID`, which are still in this shell
   only if you have not run the `unset` above; if you have, they are gone and the
   test's two display names (`foundry-alert-filter-test`,
   `foundry-alert-test-recipient`) are the way to find them in Entra.

**Status:** written 2026-12-10 with the alert, and **not yet run**: there is no
`pulumi` binary and no Azure state access where it was written, so the apply,
the OTP verification and the real-trigger check above are all still to be done.
Until step 0 has been completed and step 3 has produced a mail, treat the alert
as installed-but-unproven and use **step 1 item 1's Activity Log query**, which
does not depend on mail, rather than waiting for a notification.
