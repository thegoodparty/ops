# LibreChat, self-hosted

> **Reading conventions.** Requirements come from the engineer's brief
> (Workbench account, Google SSO against the existing Workspace, per-user
> budgets, no Bifrost). Calls made while writing are marked **decided here**,
> with the reasoning, so review can argue with the reasoning rather than guess
> at it. Claims about LibreChat are cited to the upstream repository at
> `v0.8.9`; anything not verified is marked **unverified**, with how to check
> it. The per-user budget section says exactly where the cap holds, where it
> leaks, and what closing the leak costs.
>
> This plan changes no infrastructure by itself. Every step in "Progress" is a
> PR or a console action, and this document is a frozen spec: status is derived
> from the PRs that name it, never written here.

## Objective and success criteria

Give every GoodParty person a browser chat that is the org's, not a vendor's,
without adding a second place keys live and without letting one person's
enthusiasm become an unbudgeted bill.

Success, in the order it should be proven:

1. **One URL, Google sign-in only.** `https://chat.workbench.goodparty.org`
   loads, the only way in is "Continue with Google", and an account outside
   `goodparty.org` cannot complete a login even if it guesses the URL.
2. **No password login, no open registration.** A Workspace account that is not
   in the allowed set is refused, `ALLOW_EMAIL_LOGIN=false` is asserted in the
   running container (not just in a file), and there is no self-serve
   "sign up" path that reaches a model.
3. **Bedrock spend on one identity, not on engineers.** Every Bedrock call from
   LibreChat is made by the ECS task role. `WorkbenchAccess` keeps holding no
   model invoke, per `utils/bedrock-models.ts`; the model allowlist for this
   deployment is a data file of its own, narrower than the coding sandbox's.
4. **Fireworks on an org key nobody can copy out.** The key lives in Secrets
   Manager, reaches the container as an env var, and never reaches a browser.
5. **A per-user cap that holds for a defined fraction of traffic, and a number
   that says which fraction.** LibreChat's balance system is enabled, no
   auto-refill anywhere, every priced model carries an explicit rate, and a
   reconciliation job compares LibreChat's ledger against the provider bills
   monthly. "The cap is exact" is not a success criterion, because upstream
   does not claim it and the code does not do it; see "Per-user budgets".
6. **Restorable.** Mongo's data can be restored into a scratch environment from
   a snapshot and a login and a conversation read work afterwards. A backup
   nobody has restored is a belief.
7. **A rollback that is a revert.** Reverting the `deploy-workbench/` commit
   returns the service to the previous image and the previous config; nothing
   about the rollback needs a provider-side change.

Explicitly not success criteria:

- **High availability.** One Fargate task, one Mongo, single-AZ, and the same
  posture Bifrost's plan takes for the same reason: this is the inner loop and
  it has no SLO (`docs/workbench-account.md`, "What belongs here").
- **Feature parity with the commercial apps.** Agents, MCP, code interpreter and
  RAG are all in the product; this plan turns most of them off in phase 1 and
  says which phase turns each back on.
- **Replacing Bifrost.** Bifrost stays the coding-harness gateway. This is a
  second, differently-shaped consumer that the brief puts on the providers
  directly.

## Architecture

```mermaid
flowchart LR
  user["Browser<br/>goodparty.org person"] -->|HTTPS| alb["ALB<br/>chat.workbench.goodparty.org"]
  alb -->|":3080"| api["LibreChat API<br/>Fargate task<br/>(single container)"]
  api -->|"Google OAuth"| google["Google Identity<br/>Workspace, Internal client"]
  api -->|"IAM task role"| bedrock["Amazon Bedrock<br/>us-west-2"]
  api -->|"Bearer key"| fireworks["Fireworks AI<br/>US-only serverless"]
  api --> mongo[("MongoDB<br/>DocumentDB 5.0")]
  api --> meili[("Meilisearch")]
  api --> redis[("ElastiCache Redis")]
  api --> s3[("S3<br/>uploads, avatars")]
  api --> cw["CloudWatch Logs<br/>+ alarms"]
  cw --> sns["SNS topic<br/>aws-workbench@goodparty.org"]
  api -.->|"no RAG, no agents in phase 1"| off["RAG API / pgvector<br/>(not deployed)"]
```

Component inventory. "Managed" means a provider runs it; "self" means this
deployment runs the process and owns its backup.

| Component | Runs where | Managed / self | Why |
|---|---|---|---|
| LibreChat API (serves the React client too) | ECS Fargate, private subnet, 1 task | self, image is upstream's | One process serves `/api` and the built client; `Dockerfile` `CMD ["npm","run","backend"]`, client built into the image. The compose file's separate `client`/nginx service is optional (`docker-compose.yml`, `client/nginx.conf`), and a plain ALB → 3080 works. |
| MongoDB | Amazon DocumentDB **5.0**, instance-based, `db.t4g.medium` | managed | LibreChat's store is Mongo (`MONGO_URI`). DocumentDB 5.0 is the only AWS-native option upstream has adjudicated; see "State, and the DocumentDB question". |
| Meilisearch | its own ECS task on the same cluster | self | Conversation search (`SEARCH=true`, `MEILI_MASTER_KEY`). Its own task rather than a sidecar: it wants its own memory and restart behaviour. Data is a derived index; losing it costs a re-index, not history. |
| Redis | ElastiCache Redis, `cache.t4g.micro` | managed | Needed for multi-node and for resumable streams (`USE_REDIS`). With one task it is optional, which is why step 20 defers it: deploying it on day one buys nothing a single task needs, and turning it on later is a config change plus a task replacement, not a migration. |
| Vector store (pgvector) | **not deployed** in phase 1 | — | Only the `rag_api` uses it, and RAG_API_URL is only needed for file search and document chat (`api/server/services/Files/VectorDB/crud.js` throws `RAG_API_URL not defined`). Turning file search off removes two services. |
| Uploads and avatars | S3 bucket in Workbench, `fileStrategy: "s3"` | managed | The task's filesystem is ephemeral, and the S3 client already prefers the default credential chain (`packages/api/src/cdn/s3.ts`), so no static keys. |
| ALB + ACM + Route 53 | Workbench, `*.workbench.goodparty.org` | managed | The same ingress idiom as `deploy-workbench/ingress.ts`. |
| Logs, alarms | CloudWatch + SNS email | managed | Same alert address and topic shape as `deploy-workbench/alarms.ts`. |
| Admin panel | **not deployed in phase 1** | — | A separate app and image (`registry.librechat.ai/librechat-ai/librechat-admin-panel`), with no data store of its own; every change goes through `/api/admin` into Mongo. Phase 3 (step 21): its own ECS service and URL, `ADMIN_PANEL_SESSION_SECRET`, `ADMIN_PANEL_URL` on the API, and the Google callback `/api/admin/oauth/google/callback`. It manages users, roles, groups, grants and config; **balances are not among them**, so the balance scripts stay. |

Two deliberate omissions from **phase 1**, both because they add a service and
a data path the first phase does not need: no RAG/vector store (phase 4), and
no code interpreter (phase 3, step 22).

### One task, and what that costs

**Decided here.** One Fargate task, `desiredCount: 1`, `minimumHealthyPercent: 0`
/ `maximumPercent: 100` — the same no-overlap setting `deploy-workbench/ecs.ts`
uses, and for a stronger reason here: two replicas without Redis are a
correctness problem, not a capacity one (`docs/configuration/redis` says Redis
is "required for horizontal scaling"). One task at 1 vCPU / 2 GB is the starting
size; `alarms.ts`'s lesson is that the size should be revised on measured CPU,
not guessed twice, so the plan starts at the Bifrost task's proven size and
treats resizing as a one-line change with a measurement behind it.

The cost of one task is that a task replacement is an outage of tens of seconds.
For an internal chat with a dozen users that is the right trade; the
alternative is two tasks, Redis, sticky-ish sessions and a shared uploads bucket
on day one.

### State, and the DocumentDB question

Three stateful things, three different answers:

