# Break glass for Databricks roles

> **Status: live.** The code is in `deploy-infrastructure/sheriff/`, and the
> Databricks roles are granted through `/breakglass`. If the Databricks
> credentials are missing from the `sheriff` secret, requests refuse with a
> "not set up yet" error.

This extends [`sheriff.md`](./sheriff.md), the `/breakglass` tool that is the
only way to get AWS admin, so it can also grant two Databricks Unity Catalog
roles for 1 to 4 hours: `pii_viewer` and `transformer`. The design is
in the data governance implementation notes ("Elevation"). This document is the
part that lives in this repo: what changed, the setup, and how to check it.

## Using it

1. Run `/breakglass` in Slack. Pick a **role**, a duration (1 to 4 hours), give
   a reason and paste a ticket link. Every role is listed. If you are not
   eligible for the one you pick, the modal tells you why when you submit.
2. The request posts to `#sensitive-access-requests` with the role on it. Anyone
   in the role's approver group except you approves or denies it there.
3. Once approved, pick the role in the workspace role switcher, or run
   `databricks auth login --profile <role>` and choose the role. Keep that
   profile off your default, so an agent started without a profile stays
   `analyst`.
4. When the window closes, sheriff removes your Assume grant. A token minted
   before then keeps the role until it expires, up to one hour more.

## Who can request and approve

Databricks `admin` is not a `/breakglass` role for now. The `data-engineers`
Databricks group always holds Assume on it, with no approval, and that rule set
is managed in `gp-terraform-dataplatform` (`roles.tf`). Everyone sheriff would
let request it already has it, and an apply there replaces the rule set whole,
so a per-person grant here would be removed. `sheriff-databricks` stays a
manager of `admin` in that rule set, because data engineers are eventually meant
to elevate to `admin` through `/breakglass` too. Bringing it back means moving
`databricks:admin` from `RETIRED_ROLES` to `ROLES`, and dropping the
`data-engineers` rule and taking that rule set out of Terraform there.

| Role | Request | Approve |
|---|---|---|
| `aws:admin` | `Engineers` | `Approvers` |
| `databricks:transformer` | `Data Engineers` | `Data Engineers` |
| `databricks:pii_viewer` | any Databricks user whose user name matches their Slack email | `Data Engineers` |

The three Identity Center groups are checked live on every submit and every
click, and all three are mirrored from Google Workspace by the group-sync job:
`engineering@`, `eng-admin@` and `data_engineers@`. To add or remove an
approver for the Databricks roles, change `data_engineers@goodparty.org`. The
approver can never be the requester.

A `pii_viewer` request does not call Identity Center. It needs only a Slack
email that matches a Databricks user name through the SCIM lookup, because that
is who the grant lands on. A `transformer` or `admin` request needs both that
Databricks user and membership in `Data Engineers` in Identity Center.

The Databricks groups (`data-engineers`, `dbt-users`) cannot be the gate:
Databricks only shows group members to workspace or account admins, and
`sheriff-databricks` is neither. That is why the group gates are Identity
Center groups and the open `pii_viewer` gate is a Databricks user lookup.

To change who approves a role, set its `approvers` in `roles.ts` to an
Identity Center group, and name that group's ARN in the `MembershipGates`
statement of `deploy/components/sheriff-grant.ts`. Without the second, the
check is denied and every approval of that role is refused.

## What changed

- **A role field.** The modal has a required role select with no default, so
  nobody asks for AWS admin by accident. Request and grant records carry `role`.
  A record written before this change has none and reads as `aws:admin`.
- **Grant is Assume, not membership.** For a Databricks role, sheriff adds
  `users/<email>` to the `roles/group.assumer` rule of the role group's account
  rule set, and removes it at expiry. Membership would give standing privileges
  mixed with the person's own, and only an assumed role shows up as `run_as` in
  `system.access.audit`.
- **Rule sets are read, modified and written.** The API replaces a rule set
  whole, so every write reads it first and sends back its etag. Rules sheriff
  did not write, such as the managers, are kept. A stale etag is retried from a
  fresh read, up to three times.
- **The lock is per person and role.** Someone can hold `aws:admin` and
  `pii_viewer` at once, but not two `pii_viewer` grants. The `aws:admin` lock
  keeps its old key, so a lock taken before the change still counts.
- **The sweeper sweeps each role on its own.** `Admins` is reconciled against
  the `aws:admin` records, as before. Each role group's assumers are reconciled
  against that role's records. A failing Databricks role does not stop the
  others, an AWS failure does not stop Databricks, and the sweep still reports
  the failure. An assumer sheriff did not
  grant, such as a group, is logged as `membership.unmanaged` and left alone,
  the same as an AWS member with no grant record.
