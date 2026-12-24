---
title: Election pages shed
date: 2026-12-11
source: https://goodparty.clickup.com/90132012119/v/dc/2ky4jq2q-20493/2ky4jq2q-217353
---

# Election pages shed

## Lessons

- Bounding a resource by parking each request that exceeds it and refusing it after a fixed wait turns the limit into a queue of work, so the waiting requests become the load the limit exists to prevent (30-second wait before `refuse()` in `packages/gp-api/src/elections/interceptors/serviceReadConcurrency.interceptor.ts`, omni #4181).
- Answering the load balancer's health check with a query against the saturated dependency fails the probe once the dependency is busy, so the platform replaces healthy tasks and every replacement starts with an empty cache and a fresh share of the limit (`/v1/health` in `packages/gp-api/src/health/health.service.ts`, probe wiring in `packages/gp-api/deploy/components/service.ts`).
- Setting a retry hint on one path that refuses a request leaves the other path answering the same refusal with nothing the caller can act on, which is the reply a burst of identical URLs needs most (`refuse()` in `serviceReadConcurrency.interceptor.ts`, first head of omni #4181).
- Retrying every 5xx in a client helper treats a deliberate refusal as a transient fault and multiplies the load the server just asked the caller to stop sending (`fetchJson` in `src/lib/electionsApi.ts`, gp-marketing #577).
- Counting a deliberate shed as a route error pages a person when the protection works and buries the faults that are not sheds (route error rule and the `machine-read-shed` rule in omni #4346).

## Post-mortem

### Overview

**Ticket:** [ENG-11826](https://app.clickup.com/t/17tnw2bnchj) (with [ENG-11827](https://app.clickup.com/t/17tnw2bnchk), [ENG-11828](https://app.clickup.com/t/17tnw2bnchm) and [ENG-11829](https://app.clickup.com/t/17tnw2bnchn) closed as duplicates)

| Users Impacted | Unknown (5,072 refused crawl reads; marketing page views not measured) |
| ---| --- |
| Impact Duration | 1m55s |
| Time to Detect | 55s |
| Time to Resolve | 1m0s |

### Participants

*   An engineer
*   Another engineer

### Timeline

| Time (UTC) | Event |
| ---| --- |
| 2026-12-01 10:30pm | Prod gp-api deploy of task-definition :1517 starts (deployment `ecs-svc/8932875045716540589`). |
| 2026-12-01 10:32pm | The gp-marketing crawl ramps from \~2,000 to 16,000-50,000 requests a minute and holds there until 22:43Z. |
| 2026-12-01 10:35pm | The deploy completes. Every task in it starts with an empty 30-second read cache, which answers 11% of the crawl. |
| 2026-12-01 10:37pm | ECS starts replacing tasks on failed health checks: 3 tasks at 22:37:11Z, then 2, then 1. |
| 2026-12-01 10:38pm | First `503 Election data is busy`, after the 30-second wait. 5,072 refusals follow in four minutes, every one `user=vercel:gp-marketing:production`. |
| 2026-12-01 10:39pm | Grafana evaluates the route-errors windows, 30 seconds behind real time (startsAt 22:38:40Z), and pages: persons/by-slug, /unlisted, /voter-density and the health probe, 55 seconds after the first refusal. |
| 2026-12-01 10:40pm | Last 503. The shed self-clears as the crawl drains. |
| 2026-12-01 10:41pm | ENG-11826 filed, with its two siblings two seconds apart. |
| 2026-12-01 10:47pm | ECS back to a steady 24/24 tasks, 21 task starts behind it. |
| 2026-12-01 10:50pm | Crash evidence read from ECS and CloudWatch: `stopCode ServiceSchedulerInitiated`, "Task failed ELB health checks", container exit code 0, no in-process crash. |
| 2026-12-01 10:55pm | One [analysis](https://election-read-cap-cascade.artifacts.goodparty.org) for all four tickets published: refuse a shed machine read at admission instead of parking it 30 seconds. |
| 2026-12-01 11:23pm | [omni #4181](https://github.com/thegoodparty/omni/pull/4181) opened; green and approved at head `3a4d7cf1` the next morning. |
| 2026-12-03 7:50pm | [gp-marketing #577](https://github.com/thegoodparty/gp-marketing/pull/577) opened by an engineer, after rejecting a sleep on `Retry-After` inside the render. |
| 2026-12-06 3:48pm | The same crawl pressure returns as Prisma `P2024` pool exhaustion on candidacies, persons and races. Folded here. |
| 2026-12-07 3:52pm | Fourth wave: 13 × 500 across persons/by-slug, races and voter-density, `P2024` and `P1001`. |
| 2026-12-07 5:42pm | gp-marketing #577 merged by an engineer; Vercel deployed it on merge. |
| 2026-12-08 2:18am | [omni #4181](https://github.com/thegoodparty/omni/pull/4181) merged by an engineer at head `fae82e43`. Ticket resolved. |
| 2026-12-08 3:21am | The release carrying #4181 records its prod deployment (live 10:14pm ET on 12-07). Closing check finds no write path touched and no repair needed. |
| 2026-12-08 9:53am | First post-fix crawl wave: 452 refusals in ten minutes, each answering in 1-2s with `Retry-After` instead of 30 seconds, self-cleared in two minutes. |
| 2026-12-09 3:56pm | [omni #4346](https://github.com/thegoodparty/omni/pull/4346) merged: the route rules stop counting a retry-hinted refusal, and one `machine-read-shed` rule pages once above 1,500 refusals in ten minutes. |
| 2026-12-09 4:28pm | [omni #4362](https://github.com/thegoodparty/omni/pull/4362) merged by another engineer: the person-profile ratio rule stops counting shed refusals. |

### Root Cause Analysis - [Five Whys](https://en.wikipedia.org/wiki/Five_whys)

1. **Why did public election pages stop answering for about two minutes?** gp-api refused 5,072 election-data reads between 22:38 and 22:41Z, every one from the same machine caller, the gp-marketing crawl, and refused each only after holding it for 30 seconds. Twelve routes counted those refusals as route errors.
2. **Why did that one caller exceed the machine-read budget?** Its request rate rose from about 2,000 a minute to 16,000-50,000 between 22:32 and 22:43Z, and the 30-second read cache in front of the budget answered 11% of it. The crawl walks a six-figure URL space of districts and asks for 5,000-row documents, not the "same few hundred documents" the cache was built for.
3. **Why did a hard limit become an outage instead of a slow page?** The limit counts database reads in flight, not the work the refused requests make the process do. Nothing bounded the waiting room, and every losing request was held a full 30 seconds before being refused, so thousands of parked requests became the load the limit existed to prevent.
4. **Why did the platform start killing and replacing gp-api tasks?** The 5-second ELB health probe runs against the same saturated process, and `/v1/health` answers it with a database query. The checks that answered took 100-332 ms instead of 5 ms and the rest timed out, so ECS replaced 21 tasks between 22:37 and 22:45Z, each starting with an empty cache and a fresh share of the 30 slots.
5. **Why did the read path depend on the crawl staying small and repetitive?** Because that was its premise: the cache's own comment says the crawl repeats a few hundred documents, and the only defence against a crawl that walks a wide URL space was a 30-second queue. Nothing bounded that queue, nothing kept the health probe answerable, and a refusal the system made on purpose was reported as a route fault rather than as a shed.

### Code Review Lessons

No merged diff caused this incident: the 30-second queue predates it ([omni #3085](https://github.com/thegoodparty/omni/pull/3085)) and was a deliberate design the crawl invalidated. These come from the fix PRs' review rounds, each on a real diff line.

*   Setting the retry hint only where the refusal is raised answers a duplicate that joined a refused read without `Retry-After`, which is exactly the reply a burst of identical crawl URLs produces, so the caller is told nothing it can act on (`refuse()` in `packages/gp-api/src/elections/interceptors/serviceReadConcurrency.interceptor.ts`, first head of [omni #4181](https://github.com/thegoodparty/omni/pull/4181)).
*   Deriving a test's timing bound from the constant it is meant to catch moving lets the wait grow back to 30 seconds with the test still green, so the assertion cannot see the regression it exists for (`expect(waitedMs).toBeLessThan(...)` in `electionReadShed.test.ts`, [omni #4181](https://github.com/thegoodparty/omni/pull/4181)).
*   Naming a test after a join it never asserts pins only the 503 and its header, which a duplicate that queued for its own refusal also produces, so the join-then-rethrow path that made the hint travel on the exception stays untested (`electionReadShed.test.ts`, first head of [omni #4181](https://github.com/thegoodparty/omni/pull/4181)).
*   Logging a full stack trace for every refused read writes the biggest remaining cost of a refusal once per shed line, so a crawl wave's thousands of refusals each carry one (`HttpExceptionFilter.catch` in `packages/gp-api/src/exceptions/http-exception.filter.ts`, [omni #4181](https://github.com/thegoodparty/omni/pull/4181)).
*   Retrying every 5xx in the shared election fetch helper treats a deliberate refusal as a transient fault, which triples the load gp-api just asked the caller to stop sending, so a shed render costs three refused reads instead of one (`fetchJson` in `src/lib/electionsApi.ts`, before [gp-marketing #577](https://github.com/thegoodparty/gp-marketing/pull/577)).

### Recommended Actions

*   Give the crawl its own read budget: render cold ISR pages for crawlers from a prebuilt snapshot, or give gp-marketing a read budget separate from gp-api's 30 machine-read slots, so a crawl wave can no longer fill them. The design question is open on [gp-marketing #577](https://github.com/thegoodparty/gp-marketing/pull/577) and no ticket owns it yet.
*   Rebase and land [omni #3377](https://github.com/thegoodparty/omni/pull/3377) (approved 2026-11-15, still open) onto the admission-control interceptor: it sheds machine reads while the event loop lags, which is the half that keeps `/v1/health` answerable when a crawl stays inside the 30-slot cap.
*   Answer `/v1/health` from the process alone and move the election-database check to a readiness signal (`packages/gp-api/src/health/health.service.ts`, probe wiring in `packages/gp-api/deploy/components/service.ts`), so a saturated task costs a probe mark instead of a task replacement.
