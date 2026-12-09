# packages/calls/setup

`@devresponse/voice-calls-setup` (W1-SETUP, design 6.2, 6.3, 9.1, 9.2, 10.1): call setup, on the edge. It serves the webhooks of design 10.1 with the API kit's own route objects (`openAiHook`, `ultravoxHook`, `elevenLabsHook`; the carriers' `twilioHook` and `telnyxHook` come in the next pull request). It owns no table: it reads `phone_numbers`, `agents` and `orgs`, and writes `calls`, F2's shared tables.

## What a webhook does

Every engine route runs one handler written against `VoiceEngine`, with the adapter the route names (`adapter('voice.inbound', 'gpt-live')` and so on). A route whose engine has no adapter yet answers 404, as an unknown route token does; a signature that fails answers 401, and the vendor retries.

| Webhook | What happens |
| --- | --- |
| An incoming call | The dialled number names the organization (a platform read of `phone_numbers`, the only read outside the organization). Then, in the organization's transaction: a number not served is rejected with 404 and leaves no row; a blocked caller (`ContactService.findByNumber`) with 603; an organization out of minutes or suspended (`BillingLimits.checkInbound`) is passed on with 503, to its safety net. Each refusal leaves an ended row and raises `call.ended`. Otherwise the call row is written `ringing` and committed, the call token is signed, and the engine is answered with the session plan: the fixed notice first, the greeting or its recorded clip, the instructions (rules, date and time, open or closed, the caller's open tasks, the organization's own), the tools, and the plan's call limit. Once accepted, one transaction records the answer, raises `call.started` and hands the call to the runners. A failed answer ends the row `failed` (`engine_failed`) and passes the call on. |
| An Out-B bridge (`X-DR-Task`) | The dialer's row for the task (a platform read), checked as QUESTIONS.md Q7 lists, and the task in the organization's transaction; answered with the outbound plan (no notice, the fixed opening, the task's purpose and goal), then handed to the runners. Anything else is 404. |
| Call events (Ultravox, ElevenLabs) | Handed to the runner that follows the call (`CallHandoff.deliverEvents`), in its organization; events for no call of ours answer 200. |
| Anything else | An empty 200. |

A retried webhook (the same engine call again) answers an empty 200 and writes nothing more (QUESTIONS.md Q1). Each answer and reject is a health sample for the engine and the call's credential (`HealthRecorder`). Log lines carry IDs and codes only: never a caller's number, name or words, and never a token.

## Wiring (apps/server)

The server discovers `routes` (`src/routes.ts`). Call setup reads from `services(c)`: `db`, `adapters` (`voice.inbound`, `voice.outbound`, `outbound.routes`, `storage`), `now` and `logger`, and these domains: `credentials` (W1-CRED), `health` (W1-FAIL), `contacts` (W1-API), `limits` (W1-LIM), `knowledge` (W1-KNOW), `events` (W1-EVT), `callTokens` (api-kit's `createCallTokens`), `handoff` (W1-RUN), and, when wired, `tasks` (W2-TASK; without it the open-tasks line is left out and no Out-B bridge is taken). A missing domain passes the call on (503) and logs the error. The public origin is api-kit's `VOICE_PUBLIC_ORIGIN`; `usePublicOrigin(services, origin)` sets it for one `Services` (QUESTIONS.md Q3). No variable of its own.

## Tests

`bun test packages/calls/setup` and `node toolchain/testing/src/run-node.ts packages/calls/setup`, against Postgres 18 (`DATABASE_URL`; packages/db README, "Testing"), with the contracts' fakes for every vendor and domain. `test/inbound.test.ts` covers every reject path through the route, `test/bridge.test.ts` the Out-B bridge, `test/events.test.ts` call events, and `test/isolation.test.ts` that a webhook touches only its own organization's rows and that an organization's own credential can't start a call on another's number.