- **One adapter shape.** `access.ts` gives AWS and Databricks the same four
  operations (grant, revoke, find, list), so the approve, revoke and sweep
  paths are written once.

The Lambda's IAM is unchanged. Databricks is reached over HTTPS with the service
principal's own OAuth credentials, which live in the existing `sheriff` secret.

## The credential

`sheriff-databricks` is an account-level service principal, created by
`gp-terraform-dataplatform` (`service_principals.tf`). It holds:

- `roles/group.manager` on the three role groups. That is what lets it rewrite
  their rule sets. On `pii_viewer` and `transformer` it is granted by hand,
  below, because those rule sets stay out of Terraform, or every apply would
  revert a live grant. On `admin` it is in Terraform (`roles.tf` in
  `gp-terraform-dataplatform`), which owns that rule set; sheriff does not
  write to it while `databricks:admin` is retired.
- `USER` on the workspace, for SCIM reads: finding the requester's Databricks
  user by email. It holds no data privileges and is not in `analyst` or
  `token-users`.

Sheriff reads three keys from the `sheriff` secret: `DATABRICKS_ACCOUNT_ID`,
`DATABRICKS_CLIENT_ID` (the application id) and `DATABRICKS_CLIENT_SECRET`. The
account id is not a credential, but the data platform Terraform treats it as
sensitive, so it is not committed here.

## Setup

Each step needs the person named. Do them in order.

1. **Apply the Terraform** (data platform). Merge the `gp-terraform-dataplatform`
   PR that adds `sheriff-databricks` and run its Deploy. Read the application id
   from the `sheriff_databricks_application_id` output, or from the account
   console under User management, Service principals.

2. **Check the role name** (a Databricks account admin). The code assumes the
   Assume role is `roles/group.assumer`. Confirm it on one role group:

   ```sh
   ACCOUNT_ID=...   # the Databricks account id
   GROUP_ID=$(databricks account groups list --filter 'displayName eq "pii_viewer"' -o json | jq -r '.[0].id')
   databricks account access-control get-assignable-roles-for-resource \
     "accounts/$ACCOUNT_ID/groups/$GROUP_ID"
   ```

   If the list names the role differently, change `ASSUMER_ROLE` in
   `deploy-infrastructure/sheriff/databricks.ts` before going live.

3. **Create the OAuth secret** (a Databricks account admin). In the account
   console, open the `sheriff-databricks` service principal, then Secrets, then
   Generate secret. Or from the CLI, with the principal's numeric id (not its
   application id):

   ```sh
   SP_ID=$(databricks account service-principals list \
     --filter 'displayName eq "sheriff-databricks"' -o json | jq -r '.[0].id')
   databricks account service-principal-secrets create "$SP_ID" -o json
   ```

   Scope the secret to `access-management` (rule sets, read and write) and
   `scim:read` (user and group lookups) and nothing else; sheriff asks for
   exactly those two, so a token request fails if the secret has fewer. Do not
   add `authentication`, which can mint tokens with any scope. Scopes cannot be
   changed later. The secret in use has a 90-day lifetime, so it has to be
   rotated; see "Rotating the Databricks secret" below.

   The secret is shown once. Keep it for step 5 and nowhere else.

4. **Make it a manager of `pii_viewer` and `transformer`** (a Databricks account
   admin). `admin`'s manager rule comes from Terraform.
   Read each rule set, add one manager rule and write it back with the etag you
   read, so the rules already there are kept:

   ```sh
   APP_ID=...   # sheriff-databricks application id
   for ROLE in pii_viewer transformer; do
     GROUP_ID=$(databricks account groups list --filter "displayName eq \"$ROLE\"" -o json | jq -r '.[0].id')
     NAME="accounts/$ACCOUNT_ID/groups/$GROUP_ID/ruleSets/default"
     databricks account access-control get-rule-set "$NAME" "" -o json \
       | jq --arg p "servicePrincipals/$APP_ID" --arg n "$NAME" '{
           name: $n,
           rule_set: {
             name: $n,
             etag: .etag,
             grant_rules: ((.grant_rules // []) + [{role: "roles/group.manager", principals: [$p]}])
           }
         }' > "/tmp/ruleset-$ROLE.json"
     databricks account access-control update-rule-set --json "@/tmp/ruleset-$ROLE.json"
     rm "/tmp/ruleset-$ROLE.json"
   done
   ```

   If a group already has a `roles/group.manager` rule, add the principal to
   that rule instead of adding a second one.

