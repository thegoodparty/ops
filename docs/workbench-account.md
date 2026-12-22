# Workbench account

This document is the working plan for provisioning a second AWS account to host
developer tooling. It records the decisions and the reasoning behind them so
the work can be picked up across sessions.

## Progress

This document is a spec. It was frozen when it merged, and a step's status is
not written here any more: it is derived from the pull requests that name the
step, which is decision 11 of
[`plan-gated-merges.md`](./plan-gated-merges.md). A merged PR naming the step is
`done`, with its merge date and a link to that PR as the evidence. Failing
that, an open PR naming it is `doing`, with its author and open date. A step
with neither is `todo`, whether it never had a PR or its only one was closed
unmerged. ClickUp is optional and carries only what git cannot express: a step
deliberately dropped or reordered, or an operational step that is not a PR.

A pull request says which plan it implements, and which numbered step it
closes, in its body, each on its own line:

```
Plan: docs/workbench-account.md
Step: 3
```

`Plan:` is a pointer to this file at `main` and nothing else. `Step:` names the
numbered step the PR closes; it is deliberately not part of the merge gate, so
a missing, malformed or duplicated one never flags a PR, it only leaves the
step's status where it was. Status is read from the PRs and never written back
into this document. The checkboxes below are the record of what was run, when,
what the console or a support case returned, and which session did it. That is
the only record some of that work left, so it is kept and not maintained.

Steps 1, 2, 12 and 16 happen in the console or in support cases, so they leave
no PR and have no derived status; their entries below are what to read before
doing one again, and "How to resume" is how to check it against AWS. Step 11
used to be on that list and is not any more: it has a script now, though the
terms acknowledgement inside it may still need the console once.

The convention this replaced was to claim a step by setting it to `doing` and
pushing that change **before** the work started. It came with a rule that `who`
name the *session*, not the model, because two concurrent sessions both wrote
`claude` on 2026-09-22 across steps 9, 11 and 15, which left no way to tell
which claim was whose. Both rules retire together: derived status takes `who`
from the PR author, whom GitHub already distinguishes, and the two sessions
shared one working tree, which the one-worktree-per-task rule now prevents.

- [x] 1. Create and verify `aws-workbench@goodparty.org` group alias: done
      (2026-09-17, jeff, group created and receipt confirmed)
- [x] 2. Grant the deploy policy self-management, in the console: done
      (2026-09-17, policy v18 default as of 19:48 UTC, v13 deleted to stay
      under the five-version cap; recorded from AWS after the fact, so the
      actor is unconfirmed)
- [x] 3. Adopt `github-actions-pulumi-deploy` into Pulumi: done (2026-09-17,
      bbcb8ae, PR #59; apply created no v19 and both documents still match
      AWS exactly, so the capture was clean)
- [x] 4. Create the two scoped CI roles in `deploy/`: done (2026-09-18,
      5f3655e and 9dad234, PR #60; both roles confirmed in AWS with
      `iam:GetRole`, created 18:29 UTC by that merge's apply, each carrying
      its inline policy. ARNs recorded below.)
- [x] 5. Add the `deploy-org/` project (OU + account): done (2026-09-21,
      PR #62, merged as 643c0a7; the `Deploy org` run created 3 resources
      and the account reached ACTIVE at 13:17:15 UTC. `list-accounts` and
      `describe-account` confirm id, email, OU path and `JoinedMethod:
      CREATED`; ids recorded below.)
- [x] 6. Record the account id below, then let it settle: done (2026-09-21,
      this commit. `describe-account` reports `Status` and `State` both
      ACTIVE, so the settling this step waits on is over as far as
      Organizations is concerned. The other half of it, STS seeing
      `OrganizationAccountAccessRole`, is unverified and cannot be checked
      from a ReadOnlyAccess session: the assume is the first thing step 7
      does, so a transient failure there is the expected place to find out,
      not a permissions bug to debug.)
- [x] 7. Add the `deploy-workbench/` project and its CI job: done
      (2026-09-21, both PRs. First, the deferred `sts:AssumeRole` grant:
      PR #67, applied 16:00 UTC, confirmed on the role with
      `iam:get-role-policy`. Second, the project and `deploy-workbench.yml`:
      PR #68, merged as 4c7b731, `Deploy workbench` run 35641993246 green at
      19:01 UTC, 2 resources created, `accountId` output reads 024901689212.
      That output also closes the half of step 6 that could not be checked
      from a ReadOnlyAccess session: the assume into
      `OrganizationAccountAccessRole` worked, so STS sees the role.)
- [x] 8. Extend `identity-center.ts` for the new account: done (2026-09-22,
      PR #69, merged as 4b86d20; the `deploy` job in CI run 35729912370
      created exactly the 4 expected resources at 12:55 UTC and deleted
      nothing. Ids recorded below. Single PR, not two: the shared deploy role
      already held `sso:*`, so unlike steps 5, 7 and 9 there was no grant to
      land first. The `dependsOn` added in review worked as intended: the
      Engineers assignment waited for `inlinePolicy-workbench` to finish
      provisioning, while the Admins one, whose set's policies were already in
      state, did not.)
- [x] 9. Attach SCP to the `Workbench` OU: done (2026-09-24, pi-step10;
      claimed 2026-09-22 by claude-scp.
      Part 1 of 3 done: jeff enabled `SERVICE_CONTROL_POLICY` on root
      `r-jqqe` in the console, confirmed with `list-roots` reporting
      `Status: ENABLED`. `list-policies` returns only the AWS-managed
      `p-FullAWSAccess`, attached to both OUs and both accounts, so nothing
      is constrained and no effective permission changed, as designed.

      Part 2 done: the grant on `github-actions-org-deploy`, PR #75, merged
      as ec6d62f. The `deploy` job in CI run 35887341760 updated
      `githubActionsOrgDeployPolicy` at 16:16 UTC and the applied document
      carries all five statements, `ServiceControlPolicyWrites`,
      `Attachment`, `Reads`, `ListingForTarget` and `Listing`. Read from the
      apply log rather than from `iam:get-role-policy` as the criterion
      asked, because no SSO token was live; the log shows the document
      Pulumi actually sent, so it answers the same question. Worth a
      `get-role-policy` next time someone has credentials.

      That PR also carried the design revisions steps 11 and 15 forced, the
      `aws-marketplace` region exemption and the cross-account S3 deny.

      Part 3, the policy and its attachment, is in this PR:
      `deploy-org/policies.ts` holds the document and `deploy-org/index.ts`
      the `aws.organizations.Policy` and `PolicyAttachment`. Unblocked
      because part 2's grant merged and finished applying, which is what the
      ordering rule required.

      Closed 2026-09-24 (pi-step10), all three checks met. The `Deploy org`
      run on the merge of PR #77 (e092d9e) was green: run 35921160450,
      2026-09-23 21:14 UTC. A `WorkbenchAccess` session (jeff) invoked
      `us.anthropic.claude-sonnet-5` on 2026-09-24 15:21 UTC — response id
      `msg_bdrk_wz75srlipzytsr2um5ke4mn2oaue33jnessiuu5d4ajay3do22ma` — so
      the geo-profile exemption holds under the policy rather than only on
      paper. And the next `Deploy workbench` runs completed with their
      `Enable Bedrock models` step: 35922190423, which created the Opus 5.5
      agreement in us-east-1 and so exercised the `aws-marketplace`
      exemption for real, and 35923530651. A green `Deploy org` alone would
      have proved only creation and attachment; these are the checks that
      say the denies are right.

      If something does break, the way out is `DetachPolicy`, which works
      whatever this policy says: SCPs never apply to the management account,
      `github-actions-org-deploy` lives there, and part 2 scoped its detach
      grant to exactly this OU. Admins hold `AdministratorAccess` there as a
      second path. Withdrawing is why the policy resource is deliberately
      unprotected.)
- [x] 10. Replace `OrganizationAccountAccessRole` with an in-account deploy
      role: done (2026-09-24, pi-step10. Named `pulumi-deploy`, in the
      family of the `pulumi-preview` role the PR-preview plan already
      expects to add to this account.

      Part 1 landed as PR #84, merged as 868e608: `Deploy workbench` run
      36036290645 created the role and its `AdministratorAccess`
      attachment (2 resources, `deployRoleArn` output reads
      `arn:aws:iam::024901689212:role/pulumi-deploy`), and CI run
      36036290663 applied the `AssumeWorkbenchDeployRole` grant — read
      from the apply log, since no management-account SSO token was live
      for a `get-role-policy` read-back. Part 2, the cutover, is in this
      PR.

      Two PRs, forced by bootstrap causality: the apply that creates the
      role cannot assume it, so PR #84 created the role (provider still on
      the bootstrap role) and added the new `sts:AssumeRole` grant on
      `github-actions-workbench-deploy` alongside the old one, and this PR
      repoints the provider and the enable script and removes the old
      grant. PR #84's two halves could apply in either order — the role's
      creation did not need the grant and the grant did not need the role
      to exist — so the "Apply ordering between workflows" rule was
      satisfied by there being nothing to order. This PR's grant dependency
      was already applied by then, which is what the rule exists to
      arrange.

      The design simplified in review, and the simplification is recorded
      rather than papered over. The role was first built with a permission
      set derived from the stack's resources (git history has it, and the
      derivation caught real things — the `UpdateRoleDescription` quirk,
      and proof that `iam:ListRoleTags` is never called for this resource).
      jeff's review question — whether narrow scoping is worth a policy
      change for every new piece of infra — had an honest answer that
      argued against the scoped shape: self-management undercut it, since a
      role holding `iam:PutRolePolicy` on itself can widen itself, making
      the list friction rather than a boundary; the account is deliberately
      sleepy; and the exclusions that matter already live in the SCP, which
      binds admins too. The shipped shape is therefore
      `AdministratorAccess` (the AWS-managed policy, attached) with the
      trust policy as the whole control: it names exactly
      `github-actions-workbench-deploy`, humans keep their own door (the
      Identity Center `AdministratorAccess` assignment, step 8's
      break-glass), and previews get their own role (pr-previews step 8).
      The enable script moves to this role at cutover, as its header has
      said since step 11. The full reasoning is the header of
      `deploy-workbench/deploy-role.ts`.

      Closed 2026-09-24 (pi-step10), all three end-state criteria met.
      `Deploy workbench` run 36044457245 (merge of the cutover PR, 264b7b1)
      is green with the provider and the script both on `pulumi-deploy`:
      the provider change was an update in place — `roleArn`
      `OrganizationAccountAccessRole` → `pulumi-deploy`, one resource
      updated, nothing replaced — which doubles as the cascade check
      pr-previews step 8 asks for, and the script's log line reads
      `Assumed arn:aws:sts::024901689212:assumed-role/pulumi-deploy/enable-bedrock-models`.
      CI run 36044457209 removed the bootstrap statement from the
      `WorkbenchDeploy` policy in the same merge. And
      `OrganizationAccountAccessRole` itself is deleted from the account:
      jeff, console, 2026-09-24, recorded from the actor because
      `WorkbenchAccess` holds no `iam:GetRole` to read the absence back
      with — the same shape as step 2's after-the-fact recording. The
      front door into this account is now exactly one named role, trusted
      by exactly one named role. The Admins `AdministratorAccess`
      assignment stays as it is: it is the only non-CI path in, which is
      what it was kept for. That closes the "revisit it at step 10" on its
      fact entry below.

      The PR-preview re-check this entry used to call for is done with the
      design: the provider still reaches the account through
      `assumeRoles`, only the ARN changes, so step 8 of
      [`pr-previews.md`](./pr-previews.md) stands, with `pulumi-deploy`
      replacing `OrganizationAccountAccessRole` as the default its
      configurable ARN falls back to.)
- [x] 11. Enable Bedrock model access in the new account: done (2026-09-22,
      run 35756509720 created four agreements, and every model in the
      sandbox's list now answers from a pi console. `WorkbenchAccess` holds no
      `aws-marketplace` permissions on purpose, so `scripts/enable-bedrock-models.ts`
      subscribes out of band with an admin role and the sandbox never needs
      that permission itself.

      Two findings worth keeping. The first run of this was green and did
      nothing: the idempotency check read `authorizationStatus`, which
      describes the caller, so running as an administrator made all 26 pairs
      look entitled while the sandbox was refused. `agreementAvailability` is
      the field that answers the question, and every line now prints all four
      so a wrong verdict is visible next to the numbers behind it.

      And subscription propagates across regions: four creates in `us-east-1`
      turned the same models PENDING everywhere else untouched. The region
      walk is therefore a verification pass, not the mechanism.

      Adding a model afterwards is not a new step, but it is not one edit
      either: see "Adding a Bedrock model later" below. Written up on
      2026-09-23 while adding Claude Opus 5.5, which is also when the
      `deploy-workbench.yml` path filter turned out not to include the model
      list at all.)
- [ ] 12. Request quota increases if needed: deferred (jeff, 2026-09-24 —
      skip until a quota actually binds. Left unchecked rather than closed
      because the need may still arrive, and nothing is lost by waiting: a
      quota increase is a support case with lead time, not a project.)
- [x] 13. Spend threshold alerts by email: done (2026-09-24,
      pi-spend-alert; marked done in the PR that creates the budget, per
      jeff's review, so no follow-up is needed once it merges — the
      merge's `Deploy workbench` run is the read-back: green means the
      budget exists with all four notifications, and if it fails this
      entry is wrong in the visible way, with a red run beside it.
      Reshaped by jeff in review of the original "budget and
      cost anomaly detection": no hard budget — nothing stops spend, since
      budget actions are the enforcement feature and are not attached — no
      anomaly detection, and no Slack for now. What remains is one
      `aws.budgets.Budget` in `deploy-workbench/` with four notifications:
      actual monthly spend over $5,000 and $10,000, forecasted over
      $10,000 and $20,000, all by email to the step 1 group alias
      `aws-workbench@goodparty.org`.

      The amounts are arbitrary-but-reviewable and each is a one-line
      change; the wire is the point, not the values. Two caveats are
      recorded in the code comment and repeated here because they are the
      two ways this will look broken when it is not: forecasted alerts are
      silent until the account has enough history for a forecast to exist,
      and every budget alert lags billing data by hours. A runaway
      measured in minutes would want a token-rate alarm on the step 17 log
      group — recorded here as the known gap, deliberately not built.

      Slack paths, deferred rather than rejected: AWS Chatbot (an SNS topic
      in us-east-1 — the only region Budgets publishes to — plus a
      per-account workspace OAuth in the console), or cheaper, Slack's own
      email-to-channel address added as a second subscriber, which is a
      one-line PR and no AWS change at all.

      Delivery can only be proven by a real crossing, the same honesty as
      step 17's empty-log-group caveat: a green apply shows the budget and
      its subscribers exist, not that an email arrives.)