- **Mongo.** Upstream ships `mongo:8.0.20` in compose. AWS's managed Mongo is
  DocumentDB, and upstream has done the work: `packages/data-schemas/misc/documentdb/documentdb-compat.md`
  was adjudicated against a live **DocumentDB 5.0.0** cluster on 2026-08-30 and
  concludes "DocumentDB 5.0+ instance-based is a supportable target". Two
  consequences that shape this plan: transactions are probed at runtime and fall
  back to non-transactional writes
  (`packages/data-schemas/src/utils/transactions.ts`), so **a replica set is
  not required**; and partial unique indexes are supported on 5.0 instance-based
  but not on elastic clusters, so **elastic is excluded**. The compose file's
  `docker-compose.mongo-replica.yml` is a local-development convenience, not a
  production requirement.
- **Meilisearch** is derivable. The index is rebuilt from Mongo, so its backup
  is not a correctness control.
- **Redis** holds caches, rate-limit counters and stream state. Losing it
  mid-conversation loses that conversation's in-flight stream, which the user
  sees as a stall and retries.

**Sizing, and the Bifrost incident this plan must not repeat.** Bifrost's
Postgres started at `db.t4g.micro` on the same "small and burstable" argument,
and the gateway went down when the instance's storage saturated on IO. The
class was raised in the console to `db.m5.large` (x86) to end the outage, and
`c4e5627` reconciled the code; `e939198` added the alarms that had been missing
— `FreeableMemory` and `DiskQueueDepth` — because the task had CPU and memory to
spare throughout. Three lessons land here: the failure was IO, not CPU; the
task's own metrics looked healthy while the database was down; and a console
resize the code does not agree with is a second outage waiting for the next
apply.