5. **Add the keys to the `sheriff` secret** (an engineer with AWS admin, which
   means running `/breakglass` for `aws:admin` first). Merge them into the
   existing JSON so the Slack keys stay:

   ```sh
   export AWS_PROFILE=...   # an AdministratorAccess profile for the infrastructure account (394495727159)
   CURRENT=$(aws secretsmanager get-secret-value --secret-id sheriff --query SecretString --output text)
   echo "$CURRENT" | jq \
     --arg a "$ACCOUNT_ID" --arg i "$APP_ID" --arg s "$CLIENT_SECRET" \
     '. + {DATABRICKS_ACCOUNT_ID: $a, DATABRICKS_CLIENT_ID: $i, DATABRICKS_CLIENT_SECRET: $s}' \
     > /tmp/sheriff.json
   aws secretsmanager put-secret-value --secret-id sheriff --secret-string file:///tmp/sheriff.json
   rm /tmp/sheriff.json
   ```

   The Lambda caches the secret per container, so a request in the next few
   minutes can still see the old value. Updating the function's configuration,
   or waiting, picks up the new one.

6. **Smoke test** (any data engineer, plus a second one to approve). Request
   `pii_viewer` for one hour and approve it. Check that the role switcher shows
   `pii_viewer`, and that the role group's rule set lists you under
   `roles/group.assumer`. After an hour, check that you are gone from it.

7. **Remove standing Assume** (a Databricks account admin). Until now, people
   have been able to switch to `pii_viewer` directly. Once the smoke test
   passes, remove those standing grants from the `pii_viewer`, `transformer`
   and `admin` rule sets, the same read-modify-write as step 4, keeping the
   manager rules. Until you do, the sweeper logs them as `membership.unmanaged`
   on every pass and the time limit means little.

## Rotating the Databricks secret

The `sheriff-databricks` OAuth secret expires 90 days after it is generated.
When it expires, sheriff cannot get a Databricks token: new Databricks requests
fail, and expired grants cannot be revoked (the sweeper logs `sweep.failed`
and the scheduled revoke logs `membership.orphaned`). AWS admin is not
affected. Rotate it a week or two before it expires.

1. **Generate the new secret** (a Databricks account admin). In the account
   console, open User management, Service principals, `sheriff-databricks`,
   Secrets. Click **Clone** on the current secret: that copies its scopes and
   lifetime. Check the new secret has exactly `access-management` and
   `scim:read`, and not `authentication`. Sheriff asks for exactly those two
   scopes, so a secret with different ones will not work. Copy the secret; it
   is shown once.
2. **Put it in the `sheriff` secret** (an engineer with AWS admin, through
   `/breakglass`). In the infrastructure account (394495727159), us-west-2,
   open Secrets Manager, `sheriff`, Retrieve secret value, Edit. Replace only
   `DATABRICKS_CLIENT_SECRET`. The client id and account id do not change.
3. **Leave the old secret alone for a day.** The Lambda caches the secret per
   running instance, so an instance started before step 2 keeps using the old
   one until it is recycled. Both secrets work until the old one is deleted or
   expires.
4. **Check it** (optional). Run `npx tsx deploy-infrastructure/sheriff/smoke-databricks.ts`
   read-only with the new secret, or request and approve a short `pii_viewer`
   grant in Slack.
5. **Delete the old secret** in the same Secrets tab.
6. **Note the new expiry date** wherever the reminder lives, so the next
   rotation is not missed.

## Checking the audit log

Every step writes a structured line to the `/aws/lambda/sheriff` log group in
the infrastructure account, and every line carries `role`:

| Event | When |
|---|---|
| `request.created` | A request is submitted |
| `request.approved`, `request.denied` | Someone decides |
| `grant.created` | The Assume grant is in place |
| `grant.failed` | The grant did not land; no access |
| `grant.revoked` | The grant ended at expiry (`source` is `schedule` or `sweep`) |
| `membership.orphaned` | A revoke failed; this pages |
| `membership.unmanaged` | Someone holds the access with no grant record |
| `sweep.failed` | One role could not be swept |

A CloudWatch Logs Insights query for one request:

```
fields @timestamp, audit, role, requesterEmail, approver, source
| filter requestId = "<request id>"
| sort @timestamp asc
```

On the Databricks side, the rule-set changes show up in `system.access.audit`
as the account's `updateRuleSet` events, and what the person ran while elevated
shows up with `run_as` set to the role.

## Known gaps

- `system.access.audit` is not yet readable by the approvers. The governance
  notes ask for that, and for a weekly report of every statement run under a
  role. Both are data platform work, not sheriff's.
- `pii_viewer` is open to any Databricks user, while the governance notes ask
  for a curated audience. The gate is config-shaped in `roles.ts`, so narrowing
  it to a group later is a one-line change. `transformer` and `admin` are
  limited to `Data Engineers`.
- The data-engineer mask exemption (#109) is still in place. Removing it is a
  separate ticket, after this change is live.
- `membership.unmanaged` is informational, not an alarm, the same as on AWS.
  Promoting it is the open follow-up in `sheriff.md`, and it should wait until
  step 7 has cleared the standing grants.