- [x] 14. Point `pi` at the account, document engineer setup: done
      (2026-09-22, gp-pi commit 5e0d72f "AWS SSO credentials for Bedrock in
      the container" — `etc/aws-config` there ships a single
      `WorkbenchAccess` profile against 024901689212, and the repo's README
      carries the engineer setup section. Verified from a running sandbox
      rather than from the document: the session recording this runs on
      exactly those credentials and invokes the model list from them.
      Recorded 2026-09-24, pi-spend-alert.)
- [x] 15. Narrow `WorkbenchAccess` to runtime needs: done (2026-09-22, PR #72.
      Mutations are gone, reads stay wide, and the invoke statement names the
      models from `utils/bedrock-models.ts` as resource ARNs. Both halves are
      confirmed by a sandbox that invokes every model on that list and
      nothing else: the scoped ARNs are right, which was the part most likely
      to break invocation.

      Resources wildcard the region and enumerate the model, deliberately the
      opposite of the shape the original `bedrock:*` comment warned about.
      Fourteen ARNs, composed policy 3698 of the 10240 byte limit.)
- [ ] 16. Raise the Identity Center authentication session duration: todo.
      Console only; there is no Pulumi resource for it, and `ssoadmin` in the
      provider covers permission sets and assignments but not this.

      `identity-center.ts` sets `sessionDuration: "PT12H"` on
      `WorkbenchAccess`, but that is the role session: how long one set of
      credentials lasts once issued. How often a human re-authenticates is
      the Identity Center authentication session, a separate setting under
      Settings then Authentication, and it is unconfigured and so at the 8
      hour default. So the 12 hour intent is only half in place and re-login
      lands mid-afternoon rather than at end of day.

      This matters more than it sounds for the coding sandbox. pi renews role
      credentials and the SSO token itself for as long as the authentication
      session lasts, so this setting, not the permission set, is the real
      ceiling on an unattended run.

- [x] 17. Log Bedrock invocations for per-user attribution: done
      (2026-09-24, pi-step10; claimed 2026-09-23 by claude-scp. **Do this
      before step 13.** Numbered 17
      because appending is how 15 and 16 were added and renumbering would
      invalidate every step reference in this document; the list is work
      items, not an execution order. Knowing who spent what is more useful
      than an alarm that the account spent too much, and the two are
      independent.

      Three resources in `deploy-workbench/`: a log group with one year
      retention, a role Bedrock assumes to write to it, and the
      per-region-singleton logging configuration with every
      `*DataDeliveryEnabled` flag false. Design, and why this is not
      application inference profiles, in "Tracking Bedrock usage by user".

      Closed 2026-09-24 (pi-step10) on the acceptance criterion above: a
      real invocation from a `WorkbenchAccess` session (jeff,
      `us.anthropic.claude-sonnet-5`, 15:21:29 UTC) was followed by reading
      `/aws/bedrock/modelinvocations`, and the record — requestId
      `173af5f6-bcbd-4aba-9dbf-9b40d540bdca` — carries `identity.arn`
      `arn:aws:sts::024901689212:assumed-role/AWSReservedSSO_WorkbenchAccess_2c05f47560d36270/jeff@goodparty.org`,
      `inputTokenCount` 15, `outputTokenCount` 5, and no prompt or
      completion body, only the content types. The geo question is answered
      too: the call routed to `us-east-1` (`inferenceRegion`) and the
      record still landed in the `us-west-2` group, so a routed call logs
      at home, not at the destination. The group already held about 220 KB
      of records before this read, so this was confirmation of the
      criterion, not first light. A green apply would have proved none of
      it: the failure mode was an enabled configuration over an empty log
      group, because no AWS page confirms a record is written when every
      modality is disabled.)

- [ ] 18. Grant `WorkbenchAccess` read on the Brave search secret: doing
      (2026-10-01, pi-brave), **superseded 2026-12-14 -- the grant is gone; see
      the retirement note below.** What follows is the history of the action
      and its reasoning, kept because it is why the account was allowed a
      readable secret at all. `gp-pi` gained an always-on `web_search` tool,
      and its key went here because the container already holds a
      `WorkbenchAccess` SSO session and could read the secret with the same
      credentials it mints its gateway key with. (It used to be the same
      credentials it invoked Bedrock with; `WorkbenchAccess` holds no Bedrock
      invoke any more, which changed nothing about this grant.) The secret was
      `gp-pi/brave-search`,
      one JSON key `BRAVE_API_KEY`, created out of band by jeff on 2026-10-01.
      The grant was a single statement in `workbenchAccess`, on that secret's
      ARN and nothing else, held there by
      `deploy/identity-center-workbench.test.ts`.

      This is the first thing in the account that is worth reading, which the
      account's design avoided until now, so the reasoning is worth keeping.
      The key was shared by every engineer's sandbox, it does not expire, and an
      agent that has been prompt-injected could read it. The mitigations were
      the one-secret scope, a key dedicated to `gp-pi` rather than the one the
      product uses, and revocation in Brave. `gp-pi`'s `docs/design.md` under
      Web search carries the rest.

      **Corrected 2026-12-14: the key has no reader left, and the grant is now
      removable.** `gp-pi` stopped reading the secret on 2026-12-09, when its
      `web_search` tool moved to AgentCore web search (`etc/pi/extensions/
      gp-websearch.ts` reads no secret at all), and nothing else in the org
      reads it. The org's actual Brave consumers are `omni` (its own
      `BRAVE_API_KEY`, from its own deploy secret keys) and `gp-seo` (its own
      `BRAVE_API_KEY` in `core/config.py`, used by `core/sources/serp.py`);
      neither reads a secret in the workbench account, and a whole-org search
      for the literal name `gp-pi/brave-search` finds only `gp-pi` and this
      repository. What kept the grant alive here was the claim that other
      consumers read this key, and that claim was false. The statement and the
      secret are therefore both removable, and removing them is the engineer's
      decision rather than a side effect of the migration. Until then the grant
      was live, so an injected agent in a sandbox could still read the secret by
      name, which is why the statement's comment in `policies.ts` said so until
      the retirement recorded next.

      **Retired 2026-12-14: the grant is gone from `workbenchAccess`.** The
      `ReadBraveSearchKey` statement was removed from
      `deploy/components/identity-center/policies.ts`, in the same round as the
      correction above so the premise and the action land together. The set now
      holds no `secretsmanager` or `ssm` permission at all, which
      `deploy/identity-center-workbench.test.ts` pins by asserting the absence
      (the two tests that used to require the statement now require that it is
      not there, and that no statement names the secret's ARN). The
      `AgentCoreWebSearch` statement beside it is untouched: that is the live
      path.

      The retirement is ordered on purpose. Removing a grant before the secret
      is the safe direction: it leaves a secret that still exists and that
      nobody can read, which is a state the out-of-band deletion can finish at
      leisure. The reverse -- deleting the secret while the grant is applied --
      leaves a live grant with nothing to point at, and because it matches the
      name by a `-??????` wildcard, any secret later recreated under
      `gp-pi/brave-search` would be readable from every sandbox the moment it
      existed. That is the failure the order avoids, and it is why the grant
      goes first rather than the pair going together.
      Three parts, and only the first two are in this repository:

      1. Merge and apply this change. Until the apply, the grant is still live
         for any sandbox already running, so a prompt-injected agent can still
         read the secret by name. The code change closes that from the code
         side only.
      2. No policy statement in the repository grants access to the secret
         once this lands. Docs and the pinning test still name it, which is the
         point: the absence test matches the name as a substring of `Resource`,
         so it needs the literal, and the docs are the record of the retirement.
      3. **The secret itself is deleted out of band, afterwards, by hand.** It
         is not Pulumi-managed, so no apply can remove it, and no automation
         should: `WorkbenchAccess` holds no `DeleteSecret` and no write of any
         kind, so this needs an admin session (`/breakglass`, see
         [`docs/sheriff.md`](./sheriff.md)) and a human's decision. That step is
         deliberately not part of the grant's removal and is still outstanding
         as of this entry.

      Done when the grant has applied and a `WorkbenchAccess` session can read
      the secret and return a search result. (The criterion the original grant
      was accepted against; superseded by the retirement above, and kept as the
      record of what this step was for.)

Facts discovered during implementation go here as they are learned:

- Workbench account id: `024901689212`. Created 2026-09-21 13:17:15 UTC,
  ACTIVE, email `aws-workbench@goodparty.org`. This is the
  `WORKBENCH_ACCOUNT_ID` step 7 needs and the assignment target step 8 needs.
- `Workbench` OU: `ou-jqqe-dv88i5zn`, directly under root `r-jqqe`. The
  account's full path is `o-uuiolqc1di/r-jqqe/ou-jqqe-dv88i5zn/024901689212/`.
  The root has one other OU, `ou-jqqe-qxbqugvv` (`ElectionAPI`), which
  mattered in step 9: enabling `SERVICE_CONTROL_POLICY` is a root-level
  change, so `FullAWSAccess` attached there too even though no SCP of ours
  targets it. Confirmed after the fact on 2026-09-22:
  `list-policies-for-target` returns `p-FullAWSAccess` for both OUs and both
  accounts. Since `ElectionAPI` holds nothing, the effect was nil.
- `github-actions-org-deploy` ARN:
  `arn:aws:iam::333022194791:role/github-actions-org-deploy`, inline policy
  `OrgDeploy`
- `github-actions-workbench-deploy` ARN:
  `arn:aws:iam::333022194791:role/github-actions-workbench-deploy`, inline
  policy `WorkbenchDeploy`
- **`agreementAvailability` is the field that says whether access exists.**
  Not `entitlementAvailability`, and emphatically not `authorizationStatus`,
  which appears to describe the caller. The first version of the subscription
  script gated on the latter two, so run as an administrator from CI it
  reported 26 of 26 model/region pairs already entitled, created nothing, and
  exited green while the sandbox was being refused for want of a
  subscription. A check that passes because of who is asking is worse than no
  check. The script now prints all four fields on every line, so the next
  disagreement between verdict and reality is visible rather than inferred.
- **Bedrock enables every model by default, so there is no allowlist under
  us.** Access is on in all commercial regions, and Bedrock subscribes in the
  background on first invocation, provided the invoking role holds
  `aws-marketplace:Subscribe`. AWS's guidance is that blocking a model means a
  Deny or a scoped Allow on `bedrock:InvokeModel`, not withholding a
  subscription. That is why the gateway's task role names its models as
  resource ARNs: that statement is the allowlist, and it is the only one. It
  was `WorkbenchAccess`'s statement too until the sandbox's direct path was
  removed; see "Direct Bedrock access is gone" in
  [`bifrost-gateway.md`](./bifrost-gateway.md).
- **"Worked a few times, then AccessDenied" is the documented shape of a
  failed background subscription**, not necessarily a routing problem. AWS:
  during the setup period, up to fifteen minutes, calls may succeed while the
  subscription is finalised, and if a prerequisite is missing the attempt
  fails and subsequent calls return AccessDeniedException. `WorkbenchAccess`
  had no `aws-marketplace` permissions and no managed policies, so the
  prerequisite was missing.

  This was first diagnosed here as cross-region routing, which fits the
  symptom less well: routing would keep flip-flopping rather than settling
  into a steady refusal. Recorded because the wrong diagnosis is plausible
  enough to be reached again.
- **Cross-region inference is still worth knowing about**, even though it was
  not the cause, and it is now the account's default rather than a footnote.
  The `us.` ids route each request across the profile's member regions rather
  than staying in `AWS_REGION`, and member sets differ per model: the Anthropic
  profiles span three regions, `us.moonshotai.kimi-k3` spans five. A `global.`
  profile, which every entry selects since 2026-11-04, routes more widely still:
  any commercial region AWS offers the model in, with no way to narrow it (see
  "Changing a model's inference profile" below). Either way the destination
  set is not the caller's region, which is why the IAM resources wildcard the
  region and enumerate the model rather than the reverse.
- **Models the coding sandbox uses** live in `utils/bedrock-models.ts`, one
  list imported by the IAM policy that permits them, the script that subscribes
  to them, and Bifrost's own config tests. Every entry selects a `global.`
  cross-region inference profile as of 2026-11-04: `anthropic.claude-opus-5-5`,
  `anthropic.claude-sonnet-5-5`, `openai.gpt-6.2-sol`,
  `openai.gpt-6.1-terra`,
  `anthropic.claude-haiku-5-5`, `xai.grok-4.7`, `amazon.ergo-1.0` and
  `moonshotai.kimi-k3.1`. The outgoing `us.` profile that each entry permitted
  through `transitionalInvokeIds` while the fleet rolled over is now gone, so
  the policy names one profile per model and no `us.` ARN appears anywhere. The
  account was on `us.` geo profiles for residency before that; Sonnet 5.5 was
  briefly the reverse exception, launched on `global.` alone on 2026-09-28 and
  moved to `us.` when AWS added it on 2026-10-01 — both of those dates are
  superseded, and the current state is `global.` for everything. See
  "Changing a model's inference profile" under "Adding a Bedrock model
  later". `deepseek.v3.2` was removed in the same change: it has no `global.`
  profile and no `us.` one, so there was nothing left for it to select.
  **The list now has one reader that grants anything.** `WorkbenchAccess` held
  the same resource list as a person's direct path until it was removed (see
  "Direct Bedrock access is gone" in `bifrost-gateway.md`); the gateway's task
  role is the only principal left, so this list is the account's Bedrock
  allowlist rather than one of two.
