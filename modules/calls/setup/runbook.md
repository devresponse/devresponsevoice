# Runbook: call setup

Call setup runs on the edge and answers the engines' webhooks (design 9.1, 10.1). Its log lines start with `call_setup.` and carry IDs and codes only.

## Every call goes to the safety net

Look for the line that explains each call:

- `call_setup.plan_failed` with `TypeError`: the plan couldn't be built. The usual cause is an agent with no voice for the engine (`agents.voices` has no key for `gpt-live`): set one through `/v1/agents/{id}`. The call row ends `failed` (`engine_failed`).
- `call_setup.failed` with `ServiceNotWiredError`: a service call setup needs isn't wired on this server (apps/server). Wire it, or roll back.
- `call_setup.answer_failed` with a code: the engine refused the accept. Its health samples feed the breaker (W1-FAIL), which moves new calls once the rule trips.
- `call_setup.refused` with `out_of_minutes`, `cap_reached` or `suspended`: by design (IN-7, IN-10). Check `GET /v1/ops/orgs/{id}`.

## A number answers "not served" (404)

The number isn't in `phone_numbers`, has no agent, or its agent or organization was deleted (QUESTIONS.md Q2). `call_setup.foreign_credential` means the webhook came through another organization's own credential: the number's trunk points at the wrong OpenAI project. Check the trunk's origination (`trunks.origination`).

## Webhooks answer 401

The signature didn't match the route token's credential. Check that the organization pasted its project's current webhook secret, and, behind a proxy, that `VOICE_PUBLIC_ORIGIN` is the public origin the vendor calls (QUESTIONS.md Q3).

## A call no runner followed

`call_setup.handoff_failed` names the call: the engine accepted it, but the hand-over didn't commit, so no runner saved its transcript (QUESTIONS.md Q10). The caller still talked to the agent. End the call with `POST /v1/ops/calls/{id}/hangup` if it is still up, and look at the error's code.

## Out-B bridges answered 404

`call_setup.bridge_not_waiting`: no outbound call of the task waits for a bridge on this engine, the webhook's credential isn't the one the dialer resolved, or the route isn't one where the carrier dials. `call_setup.bridge_without_tasks`: the task service (W2-TASK) isn't wired yet.

## Carrier webhooks

- `call_setup.status_not_ours`: a leg status named a call with no leg placed with that credential (or no outbound call at all). Usually harmless (a status after a purge); many of them from one organization's own account mean it is signing statuses for calls that aren't its own.
- `call_setup.status_without_call`: a status URL without the `call` parameter; the dialer's status URL is wrong.
- `call_setup.text_status_not_ours`: a text's status URL has no `number` parameter, or the number isn't held by that account (QUESTIONS.md Q11). The segments weren't counted.
- `call_setup.consent_not_wired` (error): someone replied STOP and consent (W2-CONS) isn't wired, so the opt-out wasn't kept. Record it by hand once consent exists: the line's `event_id` is the carrier's event.
- `call_setup.dialer_not_wired`: a leg status arrived while the dialer isn't wired.

## The call-setup SLO burns

`voice.call_setup.duration` with `outcome=accepted` feeds the SLO "call-setup webhook accepted: p95 under 300 ms" (13.4). A slow p95 usually means Postgres (the number read and the organization's transaction) or a slow domain call: limits, contacts or knowledge. Run the local benchmark (README, "Benchmark") to compare call setup without the network. A rise in `failed` comes with `call_setup.failed`, `call_setup.plan_failed` or `call_setup.answer_failed` lines: see "Every call goes to the safety net" above.

## An organization's own key was refused

`call_setup.credential_refused` names the credential and `auth` or `quota`: the engine refused the organization's own key during call setup, so the credential is now `invalid` (on `auth`) and its owners and the operator were alerted (7.5 "On failure"). Its calls go to the safety net until the owner saves a working key. `call_setup.credential_report_failed` means the report itself failed: check the credentials service, and mark the credential by hand if needed.
