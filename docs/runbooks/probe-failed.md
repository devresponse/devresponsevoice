# Runbook: a probe call failed twice in a row

**Page:** `[DevResponse Voice] probe:<engine>:<carrier>` (rule `probe_failed`, modules/ops/observability `src/rules.ts`). Design 13.4 "Detection" and "Paging and response"; docs/briefs QUESTIONS.md Q32, Q33.

## What fired

Every 5 minutes the runner places a real call (job `observability.probe_call`) from the operator's test number to the test organization's number, on the active carrier. The carrier plays a short script: a pause for the greeting, the question "What is the probe passphrase?", a pause for the answer, a goodbye, and hangs up. Once the carrier reports the call over, the probe reads the test organization's `calls` and `call_turns` rows and checks, in order:

| `failure` | What it means |
| --- | --- |
| `not_placed` | The carrier refused to place the call. |
| `not_answered` | The carrier reports it busy, unanswered, failed or canceled: the call never reached Voice's trunk, or Voice didn't answer. |
| `not_ended` | The call was still up after its time limit; the probe hung it up. |
| `no_call` | Voice recorded no inbound call from the test number to the test organization (or more than one) for the probe's time. |
| `no_greeting` | The agent didn't speak before the caller did. |
| `no_tool_answer` | No agent turn after the question holds the passphrase, which only the knowledge search tool can give. |
| `no_hangup` | Voice never recorded the call's end, or recorded it long after the carrier's. |

The page fires when the two newest probes for the same engine and carrier both failed, and says which checks. It resolves after its condition has been false for 5 minutes in a row, that is once a probe passes and stays the newest.

## What callers notice

Probably what the probe met: calls not reaching Voice (`not_placed`, `not_answered`), silence or no greeting (`no_greeting`), an agent that can't answer from its knowledge (`no_tool_answer`), or calls that don't end cleanly. The safety net takes calls Voice can't answer: check whether its page fired too.

## First checks

1. `GET /v1/ops/probes`: the last 24 hours of probes, newest first, with each failure. One kind of failure, or several?
2. `GET /v1/ops/vendors`: the API checks run every minute on every Ready and Live adapter. A failing API check on the engine or the carrier points at the vendor; passing API checks with failing probes point at Voice itself (the edge, call setup, the runner, the tool server or the knowledge search). A probe call can't tell the engine's fault from Voice's own; the engine's API check can.
3. For `no_call`, `no_greeting`, `no_tool_answer`, `no_hangup`: open the probe's call (`call_id` in `observability_probes`, or the test organization's newest calls) and read its turns and events. The call setup and runner runbooks cover what they record ([modules/calls/setup/runbook.md](../../modules/calls/setup/runbook.md), [modules/calls/runner/runbook.md](../../modules/calls/runner/runbook.md)).
4. Has the test organization changed? Its agent, its number, its knowledge document (the passphrase) and its terms must stay as set up below. A changed passphrase fails every probe with `no_tool_answer`.
5. Did a deploy go out in the last 15 minutes? Compare with the time of the first failed probe.

## The fix

- A vendor outage (its API check fails too): the breaker opens after three failed checks in a row and fails over by itself where the dependency switches automatically; otherwise switch with `drv ops failover <dependency>`.
- A deploy: promote the previous build (design 9.3).
- The test organization: put its settings back (below).

## How to confirm

The next probe passes (`GET /v1/ops/probes`), and the page resolves 5 minutes later.

## Who to tell

Organizations whose calls were affected, if callers met the fault: the status page (H1), then support.

## Setting up the probes

Probes are off until all four settings are set on the runner (modules/ops/observability README.md, "Settings"):

1. In the kit, create the test organization. In Voice, through the API: an agent, a number on the live carrier (`OBSERVABILITY_PROBE_TO`), a knowledge document that holds the passphrase, safety-net mode `message`, and managed terms that cover the probes' minutes.
2. On the operator's own carrier account, a number no organization holds, to call from (`OBSERVABILITY_PROBE_FROM`).
3. Set `OBSERVABILITY_PROBE_ORG_ID` and `OBSERVABILITY_PROBE_PASSPHRASE` (letters, digits and spaces, 4 to 64 characters, the same words as in the document).
4. Wait 10 minutes: `GET /v1/ops/probes` lists two passing probes.
