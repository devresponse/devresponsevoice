# packages/adapters/engine-gptlive

`@devresponse/voice-adapter-engine-gptlive` (W1-OA; design 4.1, 9.1, 9.3, 10.2): OpenAI GPT-Live, the live voice engine (7.1), as the contracts' `VoiceEngine`, registered under the ID `gpt-live` for `voice.inbound` and `voice.outbound`. Its `vendor` is `openai`: it runs on the organization's own OpenAI project when bound to it (7.5).

| Path | What |
| --- | --- |
| `src/engine.ts` | The engine, `gptLiveFactory` and `GPT_LIVE_CAPABILITIES` |
| `src/session.ts` | The GPT-Live session a `SessionPlan` becomes (10.2) |
| `src/webhook.ts` | Standard Webhooks signatures and reading `live.transport.incoming` |
| `src/sideband.ts` | The sideband: the `LiveSession` and the mapping of its messages to `VoiceEvent` |
| `src/http.ts` | Requests with a time limit, and OpenAI's failures read into `VendorError` |
| `test/fake-openai.ts` | An HTTP and WebSocket fake of OpenAI's Live API, a real local server, built from the reference |
| `test/contract.test.ts` | `voiceEngineContract` against the fake, with every feature |
| `test/engine.test.ts`, `test/websocket.test.ts` | The adapter's own tests, and the WebSocket client on each runtime |
| `test/replay.test.ts` | Recorded phase 0 traffic through the adapter |
| `test/sandbox.ts` | Against a real OpenAI project, for the operator (below) |
| `QUESTIONS.md` | What the design and the reference left open, and the reading taken |

## What it does

| Method | OpenAI |
| --- | --- |
| `verifyWebhook` | Standard Webhooks signature with the webhook secret of the credential the route token names; null without a secret, for a bad signature, or a signed time more than 5 minutes off (12) |
| `parseIncoming` | `live.transport.incoming` (and its deprecated name): `data.session_id`, the caller and dialled number from the SIP headers, `X-DR-Task` for an Out-B bridge |
| `parseEvents` | Always null: call events come on the sideband |
| `answer` | `POST /v1/live/sessions/{id}/accept` with the session of 10.2; the webhook gets an empty 200 |
| `reject` | `POST …/reject` with `status_code` |
| `placeCall` | `POST /v1/live/sessions` with the SIP transport and the trunk's digest credentials (Out-A); never retried |
| `follow` | `wss://…/live/sessions/{id}/attach` with the key in the Authorization header; again to re-attach |
| `hangUp`, `transfer` | `POST …/hangup`, `POST …/refer` with `target_uri` |
| `recording` | `GET …/content`: `ready`, `pending` (404 or 409, `Retry-After` as the hint) or `none` (QUESTIONS.md Q10) |
| `sipUri` | `sip:{projectId}@sip.api.openai.com;transport=tls`, no request |
| `check` | `GET /v1/models/gpt-live-1.1` |
| `renderClip` | `POST /v1/audio/speech`, 24 kHz mono WAV |

`answer` and `placeCall` run `checkSessionPlan` first and throw its TypeError before any request. The plan's `vendorStoresConversation` is sent as `store` (false by default). An inbound plan's notice is said first, in the opening input and in the instructions (QUESTIONS.md Q2). Failures are `VendorError`s with the engine's ID: an exhausted quota is `quota` whatever the status, a plain 429 `rate_limited`, 401 and 403 `auth`, 5xx and lost connections `unavailable`, no answer in time `timeout`. `answer` returns them as `{ ok: false }`.

The plan's call limit can't be given to GPT-Live: the runner must hang up at it (QUESTIONS.md Q12).

## Whose key

It reads no key from the environment. It is given W1-CRED's `CredentialResolver` and the binding the adapter lookup asks for (`CredentialBinding`; contracts Q4, Q5):

- `{ orgId }`: `credentialFor(orgId, 'openai')` at every request.
- `{ credential }`: exactly that credential, at its version: how the runner and the recording job keep the call's key after the owner saves a new one (7.5 "Per call").
- none: the operator's default, `byId('env:openai')`.

`verifyWebhook` uses the credential the route token names (`byRouteToken`), whatever the binding; `sipUri` and `check` use the credential they are given. Keys go only into the Authorization header and are never in an error message.

## Wiring

The integrator registers the factory in `apps/server` (packages/jobs README, "The adapter lookup"):

```ts
import { gptLiveFactory } from '@devresponse/voice-adapter-engine-gptlive';

const gptLive = gptLiveFactory({ credentials }); // credentials: W1-CRED's resolver
const adapters = {
  'voice.inbound': { 'gpt-live': gptLive },
  'voice.outbound': { 'gpt-live': gptLive },
  // …
};
```

Every setting is optional: `baseUrl`, `sipHost`, `fetch`, `webSocket`, `now`, `liveModel` (`gpt-live-1.1`), `responsesModel` (`gpt-6-luna`), `speechModel` (`gpt-4o-mini-tts`), `timeoutMs` (30 s), `sessionTimeoutMs` (60 s, accept and placing a call), `attachTimeoutMs` (10 s), `ackTimeoutMs` (5 s). No environment variable is added.

## Testing

`bun test packages/adapters/engine-gptlive` and `node toolchain/testing/src/run-node.ts packages/adapters/engine-gptlive`. No key or network is needed: the engine talks to `test/fake-openai.ts`, a real HTTP server on 127.0.0.1 with a WebSocket side, through its `baseUrl`, so the runtime's own `fetch` and WebSocket client run on both runtimes. The contracts' `FakeCredentialResolver` stands in for W1-CRED's, and the fake logs which credential each request's key belongs to. Every feature of the suite runs (`clock`, `failures`, `pending-recording`); none is skipped.

The fake is provisional, like the contracts' fakes: where OpenAI documents nothing it does what QUESTIONS.md reads, and phase 0's recordings correct it (P0-2).

## Recorded traffic

`test/replay.test.ts` reads `test/fixtures/hand-made.traffic.jsonl`, a hand-made recording in phase 0's format (`phase0/src/fixture.ts`), and every `traffic.jsonl` under `phase0/fixtures/`. Every recorded webhook and sideband message must parse into the contracts' types or come back with the reason it is ignored. **The real recordings are still to come**: Yuri's first test calls make them, and a person reads a run before it is copied to `phase0/fixtures/` (P0-2). The test runs them as soon as they are merged.

## Running against OpenAI

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the sandbox file from a shell that holds a test project's key, with a spending cap:

```sh
OPENAI_API_KEY=... OPENAI_PROJECT_ID=proj_... bun test ./packages/adapters/engine-gptlive/test/sandbox.ts
```

It checks the key, the SIP address, a rendered clip and the answers for a session that doesn't exist. It places no call: the full suite needs calls on demand, which phase 0's scripts make (QUESTIONS.md Q18).
