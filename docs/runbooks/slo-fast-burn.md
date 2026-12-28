# Runbook: an SLO burns its budget fast

**Page:** `[DevResponse Voice] burn:<slo>` (rule `slo_fast_burn`, modules/ops/observability `src/burn.ts`). Design 13.4 "SLOs" and "Paging and response"; docs/briefs QUESTIONS.md Q34.

## What fired

Each SLO of 13.4 has a month's error budget: the share of events it may miss (`1 - target`). The burn rate is the share missed over a window divided by that budget share, so a rate of 1 spends the budget in exactly a month. The page fires when, from the metric store (`observability_metric_points`):

- the rate is at least 14.4 over the last hour and over the last 5 minutes (2% of the month's budget in an hour), or
- at least 6 over the last 6 hours and over the last 30 minutes (5% in 6 hours),

and the long window holds at least 3 bad events. The page gives both rates and the bad and counted events of each window. It resolves after its condition has been false for 5 minutes in a row. A slower burn (1 over 3 days and 6 hours) goes to the daily digest instead.

## What callers notice

Depends on the SLO, below. A fast burn of an availability SLO means callers are not reaching the agent now.

## First checks, for every SLO

1. `GET /v1/ops/slos`: the month so far, and the budget left.
2. `GET /v1/ops/probes` and `GET /v1/ops/vendors`: are probe calls and API checks failing too? A vendor's fault shows in its API check; Voice's own in the probes alone.
3. Did a deploy go out just before? Compare with the page's time; promote the previous build if so (design 9.3).
4. Are probe calls a large share of the calls (docs/briefs QUESTIONS.md Q35)? At the pilot's volume, two failed probes can be most of the bad events: read the probes first.

## Inbound answered

`inbound_answered` (99.9%): inbound calls answered by the agent or the safety net, over those answered, missed or taken by the safety net (`voice.inbound.calls`). A bad event is a call nobody answered.

- **Callers notice:** ringing, silence or a carrier's error, and no voicemail.
- **Checks:** the carrier's API check and the safety net (its map switch, [dead-mans-switches.md](dead-mans-switches.md#safety-net-map)); then call setup ([modules/calls/setup/runbook.md](../../modules/calls/setup/runbook.md)).

## Inbound answered by agent

`inbound_answered_by_agent` (99.5%): the same calls, counting only the agent's as good. Calls the safety net took are bad here.

- **Callers notice:** the safety net's message or voicemail instead of the agent.
- **Checks:** the safety net's own page will usually have fired too ([safety-net-took-calls.md](safety-net-took-calls.md)); then the engine's API check and [modules/calls/setup/runbook.md, "Every call goes to the safety net"](../../modules/calls/setup/runbook.md#every-call-goes-to-the-safety-net).

## Call setup accepted

`call_setup_accepted`: 95% of accepted call-setup webhooks under 300 ms (`voice.call_setup.duration`, `outcome=accepted`).

- **Callers notice:** a longer ring before the agent; past the carrier's limit, calls fail over to the safety net.
- **Checks:** [modules/calls/setup/runbook.md, "The call-setup SLO burns"](../../modules/calls/setup/runbook.md#the-call-setup-slo-burns): usually Postgres or a slow domain call.

## Tool answer

`tool_answer`: 95% of tool calls answered under 800 ms (`voice.tool.duration`).

- **Callers notice:** pauses while the agent looks something up, or "It can't be done right now".
- **Checks:** [modules/calls/tools/runbook.md](../../modules/calls/tools/runbook.md); the knowledge search's API check (`search.index`, `embeddings`).

## First agent audio

`first_agent_audio`: 95% of inbound calls hear the agent within 1.5 s of answer (`voice.call.first_agent_audio`).

- **Callers notice:** silence at the start of the call; some hang up.
- **Checks:** the engine's API check, then [modules/calls/runner/runbook.md](../../modules/calls/runner/runbook.md).

## Events stream lag

`events_stream_lag`: 95% of live events reach their stream within 2 s (`voice.events.stream_lag`).

- **Callers notice:** nothing; staff see calls and messages late in the Voice UI.
- **Checks:** [modules/webhooks/service/runbook.md, "The live events streams are late or silent"](../../modules/webhooks/service/runbook.md#the-live-events-streams-are-late-or-silent).

## The fix

As the SLO's section says. When nothing is wrong but volume is tiny (a few calls, all probes), say so in the incident notes; the rule's floor of 3 bad events is in `BURN_ALERTS` for Yuri to change.

## How to confirm

The short window's rate drops under the alert's (the next evaluator runs show it in `observability_alerts.summary`), and the page resolves 5 minutes later.

## Who to tell

Affected organizations when callers were affected: the status page (H1), then support.
