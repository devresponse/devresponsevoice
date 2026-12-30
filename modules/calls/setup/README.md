# modules/calls/setup

`@devresponse/voice-calls-setup` (W1-SETUP, design 6.2, 6.3, 9.1, 9.2, 10.1): call setup, on the edge. It serves the webhooks of design 10.1 with the API kit's own route objects (`openAiHook`, `ultravoxHook`, `elevenLabsHook`, and the carriers' `twilioHook` and `telnyxHook`). It runs as the calls module: it reads `core.phone_numbers`, `core.agents`, `core.orgs` and `core.contact_identities`, and writes `calls.calls`. A call names the contact of its caller's number when it is written; the runner's consumer of `core.contact.*.v1` keeps the link right afterwards.

## What a webhook does

Every engine route runs one handler written against `VoiceEngine`, with the adapter the route names (`adapter('voice.inbound', 'gpt-live')` and so on). A route whose engine has no adapter yet answers 404, as an unknown route token does; a signature that fails answers 401, and the vendor retries.

| Webhook | What happens |
| --- | --- |
| An incoming call | The dialled number names the organization (a platform read of `phone_numbers`, the only read outside the organization). Then, in the organization's transaction: a number not served is rejected with 404 and leaves no row; a blocked caller (`ContactService.findByNumber`) with 603; an organization out of minutes or suspended (`BillingLimits.checkInbound`) is passed on with 503, to its safety net. Each refusal leaves an ended row and raises `call.ended`. Otherwise the call row is written `ringing` and committed, the call token is signed, and the engine is answered with the session plan: the fixed notice first, the greeting or its recorded clip, the instructions (rules, date and time, open or closed, the caller's open tasks, the organization's own), the tools, and the plan's call limit. Once accepted, one transaction records the answer, raises `call.started` and hands the call to the runners. A failed answer ends the row `failed` (`engine_failed`) and passes the call on. |
| An Out-B bridge (`X-DR-Task`) | The dialer's row for the task (a platform read), checked as QUESTIONS.md Q7 lists, and the task in the organization's transaction; answered with the outbound plan (no notice, the fixed opening, the task's purpose and goal), then handed to the runners. Anything else is 404. |
| Call events (Ultravox, ElevenLabs) | Handed to the runner that follows the call (`CallHandoff.deliverEvents`), in its organization; events for no call of ours answer 200. |
| Anything else | An empty 200. |

The carrier routes run one handler written against `Carrier`, with the adapter the route names; `telnyx` has no adapter yet and answers 404. Call setup passes each event on and answers with the adapter's reply:

| Carrier webhook | What happens |
| --- | --- |
| `call-status` | An Out-B leg's progress (QUESTIONS.md Q12) to the dialer (`DialerProgress.report`) in the call's organization, named by the `call` query parameter, only when a leg of that call was placed with the webhook's credential (contracts Q174). |
| `code-key`, and `call-status` with a `code` query parameter | A code call's key and its status (contracts Q280), passed to the code messages (`CodeMessageService.carrierEvent`, modules/calls/messages) with the verified webhook; what they answer to a key is what the carrier says next. |
| `amd` | The adapter's reply: a human is bridged to the engine, a machine gets the voicemail (9.2). |
| `sms`, a status | Passed to the sms module (`SmsService.carrierEvent`, modules/sms/service), which updates the text and counts its settled segments in the organization of the sending number, named by the `number` query parameter (QUESTIONS.md Q11). |
| `sms`, a text | Passed to the sms module (`SmsService.carrierEvent`), which keeps the text in its thread and, for an opt-out word, puts the number on the STOP list and withdraws consent to texts, in the organization of the number it was sent to (QUESTIONS.md Q13). |

A retried webhook (the same engine call again) answers an empty 200 and writes nothing more (QUESTIONS.md Q1). Each incoming call records `voice.call_setup.duration` (METRICS.CALL_SETUP_DURATION; 13.4's call-setup SLO), from the webhook's arrival to the engine's accept or reject, as `accepted`, `rejected` or `failed`; a retry records nothing (QUESTIONS.md Q14). Each answer and reject is a health sample for the engine and the call's credential (`HealthRecorder`). Log lines carry IDs and codes only: never a caller's number, name or words, and never a token.

## Wiring (apps/server)

The server discovers `routes` (`src/routes.ts`). Call setup reads from `services(c)`: `db`, `adapters` (`voice.inbound`, `voice.outbound`, `outbound.routes`, `storage`), `now` and `logger`, and these domains: `credentials` (W1-CRED), `health` (W1-FAIL), `contacts` (W1-API), `limits` (W1-LIM), `knowledge` (W1-KNOW), `events` (W1-EVT), `callTokens` (api-kit's `createCallTokens`), `handoff` (W1-RUN), and, when wired, `tasks` (W2-TASK; without it the open-tasks line is left out and no Out-B bridge is taken), `dialer` (W2-DIAL) `sms` (W2-SMS) and `codeMessages` (modules/calls/messages; without them a leg status, a text or a code call's webhook is dropped with a log line). Adapters also include `carrier`. A missing domain passes the call on (503) and logs the error. The public origin is api-kit's `VOICE_PUBLIC_ORIGIN`; `usePublicOrigin(services, origin)` sets it for one `Services` (QUESTIONS.md Q3). No variable of its own.

## Tests

`bun test modules/calls/setup` and `node toolchain/testing/src/run-node.ts modules/calls/setup`, against Postgres 18 (`DATABASE_URL`; packages/db README, "Testing"), with the contracts' fakes for every vendor and domain. `test/inbound.test.ts` covers every reject path through the route, `test/bridge.test.ts` the Out-B bridge, `test/events.test.ts` call events, `test/carrier.test.ts` the carrier webhooks, `test/metrics.test.ts` the call setup duration, and `test/isolation.test.ts` that a webhook touches only its own organization's rows and that an organization's own credential can't start a call on another's number.

## Benchmark

`bun run --cwd modules/calls/setup bench` (or `node modules/calls/setup/test/benchmark.ts [calls]` on Node 24), with `DATABASE_URL` set as for the tests. It creates a database of its own, times incoming calls through the route from the signed webhook to the engine's answer (number lookup, the organization's transaction, the call row, the call token, the plan, the answer and the hand-over), checks every call was accepted, and prints p50, p95, p99 and max. It exits 1 when p95 is 300 ms or more (W1-SETUP "Done when"). Vendors and domains are the contracts' fakes, so it measures call setup and Postgres, not the network. It is not a CI gate. On a cloud session with a local Postgres 18, 200 calls gave p95 about 13 ms on both Bun and Node 24.
