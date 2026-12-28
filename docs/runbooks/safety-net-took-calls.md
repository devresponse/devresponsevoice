# Runbook: the safety net took calls

**Page:** `[DevResponse Voice] safety_net:calls` or `[DevResponse Voice] log:safety_net_unknown_numbers` (rule `safety_net_took_calls`, modules/ops/observability `src/signals.ts`). Design 13.4 "Paging and response", IN-10; docs/briefs QUESTIONS.md Q27, Q37.

## What fired

The carrier sent inbound calls to the safety net (modules/calls/safety-net) instead of Voice. `safety_net:calls` fires when `voice.inbound.calls` counted any call with `answered_by=safety_net` in the last 10 minutes; calls the safety net took because an organization is out of minutes or suspended (`safety_net_limits`) don't count, since nothing is broken. The safety net's import counts them after each pass, so the page comes a few minutes after the calls, and after the outage if Voice itself was down. It resolves 5 minutes after the last count leaves the 10-minute window.

## What callers notice

The safety net's message, and in `voicemail` mode a voicemail prompt, instead of the agent. Their voicemails reach staff as messages once imported.

## First checks

1. Are calls reaching Voice at all? `GET /v1/ops/probes` and `GET /v1/ops/health`. Failing probes with `not_answered`: Voice or the trunk is down; see [probe-failed.md](probe-failed.md).
2. Which organizations: the safety net's import logs `safety net took calls` with the organization and the count (never the caller), in the runner's log.
3. One organization only: its agent, number or engine settings; [modules/calls/setup/runbook.md, "Every call goes to the safety net"](../../modules/calls/setup/runbook.md#every-call-goes-to-the-safety-net).
4. Every organization: the engine's and the carrier's API checks (`GET /v1/ops/vendors`), the breakers, and a recent deploy.

## Numbers Voice does not hold

`log:safety_net_unknown_numbers` fires on modules/calls/safety-net's error line `safety net took calls for numbers Voice does not hold`: the carrier's safety net answered calls to a number no organization in Voice holds. Its voicemails stay at the carrier.

- **Callers notice:** the safety net's message on a number nobody serves.
- **Checks:** the line's account (`credential_id`) in the runner's log; which organization last held the number (`GET /v1/ops/orgs/{id}` lists its numbers). A number released in Voice but still on the trunk, or bought outside Voice, causes it: [modules/calls/safety-net/runbook.md](../../modules/calls/safety-net/runbook.md#a-voicemail-didnt-reach-staff).

## The fix

- Voice down or an engine down: see the probes' and the vendor's runbooks; fail over if the breaker hasn't.
- One organization's setup: correct it through the API.
- A number Voice doesn't hold: release it at the carrier, or attach it to its organization.

## How to confirm

The next import passes count no `safety_net` call, and the page resolves.

## Who to tell

The organizations whose callers reached the safety net, with the count and the time; the status page (H1) when every organization was affected.
