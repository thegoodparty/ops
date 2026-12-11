# Runbooks

Each entry answers one alarm or one failure whose steps are not obvious, usually
within the hour it first fires. An entry that has never been run is a guess with
a heading, so the ones marked **rehearsed** have been walked through at least
once and say when.

- [Google Workspace → Identity Center group sync: credentials](./google-group-sync-credentials.md) — the manual Google setup, the service-account key, the secret and its 90-day rotation.
- [GCP phase 0: the deploy identity for Pulumi in `ops`](./gcp-phase-0-runbook.md) — the two Google Cloud projects, the workload identity pool and provider, the deploy service account and its binding, the two repository variables, the probe result and the undo sequence. **Performed** 2026-12-07; no alarm of its own, but it is what `deploy-gcp` fails against when its credential breaks.
- [The Foundry (Azure) fallback](#the-foundry-azure-fallback-making-it-usable-rotating-it-and-putting-it-back) — swapping the sentinel for a real credential, the `--force-new-deployment` rotation, the network allowlist re-pin, and the hand-minted key the fallback actually uses. Below; no alarm of its own.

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
| `metadata-override-failed` | a `PUT` or `DELETE` on `/api/models/datasheet/overrides` was refused, so a model is still served without the values this deployment asserts. **The message names the model** | check the image is `v2.7.0` or later (`deploy-workbench/bifrost-image.ts`; the route does not exist below `v2.6.0`), then the gateway call section below. `GET /api/models/datasheet?overridden_only=true` shows what the gateway holds |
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

1. [Swap the sentinel for a real credential](#1-swap-the-sentinel-for-a-real-credential)
2. [Rotate the client secret](#2-rotate-the-client-secret)
3. [Re-pin the network allowlist](#3-re-pin-the-network-allowlist)
4. [Mint a hand-minted key and smoke-test the fallback](#4-mint-a-hand-minted-key-and-smoke-test-the-fallback)

Plan and reasoning: [`foundry-backup-provider.md`](./foundry-backup-provider.md).
The resource itself: `deploy-azure/` (stack `organization/azure/main`), the
account `goodparty-foundry` in `rg-foundry`. **Do not** add `azure` to
`deploy-workbench/bifrost/vk-mint-template.json` or to
`governance-overrides.json` to make the fallback reachable — those two are the
access control, the validator refuses the second one, and the managed-key guard
depends on them staying that way.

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

**This is the access path, and it is the only one.** No Lambda-managed key ever
carries Azure: the template does not, and the validator refuses an override that
names it. A key created by hand in the dashboard carries no Lambda marker, so
the janitor never touches it — which is what keeps it out of a job that
deactivates things, and here that is a feature.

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
   deployments `utils/foundry-models.ts` lists — one today, `gpt-6.2-sol`. An
   empty `allowed_models` is deny-by-default, so it must name one:

```sh
curl -sS -X POST "$GW/api/governance/virtual-keys" \
  -H "X-Bifrost-Setup-Token: $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "name": "oncall-foundry",
    "description": "hand-minted Foundry fallback key; no lambda-managed marker on purpose. Owner: <who>. Expires: <date>.",
    "is_active": true,
    "provider_configs": [
      { "provider": "azure", "allowed_models": ["gpt-6.2-sol"], "key_ids": ["*"] }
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
`["gpt-6.2-sol"]`. That is read from the pinned tag rather than exercised.
**Verified 2026-12-10:** the key that worked was scoped to `gpt-6.2-sol` while
the request named `azure/gpt-6.2-sol`. A prefixed entry was not tried, and this
page does not say to use one.

**The description must not start with the Lambda marker.** A key that does is
one the janitor will converge and eventually deactivate, which is the opposite
of what this key is for.

3. Store the returned key value in the on-call password manager, not in a shell
   history or a repository. Nothing in this deployment stores it for you.

4. **Smoke-test before anything is pointed at it.** A fallback whose credential
   was never exercised is a fallback nobody knows is broken.

**Name the provider in the request, and know which route you are on.** Two
things about this call matter on 2026-12-10's evidence, and only the first of
them was the cause of the failure:

- **the model is `azure/gpt-6.2-sol`, not `gpt-6.2-sol`.** On the live gateway
  on 2026-12-10 a call with `"model": "gpt-6.2-sol"` came back `400 could not
  auto resolve a provider for the request, please specify a provider
  explicitly`, and the same key and body with `"model": "azure/gpt-6.2-sol"`
  succeeded. The likely reason is in `config.json`: the Azure key declares the
  deployment as `gpt-6.2-sol` and the Bedrock key declares
  `global.openai.gpt-6.2-sol`, which is a *different string*. That is not the
  whole story and the page should not pretend it is — a pinned-image boot on
  the same day, against a local gateway and `/v1`, resolved the **bare** name to
  `azure` and failed later on the sentinel credential. So resolution of the bare
  name depends on what the gateway's model catalogue holds at the time, and a
  prefix is the one form that does not. Use it.
- **the route is `/v1/chat/completions`.** The gateway also answers on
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
| `400` `could not auto resolve a provider for the request, please specify a provider explicitly` | Governance allowed the request and routing then found no single provider for the model name — nothing was called, and the key is fine | qualify the model in the request: `azure/gpt-6.2-sol`, as above |
| `401` from Azure | The service principal's secret is wrong or was rotated without a restart | step 2 |
| `403` from Azure, quickly, with no auth detail | The network ACL does not allow the NAT address | step 3 |
| `404` deployment not found | The key names a deployment that does not exist | `utils/foundry-models.ts` and `pulumi stack output` on `organization/azure/main` |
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
`transports/bifrost-http/handlers/inference.go` at `v2.7.0`), and the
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
   window and that its virtual key is the one that made it.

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
