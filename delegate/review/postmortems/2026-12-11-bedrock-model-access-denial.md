---
title: Bedrock model access denial
date: 2026-12-11
source: https://goodparty.clickup.com/90132012119/v/dc/2ky4jq2q-20493/2ky4jq2q-217373
---

# Bedrock model access denial

## Lessons

- Moving every call onto a new provider path in the same release that deletes the working one leaves nothing to fall back on when the new path is refused for a reason the caller cannot see or fix (`gp-api-secret-keys.ts` and the ADR's "active account entitlement" prerequisite, omni #4325).
- Relying on a vendor entitlement that only a person can grant, and checking it nowhere in the deploy or at boot, ships a path whose first failure is a customer's request rather than a red build (the ADR prerequisite nothing read, omni #4325).
- Replacing a provider's error with a fixed string and recording nothing about the original removes the only evidence of why a call failed, leaving the cause readable on a trace span alone (`onError` in `packages/gp-api/src/agents/aiSdkLoop.ts`, omni #4262).
- Switching production to a model id that no dev run, test or deploy check invokes leaves the first real call to it in production, so a missing model agreement surfaces on a user's job (`inferenceModels.ts` and `agentModels.ts`, omni #4325).

## Post-mortem

### Overview

**Ticket:** [Background job dead-lettered on agentRunCompat (ENG-11846)](https://app.clickup.com/t/17tnw2bqj7w)

| Users Impacted | 12 elected offices (plus 8 case-scout scoring jobs) |
| ---| --- |
| Impact Duration | 10h26m |
| Time to Detect | 11m |
| Time to Resolve | 10h14m |

### Participants

*   The engineer who made the swap
*   Another engineer
*   Delegate, the automated bug responder (D)

### Timeline

| Time (UTC) | Event |
| ---| --- |
| 2026-12-08 1:40am | an engineer's [#4325](https://github.com/thegoodparty/omni/pull/4325) merges. Every deployed Claude call moves to a Bedrock US system profile, `ANTHROPIC_API_KEY` leaves the deployed secret allowlist, and no fallback is kept. Its [ADR](https://github.com/thegoodparty/omni/blob/main/docs/adr/2026-12-07-gp-api-claude-uses-bedrock-us-system-profiles.md) names "active account entitlement" as a prerequisite, and nothing reads it. |
| 2026-12-08 2:42am | [#4337](https://github.com/thegoodparty/omni/pull/4337) merges, putting model selection on the AI SDK provider registry. |
| 2026-12-08 6:06am | The prod promote finishes ([run 47995352977](https://github.com/thegoodparty/omni/actions/runs/47995352977), `ab0c702a`). This is the first prod release that can reach Claude only through Bedrock. |
| 2026-12-08 7:00am | Twelve `meeting_briefing` runs dispatch in one burst. One model call at 07:00:15 succeeds; from 07:00:16 every call is refused with an HTTP 403. |
| 2026-12-08 7:11am | The `agentRunCompat` dead-letter alert fires. D opens [ENG-11846](https://app.clickup.com/t/17tnw2bqj7w) three minutes later and rules out a crash: no stopped ECS task, no crash-signature line, and no provider error text in Loki. |
| 2026-12-08 7:14am | The twelfth briefing job dead-letters. Twelve runs burned five attempts each, 60 failures, every one in 267–520 ms. |
| 2026-12-08 7:19am | D publishes the [Stage 1 analysis](https://briefing-bedrock-entitlement-403.artifacts.goodparty.org): an AWS Marketplace model-access denial, readable only on the Tempo span. |
| 2026-12-08 7:26am | Mitigation PR [#4345](https://github.com/thegoodparty/omni/pull/4345) opens: log the provider error the loop is about to replace. |
| 2026-12-08 9:17am | `caseScoutScoreSession` jobs meet the same refusal and eight dead-letter by 9:21am. The 403 text is read off that worker at 9:25am and names the cause. |
| 2026-12-08 3:28pm | another engineer folds [ENG-11847](https://goodparty.clickup.com/t/90132012119/ENG-11847) into ENG-11846 as a duplicate: same refusal, same account, Opus 4.7 instead of Sonnet 5.5. |
| 2026-12-08 3:57pm | [#4348](https://github.com/thegoodparty/omni/pull/4348) merges: a redriven dead letter reopens its run instead of being skipped. |
| 2026-12-08 4:29pm | an engineer's [#4347](https://github.com/thegoodparty/omni/pull/4347) merges. New background runs go to `agentRun` only, and `agentRunCompat` drains. |
| 2026-12-08 5:14pm | The twelve dead letters are replayed from gp-admin, and every redriven run finishes by 5:26pm. Several return a placeholder because their meeting had passed, so those briefings were lost rather than restored. |
| 2026-12-08 7:07pm | [#4349](https://github.com/thegoodparty/omni/pull/4349) merges and retires the drained queue. ENG-11846 is resolved in the same minute. |
| 2026-12-09 2:54am | an engineer's [#4381](https://github.com/thegoodparty/omni/pull/4381) merges. Pulumi provisions the Bedrock model agreements from `modelCatalog.ts`, so a missing agreement now blocks dev, and the release train behind it, instead of a user. |
| 2026-12-09 9:17am | Four `caseScoutScoreSession` jobs meet the same refusal on a first attempt and complete on the second, with no dead letter. The account's agreement state was still settling. |
| 2026-12-09 10:46pm | another engineer reads prod: 36 hours with no agent dead letter and no failed model call, and 49 agent runs finished in the previous 24 hours. |
| 2026-12-10 6:26am | [#4345](https://github.com/thegoodparty/omni/pull/4345) merges and is live in prod ([run 48487336838](https://github.com/thegoodparty/omni/actions/runs/48487336838)), so the next refusal logs its provider error. |

### Root Cause Analysis - [Five Whys](https://en.wikipedia.org/wiki/Five_whys)

1. **Why did twelve meeting briefings never land?** Each run's model call failed on every attempt, so all twelve jobs burned five attempts between 07:00:16Z and 07:14:59Z and were moved to `agentRunCompat-dlq`. Attempts finished in 267–520 ms, so nothing timed out or throttled: the calls were refused.
2. **Why were they refused?** Bedrock answered HTTP 403 for `us.anthropic.claude-sonnet-5-5`: "Model access is denied … not authorized to perform the required AWS Marketplace actions (`aws-marketplace:ViewSubscriptions`, `aws-marketplace:Subscribe`)". The account's Marketplace agreement for that model was not active. One call at 07:00:15Z succeeded and the next second was refused, so the change was in the account, not in the request, the model ID or the region routing.
3. **Why did prod call a model the account could not use?** [#4325](https://github.com/thegoodparty/omni/pull/4325) moved every deployed Claude call onto Bedrock US system profiles, removed `ANTHROPIC_API_KEY` from the deployed secrets, and kept no fallback, in one release. Its ADR listed "active account entitlement" as a prerequisite, and nothing in the deploy or the runtime read it; the task role is invoke-only by design, so the service cannot check or repair its own agreement.
4. **Why did nothing catch it before a briefing failed?** Availability was verified by use, and only by dev's use. Dev and prod share one AWS account, and the agreements came from first-use setup for the models dev happened to call, so Sonnet 5.5's US profile was never exercised before the promote. The release train's dev gate passed, and prod's first batch became the test. [#4381](https://github.com/thegoodparty/omni/pull/4381) records the same reading: dev checks had not exercised every model used by prod, briefings and Case Scout included.
5. **Why did naming the cause take over two hours?** `aiSdkLoop.onError` replaced the provider error with the literal `Model generation failed` for any run carrying private-people tools, and logged nothing about the original ([#4262](https://github.com/thegoodparty/omni/pull/4262)). The 403 survived only on a Tempo span, and it was read off a different worker's error at 09:25Z. Until then the dead-letter alert could say only that a job had died.

### Code Review Lessons

*   Moving every deployed Claude call onto Bedrock system profiles and deleting the direct Anthropic key from the deployed secrets in one release removes the path that still works when the account's model agreement is missing, which refused every prod model call from the first batch after the promote until the account caught up ([`gp-api-secret-keys.ts`](https://github.com/thegoodparty/omni/blob/07baf34753f26a02c036404789945c0833dd55f5/packages/gp-api/deploy/gp-api-secret-keys.ts#L14-L30) and [the ADR's unmet prerequisite](https://github.com/thegoodparty/omni/blob/main/docs/adr/2026-12-07-gp-api-claude-uses-bedrock-us-system-profiles.md), omni [#4325](https://github.com/thegoodparty/omni/pull/4325)).
*   Replacing the provider's error with a literal string and recording nothing about the original removes the only evidence of why the call failed, which left the cause readable on a Tempo span alone until another worker happened to log the same refusal ([`aiSdkLoop.ts`](https://github.com/thegoodparty/omni/blob/70644212b7928833da90930852cabfb5b85261d8/packages/gp-api/src/agents/aiSdkLoop.ts#L386-L391) [](https://github.com/thegoodparty/omni/blob/70644212b7928833da90930852cabfb5b85261d8/packages/gp-api/src/agents/aiSdkLoop.ts#L386-L391)[`onError`](https://github.com/thegoodparty/omni/blob/70644212b7928833da90930852cabfb5b85261d8/packages/gp-api/src/agents/aiSdkLoop.ts#L386-L391), omni [#4262](https://github.com/thegoodparty/omni/pull/4262)).
*   Switching prod inference to a model ID that no dev run, test or CI job invokes leaves the first real call to it in production, which is where the account's missing agreement surfaced, on a customer's briefing ([`inferenceModels.ts`](https://github.com/thegoodparty/omni/blob/07baf34753f26a02c036404789945c0833dd55f5/packages/gp-api/src/llm/services/inferenceModels.ts) and [`agentModels.ts`](https://github.com/thegoodparty/omni/blob/07baf34753f26a02c036404789945c0833dd55f5/packages/gp-api/src/agents/agentModels.ts), omni [#4325](https://github.com/thegoodparty/omni/pull/4325)).

### Recommended Actions

*   **Make one model call part of the gp-api deploy.** Add a readiness step in `packages/gp-api/deploy/index.ts` that invokes one prompt per model in `packages/gp-api/src/llm/modelCatalog.ts` and fails the promote on a refusal. [#4381](https://github.com/thegoodparty/omni/pull/4381) now provisions the agreements in dev and deliberately keeps prod from accepting terms, but nothing exercises them, so a missing subscription still reaches prod before anyone notices. The invoke-only task role is enough for this probe.
*   **Close the two paths** [**#4345**](https://github.com/thegoodparty/omni/pull/4345) **left blind.** It logs the provider's text for a refusal in a private-tools agent run. Chats still log only the status (`packages/gp-api/src/llm/services/llm.service.ts`), and a mid-stream Bedrock error still logs as `UnknownError` with no status, so the next refusal on either path stays as invisible as this one was.
*   **Give a scouting run that loses its scoring jobs a failure it can report.** When every scoring job for a run lands in `caseScoutScoreSession-dlq`, the run ends with no digest and no signal to anyone ([ENG-11847](https://goodparty.clickup.com/t/90132012119/ENG-11847), folded into [ENG-11846](https://app.clickup.com/t/17tnw2bqj7w)). Emit a failed-run signal from the scoring dispatcher so the dead letters page someone instead of sitting for 14 days.