- **The Anthropic first-time-use form is assumed already submitted.** It is
  required once per account or once at the organization's management account,
  and a submission at the root is inherited by every account in the
  organization. The management account has been using Bedrock, so this should
  be covered; it is an assumption rather than something checked. If it is not,
  `PutUseCaseForModelAccess` takes `companyName`, `companyWebsite`,
  `intendedUsers`, `industryOption`, `otherIndustryOption` and `useCases`.
- **`moonshotai.kimi-k3` has no in-region support in any region**, so a
  cross-region inference profile is mandatory for it rather than a preference.
  Its model card also lists `ca-central-1` as geo-supported while its prose
  says the `us.` profile routes only among US-geography regions to respect US
  data residency. Those disagree, and the script leaves `ca-central-1` out
  pending a resolution. That question is now historical for the model the
  account invokes, which is `global.moonshotai.kimi-k3` and is not limited to
  the `us.` profile's members at all; it still decides what the outgoing `us.`
  profile's `ca-central-1` subscription does during the rollover.
- **Kimi K3 through Converse is documented as broken for multi-turn
  reasoning.** AWS's card says Converse raises `InternalServerException` when
  reasoning content from earlier turns is included, and recommends the
  OpenAI-compatible APIs instead. pi only speaks Converse, so `gp-pi` declares
  the model with reasoning disabled to keep prior thinking blocks out of the
  request. Not an account-side problem; recorded here because it constrains
  which models are worth enabling.
- In-account workbench deploy role ARN: _not yet created_
- `WorkbenchAccess` permission set id: `ps-3aaed742183e3885`, full ARN
  `arn:aws:sso:::permissionSet/ssoins-790711c2cafff252/ps-3aaed742183e3885`.
  Created 2026-09-22 12:55:23 UTC. Unlike every other set in
  `identity-center.ts`, this one is created by Pulumi rather than adopted, so
  its id was not known until step 8 applied. It is recorded here for
  reference only: do **not** add it to the `permissionSets` entry, because an
  `id` there is what switches the resource from create to import, and
  importing a resource Pulumi already owns is not a no-op.
- Brave search secret for `gp-pi`: `gp-pi/brave-search` in the workbench
  account, a flat JSON object with one key, `BRAVE_API_KEY`. Created out of
  band on 2026-10-01 rather than in Pulumi, so the grant in `workbenchAccess`
  named the ARN with a `-??????` suffix wildcard instead of a Pulumi Output.
  The name was a seam with `etc/pi/extensions/gp-websearch.ts` in the `gp-pi`
  repo while that extension read it; renaming it on either side without the
  other was an AccessDenied at the first search.
  **Corrected 2026-12-14: nothing reads this secret any more.** `gp-pi` stopped
  reading it on 2026-12-09 with the AgentCore migration below, and no other
  code in the org reads it (see the note under step 18).
  **Retired 2026-12-14: the read grant is gone.** The `ReadBraveSearchKey`
  statement was removed from `workbenchAccess`, so this container now has no
  reader, and no policy statement in the repository grants access to it. The
  name survives in prose only -- this file, `docs/bifrost-gateway.md`,
  `deploy-workbench/bifrost/README.md`, the comment in `policies.ts` that
  records the retirement, and the test that pins the absence -- which is
  deliberate rather than a leftover: the test needs the ARN to assert nothing
  names it, and the rest is the record. The secret **still exists** and its
  deletion is a separate manual step, done out of band with an admin session
  after the grant change is applied -- its
  own container, not Pulumi's, and `WorkbenchAccess` cannot delete it. Until
  that deletion happens, the secret is unreadable by engineers rather than
  gone, which is why "the grant is retired" and "the secret is deleted" are
  recorded as two facts and not one.
- **AgentCore web search, which `gp-pi`'s `web_search` tool moved to from
  Brave (2026-12-09).** The tool is an AWS-owned managed resource, so its ARN is
  `arn:aws:bedrock-agentcore:us-west-2:aws:tool/web-search.v1` with the literal
  string `aws` in the account field. That is not this account's id and is not a
  variable: built from `WORKBENCH_ACCOUNT_ID` the ARN is well-formed, matches
  nothing, and fails as an `AccessDenied` on the first query rather than at the
  apply. The grant is one action, `bedrock-agentcore:InvokeWebSearch`, on that
  one ARN, in `workbenchAccess` and in `EngineerAccess` through the shared
  `agentCoreWebSearch` statement. The Brave secret and its read grant stayed in
  that change as an additive step. The read grant has since been retired
  (2026-12-14, step 18): `gp-pi` and then the rest of the org stopped reading
  the secret, so what remains of the Brave path is the unread secret container
  awaiting its own out-of-band deletion and, in this policy set, nothing at all.
  See "Brave search secret for `gp-pi`" above.
- Workbench account assignments, both created 2026-09-22 12:55 UTC:
  `Engineers` (`383193a0-7001-70d9-a321-ffe6d8af7378`) to `WorkbenchAccess`,
  and `Admins` (`88c1b330-a001-707a-06ca-94e289013bf5`) to
  `AdministratorAccess`, each with `targetId` 024901689212. The `Admins` one
  is a deliberate full-admin grant in the workbench account, kept as a named
  break-glass path so the only way in is not assuming
  `OrganizationAccountAccessRole` by hand; revisited at step 10, which keeps
  it: the bootstrap role is deleted (2026-09-24), so this is now the only
  non-CI path in.
- SCPs enabled on org root: `SERVICE_CONTROL_POLICY`, since 2026-09-22.
  Enabled by jeff in the console as part 1 of step 9, because it is a
  property of the organization rather than of the OU; see "The workbench SCP"
  for why that was not done in code. The only policy in the organization is
  the AWS-managed `p-FullAWSAccess`, which AWS attached automatically to the
  root, both OUs and both accounts on enablement, so nothing is constrained
  and no effective permission changed.
- Organization facts checked while designing step 9, all as of 2026-09-22:
  `FeatureSet` is `ALL`; there are no delegated administrators; `ElectionAPI`
  (`ou-jqqe-qxbqugvv`) holds no accounts and no child OUs; the only account
  directly under root `r-jqqe` is the management account. Together these are
  why enabling the policy type changed nothing anywhere, and why nothing
  inside the workbench account can move itself out of the OU.
- `GitHubActionsPulumiDeployPolicy` version at adoption: v18, the default
  since 2026-09-17. Step 2 deleted v13 to stay under the five-version cap,
  so the surviving versions are v14 through v18. Adoption added the stack's
  default tags (`Environment: infra`, `Project: ops`), which the policy did
  not carry before; it made no change to the document itself.
