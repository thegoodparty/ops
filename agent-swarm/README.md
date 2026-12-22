# Delegate swarm host

## What this is

The deployment of [agent-swarm](https://github.com/desplega-ai/agent-swarm)
v2.21.1 that shows up in Slack as **Delegate** and serves its dashboard at
https://delegate-swarm.infra.goodparty.org. One EC2 host in the infrastructure
account runs the whole stack in Docker Compose. This file is how to operate it.

## How it deploys

The AWS side is Pulumi, in `deploy-infrastructure/` (stack
`organization/infrastructure/main`, account 394495727159), and ships with
every merge to `main` through `.github/workflows/deploy-infrastructure.yml`.

Everything in `host/` except `scripts/` and `skills/` (see "Panel
hand-offs") is the contents of `/opt/agent-swarm/` on the host
(`host/systemd/` goes to `/etc/systemd/system/`). On deploy, Pulumi uploads
`host/` to `s3://delegate-swarm-config-394495727159/host/` and an SSM
association runs `host/install.sh` on the instance whenever any file
changed. `install.sh` copies the files in place, installs the systemd unit,
and runs `up.sh`, which renders `.env` from the secret, rebuilds the
dashboard if the version or login mode changed, runs `docker compose up -d`,
with Google login on syncs the dashboard
users (below), and last runs `sync-agent-config.sh` (see "Swarm state this
repo owns"). Compose
only recreates the containers whose definition changed. `pulumi up` waits
for the association, so a host that fails to take a change fails the
deploy. `install.sh` never stops the stack.

While the `DELEGATE_SWARM` secret has no value yet (a brand-new host),
`install.sh` installs the files and the unit, does not start the stack,
prints `install: DELEGATE_SWARM has no value yet` and succeeds.

So: to change the host, edit `host/` and merge. Do not edit files on the
host; the next deploy overwrites them.

## Where it runs

- AWS account 394495727159 (infrastructure), region us-west-2
- `delegate-swarm.infra.goodparty.org`
- Docker's state, including every compose volume, lives on a separate EBS
  data volume mounted at `/var/lib/docker`. `ec2-user-data.sh` mounts it
  before docker starts and formats it only if it is blank, so a replacement
  instance picks up the same state. The root disk holds nothing that matters.
- Secrets Manager secret `DELEGATE_SWARM` (filled by hand, never by Pulumi)
  with keys `API_KEY`, `CLICKUP_API_TOKEN`,
  `FIREWORKS_API_KEY`, `GRAFANA_SERVICE_ACCOUNT_TOKEN`,
  `SECRETS_ENCRYPTION_KEY`, `SLACK_APP_TOKEN`, `SLACK_BOT_TOKEN`, and
  optionally the three `OAUTH2_PROXY_*` keys that turn on Google login. There
  is no `ANTHROPIC_API_KEY` deliberately: every agent runs the Fireworks US
  router and holds no Anthropic credential.
- Container logs: CloudWatch Logs `/delegate-swarm/containers`, one stream
  per container. `docker compose logs` on the host still works.
- Memory: m6a.2xlarge (32 GB, no swap). The three agents are capped at
  26 GB together in `docker-compose.yml` (coder 12g, reviewer 6g, lead 8g)
  so the API, embeddings and proxies always keep the rest. The lead runs up
  to 10 tasks at once (`MAX_CONCURRENT_TASKS`, default 2) so background
  triggers cannot queue Slack mentions; its cap is sized for that. An agent that
  hits its cap has its biggest process OOM-killed in its own container. If
  the host itself runs short, the API is the last thing the kernel kills.
  The symptom of running short is both EBS volumes reading at their
  125 MB/s cap and `[db-client] slow sync statement blocked the event
  loop` lines in the api stream, while Delegate ignores Slack.
- GitHub identity: commits and PRs are authored by the `delegate-gp[bot]`
  App (see "Git identity"). There is no PAT.

`fill-secrets.sh` is the interactive way to fill the secret from a laptop.
After a secret change, re-run `up.sh` on the host (or merge any host change).

There is no SSO profile for the infrastructure account yet. Until there is,
assume `OrganizationAccountAccessRole` from a management admin session; the
top of `fill-secrets.sh` has the `~/.aws/config` profile
(`gp-infrastructure`) every command below uses.

## Disk

The 500 GB data volume fills from the agents' own clones and worktrees:
each gets its own `npm ci`, about 5 GB and 300k files for omni, and agents
never delete them. When the volume runs out of space or inodes, SQLite
rejects every write (`SQLITE_FULL` in the api stream), Delegate stops
answering Slack and tasks cannot be cancelled, while `/health` stays 200.

`disk-cleanup.sh` runs every 15 minutes as root from
`agent-swarm-disk-cleanup.timer`. In the coder, reviewer and lead volumes it
deletes `node_modules` from any checkout where nothing else has changed for
48 hours, or 6 hours once the volume is past 80%. Source trees, `.git` and
uncommitted work are never touched; the next task in that checkout reinstalls.
Each run first grows the filesystem to the volume's size (`xfs_growfs`), so
resizing the volume is only a change to `size` in
`deploy-infrastructure/agent-swarm.ts`.
It also prunes unused images and build cache. While `up.sh` holds
`/opt/agent-swarm/.deploy.lock`, which it does for a whole deploy, the run
reports its metrics and does nothing else: the sweep and the prunes compete
with the container swap and with the migrations the new api applies before it
serves, and a prune can drop an image the deploy pulled but has no container
for yet. It reports `DataVolumeUsedPercent` and `DataVolumeInodesUsedPercent`
to the CloudWatch namespace `DelegateSwarm` either way. The lock is mutual, so
a deploy that starts while a sweep is running waits for that sweep to finish
before it touches a container.

The alarms `delegate-swarm-data-volume-space` and
`delegate-swarm-data-volume-inodes` fire at 85%, or when the metric stops
arriving, and email `aws-infrastructure@goodparty.org` through the SNS topic
`delegate-swarm-alerts`. A full volume is not the only way this host stalls:
on 2026-11-10 a 3 minute outage was the deploy replacing the api, with the EBS
queue length under 2.5 and no OOM line anywhere (see "Upgrade agent-swarm").
To see what is using space:

```sh
sudo du -xsh /var/lib/docker/volumes/* | sort -h
sudo df -h /var/lib/docker; sudo df -i /var/lib/docker
sudo systemctl start agent-swarm-disk-cleanup; journalctl -u agent-swarm-disk-cleanup -n 5
```

## Connect

The instance id is the stack output `delegateSwarmInstanceId`
(`pulumi stack output delegateSwarmInstanceId` in `deploy-infrastructure/`),
or in the EC2 console of the infrastructure account (us-west-2).

```sh
AWS_PROFILE=gp-infrastructure aws ssm start-session --region us-west-2 --target <instance id>
```

## Shared files (agent-fs)

Agents and catalog scripts share files through agent-fs. Scripts see it at
`/afs`; agents use the agent-fs CLI with drive paths, which are the same path
without `/afs`. It is served by
[agent-fs](https://github.com/desplega-ai/agent-fs) with a local MinIO behind
it, both in the compose file. Nothing is published outside the compose
network and nothing is stored in AWS. On boot the API registers with agent-fs
and writes the shared org, drive and each agent's key into swarm config
(`AGENT_FS_DEFAULT_ORG_ID`, `AGENT_FS_DEFAULT_DRIVE_ID`, `API_AGENT_FS_API_KEY`);
only `AGENT_FS_API_URL` is set in compose. The panel-wave scripts pass the
recipient CSV, screenshots and the replies export through it. Bucket
versioning is off on purpose, so a delete is a delete. When you bump
agent-swarm, take the agent-fs image tag from the new
`docker-compose.example.yml`.

agent-fs is not reachable from a browser: the api service pins
`AGENT_FS_PROXY` off, so `/agentfs`, `/share` and `/site` return 404. Turning
it on publishes agent-fs at those three prefixes behind the same Caddy auth,
and enables the dashboard's Files page and Comb. Set it in the
`DELEGATE_SWARM` secret rather than in `.env`: `render-env.sh` rewrites `.env`
on every boot and only carries the keys that are in the secret. `/share` and
`/site` are public share pages gated by their own token.

## Upgrade agent-swarm

The lead and both workers run the upstream worker image as is. Until now
`up.sh` built `delegate-swarm-worker:<version>-<patch hash>` from
`host/worker-patch/Dockerfile`, because the upstream images then shipped a
Node with the October 2026 security holes, which the [October 2026 security
release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases)
fixes in 22.23.4. The image at v2.13.0 already ships Node v22.23.5 and the
one at v2.19.3 ships v22.24.0, so with the 2.19.3 bump the patch, the build
in `up.sh` and `WORKER_PATCH_HASH` in `render-env.sh` are gone. `install.sh`
deletes a leftover `worker-patch/` from the host. Adding a patch back means
restoring all three: the directory, the build in `up.sh`, and a tag that
carries the file's hash, or compose will not recreate the agents when the
patch changes. The API image has no Node and is used as is.

1. Edit `AGENT_SWARM_VERSION` in `host/render-env.sh`. It is the only place
   the version lives.
2. Check the new worker's Node:
   `docker run --rm --entrypoint node ghcr.io/desplega-ai/agent-swarm-worker:<version> -v`.
   v22.23.4 or later is all that is needed; there is no patch directory to
   maintain. A security release the image misses is the one reason to add one
   back (see above).
3. Merge. `up.sh` sees the dashboard marker
   (`ui-dist/.agent-swarm-version`) is stale and rebuilds the UI from the new
   tag, then recreates every agent-swarm container.

   A recreate is an outage, not a restart: the api leaves the compose network
   and is gone until its replacement is listening. That window is the drain
   (up to 30 seconds), the container swap, and the boot of the new process,
   which applies the release's schema migrations before it serves. Measured on
   2026-11-10, a 15-release bump spent 2m15s with no api container at all and
   then 33 seconds booting, 28 of them applying 40 migrations (one took 21
   seconds), so `/health` answered 502 through Caddy for about 3 minutes; both
   synthetic probes failed and the swarm-unreachable alert paged (ENG-11612).
   Budget minutes, not seconds, for a version bump. A task still running is
   superseded into a resume task on the same agent.
4. Check: `/health` is 200, the three agents show idle in the dashboard, and
   Delegate answers a mention in `#swarm-testing`.

Read the release notes for migrations before bumping; SQLite migrations are
forward-only, so the way back is the latest snapshot.

## Backups and restore

The state that matters is the `agent-swarm_swarm_api_data` volume (SQLite,
WAL) on the data volume, plus the agents' workspaces next to it. The
agent-fs volumes (`agent_fs_data`, `agent_fs_minio`) hold only working files
that scripts delete after use; nothing needs restoring from them. Snapshots
of the data volume are the backup; their schedule and retention are defined
with the host in `deploy-infrastructure/`. A snapshot is crash-consistent,
which SQLite recovers from like a power cut.

The swarm encrypts the secrets it stores in SQLite with
`SECRETS_ENCRYPTION_KEY`. That key lives only in the `DELEGATE_SWARM`
secret. A snapshot without the key restores everything except those secrets.

To restore one volume from a snapshot: create an EBS volume from it in the
instance's availability zone and attach it, then on the host:

```sh
sudo systemctl stop agent-swarm
sudo mkdir -p /mnt/restore
# Same filesystem UUID as the live data volume, so XFS needs nouuid.
sudo mount -o ro,nouuid /dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_<vol id without dash> /mnt/restore
sudo rsync -a --delete --numeric-ids /mnt/restore/volumes/agent-swarm_swarm_api_data/_data/ \
  /var/lib/docker/volumes/agent-swarm_swarm_api_data/_data/
sudo umount /mnt/restore
sudo systemctl start agent-swarm
```

Then detach and delete the restored volume.

## Google login

Off until the secret holds `OAUTH2_PROXY_CLIENT_ID`,
`OAUTH2_PROXY_CLIENT_SECRET` and `OAUTH2_PROXY_COOKIE_SECRET` (all three or
none; `render-env.sh` refuses a partial set). Then `up.sh` starts
`oauth2-proxy` and Caddy puts every browser path behind Google sign-in. MCP, `/health`, webhooks and OAuth callbacks stay open
because their callers carry their own credentials. The bypass list is the
`sso` snippet in `host/Caddyfile`.

To turn it on:

1. Google Cloud console, APIs and services, Credentials, Create OAuth client
   ID, type Web application. Authorized JavaScript origin
   `https://delegate-swarm.infra.goodparty.org`, redirect URI
   `https://delegate-swarm.infra.goodparty.org/oauth2/callback`. Make the consent
   screen Internal so only `goodparty.org` accounts can sign in.
2. `AWS_PROFILE=gp-infrastructure ./fill-secrets.sh --sso` from this
   directory. It asks for the client id and secret and generates the cookie
   secret.
3. On the host, `sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh`
   (or merge any host change).

Only the addresses in `host/allowed-emails.txt`, one per line, get past
the sign-in. Grant or revoke access with a PR to that file; the deploy
rewrites it in place and oauth2-proxy picks the change up without a
restart. A removed address loses the dashboard as soon as the deploy
revokes its token (below), and the login itself at its next hourly session
refresh (`OAUTH2_PROXY_COOKIE_REFRESH`). Revoke any other `aswt_` token that
person holds by hand. Google group membership would need a Workspace service
account with domain-wide delegation, which we chose not to create.

With login on, nobody pastes a key, and each person acts as themselves.
The API reads no identity from the login and only takes bearers, so:

- `up.sh` runs `sync-dashboard-users.sh` once the API is healthy. For each
  address in `allowed-emails.txt` it finds the agent-swarm user with that
  email (or alias), creating one if needed, and mints that user an `aswt_`
  token labelled `dashboard-sso`. It keeps a token that still works and
  revokes the `dashboard-sso` tokens of anyone no longer listed. A suspended
  user gets none.
- The tokens live only in `/opt/agent-swarm/dashboard-tokens.caddy`
  (owner-only, not in git or the config bucket), as Caddy `map` entries.
- Caddy maps the signed-in address (`X-Auth-Request-Email` from
  oauth2-proxy, ignoring case; any copy the client sends is dropped) to
  that token and
  sends it as the `Authorization` header on the login-gated API paths. A
  signed-in address with no token gets a 403.
- `build-ui.sh` builds the dashboard locked to this API with a placeholder
  key (`VITE_API_URL`, `VITE_API_KEY=aswt_sso_gateway`). The `aswt_` prefix
  makes the dashboard read its identity from `/api/whoami` instead of asking
  who you are. It is rebuilt whenever the login mode changes
  (`ui-dist/.agent-swarm-version` records version and mode).

Machine clients on the bypass paths (`/mcp`, `/mcp-user`, webhooks) keep
their own bearer.

What a person can do is what agent-swarm lets a user token do, which
depends on their role. `host/admin-emails.txt` is the admin list: after the
token sync, `sync-dashboard-users.sh` gives those addresses the built-in
`admin` role and every other swarm user, including people the swarm only
knows from Slack, `requester` (create, steer and cancel their own tasks; no
config changes, no answering approvals). Grant or revoke admin with a PR to
that file; an address there also needs to be in `allowed-emails.txt` to
sign in. Roles set by hand in the API are overwritten on the next deploy.

An admin can do nearly everything the operator key can do, with tasks,
config and token changes attributed to them. A user token cannot create or edit swarm-scope MCP servers (lead only),
steer a task someone else requested, refresh the model catalog, or read the
asset key audit. Do those with `API_KEY` from the host (as
`sync-agent-config.sh` does).

## GitHub App

Off until the secret holds `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID` and
`GITHUB_APP_PRIVATE_KEY` (all three or none; `render-env.sh` refuses a partial
set). Then it renders `GITHUB_DISABLE=false` and the API accepts GitHub App
webhooks at `/api/github/webhook`: `@`-mentions of the bot start tasks and
the bot reacts to the comment. The same App plus `GITHUB_APP_INSTALLATION_ID`
in the secret lets agents push and open PRs as `delegate-gp[bot]` (see "Git
identity" below); without the installation id the worker boot probe gets 404
and git/gh have no auth. The webhook path is open in both Caddy modes (the
signature is the credential).

1. Create the App in the thegoodparty org with webhook URL
   `https://delegate-swarm.infra.goodparty.org/api/github/webhook`, Issues and
   Pull requests Read and write, and the comment, review, issue and pull
   request events. Install it on all repositories in the org, which is what it
   is today; the ones that matter are `omni`, `ops` and `gp-pi`, the last for
   the merge exception in the lead's soul. Download a private key.
2. `AWS_PROFILE=gp-infrastructure ./fill-secrets.sh --github-app` from this
   directory. It generates the webhook secret if the secret has none (read it
   from Secrets Manager and paste it into the App), asks for the App id and
   the numeric installation id (`GITHUB_APP_INSTALLATION_ID`, from the App's
   installation settings URL), takes the path to the `.pem` and stores it
   base64 on one line (the API accepts base64 or raw PEM; raw does not survive
   `.env`), and asks for the bot name (the App slug). `GITHUB_BOT_ALIASES` is
   set to `delegate-gp-bot`. For App `3107048` on the thegoodparty org,
   `GITHUB_APP_INSTALLATION_ID` is the thegoodparty installation id.
3. On the host, `sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh`.

### Git identity

With the App keys in the secret, workers author git pushes and `gh` calls as
`delegate-gp[bot]`. The API container receives the App credentials from the
secret, plus `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_REPO_OWNERS`
(default `thegoodparty`). Workers do not receive the private key: the upstream
worker entrypoint drops it as API-only and configures `/usr/local/bin/swarm-github-token`
as the git credential helper and `gh` wrapper. On boot the worker runs
`swarm-github-token --app-only`, which asks `POST /api/github/installation-token`
for the installation's token; a request naming a repo of an owner in
`GITHUB_APP_REPO_OWNERS` resolves that repo's installation, provided the repo
is registered in the swarm. If the API answers 404 (App unconfigured, or no
`GITHUB_APP_INSTALLATION_ID` for the boot probe) workers fall back to
`GITHUB_TOKEN`, which this deployment does not set. Commits are authored
`delegate-gp[bot] <268660869+delegate-gp[bot]@users.noreply.github.com>`
(268660869 is the bot user id, not the App id; GitHub links the email to the
App by user id). The App only
reaches repos it is installed on, which today is every repo in the org;
`omni`, `ops` and `gp-pi` are the ones it is used on.

A merge that changes the host files restarts the agents on deploy (see
"Swarm state this repo owns"). Check from a worker:
`swarm-github-token --repo thegoodparty/ops >/dev/null`, and
`gh api repos/thegoodparty/ops --jq .full_name` works.

### Hill-climbing

Run hill-climbs locally with `npm run -s review:arms` in a checkout with credentials. See [Hill-climbing the delegate reviewer](../docs/hill-climbing.md).

## What lives in this repo and what lives in the swarm

The swarm keeps scripts, skills, schedules, souls, identities and plain
config in its own database, and the lead has a tool for each. Set those up by
asking Delegate in Slack, not with a PR. Nothing in this repo writes them, so
a change made from Slack or the dashboard survives every deploy.

- Scripts: ask Delegate to save the script to the global catalog
  (`script-upsert`). It typechecks on save.
- Skills: ask Delegate to create the skill and install it on the agent that
  needs it (`skill-create`, `skill-install`).
- Schedules: ask Delegate to create, disable or delete the schedule
  (`create-schedule`, `update-schedule`, `delete-schedule`). Do not use
  `POST /api/schedules`: that route does not record which agent created the
  schedule, so a script schedule runs as an agent that does not exist.
- Souls and identities: ask Delegate to update its own or another agent's
  (`update-profile`).
- Config: ask Delegate to set plain keys (`set-config`). Secrets are the
  exception: set them yourself in the dashboard as secret config, and never
  paste a secret into Slack.

A PR is the way to change anything else: the host (`docker-compose.yml`,
`Caddyfile`, `render-env.sh`, the worker image), AWS access
(`deploy-infrastructure/`), the Slack manifest, the login and admin lists,
and the three pieces of swarm state below. If a new script needs one of
those, for example an S3 permission or a Slack scope, only that part is a PR.

### Swarm state this repo owns

`host/sync-agent-config.sh` writes the following into the swarm's database.
`up.sh` runs it on every deploy, after the stack is up, so merging is all a
change to them needs:

- the global `SETUP_SCRIPT` config, from `host/global-setup-script.sh` (runs
  as root at every agent container start)
- the grafana and clickup MCP servers, installed on all three agents
- the model-catalogue overlay rows that teach the dashboard about the two
  routers the agents run (Standard and Spot): their reasoning levels, context
  windows, output limits and (display-only) US rates. They never touch the
  swarm's price book, so they do not change what a session is charged (see
  "Models")
- the two model profiles (`pi-deepseek-standard` and `pi-deepseek-spot`, the
  latter falling back to the former on a provider error), and the seeded
  `pi-regular` tier profile pointed at Spot with the same fallback
- each agent's harness and default profile, from `HARNESS_PROVIDER` and the
  Spot profile name (the `*_MODEL_OVERRIDE` values `render-env.sh` writes are
  the container env floor, not the runtime setting)

It restarts the lead and both workers only when the setup script changed, an
MCP server was newly installed, or a `.restart-pending` marker survived a
failed or interrupted earlier run (`touch`ed where `restart=1` is set — before
the setup-script `PUT` and before any MCP install `POST` — and removed only
after `docker compose restart` succeeds), because agents read those at start.
That restart runs BEFORE the model profiles and runtime defaults are written,
so `models.json` lists the Spot router before any agent defaults to it; the
restart touches only the three agent containers, not the api, so the PATCHes
that follow still work. A profile or default-model change applies to the next
session without a restart. A harness or model/profile set by hand in the
dashboard is replaced on the next deploy. Unlike the catalogue overlay and the
prune, a failed profile create/update or agent runtime PATCH fails the script:
leaving the agents on the old model silently is worse than a failed deploy.

To apply them without a deploy, on the host:

```sh
sudo -u ec2-user /opt/agent-swarm/sync-agent-config.sh
```

### Panel hand-offs

The panel-wave scripts and the `scale-to-win-panel-wave` skill keep their
source and tests in `host/scripts/` and `host/skills/`, but the deploy does not
ship them (`hostFiles` in `deploy-infrastructure/agent-swarm.ts` leaves both
directories out), and nothing pushes them into the swarm. The swarm's copies
are the live ones. To put an edit live, merge it, then ask Delegate to save the
script to the global catalog, or update the coder's skill, from the file on
`main`.

`s2w-2fa-code` computes the Scale to Win sign-in code from the config key
`S2W_TOTP_SEED`, which a human sets at agent scope on the coder agent. It
returns only the 6-digit code, and waits for the next 30-second step when under
5 seconds remain. A rejected code usually means worker clock drift, so check
NTP before touching the seed.

The hand-off scripts find work in the `#tevyn-api` posts gp-api writes for an
agent wave and send replies back through S3. They read these global config
keys (not secret except the token): `SLACK_BOT_TOKEN` (needs `channels:history`
and `files:read`), `TEVYN_API_CHANNEL_ID`, `PANEL_WAVE_AGENT_ID` (the coder's id;
`panel-waves-tick` sends its tasks to it), `HANDOFF_ENV` (`dev` or `prod`; dev
and prod share the channel, so only posts whose block `env` matches are taken)
and `REPLIES_BUCKET` (`tevyn-poll-csvs-develop` for dev, `-master` for prod;
optional `REPLIES_BUCKET_REGION`, default `us-west-2`). They live in the
swarm, so switching to prod is setting `HANDOFF_ENV` and `REPLIES_BUCKET` in
the dashboard or asking Delegate. The token is the existing global
`SLACK_BOT_TOKEN` secret (the Delegate bot's token). The host role may
only `s3:PutObject` under `agent-replies/` in the two buckets; gp-api's bucket
policy grants the other half.

- `tevyn-handoffs-new` returns `{handoffs, unreadable}`: the hand-off posts it
  has not returned before, as compact JSON (outreachId, sendAt, timeZone, mode,
  repliesKey, message, recipientCount, channel, ts), and the posts it could not
  read. It keeps a cursor in KV (`tevyn:cursor`) and claims each outreach id as
  `handoff:<outreachId>` = `{ state: 'new', slackTs, channel, sendAt, timeZone,
  mode, message, recipientCount }`, so an id is returned once and can still be
  handled from KV if nobody got its output. A post without the "Delegate is
  handling this wave" note is not ours and is skipped. A post that carries the
  note but cannot be read (no machine block, invalid fields, replies key
  mismatch) is never claimed: it is reported in `unreadable` with its reason and
  gets one warning reply in its own thread, deduped by `unparsed:<ts>`, and the
  cursor stops just before the oldest unreleased one so history still covers it
  next run. After 48h from first sight it stops holding the cursor and is
  reported with `released: true`.
- `tevyn-handoff-csv` (`channel`, `ts`) saves the post's recipient CSV under
  `/afs/tevyn-handoffs/` and returns only that path, never the Slack URL.
- `s2w-replies-upload` (`outreachId`, `exportPath`) PUTs the export to
  `agent-replies/<outreachId>.csv` in `REPLIES_BUCKET`, signed with SigV4 from
  the instance role's IMDS credentials (the swarm API container reaches IMDS
  at hop limit 2), returns the key and byte count, then deletes the export from
  agent-fs. A failed PUT keeps the export.

- `tevyn-thread-reply` (`channel`, `ts`, `text`, optional `filePath`) replies in a
  hand-off post's thread with `chat.postMessage`, or, with a png or jpg under
  `/afs/`, uploads it into the thread (`files.getUploadURLExternal` and
  `files.completeUploadExternal`, text as the comment) and deletes it from
  agent-fs. Worker agents have no Slack tools in agent-swarm (posting and
  uploading are lead-only), so the coder uses this script. It refuses text that
  looks like a phone number. The script filesystem is text only, so the image
  is read through `ctx.sh('base64 ...')`; smoke-test one upload on the host
  after the first deploy.
- `panel-waves-tick` is the dispatcher, meant to run on a schedule (below). Each
  run it (1) runs `tevyn-handoffs-new` through `ctx.swarm.script_run`, because
  catalog scripts cannot import each other, only to trigger the claim (the claim
  record already holds the hand-off, so only its `unreadable` list is carried
  into this result, and a failed run still leaves the KV scan, flagged as
  `triggerFailed`); (2) lists
  KV by the `handoff:` prefix; (3) for each record it should act on, writes
  `lease:<outreachId>` with a one hour expiry and bumps `attempts` (counted per action, with `attemptsFor`), then creates
  one coder task, "Handle <id> (schedule|export_replies) following the
  scale-to-win-panel-wave skill", `modelTier: regular`, carrying the hand-off
  fields as JSON. A record with a live lease is skipped, so a slow task is not
  started twice; if the task cannot be created the lease is dropped so the next
  run retries. It acts on `new` records, on `building` records with no live
  lease (a task that died mid-run), and on `scheduled` and `built` records past
  `repliesDueAt` (a shadow wave is scheduled by a person but exported by the
  agent). It leaves `replies_uploaded` and `needs_human` alone,
  and stops at 5 attempts per action. Its result lists `dispatched`, `skipped` (records
  with no stored details, exhausted attempts, unreadable record), `failed` and
  `unreadable` (hand-off posts the scan could not read); look there when a wave
  seems stuck. It sends with `allowDuplicate: true` because two
  waves posted together read as near-copies to the duplicate check.

### KV states

`handoff:<outreachId>` is shared by the scripts and the skill:

| state | meaning |
| --- | --- |
| `new` | claimed by `tevyn-handoffs-new`, waiting for a schedule task |
| `building` | a schedule task is working in S2W; a rerun resumes it |
| `built` | `mode: shadow`, campaign built, a person schedules it; replies due at `sendAt` + 48h |
| `scheduled` | `mode: auto`, scheduled and read back; replies due at `repliesDueAt` |
| `replies_uploaded` | replies export is in S3 |
| `needs_human` | the skill escalated in the post's thread; nothing touches it until a person clears the record |

`lease:<outreachId>` is `{ expiresAt }` with a one hour KV expiry. To release a
stuck item early, delete the `lease:` key; to retry an escalated one, set its
state back (`new` for a schedule, `scheduled` for an export) and clear
`needsHumanStep` and `needsHumanCause`.

### Scale to Win skill

`host/skills/scale-to-win-panel-wave/SKILL.md` is the coder's instructions for
building and scheduling a wave in Scale to Win with `agent-browser` and for
exporting its replies. It is installed on the coder. It needs these agent-scope config keys on the
coder, set by a human: `S2W_USERNAME`, `S2W_PASSWORD` and `S2W_TOTP_SEED`
(exported to the environment for the first two). The browser profile lives at
`/workspace/personal/s2w-browser-profile` on the coder's volume.

### Schedules

Nothing in this repo creates schedules; Swain decides which to add. To run the dispatcher every 5 minutes, ask Delegate in Slack to create a
recurring script schedule for `panel-waves-tick` every 300000 ms. From the
host, make the same call through the MCP bridge as the lead. Do not use
`POST /api/schedules`: the REST route does not record which
agent created the schedule, so the script would run as a placeholder agent that
does not exist and could not run `tevyn-handoffs-new` or create tasks.

```sh
cd /opt/agent-swarm
KEY="$(sed -n 's/^API_KEY=//p' .env)"; LEAD="$(sed -n 's/^LEAD_AGENT_ID=//p' .env)"
curl -sS --fail-with-body -X POST http://127.0.0.1:3013/api/mcp-bridge \
  -H "Authorization: Bearer $KEY" -H "X-Agent-ID: $LEAD" -H 'Content-Type: application/json' \
  -d '{"tool":"create-schedule","args":{"name":"panel-waves-tick","scheduleType":"recurring","targetType":"script","scriptName":"panel-waves-tick","intervalMs":300000}}'
```

The same call as a tool is `create-schedule` with `targetType: "script"`,
`scriptName: "panel-waves-tick"`, `intervalMs: 300000`. Disable the schedule
to pause all panel waves.

Anything else goes through the dashboard or the API at
`https://delegate-swarm.infra.goodparty.org` (`http://127.0.0.1:3013` on the host)
with `Authorization: Bearer $API_KEY` (the `API_KEY` key in the secret).

## Agents

| Role | Name | Id | Model |
| --- | --- | --- | --- |
| lead | Delegate | `9f8efd62-469d-4067-9dca-24d72b13864b` | `pi-deepseek-spot` (Spot router, fallback `pi-deepseek-standard`) |
| coder | Coder | `458bcd6d-4384-4366-83fa-63072ef55eab` | `pi-deepseek-spot` (Spot router, fallback `pi-deepseek-standard`) |
| reviewer | Reviewer | `a0799d09-6816-445a-957d-1339b672d38b` | `pi-deepseek-spot` (Spot router, fallback `pi-deepseek-standard`) |

Every agent runs the pi harness. `render-env.sh` sets `HARNESS_PROVIDER=pi`
and the Standard router as the container env floor (`LEAD_MODEL_OVERRIDE` /
`WORKER_MODEL_OVERRIDE`), and `sync-agent-config.sh` writes the Spot profile
as each agent's runtime default on every deploy. That runtime default is
agent-scope config, which wins over the container defaults, so a model/profile
changed in the dashboard lasts only until the next deploy. The api container gets no model setting: it
reads none (session summaries use their own pinned model, and workflow LLM
nodes need an OpenRouter or OpenAI key, which this swarm does not have).

The first task after switching an agent's harness can fail: the worker
claims it before it reconciles the new harness, about 10 seconds. Re-run it.

`AGENT_NAME=delegate` on the lead only names a newly registered lead. The
existing one is renamed with `PUT /api/agents/{id}/name`.

### Models

The swarm runs **Fireworks US-only**, on the DeepSeek V4.1 Flash **1214**
release, through two US-only routers of the same model:

- **Standard**: `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us`, the
  container env floor and the fallback.
- **Spot**: `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot`,
  preferred, at half the Standard price. Spot is best-effort (Fireworks returns
  429 or 503 when capacity is unavailable).

Both are listed in the `models.json` heredoc. Every agent's default is the
`pi-deepseek-spot` model profile, whose `fallbacks` list names
`pi-deepseek-standard`. The swarm does not go through Bifrost, so the fallback
is agent-swarm's own provider-error fallback (v2.21.1, migration 284,
`runbooks/model-tiers.md` "Fallbacks on provider errors"): when a provider
error ends a task claimed under a profile, the worker classifies it and the
API resumes the task on the next unvisited fallback profile that passes the
profile check. It is **per task lineage**: a task that hops to Standard stays on
Standard for its resumes, and a new task starts at the top (Spot) again.

There are three caveats worth knowing:

- **Per task lineage, not global.** A failover on one task does not move the
  fleet off Spot; a problem with Spot costs one hop per task, and the task
  keeps going on Standard.
- **No time-based re-preference.** A task on Standard does not return to Spot
  later; only its next new task does.
- **Only provider errors trigger a hop.** The error classes
  `classifyProviderError` emits: `rate_limit`, `credits` (spend cap / credits
  used up), `model_window`, `seat`, `overloaded`, `server_error` (any 5xx),
  `auth`, and `pool_empty` (no usable key before the spawn). A task failure, a
  tool error, context overflow, cancellation and a budget or max-turns refusal
  never hop. A Fireworks 429, 503 or 529 does match. A **slow or queued
  response with no error status does not**: there is no timeout-based hop, and
  pi's client-side idle timeout text (`HTTP idle timeout: ...`) matches none of
  the classes unless it carries a 5xx, so a pure slow-response timeout fails the
  task rather than moving it to Standard.

A raw-model task has no `resolvedProfile`, so it never hops; that is why
`sync-agent-config.sh` sets each agent's runtime with the `profile` field and
never `model` (a `PATCH /api/agents/{id}/runtime` carrying `model` sets
`MODEL_OVERRIDE` and clears `MODEL_PROFILE`). The two profiles are:

- `pi-deepseek-spot`: harness `pi`, model
  `fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot`,
  `allowCustomModel: true`, `fallbacks: ["pi-deepseek-standard"]`.
- `pi-deepseek-standard`: harness `pi`, model
  `fireworks-us/accounts/fireworks/routers/deepseek-v4p1-flash-1214-us`,
  `allowCustomModel: true`, no fallbacks.

`sync-agent-config.sh` creates or updates both on every deploy (Standard
first: creating Spot before its fallback exists is a 400), points the seeded
`pi-regular` tier profile at Spot with the Standard fallback so `modelTier:
'regular'` tasks (such as `panel-waves-tick.ts`'s) prefer Spot too instead of
the seed's `openrouter/...` model this swarm cannot run, and PATCHes each
agent's runtime `{harness_provider: 'pi', profile: 'pi-deepseek-spot'}`. The
container env floor stays on Standard.

**US-only takes both halves, and either one alone is wrong.** The endpoint must
be the US host, `https://us.api.fireworks.ai/inference`, and the model id must
be a US-only router: `accounts/fireworks/routers/<model>-us`, or the one pinned
Spot id `accounts/fireworks/routers/deepseek-v4p1-flash-1214-us-spot`. A US router
addressed at the global endpoint, or a global model id at the US endpoint, is
a global request that looks configured and logs nothing unusual. The rule and
the reason are in `docs/bifrost-gateway.md`, "Inference residency";
`host/scripts/fireworks-residency.test.ts` enforces it for this host.

Where it lives:

- `host/global-setup-script.sh` writes `models.json` into
  `/workspace/personal/.pi` on every container start, as root, before the
  privilege drop, and chowns it to the worker. `PI_CODING_AGENT_DIR` in
  `docker-compose.yml` names the same directory, and the test fails if the two
  drift. Nothing writes to `/root/.pi`: that would be invisible to the worker.
- The provider id is `fireworks-us`, not pi's built-in `fireworks`. On pi
  1.5.0 a `models` entry on a built-in provider is **added** to that
  provider's catalogue rather than substituted for it, so listing only the US
  router under `fireworks` still leaves every global Fireworks model
  selectable. The separate id is what makes the US-only rule real; the
  built-in `fireworks` block is left with an `apiKey` that resolves to nothing,
  so pi refuses a global id with "No API key found for fireworks".
- Cost is the published 2026-12-18 US rows for 1214: Standard $0.1875 in /
  $0.00375 cached / $0.75 out per 1M tokens (1.25x the base rate the release
  publishes: $0.15 / $0.003 / $0.60), not the older 1.5x policy figures, and
  Spot at exactly half: $0.09375 / $0.001875 / $0.375 per 1M.
  pi's built-in catalogue carries no `1214` row at all, so without this block a
  session would report $0; the nearest rows it has for the family, the `-1017`
  entries at .3 / .006 / 1.2, are the global price of the earlier release and
  would over-report by a third.

pi's price is what the ledger stores (see "Cost accounting" below). What the
swarm's own price book cannot do is *recognise* it, so these sessions are tagged
`unpriced`; the dollars are right, the provenance is not.

**The swarm's own model catalogue does not list these models, so
`sync-agent-config.sh` adds rows for both.** agent-swarm reads a models.dev projection whose
`fireworks-ai` section has no row for a dated `-us` router and no `fireworks-us`
provider at all. Before the overlay row existed, the dashboard's agent runtime
page said *"No reasoning effort applies to this model: the catalog does not list
it, or it does not reason"*, the reasoning-effort picker offered no level to
pick, a `reasoning_effort` PATCH was rejected as unsupported, and the context
window fell back to 200k instead of 1M. **The agents were never the problem**:
pi sends no `thinkingLevel` here, so it falls back to its own default, this
model's `thinkingLevelMap` maps that away and pi's clamp walks forward to
`high`, which goes out as adaptive thinking at high effort. What was missing was
the console's view of the model.

So `host/sync-agent-config.sh` upserts one model-catalogue overlay row for each
served router — two rows (`PUT /api/models-catalog/overlay`, lead-or-operator,
an upsert keyed on provider and model id) — on every deploy, from the same
`models.json` heredoc the worker loads:

- `reasoning_options` is the `thinkingLevelMap`'s non-null values, i.e. the
  provider's own effort tokens (`none`/`low`/`high`/`max`). Nothing restates
  them in the script, so editing the map moves the console with it;
  `host/scripts/model-catalog-overlay.test.ts` fails if a second copy appears or
  if the two disagree. A literal `off` would be wrong here: agent-swarm's effort
  map normalizes `none` to its own `off` and drops anything else without a word.
- `contextWindow` and `maxOutput` come from the model's `contextWindow` and
  `maxTokens`.
- `pricing` is the heredoc's `cost` block, renamed to the overlay's snake_case
  fields. It is **display only**: agent-swarm's `toCatalogModel` copies it into
  the served catalogue, so the runtime page and the model picker print the real
  US rates (Standard $0.1875 in / $0.00375 cached / $0.75 out per 1M, Spot half
  of those) instead of no price at all. It does **not** price a session — see
  "Cost accounting" below.
- `expiresWhenUpstreamMatches: false`. Overlay rows normally delete themselves
  once models.dev catches up, but models.dev has no `fireworks-us` section, so
  that can never happen and that row is permanent by design.

The upserts only ever add, so after they succeed the same script prunes the rows
an earlier pin left behind: it reads the served catalogue, and deletes every
`fireworks-us` id other than the two `models.json` defines (Standard and Spot).
That set is exactly
the overlay rows this script wrote, because models.dev has no `fireworks-us`
section to contribute one. Without it a release bump would leave the retired
router in the picker at the retired price, which is the US-only-router rule
failing where no test looks. A prune that cannot run is printed to the journal
and the sync carries on; if one ever fails, delete the row from the model
catalogue overlay in the dashboard.

A failed overlay write is printed to the journal and the sync carries on
(`model catalogue overlay: the upsert failed ...`), because the setup script,
the MCP servers, the profiles and the runtime default are what make the agents
run. The write is an upsert, so re-running the script is the retry. The profile
and runtime writes below it are NOT best-effort: `set -euo pipefail` fails the
script on any failed create/update or runtime PATCH, so a deploy that cannot
write them fails loudly instead of leaving the agents on the old model.

#### Cost accounting

A session of either router records the **right dollars** and the **wrong
provenance**, and both halves matter to a reader of the dashboard.

The dollars are right because pi reports its own cost: the worker sends
`totalCostUsd = stats.cost`, computed from the `cost` block in `models.json`,
which is the US 1.5x rate. When the API cannot recompute the row it stores that
figure verbatim (`recomputeSessionCost` → `unpricedResult`,
`src/http/session-cost-recompute.ts`). The provenance is wrong because
the swarm keeps its own price book, `pricing`, keyed by (provider, model,
token class) where *provider is the harness* — `pi`, not `fireworks-us`. For a
`pi` row, the lookup is `pi` + `fireworks-us/accounts/fireworks/routers/…`, and
nothing seeds that row.

The overlay's `pricing` cannot seed it, and that is upstream: overlay prices
become price-book rows through `applyOverlayPricingRows`, which builds a
models.dev-shaped cache and hands it to `buildModelsDevSeedRows`
(`src/be/seed-pricing.ts`). That projection enumerates a fixed set of provider
sections — `anthropic`/`openai`/`google`/`fireworks-ai` (as `amp`), `openai`,
`deepseek`, `openrouter`, `xai`, and the OpenAI-compatible registry — and
`fireworks-us` is in none of them, so the row contributes zero price-book rows.
There is also no generic way in: `POST /api/pricing/{provider}/{model}/{tokenClass}`
(`src/http/pricing.ts`) is the only generic writer and takes the model id as a
**path segment**, while the id the recompute looks up contains slashes and
nothing URL-decodes before route matching, so the row cannot even be addressed.

What an operator sees today, precisely:

- the task's Cost figure is the correct US-only amount;
- beside it, the yellow **NO RATE** badge (`cost-source-badge.tsx`), whose
tooltip reads "No pricing row matched this provider/model; USD is the
worker-reported value";
- the runtime page and the model picker show the right per-1M rates, from this
overlay row;
- `costSource` is `unpriced`, so `compound-insights` counts these sessions in
`unpricedRows`/`unpricedSpendUsd` and leaves them out of `avgCostPerTaskUsd`,
`trustedSpendUsd` and its "trusted" coverage percentage, and the OTel
cost counter carries `cost_source: unpriced`.

**That is not the same as "free" or "unmeasured" in dollars** — the money is
right and the attribution is not. Budget admission sums `totalCostUsd` and so is
unaffected. Making these sessions `pricing-table` needs an upstream change: a
`fireworks-us` section in `buildModelsDevSeedRows`, or a model id the pricing
route can carry in one segment. Until then the honest label is the one the
dashboard gives it, and the figures to read are `totalSpendUsd` (which does
include them) rather than `avgCostPerTaskUsd` (which does not).

**Adding a model is a reviewed change, not an automatic upgrade.** Adding one
means minting a new dated US router id with Fireworks and editing
`host/global-setup-script.sh`, `host/render-env.sh` and the profile models in
`host/sync-agent-config.sh` together, in one PR that re-opens the residency and
cost decision. Bumping the release (say `1017` to `1214`, which this file
records) is the same edit plus one thing the deploy does for you: the overlay
row the old pin wrote is pruned on the next sync, so the console stops offering
it. There is no `-latest` US router to track a release, which is why the dated
id is pinned deliberately.

`FIREWORKS_API_KEY` is a key in the `DELEGATE_SWARM` secret (see "Where it
runs"). There is no `ANTHROPIC_API_KEY` in it: no agent runs an Anthropic
model, and a task that pins one fails before its first turn instead of billing
~9x. The older `delegate/` stack is a SEPARATE deployment in the serve account
and still needs `ANTHROPIC_API_KEY` in its `DELEGATES` secret; the two secrets
are not the same one.

## MCP servers

Both are scope swarm, installed on all three agents, and registered by
`sync-agent-config.sh`.

- grafana: the `grafana-mcp` sidecar at `http://grafana-mcp:8000/mcp`,
  pinned by digest. It has no caller auth; only the compose network reaches
  it and Caddy does not route to it.
- clickup: the hosted server at `https://mcp.clickup.com/mcp`, with OAuth.
  `sync-agent-config.sh` installs it only once it is connected (Bringing it
  up, step 6).

## Slack

- The existing Delegate Slack app, in Socket Mode, configured from
  `slack-manifest.json`. The manifest leaves out `chat:write.customize`, so
  Slack ignores the per-agent name and emoji agent-swarm sends and every
  message shows the Delegate app's own name and icon.
- Gate: `SLACK_ALLOWED_EMAIL_DOMAINS=goodparty.org`. This needs the
  `users:read.email` bot scope, which `slack-manifest.json` includes.
- Channel threads: Delegate answers only when @mentioned
  (`SLACK_THREAD_FOLLOWUP_REQUIRE_MENTION=true` on the api service). Without
  it, agent-swarm routes every untagged reply in a thread it was ever tagged
  in back to the agent. DMs and the assistant pane do not need a mention.
- Panel hand-offs: `slack-manifest.json` already lists `chat:write`,
  `chat:write.public`, `files:read`, `files:write` and `channels:history`, which
  the hand-off scripts need. If the
  app was installed before those scopes were added, a human must reinstall it
  (Settings, Install App, Reinstall to GoodParty; the bot token stays the same
  unless Slack rotates it), and the bot must be a member of `#tevyn-api`
  (`/invite @delegate`), or uploads into the thread fail with `not_in_channel`.
- Home channel and alerts channel: `#swarm-testing` (`C0C6RUJ9VMK`). The
  Delegate bot has to be a member to hear messages there.

## AWS access from inside the swarm

The agents read production AWS (account 333022194791) through the role
`arn:aws:iam::333022194791:role/delegate-swarm-prod-read`. `host/aws-config`
is mounted read-only into the lead and both workers, and
`AWS_CONFIG_FILE` points at it: the default profile assumes that role with
the instance's own credentials from IMDS (the instance's hop limit is 2 so
containers can reach IMDS). The api container has no AWS access.
`host/global-setup-script.sh` installs the AWS CLI into the workers.

## Bringing it up

The swarm starts with fresh state. In order:

1. **Merge.** The deploy applies `deploy-infrastructure/`. The host installs
   `host/` and does not start the stack, because the secret has no value
   yet. The association output in
   `s3://delegate-swarm-config-394495727159/ssm-output/` ends with
   `install: DELEGATE_SWARM has no value yet; files installed, stack not
   started.`
2. **Fill the secret.** From this directory on a laptop:
   `AWS_PROFILE=gp-infrastructure ./fill-secrets.sh`. It asks for the Slack,
   Fireworks, ClickUp and Grafana tokens, generates `API_KEY` and
   `SECRETS_ENCRYPTION_KEY` when the secret lacks them, and never prints
   either. Losing `SECRETS_ENCRYPTION_KEY` loses every secret the swarm
   stores. It ends by listing any required key still missing.
3. **Start.** On the host: `sudo systemctl start agent-swarm`. The first
   start pulls the images (the worker image is about 5 GB), builds the
   patched worker image and the dashboard. Check `curl -s http://127.0.0.1:3013/health` and
   `cd /opt/agent-swarm && sudo docker compose ps`.
4. **Agent config.** The start ends with `sync-agent-config.sh`, which waits
   up to 5 minutes for the three agents to register, then prints one line
   per item (`journalctl -u agent-swarm`). ClickUp shows as not connected;
   that is step 6.
5. **DNS.** The first apply creates the `infra.goodparty.org` zone in this
   account and the A record for `delegate-swarm.infra.goodparty.org` in it,
   but nothing resolves until `goodparty.org` delegates the zone. That
   zone is in the management account, so this is a one-time PR in
   `deploy/`: an NS record for `infra.goodparty.org` with the four name
   servers from the `infraZoneNameServers` stack output, written as
   constants. It is the last DNS change the management account ever needs
   for this account; every later record goes in the zone here. Until it
   merges the dashboard is not reachable and Caddy keeps retrying its
   certificate; the OAuth callback in step 6 needs it too.
6. **Connect ClickUp.** In the dashboard, MCP servers, clickup, Connect, and
   sign in to ClickUp as the Delegate service seat. Then on the host run
   `sudo -u ec2-user /opt/agent-swarm/sync-agent-config.sh`, which installs
   it on the three agents and restarts them.
   Connect before install: an agent session that meets the server before it
   is authorized skips it for days.
7. **Switch Slack.** Saving the manifest moves the Delegate app to Socket
   Mode: from then on the old delegate bot gets no Slack events and the
   swarm answers instead.
   1. `pbcopy < slack-manifest.json`, then api.slack.com/apps, Delegate,
      App Manifest. Switch the editor to JSON, paste over everything, Save
      Changes, accept the scope prompt.
   2. Settings, Basic Information, Display Information: upload the app
      icon (square PNG or JPG, 512 to 2000 px). Every message the swarm posts
      carries it, because the manifest has no `chat:write.customize` and so
      agents cannot set their own name or icon per message.
   3. Settings, Socket Mode: turn on Enable Socket Mode.
   4. Settings, Install App, Reinstall to GoodParty, Allow. If the Bot User
      OAuth Token changed, run `./fill-secrets.sh` again with the new one
      and `sudo -u ec2-user AWS_REGION=us-west-2 /opt/agent-swarm/up.sh` on
      the host.
   5. On the host, `cd /opt/agent-swarm && sudo docker compose restart api`
      so it connects in Socket Mode.
   6. `/invite @delegate` in `#swarm-testing` and every other channel it
      should hear, then mention it there.

## Replacing the instance

The data volume outlives the instance. A new instance's user-data waits for
the volume, mounts it without formatting, and starts docker; the
association installs `host/`, and since the secret already has a value,
`up.sh` builds the dashboard and starts the stack with the same state and
agent ids. Starting from a blank data volume gives an empty swarm with only
what `sync-agent-config.sh` writes; scripts, skills, schedules, souls and
config come back only from a snapshot.