So `db.t4g.medium` is a hypothesis, not a default. **Unverified:** whether it is
enough for a dozen people, and whether DocumentDB's T4g CPU-credit behaviour
shows up under LibreChat's startup index builds. Verify with a spike that
includes a realistic data set and repeated index builds, and watch
`DiskQueueDepth`, `ReadLatency` and `WriteLatency` as well as `CPUUtilization`,
`FreeableMemory` and `CPUCreditBalance`; add the memory and disk-queue alarms in
the same PR as the cluster, not after an outage. T4g medium runs in unlimited
mode and bills $0.09/vCPU-hour above baseline
([DocumentDB pricing](https://aws.amazon.com/documentdb/pricing/)), which is a
bill, not an outage — but IO saturation is an outage, so if the spike shows
queueing, move to a non-burstable class rather than buying credits.

## Deployment in Workbench

**Decided here: `deploy-workbench/`, a new Pulumi module tree, one PR per step,
in the repo's existing convention.** The reasons are the repo's own: the
workbench account exists for exactly this kind of tool
(`docs/workbench-account.md`, "What belongs here" — "any future shared gateway
or metering proxy"), its stack is `organization/workbench/main` with an
explicit provider into account `024901689212`, its CI role is
`github-actions-workbench-deploy`, and the SCP that binds the account is
maintained in `deploy-org/policies.ts`.

Caveat before anyone starts: **`deploy-workbench/` is de-owned** in
`.github/CODEOWNERS`, so implementation PRs here can merge on a
`delegate-reviewer` approval when they name this plan. `docs/` is not de-owned,
so *this* PR needs a human on `@thegoodparty/gp-contrib`.

One thing this plan does **not** need, and a reader may expect it to: nothing in
it touches `deploy-org/policies.ts`. The workbench SCP was already relaxed for
`rds:*` before the Bifrost database, and what this deployment needs is either
outside the deny list or inside `us-west-2`: ECS, ECR, ELB, ACM, Route 53,
CloudWatch, Secrets Manager and S3 within the account are all regional and
unnamed by `DenyDataStores`; `bedrock:*` is both region-exempt and unlisted.
DocumentDB is the one worth checking rather than assuming — its actions are
`docdb:*`, not `rds:*`, and while neither `DenyDataStores` (`dynamodb:*`,
`redshift:*`) nor `DenyOutsideHomeRegion` (us-west-2 only) names them, nobody
has run a DocumentDB apply under this policy yet. Verify with step 3's first
`pulumi preview`, which fails loudly with `AccessDenied` if that is wrong.

### Compute

ECS Fargate, one task, `awsvpc`, private subnets, x86_64 (upstream publishes
`linux/amd64`). The task definition copies `deploy/components/worker.ts`'s idiom
via `deploy-workbench/ecs.ts`: execution role with the managed ECS policy plus
`secretsmanager:GetSecretValue` on the named secrets, a separate task role, no
`secrets` from Pulumi-created containers where the values are real, `awslogs`,
`linuxParameters.initProcessEnabled`.

Health check: `GET /health` returns `200 OK` (`api/server/index.js`). The ALB
target group's health check is that path — the same shape `ingress.ts` uses.

The task runs **one container**, LibreChat. Meilisearch is a separate service on
the same cluster and arrives in step 19, not beside the app on day one: a
crash-looping search sidecar would take chat down with it, and phase 1 does not
need search to prove the thing works.

### Networking, DNS and TLS

- Reuse the workbench VPC. `deploy-workbench/network.ts` already builds a /16
  with two public and two private subnets across `us-west-2a`/`us-west-2b`, one
  NAT, and the two security groups the ALB and tasks use. The plan adds **one
  ALB security group rule set and one task security group** for LibreChat rather
  than reaching into another service's group, which is the placement rule
  `bifrost-vk-mint.ts` and `usage-export.ts` follow ("a rule belongs with the
  job that needs it").
- Hostname: `chat.workbench.goodparty.org`, in the existing
  `workbench.goodparty.org` zone (`deploy-workbench/dns.ts`). ACM DNS
  validation in the same zone, Route 53 alias to the ALB — `ingress.ts` is the
  template.
- No port 80 listener. `ingress.ts` removed its redirect listener because a
  relative redirect from an `http` request leaked a credential over cleartext;
  the same reasoning applies here and the cheaper answer is the same: nothing
  answers on 80.
- Egress: the task needs `bedrock-runtime` and `secretsmanager` (private
  endpoints or NAT — NAT in phase 1, since the network module has one), plus
  HTTPS to `oauth2.googleapis.com`, `openidconnect.googleapis.com` and
  `api.fireworks.ai`. **Verify before building:** whether the workbench SCP's
  `DenyOutsideHomeRegion` statement constrains the *client's* region only.
  Bedrock is exempt (`bedrock:*` is in `REGION_EXEMPT_SERVICES`), and
  `chat.workbench` traffic to Google and Fireworks is ordinary HTTPS egress, not
  an AWS API call, so it is not what that statement inspects. Unverified in the
  sense that no one has run it; verify with one container in the account doing a
  `curl` to both endpoints.

### Secrets

**Decided here: two Secrets Manager containers, created by a committed
`fill-secrets.sh`, not by Pulumi.** That is exactly what `bifrost/fill-secrets.sh`
does and for the reason recorded in `deploy-workbench/index.ts`: a
Pulumi-owned container can be *replaced* and delete a real value, and declaring
it means `pulumi preview` needs `secretsmanager:GetSecretValue`. The task
definition references secret names and JSON keys only.

| Secret | Keys | Who reads it |
|---|---|---|
| `librechat/app` | `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `MEILI_MASTER_KEY`, `GOOGLE_CLIENT_SECRET`, `FIREWORKS_API_KEY` | execution role, into the container's environment |
| DocumentDB | RDS/DocDB-managed master password, `username`/`password` keys | execution role, injected as `MONGO_URI`'s userinfo or separate env |

`CREDS_KEY`/`CREDS_IV` are the encryption pair for stored user credentials;
`docs/configuration/upgrade` is explicit that replacing them "is not a
migration", and the values must be byte-identical across every replica forever.
They go in the restore runbook.

### CI/CD

**`deploy-workbench-librechat.yml`**, a sibling of the existing
`deploy-workbench.yml`. **Decided here: a separate workflow**, because the
existing file's `BIFROST_*` env literals, its four image-mirror steps and its
`--exclude` workaround are all Bifrost-specific, and a workflow that pushes two
unrelated images will eventually push one of them for the wrong reason. The cost
is a second concurrency group and a second copy of the assume-role block, which
is cheaper than the failure it prevents.

Shape, copying `deploy-workbench.yml` literally:

1. `push` to `main`, paths `deploy-workbench/librechat/**` and the workflow
   itself. **No `pull_request` trigger and none is possible**: the
   `github-actions-workbench-deploy` role is trusted only for
   `refs/heads/main`, which that workflow's header states and which is why PR
   review is the gate.
2. `id-token: write`, assume `github-actions-workbench-deploy`, then
   `pulumi-deploy` inside the account through the provider.
3. Mirror `registry.librechat.ai/librechat-ai/librechat:v0.8.9` into ECR by
   digest, exactly as the Bifrost mirror does, with tag+digest pinned in a
   TypeScript module (`librechat-image.ts`) and a test that fails if the
   workflow's literal and the module drift — `bifrost-image.test.ts` is the
   pattern.
4. Apply, then a post-apply check: `GET /health` through the ALB, and one
   `curl` to `/api/config` asserting `registrationEnabled`/`socialLoginEnabled`
   are what the config says.

PR previews: `docs/pr-previews.md` records a read-only `pulumi-preview` role in
this account, and `deploy.sh` selects it via `providerRoleName`. The new module
inherits that for free as long as it lives in the same stack.

### Environments

**One.** The workbench account has no staging, and building one for an internal
chat would double the cost to answer a question that a second task definition
revision answers better. The rollout lever is the image tag and the config file,
both of which a revert undoes.

## Google SSO

The flow, in the order it happens:

1. Browser hits `https://chat.workbench.goodparty.org`. LibreChat's `/api/config`
   advertises `socialLoginEnabled`, the client renders "Continue with Google",
   and `ALLOW_EMAIL_LOGIN=false` removes the password form
   (`api/server/routes/config.js` reads `ALLOW_EMAIL_LOGIN`; the login route is
   gated in `packages/api/src/middleware/email.ts`).
2. The browser is sent to Google with scope `openid email profile`. The
   redirect URI is `${DOMAIN_SERVER}/oauth/google/callback`, which is what
   `api/strategies/googleStrategy.js` builds from `GOOGLE_CALLBACK_URL`.
3. `passport-google-oauth20` returns a profile. `api/strategies/socialLogin.js`
   calls `isEmailDomainAllowed(email, config.registration.allowedDomains)`
   **before** any user is created or found. A domain that is not listed fails
   with `Email domain not allowed`
   (`packages/api/src/auth/domain.ts` — an exact, lowercased domain comparison,
   not a suffix match).
4. With `ALLOW_SOCIAL_REGISTRATION=false`, the login is admitted only if the
   account already exists; an unknown email stops here with `Social
   registration is disabled`. An admitted login refreshes the avatar and
   follows an email change (`api/strategies/socialLogin.js`). If social
   registration is ever turned on, first login creates the account with the
   role `USER` and, under `balance.startBalance`, opens its balance record
   (`packages/api/src/auth/provision.ts`).

Exact configuration:

```dotenv
# .env, in the container (values from Secrets Manager)
DOMAIN_CLIENT=https://chat.workbench.goodparty.org
DOMAIN_SERVER=https://chat.workbench.goodparty.org
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...        # secret, injected
GOOGLE_CALLBACK_URL=/oauth/google/callback
ALLOW_EMAIL_LOGIN=false         # no password login
ALLOW_REGISTRATION=false        # /register returns 403 unless a valid invite token
ALLOW_SOCIAL_LOGIN=true
ALLOW_SOCIAL_REGISTRATION=false # only pre-provisioned accounts; see below
```

`ALLOW_REGISTRATION=false` closes `/api/auth/register` even though a local
account created that way would be `ADMIN` on an empty database — that door is
shut before the bootstrap below needs it (`api/server/middleware/validateRegistration.js`
returns 403 without an invite). What stays open is the Google social path for
accounts that already exist: `ALLOW_SOCIAL_REGISTRATION=false` means a first
Google login creates nothing, and `registration.socialLogins: ['google']` is
what limits it to Google — a second provider's strategy only mounts if its
credentials are set (`api/server/index.js` gates on `ALLOW_SOCIAL_LOGIN` and
each strategy's own config), and none are.

```yaml
# librechat.yaml
registration:
  socialLogins: ['google']
  allowedDomains:
    - 'goodparty.org'
```

Domain restriction is therefore **two independent controls**: the consent
screen's Internal user type (Google refuses any account outside the Workspace
organization before LibreChat sees a request) and `registration.allowedDomains`
(LibreChat refuses the login even if Google let it through). A third exists and
this plan does **not** use it: Google's `hd` claim, which an OIDC client can
require. `passport-google-oauth20`'s strategy is constructed without an `hd`
parameter (`api/strategies/googleStrategy.js`), and LibreChat never reads the
claim, so `hd` is not a control here. Say so rather than implying it is.

**A named allowlist, without a new credential.** `allowedDomains` is the whole
Workspace, which is broader than "the people who should have a chat account".
The narrower gate is pre-provisioning: `ALLOW_SOCIAL_REGISTRATION` is checked
only after the existing-user lookup (`api/strategies/socialLogin.js`), so with
it false a Google login for an account that already exists proceeds and one for
an unknown email fails with `Social registration is disabled`.
`config/create-user.js` accepts `--provider=google`
(`api/server/services/AuthService.js:413,449`), so the allowed set is created
ahead of time:

```bash
npm run create-user -- person@goodparty.org "Person" person --provider=google
```

with a generated password nobody uses, because Google is the only login.
`allowedDomains: ['goodparty.org']` stays as the outer check.

**Unverified:** this exact combination — a CLI-created `provider: google`
account, social registration off, then a Google login — has not been run.
Verify in the phase-0 spike: create one account, confirm it logs in, and
confirm a different Workspace account is refused. If it fails, the fallback is
`ALLOW_SOCIAL_REGISTRATION=true` with the whole Workspace, and the Google Group
gate below becomes the way to narrow it.

**Can the admin panel define the allowed set? No.** It manages accounts that
already exist — list/search, roles, groups, grants and config
(`docs/features/admin_panel`) — and it has no create-user or invite action and
does not sit in the login path. With Google SSO the account is created on first
login, so a panel that only edits existing accounts cannot decide who gets in.
The panel is still worth deploying (step 21) for roles, groups and config after
people exist; it is not the gate.

What Google Cloud needs, once, by whoever owns the Workspace project:

- A project, and an **OAuth consent screen of type Internal**. Internal is what
  limits sign-in to the organization; External + "Testing" would expire refresh
  tokens every 7 days, and External + Published would need verification for
  sensitive scopes. Bifrost's phase 0 item 4 records the same manual step for
  `bifrost.workbench.goodparty.org`.
- An OAuth client of type **Web application**, authorized JavaScript origin
  `https://chat.workbench.goodparty.org`, authorized redirect URI
  `https://chat.workbench.goodparty.org/oauth/google/callback`.
- Scopes `openid`, `email`, `profile`. No Admin SDK scope, so this is **not** a
  domain-wide-delegation credential, unlike the group-sync service account in
  `docs/google-group-sync.md`. That distinction is worth keeping: nothing here
  reads the directory.

**Admin bootstrap.** `registerUser` assigns `ADMIN` only when `countUsers()`
returns 0 (`api/server/services/AuthService.js`, "Only the first user in the
unscoped, single-tenant deployment bootstraps ADMIN"), and the **social path
does not do that at all** — a Google first login is always `USER`
(`packages/api/src/auth/provision.ts`: `const role = newUser.role ?? SystemRoles.USER`).
With `ALLOW_REGISTRATION=false` the local `/register` route 403s, and with
`ALLOW_EMAIL_LOGIN=false` a locally-created account could not log in anyway. So
**there is no supported first-admin path on an SSO-only deployment**, and the
bootstrap is one explicit write after the first Google login:

```bash
# a one-off ECS exec, or a temporary debug task in the same task definition
mongosh "$MONGO_URI" --eval '
  db.users.updateOne(
    { email: "<person>@goodparty.org" },
    { $set: { role: "ADMIN" } }
  )'
```

**Unverified:** the collection name and the exact update. `User` is a Mongoose
model created in `packages/data-schemas/src/models/index.ts` with no explicit
`collection` option in `packages/data-schemas/src/schema/user.ts`, so the
default pluralisation gives `users` — but I did not run it. Verify in the spike:
apply the update, log in, and confirm an admin-only route answers (e.g.
`GET /api/admin/users` returns 200 rather than 403). If the collection name is
wrong, `db.getCollectionNames()` on the scratch cluster answers it in one call.
Do this **once, by hand, before anyone else logs in** — the write is not
idempotent-safe against a typo and there is no audit trail on a shell write.

**Workspace groups as a gate: not supported, and deliberately not faked.**
LibreChat's only group-aware sign-in is OpenID Connect role sync
(`OPENID_ROLE_SYNC_*`, `packages/api/src/auth/openidRoleSync.ts`) and Entra ID
group sync. Neither reads Google groups, and reading them means a Workspace
service account with domain-wide delegation — the credential
`agent-swarm/README.md` and `docs/bifrost-gateway.md` both explicitly declined
to create, and which this plan does not want as a second reason. The access
control is the named allowlist above (or `allowedDomains` for the whole org if
the allowlist spike fails). If a Google Group is the desired source of truth,
the honest route is (a) build the delegated service account and gate on a group
in a login hook; (b) alias-as-domain does not work because Google does not
accept `chat-users@goodparty.org` as an email domain. Recommend (a) only if the
engineer wants group membership to be the gate; it is its own plan.

**Offboarding** is two things and neither is automatic:

- Removing the person from the Workspace suspends the Google account, so the
  next login fails at Google. Existing LibreChat sessions survive until
  `SESSION_EXPIRY` (default 15 minutes) and `REFRESH_TOKEN_EXPIRY` (7 days) run
  out, so the practical control is also **ban the LibreChat user**
  (`config/ban-user.js`, or the admin panel in a later phase), which
  `api/server/middleware/checkBan.js` enforces on every request.
- Their conversation data stays. Deletion is `config/delete-user.js`, and the
  admin panel's delete action is disabled upstream ("current LibreChat does not
  accept deletions through the admin API yet", `docs/features/admin_panel`).

## Model providers

**Decided here: Bedrock first, Fireworks second, and only two providers.**
Bedrock because the task role is already the account's model identity and
per-call attribution lands in the existing invocation log; Fireworks because it
is the provider the org already pays for and the models people already know.

### Bedrock

Configured by environment, not YAML:

```dotenv
BEDROCK_AWS_DEFAULT_REGION=us-west-2
# No BEDROCK_AWS_ACCESS_KEY_ID / _SECRET_ACCESS_KEY / _PROFILE:
#   an unset profile and unset static keys make the SDK use the default
#   provider chain, which on Fargate is the task role.
# BEDROCK_AWS_MODELS=...      # the visible list; see below
```

`packages/api/src/endpoints/bedrock/initialize.ts` reads exactly these, and its
comments state the intent: "In deployed environments, prefer IAM roles …If
neither `BEDROCK_AWS_PROFILE` nor Bedrock-specific static credentials are set,
the SDK uses its default provider chain." So **task role, no static key** —
which is also why there is nothing to rotate.

Model list. Two layers, and they are not the same list:

- **What the task role may invoke.** A new list in the repo, e.g.
  `utils/librechat-bedrock-models.ts`, reusing `bedrockInvokeResources()`'s shape
  (inference-profile ARNs with a wildcarded region plus
  `foundation-model` ARNs for the base model, per `utils/bedrock-models.ts`) but
  a *narrower* set than the coding sandbox's. Phase 1: three Claude models —
  one fast/cheap, one default, one strong. The reasoning for a separate file
  rather than extending `WORKBENCH_MODELS` is that the coding list is tuned for
  agents and moves on a different cadence; a chat product's list should not
  change because a coding model was added.
- **What the UI shows.** `BEDROCK_AWS_MODELS` (or
  `endpoints.bedrock.models` in `librechat.yaml`). Every entry must be a
  **cross-region inference profile ID**, not a bare `anthropic.*` model ID:
  upstream's `.env.example` says Claude 4+ models "cannot be invoked on-demand
  by their bare `anthropic.` foundation-model ID", and the `global.` profile is
  ~10% cheaper than the geo profile with no residency premium
  (`utils/bedrock-models.ts` makes the same call for the coding sandbox). In
  this account that means `global.anthropic.*`, which the SCP's `bedrock`
  exemption already permits.

Optional and worth knowing about: `endpoints.bedrock.guardrailConfig`
(`guardrailIdentifier`, `guardrailVersion`, `trace`) is supported, and an
optional `inferenceProfiles` map lets an application inference profile ARN be
substituted for a model ID. Phase 1 does **not** use either; see
"Cost, attribution, and what bypassing Bifrost costs".

### Fireworks

Fireworks is an OpenAI-compatible custom endpoint. In `librechat.yaml`:

```yaml
endpoints:
  custom:
    - name: 'Fireworks'
      apiKey: '${FIREWORKS_API_KEY}'          # env ref, resolved server-side
      baseURL: 'https://us.api.fireworks.ai/inference/v1'
      models:
        default:
          - 'accounts/fireworks/routers/deepseek-v4p1-flash-us'
        fetch: false                          # explicit list, not the account's catalogue
      titleConvo: true
      titleModel: 'accounts/fireworks/routers/deepseek-v4p1-flash-us'
      modelDisplayLabel: 'Fireworks'
      tokenConfig:                            # USD per 1M tokens; see below
        'accounts/fireworks/routers/deepseek-v4p1-flash-us':
          prompt: 0.45
          completion: 1.80
          cacheRead: 0.009
```

Notes that are load-bearing:

- `baseURL` is `https://us.api.fireworks.ai/inference/v1` — the US-only
  host — and the model id is a `-us` router
  ([US-only Serverless](https://docs.fireworks.ai/serverless/us-only-serverless)),
  matching the residency decision `docs/bifrost-gateway.md` already made for the
  coding gateway. Both halves are needed: the host scopes the traffic, the
  router scopes the model.
- `models.fetch: false` plus an explicit list. `fetch: true` asks
  `/models` and shows everything the account can reach, which is not what a
  curated internal chat wants.
- `tokenConfig` is required for the budget to mean anything, and it is the
  custom-endpoint spelling of per-model pricing: `prompt`, `completion`,
  `context`, `cacheRead`, `cacheWrite`
  (`packages/data-provider/src/config.ts`, `endpointSchema.tokenConfig`). It is
  authoritative when present: `packages/api/src/endpoints/custom/initialize.ts`
  says a "static override is authoritative — use it for the agent's billing and
  balance checks, not just the advertised UI token config".
- Fireworks model ids are OpenAI-ish but not in LibreChat's pricing table, so
  **without `tokenConfig` a Fireworks model bills at `defaultRate`** (`6`,
  i.e. $6/1M, in `packages/data-schemas/src/methods/tx.ts`) regardless of what
  Fireworks charges. That is the single highest-leverage config line in this
  document: it is what makes the balance a budget rather than a fiction.

Bedrock is the opposite case — it has a real table in `tx.ts`
(`bedrockValues`, cloned into `tokenValues`) — so Bedrock models bill roughly
correctly out of the box. "Roughly" is the word: the table is a
longest-substring match over model names, its Claude rows do not carry
per-tier long-context rates for every model, and the `global.` vs `us.` profile
difference (10%) is priced on only one entry. Reconcile, do not trust.

### Cost, attribution, and what bypassing Bifrost costs

Three losses and two gains, stated plainly.

**Loss: per-person attribution at Bedrock is gone.** Bifrost's plan leans on
the fact that `identity.arn` in the invocation log ends in the engineer's
Identity Center username. Here every call is the task role, so the invocation
log says "one role did 100% of the traffic". AWS documents the options
([Track usage and costs in Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/cost-management.html)):
IAM principal attribution (per-role, aggregated to per-usage-type-per-day),
application inference profiles with cost-allocation tags (per application, not
per user), and per-request metadata tagging (invocation logs only, tokens not
dollars). **None of them give per-user dollars without the caller being per-user
or the caller labelling each request.** LibreChat sets no request metadata
(`requestMetadata` appears only as a reserved Converse field in
`packages/data-provider/src/bedrock.ts`, and a user-supplied value would be
self-attribution, which is worse than none), and one task role serves everyone.
So: per-user attribution exists **only in LibreChat's own ledger**, which is
exactly why the balance work matters.

If per-user Bedrock dollars become a hard requirement independent of LibreChat,
the shape is a per-user assumed role at the gateway, not something this
architecture can add later without a proxy — i.e. it is Bifrost, or a
LibreChat-side STS call per user that this codebase does not have. That is the
honest cost of "no Bifrost".

**Loss: no cross-provider fallback.** Bifrost can fail over Bedrock→Fireworks
per request. LibreChat cannot fail a conversation over mid-stream; a provider
outage is a failed message and a model switch by the user.

**Loss: one more place keys and provider config live.** The Fireworks key is now
in two systems' secret stores (Bifrost's and this one). Rotation is two
`fill-secrets.sh`-shaped operations, not one.

**Gain: Bedrock spend is still capped account-wide.** The existing
`workbench-monthly-spend` budget in `deploy-workbench/index.ts` (actual and
forecasted thresholds, email) covers this deployment's Bedrock calls with no new
work, because it is an account budget.

**Gain: Fireworks has a real account-level spend limit.** `firectl quota update
monthly-spend-usd --value <n>` sets a monthly cap; at 100% "all API requests
pause automatically", with a warning email at 80%
([Account quotas](https://docs.fireworks.ai/guides/quotas_usage/account-quotas)).
That is a provider-side circuit breaker the Bedrock side does not have an
equivalent of at a per-deployment granularity.

## Per-user budgets

This is the section to argue with. Short version: **LibreChat's balance system
is a prepaid token-credit ledger denominated in dollars, enforced *before*
generation on an estimate and *after* generation on measured usage. It enforces
a per-user cap well for short requests, leaks for long ones, and leaks more for
anything that does not go through the one code path that checks it. It is a
budget, not a hard cap.**

### What it actually is

- **Credits are dollars × 10^6.** `CREDITS_PER_USD = 1_000_000` in
  `packages/data-provider/src/balance.ts`, with the rate tables in
  `packages/data-schemas/src/methods/tx.ts` documented as "USD per 1M tokens".
  So `startBalance: 20_000_000` is $20.00, and the UI's `display: 'currency'`
  divides by that constant. Token credits and dollars are the same number at
  different scales — there is no separate token currency.
- **Config is `balance` in `librechat.yaml`**, enabled per deployment:
  `enabled`, `startBalance`, `autoRefillEnabled`, `refillIntervalValue`,
  `refillIntervalUnit`, `refillAmount`, `refillMode` (`add` or `reset`),
  `reservationTtlMs`, `display`
  (`docs/configuration/librechat_yaml/object_structure/balance`). There are also
  `CHECK_BALANCE` and `START_BALANCE` env vars in `.env.example`, deprecated in
  favour of the YAML.
- **Per-user editing is a script, not an API.** `config/set-balance.js`,
  `config/add-balance.js`, `config/list-balances.js` are `npm run` CLIs against
  Mongo. There is **no admin API for balances** — `/api/balance` is the user's
  own read of their own record (`api/server/routes/balance.js` +
  `controllers/Balance.js`), and the admin users routes expose only list and
  search (`api/server/routes/admin/users.js`). The admin panel manages users,
  roles, groups and config; balances are not among the things the docs list it
  managing. **Unverified:** whether the panel's user page happens to show a
  balance and allow an edit — the docs do not say and I did not run it. Verify
  by opening one user in the panel against a scratch deployment. Assume not
  until then, and plan the runbook around the scripts.

### Where the cap holds

The enforcement path, precisely:

1. `BaseClient.sendMessage` wraps the turn in `withBalanceReservations`
   (`api/app/clients/BaseClient.js`), and every chat endpoint's client inherits
   it — `AgentClient extends BaseClient` (`api/server/controllers/agents/client.js`).
2. Before the provider call, `checkBalance` computes
   `tokenCost = promptTokens × getMultiplier(...)` and calls `reserveBalance`,
   which admits only if `tokenCredits − reservedCredits ≥ tokenCost`
   (`packages/api/src/middleware/checkBalance.ts`;
   `packages/data-schemas/src/methods/transaction.ts`). Admission is one
   conditional `$push`/`$inc`, so **concurrent requests cannot both spend the
   same last dollar** — that is a real property, not a claim.
3. The reservation is held until usage is recorded and released on any exit,
   renewed every half TTL, and expires after `reservationTtlMs` (default 30 min,
   minimum 10 s) if the process dies.
4. After the turn, `recordCollectedUsage` prices the measured tokens (including
   cache reads/writes at their own rates) and decrements the balance in the same
   write as the transaction rows (`packages/api/src/agents/usage.ts`,
   `packages/data-schemas/src/methods/transaction.ts`). Transactions are always
   recorded when balance is enabled, whatever `transactions.enabled` says.

So the guarantee is: **a user cannot start a request whose estimated prompt cost
exceeds their remaining credit, and their measured spend is deducted afterwards
at configured rates.** With `startBalance` set and `autoRefillEnabled: false`,
a user who runs out gets a `TOKEN_BALANCE` error rendered by
`client/src/components/Messages/Content/Error/BalanceError.tsx`, and cannot
start another turn until someone adds credit.

### Where it leaks

Ranked by how much money they can move:

1. **Overshoot on a single request.** Only the *prompt* is reserved. Completion
   tokens are unbilled at admission and are deducted after the fact, and
   `updateBalance` clamps at zero (`Math.max(0, …)`). A user with $0.05 left is
   admitted for any prompt that fits in $0.05 — say 16K tokens at a $3/1M model
   — and can then generate up to the model's full output window, which on
   Sonnet is 64K tokens at $15/1M, about $0.96. The deduction takes them to zero
   and the difference is absorbed by the account. There is no mechanism that
   stops generation when the balance crosses zero mid-stream. **This is the big
   one**, and it is inherent to pre-estimating prompt-only.
2. **`defaultRate` for anything unlisted.** A model with no rate row and no
   `tokenConfig` bills at `6` ($6/1M) for both prompt and completion. For a
   cheap Fireworks model that overcharges the user (the budget bites too early);
   for an expensive one it undercharges (the budget does not bite at all).
   Configured `tokenConfig` and a reviewed Bedrock model list are the control.
3. **Auto-refill silently defeats the cap.** `autoRefillEnabled: true` with
   `refillMode: reset` restores the allowance on the next admission once the
   interval is due — which is a monthly allowance, not a cap, and is the
   opposite of what this deployment wants. **`autoRefillEnabled` must be
   `false`**, and nothing in the UI enforces that per deployment; it is a config
   line and a test.
4. **Rate limits are not budgets.** `LIMIT_MESSAGE_USER` is `false` by default
   and `LIMIT_CONCURRENT_MESSAGES=true` with `CONCURRENT_MESSAGE_MAX=2`, so a
   user can run two streams; the reservation arithmetic handles that correctly,
   but "one user, many tabs, one expensive model" is a load question the budget
   answers only after the fact.
5. **Non-chat surfaces.** Summarisation, title generation and subagent calls are
   billed (they appear in `collectedUsage` and are priced), which is correct. The
   surfaces that are *not* billed are the ones that do not go through
   `BaseClient` at all: embeddings for file search (the RAG API is a different
   process with its own Bedrock/provider calls), and any future MCP tool that
   calls a model on its own. Phase 1 turns file search off, which removes the
   first.
6. **The ledger is only as good as the prices.** Every number above is
   LibreChat's own arithmetic. If the rate row is wrong, the cap enforces a wrong
   number. There is no reconciliation with the provider bill in the product.

### The design

**Decided here: a monthly allowance per user, no auto-refill, priced per model,
with a reconciliation job and a provider-side backstop.** Concretely:

```yaml
# librechat.yaml — the budget
balance:
  enabled: true
  startBalance: 20000000        # $20.00, i.e. 20 × CREDITS_PER_USD
  autoRefillEnabled: false      # the cap, not an allowance
  display: 'currency'           # show dollars, not credits
interface:
  contextCost: true             # per-message cost in the UI, so spend is visible
transactions:
  enabled: true                 # implied by balance, stated so it is not "optimised" away
```

Monthly, a scheduled job (EventBridge rule + a small Lambda, or a `scripts/`
entry run by a human) resets each active user's balance to the month's
allowance with `set-balance`, and writes the previous month's
`transactions` totals to S3 for the record. `set-balance` is a *replacement*,
which is what a monthly allowance means; `add-balance` would let a saver bank
credit and a spender compound, and neither is the intended policy.

The compensating controls, each with what it actually buys:

| Control | What it buys | What it does not |
|---|---|---|
| `autoRefillEnabled: false` | the cap cannot refill itself | someone with DB access can still set a balance by hand; that is auditable via CloudTrail/ECS exec logs |
| Explicit `tokenConfig` for every Fireworks model; reviewed Bedrock list | the numbers are the provider's prices | they drift when the provider changes prices; the monthly reconcile catches it |
| Fireworks `monthly-spend-usd` account limit | a provider-side stop for Fireworks, independent of LibreChat | it caps the *account*, not a person, and it pauses everything |
| `workbench-monthly-spend` budget (existing) | email at thresholds; forecast alerts | dollars, lagging hours, no per-user split |
| Monthly reconciliation: LibreChat `transactions` vs Fireworks `billing export-usage-costs` vs Bedrock CUR | a number that says whether the ledger is right | it is after the fact; it finds a bad price, it does not prevent one |
| Alarms on `TOKEN_BALANCE` violations (`api/cache/getLogStores.js` already has a violation store for it) | visibility into who is hitting the wall, and how often | it does not stop the overshoot |

**What a hard guarantee would cost.** Three options, all real:

- **Per-request output cap that scales with balance.** Not in the product. The
  cheap approximation is `max_tokens` per model spec in `librechat.yaml`
  (`modelSpecs[].preset.max_tokens`, accepted by `tModelSpecPresetSchema` which
  extends `tPresetSchema` in `packages/data-provider/src/schemas.ts`), which
  bounds the overshoot to `max_tokens × completion price` — set it to something
  a $20 allowance can absorb (e.g. 4K output) and the worst case is a few cents.
  **Recommended**; it is a config line and it converts "unbounded overshoot"
  into "bounded by the model's output cap".
- **A proxy that checks per user** — Bifrost, or a small shim — which the brief
  rules out.
- **Per-user IAM at Bedrock** (a role per person, assumed per request), which no
  part of this stack does and which would put an STS call in the chat hot path.

**Residual risk, stated as a number to be measured rather than asserted:** the
overshoot per request is at most one request's completion cost. With a 4K
`max_tokens` and a $15/1M output model, that is $0.06 per request, so a user at
$0 can overshoot by at most one admitted request's completion before the next
admission refuses them. Without `max_tokens`, it is the model's full output
window — two orders of magnitude more on the same model. That difference is the
whole argument for setting it.

## Operations

- **Backup and restore.** DocumentDB automated backups with a retention window
  (7 days to start) plus a manual snapshot before every image upgrade. The
  restore path is a snapshot into the same VPC plus the same Secrets Manager
  values, because `CREDS_KEY`/`CREDS_IV` are not in the snapshot and losing them
  makes stored credentials unreadable. **Rehearse it once** — that is a step in
  Progress, not a paragraph. Meilisearch and Redis are not backed up: one is
  derivable, the other is cache.
- **Upgrades.** Pin the image by tag **and digest**, mirror to ECR, bump in a PR.
  LibreChat's own upgrade guide (`docs/configuration/upgrade`, in-repo
  `UPGRADING.md`) is the authority, and it is not a no-op: `v0.8.9` ships
  explicit mixed-version switches (`credentials.writeFormat: legacy`,
  `emailChange.enabled: false`, `CODE_ENVIRONMENT_DECISION_VERSION=0`) that must
  be set while older replicas serve, and the `v0.8.8`→`v0.8.9` step needs an
  explicit **offline index migration** (`npm run migrate:tenant-indexes`, with a
  dry run first) for databases created at v0.8.7 or earlier. With one task, the
  migration is a one-off task run with the service stopped — the guide's
  `docker compose stop api; … run --rm` sequence, translated to `aws ecs
  run-task`. **This is the operation most likely to be done wrong**, which is
  why it is its own step.
- **Monitoring.** Four alarms on the same topic-and-email shape as
  `deploy-workbench/alarms.ts`: task CPU, task memory, ALB 5XX, and "no running
  task". Plus a log metric filter on `TOKEN_BALANCE` to see budget refusals, and
  a `never-ran`-style alarm for the monthly reset job (`usage-export.ts` has the
  pattern). LibreChat also exposes Prometheus metrics at `/metrics` behind
  `METRICS_SECRET` (`docs/configuration/metrics`); phase 1 does not scrape them,
  and says so rather than deploying a scraper nobody reads.
- **On-call surface.** None. This is the inner loop: alarms email
  `aws-workbench@goodparty.org` on the same SNS topic Bifrost uses, and the
  runbook entries land in one `docs/` PR per phase ("Where the runbook entries
  land"). If the service is down, people use another tool; there is no page.
- **Data retention.** Conversations persist by default. `interface.retentionMode`
  (`temporary` | `all` | `ephemeral`) can expire them
  (`librechat.example.yaml`). **Decided here: leave the default (`temporary`)
  in phase 1** and revisit when someone asks, because auto-expiring work chat is
  a policy decision, not an infrastructure one. The exposure to name in review:
  chat content will contain whatever people paste into it, including customer
  data, and nothing redacts it.
- **Day-to-day admin.** Add or remove a person's allowance (`set-balance`),
  promote or demote an admin (Mongo update until the panel exists), bans
  (`ban-user.js`), and the monthly reset. Everything else is a config PR.
- **Where the runbook entries land.** `docs/runbooks.md` and `docs/` generally
  are human-owned in `.github/CODEOWNERS`, while `deploy-workbench/` is
  de-owned. Writing each step's runbook entry in the same PR as its
  implementation would drag every step back into human review, so the entries
  accumulate and land once per phase in one `docs/` PR. That is a deliberate
  cost — a step merges with its behaviour documented in the PR body and its
  permanent runbook entry arriving a phase later — and it is the price of
  keeping implementation steps de-owned.

## Cost estimate

Infrastructure only, monthly, at `us-west-2` on-demand rates as of 2026-11.
Model spend is excluded on purpose: it is the thing the budget system exists to
bound and it is not a fixed cost.

| Item | Size | Unit price | Monthly |
|---|---|---|---|
| Fargate task (LibreChat) | 1 vCPU / 2 GB | $0.04048/vCPU-hr + $0.004445/GB-hr | ~$36 |
| Fargate task (Meilisearch) | 0.5 vCPU / 1 GB | same | ~$18 |
| DocumentDB | `db.t4g.medium`, 20 GB, single instance | $0.07566/hr + $0.10/GB-mo + IO | ~$57 + IO |
| ElastiCache Redis | `cache.t4g.micro` (step 20 only) | $0.016–0.026/hr | ~$12–19, deferred |
| ALB | 1 ALB + ~1–2 LCU | $0.0225/hr + $0.008/LCU-hr | ~$22–29 |
| S3 | <5 GB uploads | ~$0.023/GB-mo | <$1 |
| Secrets Manager | 2 secrets + API calls | $0.40/secret | ~$1 |
| CloudWatch | logs ~2 GB/mo, 30-day retention | $0.50/GB ingest | ~$2–5 |
| NAT gateway | already exists for Bifrost | shared | $0 marginal |
| **Total** | | | **~$145–175/month** |

and ~$133–156 with Redis deferred, which is the phase-1 number.

Assumptions stated: one of each task, 730 hours, on-demand list prices read from
AWS's own price list for `us-west-2` (`AmazonECS`, `AmazonDocDB`,
`AmazonElastiCache`, `AWSELB` offer files) rather than from a blog, no Savings
Plans, no data transfer beyond the ALB, DocumentDB IO light (a dozen users).
The two costs most likely to surprise are **DocumentDB IO** (billed per million
IOs; a chat product with search will do more than a gateway does) and
**Fargate at two tasks**, which doubles the compute line if Meilisearch is
given LibreChat's size rather than half of it.
The `db.t4g.micro` alternative would save ~$30/month and is where I would start
if the spike says it holds; `db.t4g.medium` is the safer default because
LibreChat's startup index builds are the known burst.

Not included: the model spend itself, which for a dozen people at a $20/month
allowance is bounded at ~$240/month by the budget and realistically much less;
and engineering time, which is the real cost.

## Rollout phases

Each phase is useful on its own and reversible on its own.

- **Phase 0 — decisions and console work (no PR, or one small one).** Google
  OAuth client and Internal consent screen; decide the phase-1 model list; decide
  the monthly allowance. Nothing else can start without the client.
- **Phase 1 — the smallest thing that works: chat, one provider, no budget.**
  DocumentDB, the ECR mirror, the task, the ALB, Google SSO with the named
  allowlist (or `allowedDomains` for the whole Workspace if the allowlist
  spike fails), Bedrock only, and no file uploads, no search, no RAG, no code
  interpreter. Success criteria 1, 2, 3 and 7. Deliberately **without
  balance**, so the ledger's behaviour can be watched against real traffic
  before it is allowed to refuse anyone.
- **Phase 2 — the budget.** Enable `balance` with a generous `startBalance`,
  `autoRefillEnabled: false`, `tokenConfig` for every model, `max_tokens` per
  spec, the monthly reset job, the reconciliation job, and the alarm on
  refusals. Success criteria 5 and 6 (the restore rehearsal belongs here, before
  there is data worth losing). This is the phase that decides whether the
  requirement is met; it is second because turning a cap on before anyone can
  see the numbers is how a cap gets a reputation for being wrong.
- **Phase 3 — shape it to what people asked for.** Fireworks as the second
  provider, Meilisearch and conversation search, S3 uploads, the admin panel,
  the code interpreter (its own sandboxed service, JWT-authenticated, no public
  ingress), Redis for a second task if load justifies it.
- **Phase 4 — the things this plan deliberately leaves out.** RAG and file
  search; a Workspace-group gate (its own plan, because it needs a
  domain-wide-delegated service account); retention policy.

## Progress

This list is a spec. It freezes when this document merges: status is derived
from the PRs that name it, per decision 11 of
[`plan-gated-merges.md`](./plan-gated-merges.md), each carrying

```
Plan: docs/librechat-self-host.md
Step: N
```

in its body on its own line. Nothing here is status and nothing here is updated
after merge.

- [ ] 1. Create the Google OAuth client (Web application, consent screen
      Internal, origin and redirect URI for
      `https://chat.workbench.goodparty.org`) and put `GOOGLE_CLIENT_ID` and
      `GOOGLE_CLIENT_SECRET` in hand. Console work with no PR, so it has no
      derived status — the same shape as phase 0 item 4 of
      [`bifrost-gateway.md`](./bifrost-gateway.md). Blocks every later step that
      involves a login.
- [ ] 2. Add `utils/librechat-bedrock-models.ts`: the phase-1 model list, its
      `invokeId`s as `global.` profiles, and a `bedrockInvokeResources`-shaped
      export. Tests pinning that every entry is a cross-region profile and that
      the list is a subset of what the account can invoke.
- [ ] 3. Add the DocumentDB cluster to `deploy-workbench/`: 5.0, instance-based,
      20 GB, private, encrypted, 7-day backups, deletion protection, and its
      managed master secret. One instance, not elastic — partial unique indexes
      are 5.0-instance-only. The class starts at `db.t4g.medium` only if the
      sizing spike in "State, and the DocumentDB question" shows headroom;
      memory and disk-queue alarms land in this same PR, per the Bifrost
      incident.
- [ ] 4. Add `librechat-image.ts` and the ECR mirror: the `librechat-ai/librechat`
      repository, tag+digest pin, a test failing on drift between the module and
      the workflow literal, and the mirror step in the workflow.
- [ ] 5. Add the network pieces: a LibreChat ALB security group, a task security
      group, and their rules — the ALB→task port, and task egress to DocumentDB.
      No new VPC, no new NAT.
- [ ] 6. Add the ingress: ALB, target group on 3080 with `/health`, HTTPS
      listener, ACM certificate for `chat.workbench.goodparty.org` with DNS
      validation, Route 53 alias, and **no port 80 listener**.
- [ ] 7. Add the ECS cluster, the LibreChat task definition and its service: 1
      vCPU / 2 GB, `desiredCount: 1`, `minimumHealthyPercent: 0`/
      `maximumPercent: 100`, `awslogs` to `/aws/ecs/librechat`,
      `initProcessEnabled`. Meilisearch gets its own step (19) so phase 1 runs
      two services, not three.
- [ ] 8. Add the two IAM roles: execution (managed ECS policy + read on the two
      secrets) and task (`bedrock:InvokeModel*`/`Converse*` on step 2's
      resources, and nothing else). No S3 permission until step 12.
- [ ] 9. Add `librechat/fill-secrets.sh` and the committed `librechat.yaml` and
      `.env` templates: Google client id and secret, the four crypto/JWT values,
      `ALLOW_EMAIL_LOGIN=false`, `ALLOW_REGISTRATION=false`,
      `ALLOW_SOCIAL_REGISTRATION=false`, `allowedDomains: ['goodparty.org']`,
      `socialLogins: ['google']`, and the Bedrock env. Pre-provision the named
      allowlist with `config/create-user.js --provider=google` if the phase-0
      spike in "Google SSO" passes. Generate `MEILI_MASTER_KEY` here even though
      Meilisearch is
      step 19, so the value never has to be added to a live secret twice. This
      is the first deploy that can actually log someone in.
- [ ] 10. Add the post-apply verification to the workflow: `/health` 200, and
      `/api/config` asserting email login is off and social login is on. This is
      what makes success criteria 1–3 checkable rather than asserted.
- [ ] 11. Rehearse a restore: DocumentDB snapshot into a scratch cluster, point
      a one-off task at it, log in and read a conversation. Record the elapsed
      time and the exact commands in the step's PR body; the runbook entry lands
      with the phase's `docs/` PR ("Where the runbook entries land").
- [ ] 12. Add S3 uploads: a bucket, `fileStrategy: "s3"` with `AWS_BUCKET_NAME`
      and `AWS_REGION`, bucket-scoped `s3:PutObject`/`GetObject`/`DeleteObject`
      on the task role, and a lifecycle rule. (Phase 3; it is here in step order
      because it is independent of the budget work and can land in parallel.)
- [ ] 13. Enable the budget: `balance` in `librechat.yaml` with the agreed
      `startBalance`, `autoRefillEnabled: false` and `display: 'currency'`. A
      test that reads the committed `librechat.yaml` and fails if
      `autoRefillEnabled` is not `false`, or if any model reachable through a
      custom endpoint has no `tokenConfig` rate — the check that has to exist
      before step 18 adds a whole provider of unlisted models.
- [ ] 14. Add `modelSpecs` with `preset.max_tokens` for every model to cap
      single-request overshoot, and `interface.contextCost: true` so the cost is
      visible to the person spending it.
- [ ] 15. Add the monthly reset job: an EventBridge-scheduled Lambda that sets
      each active user's balance to the month's allowance, writes the previous
      month's `transactions` summary to S3, and alarms if it has not run.
- [ ] 16. Add the reconciliation job: pull Fireworks
      `firectl billing export-usage-costs --group-by api_key` and the Bedrock
      cost from CUR/Cost Explorer, compare with the month's `transactions`
      totals, and report the delta in one comment on a tracking issue. That
      delta is the number success criterion 5 depends on, so the job is not
      optional even though nothing breaks without it.
- [ ] 17. Add the alarms: task CPU, task memory, ALB 5XX, no-running-task, a
      `TOKEN_BALANCE` metric filter, and the reset-job alarm — one SNS topic,
      email to `aws-workbench@goodparty.org`, the same shape as
      `deploy-workbench/alarms.ts`.
- [ ] 18. Add Fireworks as the second provider: the custom endpoint block with
      the US-only base URL and router ids, the key in `librechat/app`, and a
      `tokenConfig` row per model — which step 13's test will refuse to merge
      without.
- [ ] 19. Add Meilisearch as a second task and turn on conversation search:
      `0.5` vCPU / 1 GB, its own security group rule from the LibreChat task, a
      shared `MEILI_MASTER_KEY`, `SEARCH=true`, and the index rebuild exercised
      against the restored copy from step 11.
- [ ] 20. Optional, and only if phase 1's load says so: add Redis and a second
      LibreChat task, moving `desiredCount` to 2 and confirming
      `USE_REDIS_STREAMS` behaviour.
- [ ] 21. Add the admin panel as its own ECS service (phase 3): the
      `registry.librechat.ai/librechat-ai/librechat-admin-panel` image pinned by
      digest, `ADMIN_PANEL_SESSION_SECRET` in `librechat/app`, `API_SERVER_URL`
      at the internal API, `VITE_API_BASE_URL` at the public URL,
      `ADMIN_PANEL_URL` on the API, an ALB target group and listener rule on
      its own hostname, and the Google callback
      `${DOMAIN_SERVER}/api/admin/oauth/google/callback` registered on the
      OAuth client. It has no data store; every change goes through
      `/api/admin` into Mongo. It manages users, roles, groups, grants and
      config — **not balances** — so the balance scripts stay, and the
      balances question is re-opened only to confirm what the panel actually
      exposes. It is independent of the budget and can be pulled forward.
      Confirm the admin-panel entitlement before pulling or mirroring the
      image (`librechat.example.yaml` ties use to a purchased package).
- [ ] 22. Add the code interpreter (phase 3): the open-source
      `ClickHouse/code-interpreter` service as its own ECS service (API gateway,
      sandboxed workers, file server), no public ingress, a security-group rule
      from the LibreChat task only, `LIBRECHAT_CODE_BASEURL`, and JWT auth —
      `CODEAPI_AUTH_PROVIDER=librechat-jwt`, an Ed25519 private key in
      `librechat/app`, and the matching JWKS on the code service. `execute_code`
      stays in `endpoints.agents.capabilities`; `interface.runCode` decides
      which roles may use it. Sandbox network access off, stateless sessions,
      and memory/CPU/upload limits set on the code service; stateful sessions
      and attached code environments are separate decisions. S3 uploads (step
      12) are the file path. Verify with a spreadsheet upload and a Run Code
      block.

## Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Per-user cap leaks on long single requests** (prompt-only reservation, clamped balance) | High — it is how the code works | Medium — cents to dollars per user per month | `preset.max_tokens` per model spec (step 14); the monthly reconcile quantifies it; the runbook says what to do when one user's overshoot is large |
| A model is added without a rate, so it bills at $6/1M | Medium | High — the cap then enforces a wrong number | A test on the committed `librechat.yaml` (step 13) requiring a rate for every listed model; the Bedrock list is a reviewed file |
| `autoRefillEnabled` gets turned on in a config edit | Low | High — the cap becomes an allowance | Same test; and a note in the file beside the setting |
| DocumentDB is undersized, the way Bifrost's `db.t4g.micro` was | Medium | High — an IO-saturated store is an outage, and the task can look healthy throughout | The sizing spike in "State, and the DocumentDB question"; memory and disk-queue alarms in the cluster PR; move to a non-burstable class if the spike queues |
| Upgrade crosses a migration that needs the API stopped, and it is done live | Medium | High — corrupt or half-migrated indexes | The upgrade runbook, `migrate:tenant-indexes` dry run on a restored copy first, and stopping the service (one task makes this trivial) |
| Losing `CREDS_KEY`/`CREDS_IV` makes stored credentials unreadable | Low | High — every stored user credential is lost | Both are in Secrets Manager, versioned, and named in the restore runbook; the deployment never rotates them |
| Chat content contains customer or restricted data | Medium | High — a data-handling incident, not an outage | Say it in the rollout note; `retentionMode` is the lever; `docs/` data rules apply; no automatic redaction exists |
| The Workspace group gate people expected does not exist | High — it is not a LibreChat feature | Medium — broader access than expected | Phase 1 gates on the named allowlist (or `allowedDomains` if the spike fails) and says so; a delegated service account is its own plan (phase 4) |
| Google consent screen is External or Testing | Medium — the console is easy to get wrong | Medium — sign-in works but tokens expire weekly, or verification is demanded | A runbook entry with the exact screen, and a post-setup check; the symptom (weekly re-login) is distinctive |
| Bedrock per-user attribution is not available, so nobody can prove who spent what outside LibreChat | High — it is a consequence of one task role | Low for now, high if finance asks | The account budget catches total spend; per-user dollars come from LibreChat's transactions, and "Cost, attribution" states the limit |
| Two providers means two key-rotation procedures | High | Low | One runbook entry listing both stores; Bifrost's rotation procedure is the template |
| Fireworks account-level limit pauses the **coding** fleet too, since it is one account | Medium — if the limit is set low | High — coding stops | Set the limit above the coding fleet's historical peak; check with finance before setting it (open question 5) |

## Open questions a human has to answer

1. **Who may use it, and does "everyone at goodparty.org" mean everyone?**
   Recommended: the named allowlist — pre-provision the accounts that should
   have access and set `ALLOW_SOCIAL_REGISTRATION=false`, so a Workspace account
   that was not provisioned is refused. The fallback if the allowlist spike
   fails is `allowedDomains: ['goodparty.org']`, which means every employee gets
   a personal allowance and a chat box. A Google Group gate needs a
   domain-wide-delegated Workspace service account that this org has twice
   declined to create, so it stays its own plan (phase 4).
2. **What is the monthly allowance, and is `startBalance` the same number?**
   Recommended: one number, $20/month, with `startBalance` also $20 so a new
   account is not a special case. The tradeoff: at a dozen people that is a
   ~$240/month ceiling on model spend, which is cheap for the value but is a
   real number to approve; a lower number risks the first month being nothing
   but refusals, which is how a budget gets turned off.
3. **Which three Bedrock models, and may anyone reach the same ones as the
   coding fleet?** Recommended: one Haiku-class, one Sonnet-class, one
   Opus-class, all `global.` profiles, chosen from what the account already
   invokes — and accept that a chat product and a coding sandbox will want
   different defaults. The tradeoff: a narrower list is easier to price and
   harder to justify when someone wants "the good one"; a wider list makes the
   rate table a maintenance job.
4. **Does Fireworks belong in phase 1 or phase 3?** Recommended: phase 3, after
   the budget is live, because Fireworks is the provider whose prices are not in
   LibreChat's table and therefore the one most likely to make the first
   month's ledger wrong. The tradeoff: phase 1 then has one provider, and a
   Bedrock outage is a full outage until phase 3.
5. **What is Fireworks' account-level monthly spend limit, given the coding
   fleet shares the account?** Recommended: set it from a quarter of Bifrost's
   measured Fireworks spend plus headroom, not from a round number. The
   tradeoff: too low pauses the coding fleet as well as chat; too high is not a
   backstop.
6. **Do conversations expire?** Recommended: leave the default (`temporary`,
   i.e. only chats the user marks as temporary expire) for phase 1, and revisit
   with a policy rather than an infrastructure decision. The tradeoff: chat
   content — including anything pasted into it — persists indefinitely, and
   nothing redacts it.
7. **Does this deployment get its own Fireworks project/key, or reuse the coding
   fleet's?** Recommended: its own key, so a revocation is scoped and the
   usage export groups cleanly by key. The tradeoff: one more rotation
   procedure, and Fireworks keys are per-user/service-account with a maximum
   365-day expiry (`firectl api-key create`), so a rotation cadence has to be
   chosen.

## Upstream basis and version

The plan is based on `danny-avila/LibreChat` at tag **`v0.8.9`**
(`d4e85d2`, 2026-11-17) and the matching image
`registry.librechat.ai/librechat-ai/librechat:v0.8.9`. Facts were read from the
checkout, not from the docs site, wherever a file could answer: `docker-compose.yml`,
`deploy-compose.yml`, `.env.example`, `librechat.example.yaml`,
`api/strategies/googleStrategy.js`, `api/strategies/socialLogin.js`,
`packages/api/src/auth/domain.ts`, `packages/api/src/auth/provision.ts`,
`packages/api/src/middleware/checkBalance.ts`,
`packages/data-schemas/src/methods/tx.ts`,
`packages/data-schemas/src/methods/transaction.ts`,
`packages/data-provider/src/balance.ts`, `config/set-balance.js`,
`config/create-user.js`, and `packages/data-schemas/misc/documentdb/documentdb-compat.md`.
The docs site was used where the file did not: the balance object reference,
the upgrade guide, the Google OAuth guide, the admin panel guide, and the
metrics page. Every URL cited inline is that page.

Fireworks facts come from Fireworks' own documentation, which publishes
markdown twins (`https://docs.fireworks.ai/<path>.md`) — `Account quotas`,
`US-only Serverless`, `Create API key` and `Exporting usage costs` were read
that way. Bedrock cost attribution comes from AWS's
`Track usage and costs in Amazon Bedrock`.

LibreChat is MIT (`LICENSE`), and the balance system, Google SSO and the
Bedrock endpoint are in that repository. The admin panel is the exception to
check before phase 3: it is a separate image, and `librechat.example.yaml`'s
terms tie the right to download and use the admin panel code to a purchased
package and prohibit resale, redistribution or transfer. Confirm the
entitlement before pulling or mirroring
`registry.librechat.ai/librechat-ai/librechat-admin-panel`. The one thing that
is *not* in the product at all is the Workspace-group gate, and the plan says
so rather than planning around a feature that does not exist.