- The five-version cap does not need managing by hand from here on. The first
  in-repo edit to that policy (v19, PR #65, adding `iam:UpdateRoleDescription`)
  hit the cap and the provider pruned the oldest non-default version itself;
  v15 through v19 survive, v14 is gone. So the console deletion step 2 had to
  do was a one-off, not a recurring chore.
- Repos that actually reference `github-actions-pulumi-deploy`: only `ops` and
  `omni`. The other seven in its trust policy have no reference anywhere. Of
  the two, only `omni/.github/workflows/publish-experiments.yml` needs it on
  `pull_request`. Relevant to tightening trust later; not part of this plan.

## How to resume

Trust AWS over this checklist. The checklist can be stale (a session may have
died mid-step); AWS cannot. Before starting anything, reconcile:

```bash
aws organizations list-accounts --query "Accounts[].[Id,Name,Status]" --output table
pulumi stack select organization/ops/ops-dev && pulumi stack output
pulumi stack select organization/org/main && pulumi stack output
pulumi stack select organization/workbench/main && pulumi stack output
git log --oneline -15 -- docs/workbench-account.md deploy/ deploy-org/ deploy-workbench/
```

Read-only AWS calls are enough for all of that, so reconcile with the
`gp-readonly` profile rather than reaching for `gp-admin`. A local `pulumi
preview` of any of the three stacks runs under `gp-readonly`: `ops` no longer
needs `gp-admin` for the `DELEGATES` secret (`deploy/index.ts` reads only its
metadata, and the key names are declared in `deploy/delegate-secret.ts`; see
[`pr-previews.md`](./pr-previews.md), step 3), and `workbench` reaches its
account by assuming the read-only `pulumi-preview` role (steps 8 and 10 of that
plan). Only an apply needs `gp-admin`.

A step whose open PR has gone quiet is still `doing`: the PR is open, and that
is what git says. There is no claim to expire and nothing here to reset. Verify
actual state with the commands above, then either finish the work, close the
PR, or leave it open, and the derived status follows.

Concurrent `pulumi up` is already safe: the S3 backend takes a state lock, and
`.github/workflows/deploy.yml` serializes main-branch deploys through the
`deploy-${{ github.ref }}` concurrency group. Note the failure mode documented
in that workflow, though: cancelling a run mid-`pulumi up` orphans the lock and
leaves a `pending_operations` entry. Let queued runs finish.

## Goal

Provision a child AWS account, `goodparty-workbench`, to host developer tooling
for the coding phase of engineering work. The first concrete use is running
coding agents (for example `pi`) against Bedrock as an alternative to Claude
Code.

## Why a separate account

The line is not dev versus prod. It is whether a workload carries an
availability obligation.

Product environments carry one, including the dev environment: if dev Bedrock
throttles, releases block and CI goes red. The `delegate` agents carry one too.
They are Slack-triggered Fargate tasks with real users, so despite being AI
workloads they belong with operational infrastructure, not here.

Developer inner-loop tooling carries no availability obligation. If it
throttles, an engineer waits. Nobody is paged. That difference drives
everything else: credentials belong to individual humans rather than services,
load is bursty and scales with headcount rather than traffic, cost is per seat,
and the process holding the credentials is an agent that can take arbitrary
actions.

So the taxonomy is three buckets, not two: product environments, operational
infrastructure, and the inner loop.

### The Bedrock quota argument

Bedrock on-demand invocation quotas (requests per minute and tokens per minute,
per model) are enforced per account, per region. There is no per-principal rate
limiting inside an account, so a separate account is the only way to give the
inner loop its own capacity rather than rationing a shared pool.

Coding agents are close to the worst possible Bedrock neighbor: long contexts,
many turns per task, parallel subagents, and consumption that grows with how
many engineers we hire rather than with product traffic.

Two things that look like fixes but are not:

- Application inference profiles give per-team cost attribution through tags.
  They do not isolate quota.
- A gateway with per-engineer keys stops one engineer starving the others, but
  does not raise the ceiling. It is a rationing tool, not a capacity tool.

To check whether we are actually throttled today:

```
aws cloudwatch get-metric-statistics --namespace AWS/Bedrock \
  --metric-name InvocationThrottles --start-time 2026-08-17T00:00:00Z \
  --end-time 2026-09-17T00:00:00Z --period 86400 --statistics Sum \
  --region us-west-2
```

### The data argument

This is the stronger justification. We handle L2 voter data, which is
restricted. An account boundary turns "a coding agent should not be able to
reach restricted data" from a policy into something structurally true. No
product or voter data enters this account.

## What belongs here

The test: is it driven by a human writing code, with no uptime obligation?

Belongs here: Bedrock model access for coding agents, any future shared
gateway or metering proxy for those agents, MCP servers that serve the inner
loop, agent-related caches.

Does not belong here: anything in `delegate/`, CI/CD runners for product
deploys, any product environment, anything holding product or voter data,
anything with an SLO.

The failure mode for an account like this is the junk drawer. In eighteen
months it holds a Postgres instance from a spike, a stray Lambda, and half a
staging environment. The SCP below is what prevents that, not the name.

## Naming

| Thing | Value |
|---|---|
| AWS account name | `goodparty-workbench` |
| Root email | `aws-workbench@goodparty.org` |
| Organizations OU | `Workbench` |
| Pulumi project directory | `deploy-workbench/` |
| Pulumi project name | `workbench` |
| Pulumi stack | `organization/workbench/main` |
| Default tags | `Environment: workbench`, `Project: workbench` |
| CI deploy role | `github-actions-workbench-deploy` |

Rejected names and why:

- `tooling` / `devtools`: this repo's first line calls itself "operations
  tooling", so `tooling` is ambiguous between the two accounts. It is also the
  junk drawer word, offering no resistance to unrelated things being parked
  here.
- anything with `dev`: `EngineerAccess` grants blanket mutate on `dev`-tagged
  resources, and the existing stack is named `ops-dev` but tagged
  `Environment: infra`. The word is already overloaded here.
- `sandbox`: AWS uses it as a term of art for per-engineer throwaway accounts,
  which is a different pattern. This is a shared daily driver that engineers
  cannot work without.
- `inner-loop`: most precise, but jargon, and reads badly as an account alias
  and email address.

On the stack name: `main` rather than `prod` or `workbench-dev`. It matches the
branch that deploys it and makes no claim about environment. The existing
`ops-dev` stack is tagged `Environment: infra` precisely because its name made
a claim that turned out to be wrong, and renaming it now needs a state
migration.

## Repo and Pulumi structure

Three decisions that are easy to conflate:

- Which AWS account a resource lands in is determined by its **provider**.
  `deploy/index.ts` has no explicit `aws.Provider`, so everything uses the
  default provider, which takes its region from `pulumi config set aws:region`
  in `deploy/deploy.sh` and its credentials from the OIDC role assumption in
  `.github/workflows/deploy.yml`.
- **Stacks** are state and locking boundaries, not account boundaries.
- **Repos** are orthogonal to both.

Decision: same repo, three Pulumi projects.

| Project | Stack | Account | Role |
|---|---|---|---|
| `deploy/` (existing) | `organization/ops/ops-dev` | `333022194791` | `github-actions-pulumi-deploy` |
| `deploy-org/` (new) | `organization/org/main` | `333022194791` | `github-actions-org-deploy` |
| `deploy-workbench/` (new) | `organization/workbench/main` | workbench | `github-actions-workbench-deploy` |

Organization-level resources get their own project rather than living in the
`ops` stack as originally planned. See the deploy role section below for why.

Why not the alternatives:

- Second provider in the existing stack: one state file and one lock means
  every `pulumi up` touches both accounts. Worse, main-branch deploys are gated
  behind `docker build` and `docker push` of the delegate worker, so workbench
  changes would queue behind and fail with an image build they have nothing to
  do with. Also `aws:defaultTags` is stack config applied to the default
  provider, so a second provider needs its tags set in code, splitting the
  tagging mechanism in two.
- Second stack of the same project: `deploy/index.ts` unconditionally builds
  the worker, webhook, and Playwright bucket, and `deploy.sh` requires
  `workerImageUri`. A second stack would need `pulumi.getStack()` branching to
  skip all of it, which is a Pulumi anti-pattern.
- Second repo: justified only if the access boundary differs (different people
  merging, different CODEOWNERS). It does not here. It would also be actively
  harmful, because Identity Center permission sets are org-level and already
  live in `deploy/components/identity-center.ts`. The workbench account's
  `AccountAssignment` resources belong next to them, and splitting repos means
  cross-repo coordination every time access changes.

## The deploy role

`github-actions-pulumi-deploy` cannot provision the account today. As of policy
version v17 it has no `organizations:` statement and no `sts:AssumeRole`
statement. Its attached `ReadOnlyAccess` covers every Organizations read we
need, including `DescribeCreateAccountStatus`, but no writes.

We are not widening it for the organization writes. (It has since been given
`AdministratorAccess` outright, which is a different decision reached by the
same reasoning as the honest caveat below: the enumerated policy was never a
boundary, only a source of failed deploys. The scoped roles this section
argues for still stand, and the boundary work moves to the trust policy.) Its
trust policy accepts nine repositories, each as `repo:thegoodparty/<name>:*`,
which matches any ref including `pull_request` refs:

```
gp-api, people-api, election-api, gp-terraform-dataplatform,
campaign-plan-service, ops, gpvpn, runbooks, omni
```

Granting `organizations:CreateAccount` there would let nine repositories' CI
create AWS accounts, and the SCP work in step 9 would add `DetachPolicy`, which
would let them remove org guardrails.

Honest caveat: that role already holds `sso:*` on `*`, and anything that can
call `sso:*` can assign itself `AdministratorAccess` through Identity Center.
So it is already effectively organization-admin from nine repos, and the
Organizations writes would not be a new category of risk. The reason to split
anyway is that this project exists to make a boundary structurally real, and
v17 suggests the drift has been steady, and v17 landed by console edit on
the same day this plan was written. This is the moment to stop adding to
the pile, not an emergency.

Instead, two purpose-built roles, both created by the `ops` stack in step 4
(which already holds `iam:CreateRole`). Trust for both is scoped to
`repo:thegoodparty/ops:ref:refs/heads/main`, not `:*`, so PR branches cannot
assume them.

`github-actions-org-deploy` needs the writes:

```
organizations:CreateOrganizationalUnit
organizations:CreateAccount
organizations:MoveAccount
organizations:TagResource
organizations:UntagResource
```

`UntagResource` is paired with `TagResource` deliberately. Removing or
renaming a tag on the OU or the account calls it, and without it step 5 fails
partway through an apply that has already created a real account.

and, because a scoped role does not inherit the shared role's
`ReadOnlyAccess`, the reads must be spelled out explicitly:

```
organizations:DescribeOrganization
organizations:DescribeOrganizationalUnit
organizations:DescribeAccount
organizations:DescribeCreateAccountStatus
organizations:ListRoots
organizations:ListAccounts
organizations:ListParents
organizations:ListOrganizationalUnitsForParent
organizations:ListTagsForResource
```

Never grant `organizations:CloseAccount`. Nothing in this plan needs it, and
omitting it is a second independent barrier alongside `protect: true` against
a resource deletion closing a real account.

`github-actions-workbench-deploy` needs `sts:AssumeRole` on the target role in
the workbench account, and nothing else in the management account.

Both roles also need Pulumi backend access, which the shared role never had to
think about because it holds `s3:*` on `*`. Scope it per project, not to the
bucket. `goodparty-iac-state` is shared by seven projects today (`gp-api`,
`people-api`, `election-api`, `delegates`, `gpvpn`, `campaign-plan-service`
and `ops`), all encrypted with the single passphrase below, so a bucket-wide
object grant would let either of these roles decrypt and rewrite any of them,
and the victim project would apply the rewritten state on its next deploy.

The backend's layout is per project, checked against the live bucket:

```
.pulumi/stacks/<project>/<stack>.json          and .bak
.pulumi/locks/organization/<project>/<stack>/  "organization" is literal
.pulumi/backups/<project>/<stack>/
.pulumi/history/<project>/<stack>/
.pulumi/meta.yaml                              bucket-wide, read only
```

So each role gets `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on the
four prefixes for its own project only, `s3:GetObject` on `meta.yaml`, and:

```
s3:ListBucket, s3:GetBucketLocation on arn:aws:s3:::goodparty-iac-state
ssm:GetParameter on arn:aws:ssm:us-west-2:333022194791:parameter/pulumi-state-config-passphrase
```

Keep the trailing slash in each prefix. `.pulumi/stacks/org` without one also
matches `.pulumi/stacks/organization-anything`.

`ListBucket` is left unconditioned. Pulumi enumerates stacks by listing
`.pulumi/stacks/`, so an `s3:prefix` condition tight enough to be worth having
risks breaking `stack select` in a way nothing can verify until step 5 runs,
and what it would protect is key names we already publish here. The content
boundary is the object statements.

Known wart: every project shares one passphrase, so that separation rests on
the object ARNs alone rather than on defence in depth. A passphrase per
project would be better and is a change to the existing stacks, not to this
work.

Missing the passphrase grant produces a state decryption error that does not
obviously point at IAM.

No `kms:Decrypt` grant is needed despite the parameter being a `SecureString`.
It is encrypted under the AWS-managed `alias/aws/ssm` key, whose key policy
admits callers in this account through the `ssm` service. Confirmed
empirically rather than assumed: the shared role decrypts it on every deploy
today holding `ssm:GetParameter` and nothing else, and `ReadOnlyAccess` does
not grant `kms:Decrypt`. This would change if the parameter were ever moved to
a customer-managed key.

Step 9 will need the SCP policy actions added to
`github-actions-org-deploy`. The list, and the two scoping checks that grant
has to pass, are in "The workbench SCP" below rather than here. Add them in a
PR of their own that merges and finishes applying **before** the PR that uses
them. Pairing a grant with its consumer is the intuitive thing to do and it
is wrong here; see "Apply ordering between workflows" below for why.

## The workbench SCP

Design for step 9, settled 2026-09-22 before implementation. The plan told
step 9 to decide the enablement question when the step was claimed rather
than mid-PR; this section is that decision, plus the policy shape.

### What an SCP does, and what it does not

A Service Control Policy attaches to a root, an OU, or an account and sets a
ceiling on what IAM inside those accounts may permit. It grants nothing.
Effective permission is the intersection of every SCP down the tree and IAM.

What makes it worth the trouble is that the ceiling cannot be raised from
inside the account. It is set from the management account, so an account
administrator, or that account's root user, can neither edit it nor escape
it.

Two exemptions matter here, both structural rather than configuration:

- **SCPs never apply to the organization's management account.** For us that
  is 333022194791, which is also where production runs. This mechanism will
  never protect prod, and no SCP we write should be reasoned about as though
  it might.
- **They do not apply to service-linked roles.**

### Why the workbench account wants one

The justification for this whole account, in "Why a separate account" above,
is the data argument: that the boundary makes "a coding agent cannot reach
restricted L2 voter data" structurally true rather than a matter of policy.

That is not yet true. What makes it true today is that the account is empty
and nobody has put anything in it. IAM inside the account can grant up to
full administrator, and step 8 deliberately assigned `AdministratorAccess`
there as a named break-glass path. So the present guarantee is a promise, not
a boundary. The SCP is what converts it.

Three concrete things it buys:

1. **A ceiling on the coding agent.** An agent running semi-autonomously with
   credentials in this account is the point of the account. If it, or a
   prompt injection, or a bad script, mints an IAM user with long-lived keys,
   starts compute in a region nobody watches, or stops CloudTrail, the SCP
   refuses regardless of what IAM says.
2. **A ceiling on the step 8 admin grant.** `AdministratorAccess` in the
   workbench account currently has nothing above it. An SCP is the only thing
   that can sit above an account administrator.
3. **A brake on drift.** This is the "once four people depend on the junk it
   becomes impossible" point. Without a ceiling the cheap thing is for
   someone to put a bucket of voter data here next quarter because it was
   convenient, and at that moment the account's reason for existing is gone.

### Enabling the policy type: console, once

`SERVICE_CONTROL_POLICY` is not enabled on the organization root, so no SCP
can attach anywhere until it is. That is a property of the organization
rather than of the `Workbench` OU.

**Decision: a one-time console enablement, recorded here the way step 2 was.
`aws.organizations.Organization` stays unmanaged.**

Rejected: importing that resource with `enabledPolicyTypes` and
`protect: true`. Step 3's instinct, that an unmanaged resource means every
change to it is an unreviewed console change, is right in general and wrong
here for two reasons.

The import has to capture `awsServiceAccessPrincipals` exactly. That list
holds trusted access for `sso.amazonaws.com` among others. An incomplete
capture does not fail loudly; it disables trusted service access on the next
apply, which would break the Identity Center assignments step 8 just created.
That is the same zero-diff-capture hazard step 3 managed, with a much worse
failure mode.

It also means granting `github-actions-org-deploy` write over the whole
Organization resource, `DisableAWSServiceAccess` included. That is far
broader than anything it holds today, and it is granted permanently in order
to flip one boolean once.

Against that cost, what code management buys here is close to nothing: one
attribute, flipped a single time, whose value never changes again.

Enablement must be done from an `AdministratorAccess` session, which nobody
holds standing: request one with `/breakglass` in Slack (see
[`sheriff.md`](./sheriff.md)).
`adminReservedActions` denies `organizations:Enable*` to every other
permission set, `EngineerAccess` included. That is the guardrail working as
designed, not an obstacle to route around.

### Blast radius of the enablement: verified nil

Enabling attaches AWS's managed `FullAWSAccess` policy to the root, every OU
and every account automatically, which is what makes the enablement itself a
no-op. Checked against AWS on 2026-09-22 with `gp-readonly` rather than
reasoned about:

- `Organization.FeatureSet` is `ALL`, so SCPs are available and no
  enable-all-features handshake is needed first. Had it been consolidated
  billing only, the handshake would still have been a non-issue, since the
  only member account has `JoinedMethod: CREATED` and created accounts do not
  approve.
- `ElectionAPI` (`ou-jqqe-qxbqugvv`) contains no accounts and no child OUs. It
  is an empty branch.
- The only account directly under root `r-jqqe` is the management account,
  333022194791.
- Root `PolicyTypes` is still `[]`.

So after enabling, every account in the organization is either exempt by rule
(the management account) or carries `FullAWSAccess` (the workbench account).
No account's effective permissions change. This is a safer console change
than step 2, which actually granted something.

It is also reversible: the policy type can be disabled again once every
non-default policy is detached.

### Policy shape: deny list alongside FullAWSAccess

**Decision: attach a deny-list SCP to the `Workbench` OU, leaving
`FullAWSAccess` in place. Not an allow-list that replaces it.**

Two reasons, and the second is the one that changed the answer.

SCP denials are hard to diagnose. The `AccessDenied` does not always name the
SCP, and the person hitting it usually has correct IAM permissions and no
idea why they are being refused. A deny list fails in a small number of
predictable places; an allow-list fails everywhere it forgot about.

More importantly, an allow-list means detaching `FullAWSAccess`, and
enablement has just made that policy a thing that can be detached. Remove it
without a complete replacement and every member account loses everything at
once. Keeping it attached and layering denies on top means the failure mode
of a mistake in our policy is one service refused, not an account that
stopped working.

Attach to the OU, not the account, so a second workbench account inherits it.

### What the policy denies

Written to bound the account, not to minimise it. The tightening pass belongs
after step 14, when we know what the inner loop actually uses.

Revised 2026-09-22 after steps 11 and 15 landed in PR #72. Two of the entries
below changed as a direct result, and both changes are the same lesson: this
policy binds the identity CI uses inside the account — `pulumi-deploy` since
step 10's cutover, `OrganizationAccountAccessRole` before it — so a guardrail
written carelessly does not merely inconvenience an engineer, it breaks the
pipeline that maintains the account.
Check any future addition against what `deploy-workbench.yml` does, not only
against what a person does.

- `organizations:LeaveOrganization`. Leaving strands the account outside
  consolidated billing and outside every governance control at once.
- `iam:CreateUser`, `iam:CreateAccessKey`, `iam:CreateLoginProfile`. Access
  here is federated through Identity Center; long-lived keys in an account
  aimed at autonomous agents are the credential most likely to escape it.
  Deliberately not `iam:CreateRole`: step 10 creates an in-account deploy
  role and needs it.
- `cloudtrail:StopLogging`, `DeleteTrail`, `UpdateTrail`,
  `PutEventSelectors`. There may be no trail in this account yet, which makes
  these inert today and correct the moment there is one.
- `redshift:*`. The data argument, made structural. This is the store that
  would make the account worth attacking, and nothing about running coding
  agents needs it.
- `rds:*` was on that list and is now permitted, deliberately. The Bifrost
  gateway keeps its config and request logs in RDS Postgres
  (`docs/bifrost-gateway.md`, PR #320), so the account may create and run one.
- `dynamodb:*` was on that list and is now permitted, deliberately. The
  Bifrost inference proxy keeps one key per identity in a server-side table
  (`deploy-workbench/inference-proxy.ts`, `docs/bifrost-virtual-keys.md`,
  "Inference identities: the proxy door"), so the account may create and use
  one. One table, `{role}:{identity}` -> the Bifrost key, and nothing else in
  the account uses DynamoDB.
- S3 against buckets this account does not own, conditioned on
  `aws:ResourceAccount` not equal to 024901689212. See below: this replaces
  an earlier decision to leave S3 alone.
- Everything outside `us-west-2`, conditioned on `aws:RequestedRegion`, with
  a `NotAction` exemption for global services (`iam`, `sts`, `organizations`,
  `account`, `support`, `budgets`, `ce`, `cloudfront`, `route53`) and for
  `bedrock` and `aws-marketplace`. Without the global exemption the region
  deny refuses global calls, which are recorded against `us-east-1`. The
  other two are explained next.

#### The two region exemptions, both load-bearing

`bedrock` was exempted on suspicion when this section was first written: the
reasoning was that cross-region inference profiles route internally, that the
caller's `aws:RequestedRegion` should therefore still be `us-west-2`, and
that "should" was doing too much work to risk it.

That hedge is now unnecessary. AWS documents the answer directly, on the
inference profile support page:

> Service Control Policies (SCPs) and AWS Identity and Access Management
> (IAM) policies work together to control where cross-Region inference is
> allowed. [...] If any destination Region in a cross-Region inference
> profile is blocked in your SCPs, the request will fail even if other
> Regions remain allowed.

So the exemption is a requirement, not a precaution, and the failure without
it is total rather than partial: every cross-region profile call fails, and
`moonshotai.kimi-k3` has no in-region fallback to degrade to. That is more
sharply true since 2026-11-04, when every entry moved to a `global.` profile
whose destination set is wider and is not fixed: a `global.` profile is either
allowed whole or unusable, and there is no "global but US-only" middle setting.
The same page also notes that prompts and outputs may be stored in opt-in
destination regions for abuse detection, which is worth knowing given what
GoodParty holds; the residency decision and its scope are in
[`bifrost-gateway.md`](./bifrost-gateway.md), "Inference residency".

Step 11 turned the original suspicion into evidence independently. A
sandbox session invoked
Bedrock successfully several times and then failed with AccessDenied from
identical input, because `us.`-prefixed model ids are geo profiles that route
each request across member regions by capacity. That is not proof about the
SCP condition key specifically, since model entitlement is checked by the
service in the destination region rather than against the caller's request
context. It is proof that this workload genuinely spans regions and that the
failure mode is intermittent, which is the worst kind to introduce with a
guardrail. Keep the exemption.

`aws-marketplace` is the entry that was missing, and it would have bitten.
Step 11's `scripts/enable-bedrock-models.ts` subscribes to model agreements,
which needs `aws-marketplace:Subscribe`, and it walks `us-east-1`,
`us-east-2`, `us-west-1` and `us-west-2`. `deploy-workbench.yml` runs it with
`APPLY=1` after every apply. So the region deny as first drafted would have
refused the subscribe call in three of the four regions.

This is live, not latent, which is worth pinning down because the first
version of this paragraph got it wrong. The pre-#73 script reported all 26
model/region pairs `already-entitled` by reading the wrong field, so the
subscribe path looked dormant and the gap looked like something that would
bite months later. #73 fixed the check, and the next run created 4
agreements with 12 more pending propagation, in `us-east-1`, `us-east-2` and
`us-west-1` as well as `us-west-2`. The region deny as first drafted would
have broken the running pipeline on its first apply.

Even had it been dormant it would have been worth fixing: the same shape as
the `TagResource` without `UntagResource` defect from the step 4 review, a
write set complete for today's state that fails partway once the state
moves. The correction here is only about how quickly it would have shown up.

#### S3: denied cross-account, which resolves an earlier deferral

The first draft of this section left S3 alone and said to revisit at step 11,
on the grounds that Bedrock uses S3 for batch inference and invocation
logging and a blanket deny would block features we might want.

Step 11 is now done and needs no S3 at all. So the deferral resolves, and it
resolves toward denying, because the thing worth protecting against was never
this account's own buckets. It was reaching the management account's.

The deny is therefore scoped by resource owner rather than by service:
`s3:*` on resources whose `aws:ResourceAccount` is not 024901689212. The
account keeps full use of buckets it owns, so batch inference and invocation
logging remain available if step 11's follow-ups want them, and "a coding
agent cannot reach restricted L2 voter data" stops depending on anyone's
judgement about which buckets exist.

Those caveats were checked before writing, and the first attempt at the
condition was wrong in a way worth recording, because the failure mode was
silent.

The statement now reads:

```
StringNotEqualsIfExists: { "aws:ResourceAccount": "024901689212" }
```

`IfExists` is the control, not a detail. A plain `StringNotEquals` does not
match when the key is missing from the request context, and a Deny whose
condition does not match does not apply. So the bypass would have been total
and invisible: a statement that reads as a guardrail and enforces nothing.
`IfExists` matches on absence instead, which fails closed. AWS's own resource
perimeter sample uses that operator throughout.

The first version also carried a `Bool` condition requiring
`aws:ViaAWSService` to be false. Bugbot flagged it on PR #77 and was right.
That key is missing on a direct call rather than present and false, so under
`Bool` the condition failed and the Deny applied only to service-mediated
requests, which is the exact inverse of the intent.

The root cause is worth more than the symptom. AWS's data perimeter page
lists condition keys in three groups, and `aws:ViaAWSService` sits in the
**network** perimeter group, not the resource perimeter group. I took it from
the wrong row. AWS's canonical resource perimeter SCP does not use it at all.

What that policy uses instead, for the AWS-owned buckets services read on
your behalf, is a `NotResource` allowlist of specific bucket ARNs: SageMaker
JumpStart caches, Glue crawler assets, Athena examples, Session Manager
downloads, around forty in total. Deliberately omitted here. This account
runs Bedrock and CloudWatch and none of those services, so the list would be
forty ARNs of noise against a 5120 byte budget. If one is ever needed the
failure is an AccessDenied naming the bucket, and the fix is that one ARN.

Accepted collateral of failing closed: calls that name no bucket, such as
listing all buckets, carry no resource account and are therefore denied.
There are no buckets in this account, so nothing is lost today.

The region statement below keeps the plain operator, and the asymmetry is
deliberate. That is AWS's canonical region-restriction shape:
`aws:RequestedRegion` is present on every call to a regional endpoint, and
the calls where it is not meaningful are global services, which the
`NotAction` list already exempts. Using `IfExists` there would deny on
absence and reach exactly those global calls by the back door.

Still true and accepted: a cross-account deny of this shape blocks reading
public buckets too, which is fine for this account and would not be for a
general-purpose one.

One thing that looks like it should trip this and does not, worth recording
because it took checking. The Pulumi state bucket `goodparty-iac-state` is in
the management account. `deploy-workbench.yml` reads it with its
management-account credentials and assumes into the workbench account only
for the AWS provider, and SCPs never apply to the management account, so the
backend is untouched by this statement.

Jeff's call on 2026-09-22, in his words, was to do the deny now and loosen
later if needed. That direction is the right way round for this account: a
loosening is a reviewed PR against a working system, while the absence of the
deny is invisible until it matters.

Deliberately **not** denied:

- **GuardDuty tamper protection.** Standard in a policy like this, omitted
  only because it is unclear whether we run GuardDuty at all. Add it if we
  do; a deny for a service nobody runs is harmless but so is leaving it out.

SCPs cap at 5120 bytes including whitespace. The list above is nowhere near
it, but an allow-list version would have been closer, which is one more small
argument for the shape chosen.

### What this does not protect

Worth stating plainly so the control is not credited with more than it does.

It does nothing for the management account, which is where production runs.
It does not apply to service-linked roles. And it constrains principals in
the account, not the account's exposure to the outside: a resource policy
that shares something publicly is a different control.

It also stops applying if the account leaves the OU, which is worth being
explicit about because attaching at the OU is what buys inheritance for a
second workbench account later. Checked on 2026-09-22 rather than assumed:
nothing inside the workbench account can perform that move. Organizations
write actions are callable only from the management account or a delegated
administrator, and `list-delegated-administrators` returns empty, so a
coding agent holding credentials in 024901689212, which is the threat this
policy exists for, cannot move itself out from under it.

Moving it needs management-account admin, and that principal can detach the
policy outright, so the move grants no capability that was not already
there. The one path worth naming is CI:
`github-actions-org-deploy` holds `organizations:MoveAccount` on `*`, so a
merged PR touching `deploy-org/` could move the account out of the OU. That
is the same bar as editing the SCP itself, since CODEOWNERS gates that path
and the workflow directory both, so it is a fact to know rather than a gap
to close. Revisit if that role's trust or the CODEOWNERS gate ever loosens.

### The grant this needs first

Written and landed as part 2 of step 9. `github-actions-org-deploy` held OU
and account actions only, nothing about policies.

Added, all five statements conditioned on
`organizations:PolicyType` equal to `SERVICE_CONTROL_POLICY`, so enabling tag
policies or backup policies on the root later does not silently widen this
role: those are the same API with a different policy type, and an
ARN-scoped grant would pick them up for free.

- `CreatePolicy`, `UpdatePolicy`, `DeletePolicy`, scoped to this
  organization's SCP namespace.
- `AttachPolicy`, `DetachPolicy`, scoped to that namespace **and** the
  `Workbench` OU.
- `DescribePolicy`, `ListTargetsForPolicy`, the provider's read-backs, same
  namespace.
- `ListPoliciesForTarget`, scoped to the OU.
- `ListPolicies`, unscopable and therefore `*`.

Not `EnablePolicyType` or `DisablePolicyType`. Enablement is the console step
above, and the role that applies the policy should not be able to turn off
the mechanism the policy depends on.

The two review checks this grant was written against, and what each turned up:

**The paired-action check.** `CreatePolicy` without `UpdatePolicy` fails the
first time the document changes, which for an SCP is the first tightening
pass and therefore close to certain. `AttachPolicy` without `DetachPolicy`
fails the first time the attachment moves. `DeletePolicy` is included even
though nothing in the plan deletes a policy, because removing the resource
from the program is how a bad SCP gets withdrawn and discovering a missing
grant at that moment is discovering it at the worst one. That reasoning does
not extend to `CloseAccount` or `RemoveAccountFromOrganization`, which stay
absent: deleting a service control policy destroys nothing and is undone by
reapplying.

**The self-undermining check.** `AttachPolicy` and `DetachPolicy` on `*`
would let this role detach `FullAWSAccess` from the root, the one action that
breaks every member account at once, using a role whose purpose is to apply a
policy constraining a lower-trust account.

Checking the resource types rather than assuming them, as this section
originally said to, changed the answer twice.

First, the actions are scopable. Verified against AWS's machine-readable
service reference, the source `adminReservedActions` was built from:
`AttachPolicy` and `DetachPolicy` accept `account`, `organizationalunit`,
`policy` and `root`, and a request naming both a policy and a target must be
permitted for both. So listing only our namespace and only the `Workbench` OU
is two independent bounds at once. This role cannot attach our policy to the
root, and it cannot touch a policy we do not own.

Second, and better than the scoping: AWS-managed policies are not in this
organization's namespace at all. `FullAWSAccess` is
`arn:aws:organizations::aws:policy/service_control_policy/p-FullAWSAccess`,
with `aws` where the account id belongs and no `o-` segment. Confirmed with
`describe-policy` against live AWS, because the published ARN format string
does not show this case. So the pattern
`arn:aws:organizations::333022194791:policy/o-uuiolqc1di/service_control_policy/*`
cannot match it under any wildcard. The role is structurally unable to name
the dangerous policy rather than merely scoped away from it.

The same check found that the two pre-existing writes are scopable too and
are not scoped. `CreateOrganizationalUnit` accepts `organizationalunit` and
`root`; `MoveAccount` accepts `account`, `organizationalunit` and `root`;
only `CreateAccount` genuinely takes no resource. That is a known wart rather
than a considered choice, and narrowing `MoveAccount` to the `Workbench` OU
would also close the move vector recorded under "What this does not protect".
Worth its own PR, one that can check the exact ARNs the provider sends
against existing state, rather than riding along with step 9.

## Tracking Bedrock usage by user

Design for step 17, settled 2026-09-23 before implementation. It closes the
"Per-engineer cost visibility" open question, which said to defer until the
account existed.

### What we want and what AWS offers

The question is who spent what. Three mechanisms exist and they compose:

- **IAM principal attribution**, via model invocation logging. Every record
  carries `identity.arn` automatically, alongside `input.inputTokenCount` and
  `output.outputTokenCount`. AWS documents the CloudWatch Logs Insights query
  for grouping tokens by principal.
- **Per-request metadata tagging**. The caller attaches up to 16 key-value
  pairs per call. AWS is explicit that it is not enforced: a request without
  it still succeeds and there is no service-side way to require it.
- **Application inference profiles**, or Projects, or Workspaces. The only
  option whose tags reach Cost Explorer and the Cost and Usage Report as cost
  allocation tags, so the only one that yields invoice-accurate dollars.

**Decision: IAM principal attribution.** Engineers reach this account through
Identity Center, so `identity.arn` already ends in their username. It is one
account-level setting, it needs no change to `gp-pi`, nothing exists per
engineer, and a caller cannot omit or forge it.

### Why not application inference profiles

Worth recording at length, because it is the option that sounds right and the
question will come back.

They would work technically. `modelSource.copyFrom` accepts a cross-region
system-defined profile, not only a foundation model, which matters because
`moonshotai.kimi-k3` has no in-region support anywhere. Pulumi has the
resource. The cost is in the shape.

A profile is tied to one model, so you need one per engineer per model. Seven
models and five engineers is thirty-five, and because each is model-specific,
every model version bump mints a new generation of them. `bedrockInvokeResources()`
would have to name them all, growing an enumerated policy that step 15
deliberately narrowed, against a 10240 byte limit it used 3698 of at the time
and 4,967 of after the 2026-11-04 move to `global.` profiles (see "What a model
costs the policy").
`gp-pi` could not bake them in either: model ids live in
`etc/pi/extensions/gp-models.ts`, which is copied into the image, and
`config_digest()` marks a container stale when it changes, so per-engineer
ARNs mean per-engineer images unless the extension resolves them at runtime.

Having pi create its own profile on first run removes that friction and
introduces a worse problem. It needs `bedrock:CreateInferenceProfile` and
`bedrock:TagResource` on `WorkbenchAccess`, reversing step 15, and more
importantly it makes the attribution self-asserted: a prompt-injected agent
could tag its profile as somebody else. Attribution the attributed party
controls is not attribution.

AWS says the same thing in its own scaling guidance: "Tag at the team or cost
center level rather than per-user. For per-user cost attribution without
creating additional profiles, use IAM principal attribution."

There is also a structural reason they buy us less than they would elsewhere.
Their value is splitting spend *within* an account. We already put this
workload in its own account, so team-level attribution is free from the
boundary, and the only split we want is the one AWS recommends against using
them for.

Finally, an unresolved risk that would decide it anyway: application
inference profiles are not supported by the Responses and Chat Completions
APIs, and AWS names InvokeModel and Converse as the supported pair without
mentioning ConverseStream. Every model in `gp-pi` declares
`api: "bedrock-converse-stream"`.

What we give up by choosing logs is invoice accuracy. Token counts times a
rate card ignores discounts, commitments and free tier, and neither classic
CUR nor CUR 2.0 carries a per-request identifier to join on. If finance ever
needs the real number, the answer is step 13's budgets and Cost Explorer at
the account level, not forty profiles.

### Metadata only, and why that is the load-bearing setting

The four `*DataDeliveryEnabled` flags **default to `true`**. Left alone,
logging records the full prompt and completion of every call, which for a
coding agent means repository contents sitting in a log group. All four are
set to `false` in `deploy-workbench/index.ts` and listed exhaustively rather
than omitted, so that the code shows what it does without the reader knowing
the default.

AWS describes each flag as controlling whether that modality's *data* is
included in the delivery, and the record format keeps
`input.inputTokenCount` as a sibling of `input.inputBodyJson` rather than
nested inside it. So the record, its `identity.arn` and its token counts are
expected to survive with every flag off.

Expected rather than confirmed. No AWS page states that a record is still
written when all modalities are disabled, and the failure mode is silent: an
enabled configuration over an empty log group. Step 17's acceptance criterion
is one real invocation followed by reading the group, for that reason alone.

**Known gap.** The API has a fifth flag, `audioDataDeliveryEnabled`, which
the Pulumi provider does not expose, so it cannot be set and presumably stays
on. No model in `utils/bedrock-models.ts` accepts audio, so nothing is
delivered today. Adding one reopens it, and the fix is a
`PutModelInvocationLoggingConfiguration` call outside Pulumi.

### The grant this depends on

`WorkbenchAccess` holds `logs:Get*`, `logs:FilterLogEvents` and
`logs:StartQuery` on `*`, so any engineer can read any log group in the
account.

That is fine, and it is fine *because* the delivery flags are off. The group
holds identity ARNs and token counts, which engineers seeing about each other
is harmless and arguably useful. It stops being fine the moment a flag is
flipped, at which point the grant has to be scoped in the same change.

Deliberately not pre-emptively scoped. A deny on the log group would also
block an engineer reading their own usage, which is a thing we want, and a
control that costs something real to defend against a state we have not
entered is the kind that gets removed by someone who cannot see why it is
there. The coupling is recorded as a comment beside the grant in
`identity-center/policies.ts` instead, because whoever flips the flag will be
reading the Bedrock code and not this document.

### Region, and the thing to check

Logging is configured per region, destinations must be in the same account
and region, and metadata is recorded only where the call is made. We invoke
the `us-west-2` endpoint, so one configuration there should capture
everything.

"Should" again, and now more sharply: step 11 established that cross-region
intuition is unreliable here — profiles route by capacity and enablement turned
out to be per destination region — and since 2026-11-04 every entry is a
`global.` profile whose destination set is wider still and is not fixed. If
invocation logging follows the destination, this needs a copy of all three
resources per region, and the provider warns the
configuration is a per-region singleton that must not be declared twice, so
that would be a structural change rather than a loop. The same single
invocation that tests the metadata question tests this one.

### What this costs and what it does not protect

Metadata records are small, so CloudWatch Logs ingestion is negligible.
Retention is one year rather than the default of never expiring. It shipped at
ninety days and was raised on 2026-09-23, before anything had expired: ninety
days answers a question about last quarter, but not whether this quarter is
unusual, which is the question spend actually prompts. Four times the window
is still a negligible amount of stored data when the records carry no bodies.

Retention applies to events already in the group, so lowering it deletes
history at once and raising it recovers nothing already expired. Worth knowing
before the next change to that number.

It gives estimated spend, not billed spend. It attributes by IAM principal,
so anything invoked by CI rather than by a person attributes to the CI role,
which is correct but is not a person. And it records nothing about calls made
outside `bedrock-runtime`.

## Adding a Bedrock model later

Written down on 2026-09-23, while adding Claude Opus 5.5, because the moving
parts are in three places and one of them was silently disconnected.

One edit does it: an entry in `utils/bedrock-models.ts`. Everything else follows
from that list. Two workflows are involved, and only one of them still carries
the model list:

- **`deploy-workbench.yml`** is the one that matters, and it does both halves.
  Its apply creates the task role's invoke statement from
  `bedrockInvokeResources()`, so a model added to the list is permitted only
  once this runs. It also runs `scripts/enable-bedrock-models.ts` with
  `APPLY=1`, which creates the model agreement; without that the first
  invocation works for up to fifteen minutes and then turns into AccessDenied.
  Its path filter includes `utils/bedrock-models.ts` and
  `scripts/enable-bedrock-models.ts`, so editing the list is enough to trigger
  it.
- **`deploy.yml`** applies the `WorkbenchAccess` permission set, which holds no
  Bedrock model invoke: the catalog reads and a Deny on the invoke family, plus
  the one `bedrock-agentcore` action the sandbox's web search calls. A model
  change no longer depends on it running, and the Deny it applies names no
  model. It has no path filter, so it runs on every merge to `main` anyway.

That workflow's trigger did not fire on a model list change until 2026-09-23. Its
path filter listed `scripts/enable-bedrock-models.ts` with a comment saying that
listing the script made editing the model list enough, but the list lives in
`utils/`, so it was not. Adding Opus 5.5 was the first change to find it, because
every previous model arrived with step 11 itself. `utils/bedrock-models.ts` is now
in the filter.

The third place used to be outside this repo, and it no longer is. `gp-pi`
carried the list pi offered engineers in `etc/pi/extensions/gp-models.ts`, which
had to be changed in step with this one. Since 2026-11 the extension reads
`GET /v1/models` from the gateway at startup and on every refresh, so this list
is the only one: a model added here reaches the picker with no second pull
request, and the reason to look at `gp-pi` is only to confirm its docs still say
so.

### What to check before and after

`GetFoundationModelAvailability` is the pre-flight, and only one of its four
fields answers the question. For Opus 5.5 on 2026-09-23, from a sandbox session in
the account, every one of `us-east-1`, `us-east-2` and `us-west-2` reported:

```
agreement=NOT_AVAILABLE entitlement=AVAILABLE auth=AUTHORIZED region=AVAILABLE
```

That is the step 11 trap in the wild, and it is worth seeing once. Two of those
fields say the model is ready when no agreement exists at all. `agreement` is the
one to read. Compare with `anthropic.claude-opus-5`, subscribed since 2026-09-22,
which reports `agreement=AVAILABLE` in the same three regions.

Worth reading too: `GetFoundationModel` says whether the geo profile is optional.
Opus 5.5 reports `inferenceTypesSupported: [INFERENCE_PROFILE]` and nothing else,
so there is no in-region invocation to fall back to and `crossRegion: true` is
forced rather than chosen. `GetInferenceProfile` names the regions it routes to,
which for `us.anthropic.claude-opus-5-5` are `us-east-1`, `us-east-2` and
`us-west-2`. The policy wildcards the region on purpose, so that list is
information rather than configuration, but it is the thing to look at if a model
ever fails in one region and works in another.

After the merge, the proof is an invocation. Before it, a `WorkbenchAccess`
session being refused is evidence too, and worth capturing to tell the two gates
apart. For Opus 5.5 on 2026-09-23 the refusal named `bedrock:InvokeModel` on
`arn:aws:bedrock:us-west-2:024901689212:inference-profile/us.anthropic.claude-opus-5-5`,
which is the IAM gate rather than the subscription, exactly as expected from a
model that is not yet in the list.

### Changing a model's inference profile

**The convention is a `global.` cross-region inference profile for every model.
It was a `us.` geo profile until 2026-11-04, and the account moved for cost,
not by accident.** Both directions are recorded here because the mechanics are
the same either way and the reasoning is what changed.

The history, kept because the document is a record and not a snapshot:

- **2026-09-28: Sonnet 5.5 arrived on `global.` alone.** Its model card at
  launch listed `In-Region` and `Geo` as unsupported in every commercial region
  and offered only `global.anthropic.claude-sonnet-5-5`. A geo profile routes
  among US regions; a global profile routes by capacity anywhere in the world,
  so enabling the model was a data-residency decision rather than a list edit.
  The account's convention then was to stay in the United States — every other
  cross-region model was a `us.` profile, and the SCP's region deny was written
  around that posture — but nothing in AWS enforced it: the region statement
  exempts `bedrock` wholesale, because the `us.` profiles need that too, and no
  policy distinguishes a `global.` profile from a `us.` one. The line was held
  by this file, so the decision on 2026-09-28, on request, was to allow the
  exception: the model was wanted and global was the only profile AWS offered
  for it.
- **2026-10-01: AWS added `us.anthropic.claude-sonnet-5-5`** (and an `eu.`
  sibling), and the entry moved to it. The model card listed both under Geo,
  the US profile "keeps data within US and Canada regions", and with a US
  profile available the residency exception no longer had a reason to stand.
  `gp-pi` offered it as `Claude Sonnet 5.5 (US)` at the Geo table's 2.2 in,
  11 out, 2.75 for a five minute cache write and 0.22 cache read.
  **Superseded on 2026-11-04.**
- **2026-11-04: every entry moved to `global.`, and the paid geo premium was
  the reason.** Global cross-region inference is about 10% cheaper: Sonnet 5.5
  is 2 in, 10 out, 2.5 for a five minute cache write and 0.2 cache read on the
  global table, against the geo figures just above. The residency position that
  made `us.` the convention is scoped differently now, and the reasoning is in
  [`bifrost-gateway.md`](./bifrost-gateway.md), "Inference residency": the
  workbench account carries coding traffic and no product or voter data, no
  Bedrock destination region is in a restricted country, and a `global.`
  profile cannot be narrowed by an SCP (blocking any one destination region
  fails the request). It is a decision about *this account*, not a general
  permission for product workloads. `deepseek.v3.2` was removed in the same
  change because it has no `global.` profile and no `us.` one, so it cannot be
  served as a profile at all.

A profile change is not a model change, and the difference matters to the
order. The foundation-model `id` is unchanged, so the agreement already exists
and `scripts/enable-bedrock-models.ts` has nothing to create. Only the IAM
resource moves: `bedrockInvokeResources()` names the inference profile ARN,
and a request for a profile the policy does not name is refused. Dropping the
old profile's ARN in the same change that adds the new one would therefore take
access away from every `gp-pi` image still selecting it — the same mid-session
AccessDenied the three-merge order exists to prevent, just with one fewer
moving part. The old profile stays permitted through `transitionalInvokeIds`
on the entry until `gp-pi` has shipped the switch, and is removed in a
follow-up. That is the model-replacement shape with the subscription step taken
out. Written for the 2026-11-04 switch, in the direction it actually ran:

1. `ops` switches `invokeId` to the `global.` profile and lists the outgoing
   `us.` profile in `transitionalInvokeIds`, so both profiles are permitted.
2. `gp-pi` switches its entry to the `global.` id.
3. `ops` removes `transitionalInvokeIds`, once nothing offers the `us.` profile
   any more.

Step 3 is the one that gets forgotten, and the shape it leaves behind is worth
knowing: once it is done, `transitionalInvokeIds` is not a field of `BedrockModel`
in `utils/bedrock-models.ts`, so the policy names one `global.` profile per model
and no `us.` ARN appears in it. `deploy/bedrock-models.test.ts` fails if either
returns. An entry that needs a second profile is therefore a permanent residency
decision rather than a transition, and it has to be argued for as one.

### What a model costs the policy

Each cross-region model adds two resource ARNs, the inference profile and the
foundation model, and about 150 bytes to the composed inline policy. The
history, because the numbers are a record: step 15 recorded 14 ARNs at 3698
bytes; Opus 5.5 took that to 16 ARNs at 3842, and retiring Opus 5 on 2026-09-23
brought it back to 14 ARNs at 3702 of the 10240 byte permission set limit. Not
3698: the replacement's id is four characters longer across its two ARNs, which
is the kind of detail worth getting right in a document that asks people to
check numbers. Re-measured on 2026-09-28 after the invocation-logging and
`cloudwatch:GenerateQuery` changes, those same 14 ARNs composed to 3729, and
Sonnet 5.5's two brought it to 16 ARNs and 3881 bytes. Retiring Sonnet 5 on
2026-09-28, once 5.5 had replaced it in `gp-pi`, brought that back to 14 ARNs
at 3737 — the count while Sonnet 5.5's entry had no `transitionalInvokeIds`.

**Re-measured on 2026-11-04, for the move to `global.` profiles.** The composed
`WorkbenchAccess` inline policy (the admin-reserved denies plus the set's own
statements, `JSON.stringify`) is **21 ARNs at 4,967 bytes** of the 10240-byte
limit. That is 14 inference-profile ARNs — seven `global.` profiles the sandbox
selects plus seven `us.` profiles in `transitionalInvokeIds` — and seven
foundation-model ARNs. DeepSeek V3.2's two ARNs left with the entry and the
seven transitional `us.` profiles arrived, so the policy grew by five ARNs and
412 bytes over the 16 ARNs at 4,555 bytes on `main` just before this change.
Not 3,881: the virtual-key mint grant and other statements landed after the
2026-09-28 measurement, so anyone checking has to measure rather than continue
the old series.

**Measured with the direct invoke grant gone.** The composed `WorkbenchAccess`
policy is **ten statements at 3,482 bytes**, with no model ARN in it at all.
The arithmetic, so the next reader can check it: the invoke statement and its 16
profile ARNs are gone, and the eight `us.` rollover ARNs went with
`transitionalInvokeIds`, so no model ARN remains in the set. A single Deny
stands where the Allow was. The account's entire Bedrock resource list is the
gateway task role's 16 ARNs — eight `global.` profiles and eight foundation
models — and this permission set's size stopped being the thing to watch. The
reason it is worth recording as a number at all is the opposite of the original
note: the limit was never the constraint, and the 412 bytes the rollover cost
were a hint that the list had two readers when it only needed one.

**Re-measured on 2026-12-09, after the web-search grant.** Eleven statements at
**3,690 bytes** of the 10240-byte limit: the ten above, byte-identical in size,
plus `AgentCoreWebSearch`. The statement adds 163 bytes — one action on the
AWS-owned tool ARN, not another account resource, so the model-list accounting
above is not the thing this change is measured against.

The 3,482 recorded in the paragraph above does not reproduce, and that is worth
recording rather than quietly replacing. The composed document measures
**3,527** at `3bedb87`, the commit that wrote the 3,482 down, and again at
`93c0d4c` with no change in between: ten statements throughout, so nothing
landed after the measurement to explain the difference. The 45 bytes are not
attributed. The lesson is the one the series already implies: measure with
`JSON.stringify(withAdminReserved(workbenchAccess))` in the commit you are
describing, not in the one you remember.

### Removing a model, and what removal does not do

The reverse of adding is one edit too, and the order reverses with it: `gp-pi`
stops offering the model first, then this list drops it. Doing it the other way
round takes the model away from a picker that still offers it, which an engineer
experiences as a working model that suddenly returns AccessDenied.

Claude Sonnet 5 was retired by this path on 2026-09-28, once 5.5 had replaced
it in `gp-pi` (`f33f0f7`, "Offer Claude Sonnet 5.5 instead of Sonnet 5"). The
`ops` half is this file and the two workflows; there was no console or
console-adjacent step to remember, which is the property the ordering exists to
preserve.

What removal does is revoke IAM. The entry disappears from
`bedrockInvokeResources()`, `deploy-workbench.yml` applies the narrowed task role,
and `bedrock:InvokeModel` on that profile stops being allowed. `deploy.yml` still
runs and still applies `WorkbenchAccess`, but that set names no model: its
`DenyDirectBedrockInvoke` is a fixed list of actions on `Resource: "*"`, so the
permission set says the same thing before and after a model leaves.

What removal does **not** do is unsubscribe. `scripts/enable-bedrock-models.ts`
only ever creates agreements; it has no delete path, and
`DeleteFoundationModelAgreement` is deliberately not called. So the agreement stays
in the account after the model leaves the list. That is the right default twice
over: an unused agreement is not billed, since Bedrock charges per invocation, and
re-adding the model later then needs no subscription step at all. It does mean the
list is the allowlist and not an inventory of what the account is subscribed to.
If you ever need the account's real subscription set, ask Bedrock rather than this
file.

One consequence worth naming before merging a removal. A container built before
`gp-pi` dropped the model still offers it, so the engineer running it gets an
AccessDenied on their next message rather than a missing entry in the picker. There
is no way to reach those containers from here; `gp-pi status` reporting `config
stale` is the nearest thing to a warning. Say so in the pull request, or wait until
people have recreated.

## Apply ordering between workflows

Not a Pulumi dependency, a GitHub Actions one, and it is easy to miss because
the two workflows look independent.

`deploy.yml` has no path filter, so it runs on *every* push to main.
`deploy-org.yml` runs on pushes touching `deploy-org/**`. A merge that touches
both therefore starts them at the same moment, in separate concurrency groups,
with nothing sequencing them.

That is fine as long as they are genuinely independent, and they are not
whenever a PR grants `github-actions-org-deploy` a new permission. The grant
lives in `deploy/components/ci-roles/policies.ts` and is applied by the `ops`
stack, which is `deploy.yml`'s job; the code that needs the grant is applied by
`deploy-org.yml`. If the latter wins the race, it runs against the old policy
and fails with AccessDenied.

So the rule is: **a PR that widens `github-actions-org-deploy` must merge
before, and finish applying before, the PR that depends on the widening.** Same
staging reasoning step 4 already gives for role existence, extended to role
permissions. Step 4 got away with pairing the two only because the roles it
created had no consumer yet.

An earlier draft of this plan told step 9 to add its grants in the PR that
uses them. That instruction has been corrected where it appears rather than
just contradicted here, because the nearest imperative is the one a future
session will follow.

Failure here is not clean. `CreateOrganizationalUnit` succeeds and the
follow-up read fails, leaving an OU in AWS that may not be in state, and
Organizations permits duplicate OU names under one parent, so a rerun makes a
second `Workbench` rather than erroring.

## Cross-project dependencies

Pulumi resolves dependencies automatically **within** a stack, from Output
dataflow. It does nothing across stacks. Each stack is an independent state
file applied by its own `pulumi up`, and nothing sequences them or warns you
about the order.

The dependency here is one immutable string. `deploy-org/` creates the account;
`deploy-workbench/` and `identity-center.ts` both need its id.

Decision: hardcode it as a `WORKBENCH_ACCOUNT_ID` constant, and stage the PRs.
Do not use `StackReference`.

`StackReference` reads another stack's exported outputs from the backend. It
creates a data dependency inside the consuming stack, but it does not trigger
the producing stack, does not wait for it, and yields a missing output rather
than a useful error if the producer was never applied. Its only real benefit is
automatic propagation when the upstream value changes, and an account id cannot
change for the life of the account. It would also require every consuming
project to hold backend read access and the state passphrase purely to fetch a
constant.

Hardcoding also matches house style: `identity-center.ts:10` hardcodes
`ACCOUNT_ID`, and `deploy/index.ts` hardcodes subnet ids, a security group id,
the Identity Center instance ARN, and every permission set id.

Revisit `StackReference` only if a consuming project comes to need upstream
values that genuinely move.

**That condition is now met once, and it is deliberately one place.**
`deploy-azure/` reads this stack's `natEgressIp` output through a
`StackReference` (2026-12-04): the Foundry account's network ACL has to allow the
address the Bifrost task actually egresses from, and the address changes if the
NAT gateway is ever recreated. A copy in a repository variable — the first
attempt — is a copy that goes stale silently, and the symptom is an Azure 403 at
the network layer that reads like a credential fault.

What that costs, so it is not rediscovered: `deploy-azure` now has an ordering
 dependency on this stack having been applied at least once. Pulumi reads the
producing stack's state and does not wait for it or trigger it, so a first run
against an unapplied workbench stack fails on a missing output. The Azure role
also gained one read-only grant on `.pulumi/stacks/workbench/*`, which is a
widening of a role that used to hold the `azure` project alone.
An account id, the DNS delegation above and every other constant here remain
hardcoded: the rule is unchanged, and only this one value moves.

The workbench account's own DNS zone is the same case.
`deploy-workbench/dns.ts` creates `workbench.goodparty.org` and exports its
`workbenchZoneNameServers`; the NS record that delegates it from `goodparty.org`
lives in `deploy/components/workbench-zone-delegation.ts`. It was staged as a
follow-up rather than written in the PR that created the zone, because it
cannot be written there without the cross-stack read this section rules out:
the zone's name servers do not exist until `deploy-workbench` has been applied,
so the record was added afterwards with the four name servers as constants,
exactly as `infra.goodparty.org` was delegated
(`docs/infrastructure-account.md`, "DNS"). The follow-up landed once that apply
had finished; it is what lets the phase 1 ACM certificate for
`bifrost.workbench.goodparty.org` validate.

## Implementation plan

One step per pull request. Steps are staged so no cross-stack reads are ever
needed, and so the asynchronous parts have a human gap after them.

1. Create the `aws-workbench@goodparty.org` group alias and confirm mail is
   received. Blocking: account creation strands without a working address, and
   it is the break-glass recovery path, so it must be a group rather than a
   person. The address must never have been used for another AWS account.

2. In the console, add a `SelfManageDeployPolicy` statement to
   `GitHubActionsPulumiDeployPolicy` granting `iam:CreatePolicyVersion`,
   `DeletePolicyVersion`, `SetDefaultPolicyVersion`, `TagPolicy` and
   `UntagPolicy`, scoped to that one policy ARN.

   This is unavoidably a console step. Step 3 makes Pulumi the owner of this
   policy, and Pulumi cannot grant itself the permission it needs in order to
   grant itself permissions. It should be the last console edit this policy
   ever receives.

   Not granted: `iam:CreatePolicy`, so the role cannot mint managed policies at
   all, and `iam:DeletePolicy`, a second independent barrier alongside
   `protect: true`, on the same reasoning as never granting
   `organizations:CloseAccount`.

   Scoped to one ARN rather than `*` because the program has no
   `aws.iam.Policy` resources at all: its IAM idiom is roles with inline
   policies, already covered by the unscoped `iam:PutRolePolicy`. The adopted
   policy is a standalone managed policy only because it was hand-created
   before any of this was code. If that idiom ever changes, widen to an IAM
   path prefix such as `arn:aws:iam::333022194791:policy/ops/*` rather than to
   `*`. Do not give the adopted policy a path: changing one forces a
   replacement of the policy that grants CI its permissions.

   IAM caps a policy at five versions and this one is at the cap, so delete
   v13, the oldest non-default, in order to save.

3. Adopt `github-actions-pulumi-deploy` into Pulumi, using the `import:` plus
   `protect: true` pattern that `components/identity-center.ts` already uses
   for pre-existing resources. Four resources: the role, its customer-managed
   policy, and the two `RolePolicyAttachment`s. It is currently unmanaged,
   appearing only as a string in `deploy.yml:42`, so every grant to it is an
   unreviewed console change.

   A clean no-op preview is the acceptance test, so the captured trust policy
   and document have to match AWS. Capture the document late: it changed on
   2026-09-17 while this plan was being written, adding `alert-filter-*` SNS
   and DynamoDB resources. If it drifts again between capture and merge,
   Pulumi silently reverts that change on the next apply, possibly during an
   unrelated PR.

   Do not tighten the nine-repo trust policy here. Adoption must be a
   zero-diff capture, or a clean preview stops being a meaningful check.

   Caveat: Pulumi managing the role Pulumi assumes is a bootstrapping hazard.
   `protect: true` blocks destroy and replace but not update, so a bad trust
   policy update can still lock CI out. The real mitigation is the
   `AdministratorAccess` permission set, a break-glass path that does not
   depend on CI.

4. In `deploy/`, create `github-actions-org-deploy` and
   `github-actions-workbench-deploy` with the trust and actions described in
   the deploy role section. Pure IAM, makes no Organizations calls, and applies
   with the permissions the shared role already has. This has to land before
   the projects that use them, because a CI job cannot assume a role that does
   not exist. Give both inline policies via `aws.iam.RolePolicy` rather than
   managed ones, so that step 2's statement needs no additions.

   `github-actions-workbench-deploy` ships with Pulumi backend access only.
   Its `sts:AssumeRole` statement names a role in an account that does not
   exist until step 5 and whose id is unknown until step 6, and the two ways
   to write it early are both bad: a wildcard account in the resource ARN, or
   a placeholder that rots silently. Step 7 adds the statement once the id is
   known, in the first of its two PRs, with the id written out: the
   `WORKBENCH_ACCOUNT_ID` constant lives in the other project and the grant
   has to be applied before that project exists. The role is still created
   here so both trust policies can be reviewed side by side.

5. Add the `deploy-org/` project: `Pulumi.yaml` with `name: org`, the
   `Workbench` OU, the account, and a CI job assuming
   `github-actions-org-deploy`.

   Known gap, blocking this step: the role is missing
   `organizations:ListAccountsForParent`. The OU resource exposes a computed
   `accounts` attribute, so the provider's read-back after
   `CreateOrganizationalUnit` lists the OU's children, and the role granted in
   step 4 cannot. Granted in PR #63, which has to merge and finish applying
   before this step's PR does; see the apply-ordering section above for why
   that grant cannot ride along in the same PR.

   The CI job is its own workflow file, `.github/workflows/deploy-org.yml`,
   not a second job in `deploy.yml`. Path filters are per workflow rather than
   per job, and the filter is the point: organization changes should not queue
   behind the delegate image build. It has no `pull_request` trigger either,
   and cannot have one. `github-actions-org-deploy` is trusted only for the
   subject `repo:thegoodparty/ops:ref:refs/heads/main`, so a pull_request run
   presents a ref that cannot match and the role assumption fails by design.
   The new project is added to `tsconfig.json` instead, so `deploy.yml`
   type-checks it on every PR even though it never applies it.

   ```ts
   const workbench = new aws.organizations.Account("workbench", {
     name: "goodparty-workbench",
     email: "aws-workbench@goodparty.org",
     parentId: workbenchOu.id,
     iamUserAccessToBilling: "ALLOW",
     closeOnDeletion: false,
   }, { protect: true });
   ```

   `protect: true` is not optional; it is what blocks the delete.

   Correction to an earlier draft of this plan, which claimed that removing
   the resource closes the account. It does not, by default. What a delete
   does is governed by `closeOnDeletion`, which the provider defaults to
   `false`: the account is removed from the organization and left standalone,
   not closed. Only `true` calls `CloseAccount` and starts the 90 day
   suspension window. Set it explicitly anyway. Neither outcome is quick to
   undo, since rejoining an organization needs a fresh invitation and a
   standalone account has no consolidated billing or SCP governance in the
   interim, and an implicit default is the wrong thing to be relying on.

   `CreateAccount` is asynchronous and takes minutes. Pulumi polls
   `DescribeCreateAccountStatus`. Expect the job to be slow, and expect
   failures if the email is already in use anywhere in AWS.

6. Record the new account id in the Progress section above. Then stop and let
   it settle. The account needs time to reach ACTIVE and for STS to see
   `OrganizationAccountAccessRole`; a step 7 that runs immediately can fail
   transiently in a way that looks like a permissions bug.

7. Add the `deploy-workbench/` project: `Pulumi.yaml` with `name: workbench`, a
   `WORKBENCH_ACCOUNT_ID` constant, and a CI job with a `deploy-workbench/**`
   path filter so its deploys are independent of the delegate image build.

   Two pull requests, not one, and in this order. The `sts:AssumeRole`
   statement that step 4 deferred on `github-actions-workbench-deploy` lives
   in `deploy/components/ci-roles/policies.ts` and is applied by `deploy.yml`;
   everything else here is applied by `deploy-workbench.yml`. That is the
   cross-workflow case in "Apply ordering between workflows" exactly, so the
   grant ships first and finishes applying before the project PR merges, the
   same shape as #63 before #62. Scope it to
   `arn:aws:iam::024901689212:role/OrganizationAccountAccessRole`, and revisit
   it at step 10 when that role is replaced.

   Correction to an earlier draft of this step, which had the grant riding
   along with its consumer. Noticed while recording the account id, not by
   the deploy failing, which is the cheap way to find it.

   The workflow file must be named exactly
   `.github/workflows/deploy-workbench.yml`. `github-actions-workbench-deploy`
   pins `job_workflow_ref` to that path, so any other name cannot assume the
   role, and the failure reads as a trust problem rather than a typo. Its
   provider is explicit:

   ```ts
   const provider = new aws.Provider("workbench", {
     region: "us-west-2",
     assumeRoles: [{
       roleArn: `arn:aws:iam::${WORKBENCH_ACCOUNT_ID}:role/OrganizationAccountAccessRole`,
       sessionName: "pulumi-deploy-workbench",
     }],
     allowedAccountIds: [WORKBENCH_ACCOUNT_ID],
     defaultTags: { tags: { Environment: "workbench", Project: "workbench" } },
   });
   ```

   `assumeRoles`, plural and an array, is the @pulumi/aws v7 spelling. An
   earlier draft of this snippet used the v6 singular `assumeRole`, which no
   longer type checks. The array exists for role chaining; one element is the
   ordinary case.

   This is the first project whose provider points somewhere other than the
   account its credentials belong to, which makes a new mistake possible:
   omit `{ provider }` on a resource and it lands in the *management* account
   while the apply looks clean. Two independent guards, both verified against
   pulumi 3.x and @pulumi/aws 7.23.0 rather than taken from the docs:

   - `deploy.sh` disables the default AWS provider for this stack, so a
     resource that names no provider fails with "Default provider for 'aws'
     disabled. <urn> must use an explicit provider" instead of being created
     in the management account.
   - `allowedAccountIds` on the provider catches the same error arriving the
     other way, the provider itself resolving to the wrong credentials. It
     fails with "AWS account ID not allowed: 333022194791" at provider
     configuration, before any resource is touched.

   Also settled by testing, because it changes what the project needs: an
   explicit provider that no resource uses is still registered and still
   validates its credentials, so the role is assumed on every apply whether
   or not anything consumes it. The `accountId` export is therefore evidence
   for this checklist rather than the thing that exercises the chain.

   `aws:defaultTags` stack config applies to the default provider, which this
   project disables. Tags go on the provider in code, or they silently apply
   to nothing.

8. Extend `deploy/components/identity-center.ts` to assign permission sets to
   the new account. Today `ACCOUNT_ID` is a hardcoded const used as every
   assignment's `targetId`, so this needs parameterizing to iterate over
   accounts. New assignments must not carry the `import:` option that the
   existing ones use, since there is no pre-existing AWS state to adopt.

   No grant PR in front of this one. `githubActionsPulumiDeploy` already holds
   `sso:*` on `*`, which covers creating a permission set, putting its inline
   policy, provisioning it, and creating an assignment, along with the tag and
   describe calls the provider makes around them. Checked rather than assumed,
   because steps 5, 7 and 9 all need a grant landed first and the pattern
   invites assuming this one does too.

   **Which sets.** Settled, closing the open question below. A new
   `WorkbenchAccess` set, Bedrock plus CloudWatch read, no managed policies,
   assigned to `Engineers`. Not `EngineerAccess`, which would work on day one
   since it already carries `bedrock:*`, but which also drags
   `AmazonS3FullAccess`, `ReadOnlyAccess` and two tag-conditioned
   `Action: ["*"]` statements into the account whose entire purpose is that a
   coding agent's credentials cannot reach data. Harmless while the account is
   empty, wrong the moment it is not.

   `AdministratorAccess`, the existing set, is also assigned here, to `Admins`.
   That is a real grant of full admin in the workbench account, not a
   formality, and it is worth stating plainly rather than leaving to be
   discovered. The alternative is worse: without it the only human path into
   the account is assuming `OrganizationAccountAccessRole` from the management
   account by hand, which is a shared role attributable to a person only by
   correlating CloudTrail, and which step 10 exists to retire. The permission
   set resource itself is untouched, still imported and still protected; only
   a second `AccountAssignment` is added.

   **Three things in the refactor that are not parameterization.**

   The new set's ARN is an `Output`, not a string. Every ARN in this file is
   built today as `${PS_PREFIX}/${set.id}`, which works only because every set
   already exists. A set Pulumi creates has no id until apply time, so the
   loop keeps a key-to-ARN map of type `pulumi.Input<string>` and everything
   downstream reads from it. That also supplies the ordering: the assignment
   referencing the set's `.arn` depends on the set automatically. Import
   strings are built before the apply and cannot hold an `Output`, so a second
   map holds literal ARNs for the adopt paths only, and an assignment marked
   adopted whose set has no id throws rather than importing `undefined`.

   Existing resource names must not change. A logical name is part of the URN,
   so renaming `assignment-Engineers-engineer` to
   `assignment-main-Engineers-engineer` reads as a delete plus a create, and
   `protect: true` refuses the delete and fails the apply. So the account
   entry carries a `namePrefix`, empty for the management account and
   `workbench-` for the new one. The asymmetry is ugly and deliberate; the
   alternative is an `aliases` entry on each of the eight existing
   assignments, which has to be right the first time or produces exactly the
   failure it was added to avoid.

   `protect: true` stops being conditional on `import:`. It read that way
   only because every resource in the file was adopted, and the two answer
   different questions: import is whether the resource already exists in AWS,
   protect is whether destroying it should need its own pull request.
   Deleting a permission set or an assignment revokes real access either way.
   So the new set and the new assignments are protected too, which means
   backing step 8 out is an explicit unprotect PR rather than a deletion that
   rides along in something else. Inline policies stay unprotected, as before.

   Assignments must wait for their set's policy resources. Creating a
   `ManagedPolicyAttachment` or a `PermissionSetInlinePolicy` calls
   `ProvisionPermissionSet`, and creating an `AccountAssignment` provisions
   the set into its account with whatever is attached at that moment. All
   three take only `permissionSetArn`, so the Output graph makes them
   siblings and Pulumi runs them in parallel. The end state converges
   regardless, because the policy resources re-provision to every assigned
   account, so the failure is not a permanently empty permission set. It is
   two provisioning operations in flight on one set, which Identity Center
   answers with a ConflictException, and which reads as a deploy that failed
   for no reproducible reason. An explicit `dependsOn` serializes them.
   Raised by Bugbot on PR #69; it never bit before because every resource in
   this file was adopted and nothing was ever created.

   The `adopted` flag is a per-account approximation of a per-assignment fact.
   It is uniform today because every assignment in the management account
   predates Pulumi and none in the workbench account exist. Add a sixth group
   to the management account and the flag will claim the new assignment is
   importable. Split it per assignment at that point; the comment on the field
   says so too.

9. Attach an SCP to the `Workbench` OU. Designed in full in "The workbench
   SCP" above; read that section before starting, not this summary. Write it
   now while the account is nearly empty. Once four people depend on the junk
   it becomes impossible.

   Three parts, in this order:

   1. A console enablement of `SERVICE_CONTROL_POLICY` on root `r-jqqe`, from
      an `AdministratorAccess` session, since `adminReservedActions` denies
      `organizations:Enable*` everywhere else. Verified nil blast radius: no
      account in the organization changes effective permissions. Record it in
      Progress above the way step 2 was recorded, since it leaves no git
      trace.
   2. A grant PR adding the policy actions to `github-actions-org-deploy`,
      merged **and finished applying** before the third part, per "Apply
      ordering between workflows".
   3. The `aws.organizations.Policy` and its attachment to the `Workbench`
      OU, in `deploy-org/`.

   Corrections to an earlier draft of this step, both now resolved in the
   design section rather than left open. It said to decide the enablement
   question when the step was claimed: decided, console, with the import of
   `aws.organizations.Organization` rejected because capturing
   `awsServiceAccessPrincipals` wrong would disable trusted access for
   Identity Center. And it described the policy as "allowing Bedrock,
   CloudWatch, and little else", which is an allow-list: rejected in favour
   of a deny list layered on top of `FullAWSAccess`, because an allow-list
   means detaching `FullAWSAccess` and any gap in it takes the account out
   entirely.

10. Replace the bootstrap role. `OrganizationAccountAccessRole` is created
   automatically when Organizations provisions a member account, but it is
   effectively administrator. Use it to stand the account up, then create a
   scoped deploy role inside the workbench account and point the
   `deploy-workbench/` provider at that instead.

11. Enable Bedrock model access in the new account. This is per account and per
   region, so it must be done again here. Enable only the models needed.

12. Request quota increases if the defaults are insufficient. These are per
    account, and a new account may start lower than our matured account.
    Budget lead time.

13. Add a budget and cost anomaly detection before handing the account to
    engineers. Reshaped in review to threshold alerts by email — no budget
    actions, no anomaly detection; the Progress entry carries the reshaping
    and its reasoning.

14. Point `pi` at the new account and document engineer setup.

17. Log Bedrock invocations, for per-user attribution. Do this before step 13.
    Designed in full in "Tracking Bedrock usage by user" above; read that
    rather than this summary, particularly for why it is not application
    inference profiles.

    Three resources in `deploy-workbench/`, all taking the explicit provider
    that project requires: a log group with retention set, an IAM role
    Bedrock assumes to write to it, and
    `aws.bedrockmodel.InvocationLoggingConfiguration` with all four
    `*DataDeliveryEnabled` flags false.

    Needs no new grant today. `deploy-workbench` reaches the account through
    `OrganizationAccountAccessRole`, which is administrator. Step 10 is where
    that stops being true; its entry now lists what the replacement role
    needs.

    The apply is not the test. See the Progress entry for the acceptance
    criterion, which is a real invocation followed by reading the log group,
    and which also settles whether a geo-routed call logs in `us-west-2`.

## Open questions

- ~~**Allow RDS in the workbench account.**~~ Settled: `rds:*` is removed from
  `DenyDataStores` in `deploy-org/policies.ts` so the Bifrost gateway's RDS
  Postgres can run there. `redshift:*` stays denied, and no other deny is
  touched. Reasoning and sequencing are in `docs/bifrost-gateway.md` (PR #320);
  "What the policy denies" above is updated to match.
- ~~**Allow DynamoDB in the workbench account.**~~ Settled: `dynamodb:*` is
  removed from `DenyDataStores` so the Bifrost inference proxy can keep its
  server-side key table. One table, `{role}:{identity}` -> the Bifrost key;
  `redshift:*` stays denied. "What the policy denies" above is updated to
  match.
- ~~**Which permission set.**~~ Settled 2026-09-21 in step 8: a new
  `WorkbenchAccess` set for `Engineers`, plus the existing
  `AdministratorAccess` for `Admins` as a named break-glass path. Reasoning
  is recorded in the step rather than here.
- **Removing `bedrock:*` from `EngineerAccess` in the main account.** This is
  the actual payoff of the exercise, and it is a follow-up rather than part of
  this work. Needs care, since something may depend on it.
- ~~**Cross-region inference profiles.**~~ Settled by circumstance rather than
  by decision: the model ids pi ships are already profiles, so we are
  using them. The cost is in the facts above, and it is that enablement is per
  member region and getting it wrong fails intermittently. **Superseded on
  2026-11-04**: every entry now selects a `global.` profile, reversed for cost
  and scoped to this account. See "Changing a model's inference profile".
- ~~**Per-engineer cost visibility.**~~ Settled 2026-09-23 as step 17: model
  invocation logging, metadata only, attributing by the `identity.arn` that
  Identity Center already puts in every record. Application inference
  profiles tagged per engineer were rejected, and a gateway was not needed to
  reject them. Reasoning is in "Tracking Bedrock usage by user".
- ~~**Region.**~~ Settled. `us-west-2` is where requests are sent and where the
  region-pinned models live, matching the rest of our footprint. The check
  this asked for mattered more than expected: availability does differ by
  region, and because the profiles route away from `us-west-2` anyway,
  "the region" is a set rather than one place. See the facts above. Still true
  after 2026-11-04 (`global.` profiles are invoked from `us-west-2`, and route
  further), and the last region-pinned model, `deepseek.v3.2`, is gone.

## Context: the management account

Account `333022194791` is both the organization management account and the
account running production workloads. It holds the Identity Center instance and
manages permission sets and account assignments, and it also runs the delegate
Fargate cluster and the webhook Lambda.

This is contrary to the usual guidance of keeping the management account empty,
since it is the account with power to create accounts and modify SCPs. Fixing
it is a large project with no user-visible payoff and is explicitly out of
scope. It is noted here for two reasons: it is why creating this child account
is straightforward today, and the workbench account is a step in a direction we
may eventually want to keep walking.
