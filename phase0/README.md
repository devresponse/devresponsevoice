# phase0

`@devresponse/voice-phase0`: the phase 0 scripts (work package P0-1, design section 19). Each one makes real calls on real accounts and answers one row of section 19 with a pass, a fail or a measurement. A traffic recorder saves every webhook, REST exchange and sideband message for the fakes in `packages/contracts` (P0-2).

Nothing here runs in CI against a vendor, and no script holds a secret. The tests use local stand-ins.

## What you need

| Thing | Detail |
| --- | --- |
| This repository with Bun 1.4.4 | `bun install` at the root. Node 24 runs the same files: use `node` in place of `bun` below |
| An OpenAI project used only for these tests | An API key, the project ID (`proj_…`), a monthly budget |
| A Twilio account that is not a trial | An API key (SID and secret), the auth token, one number with voice. Calls allowed to Canada and the US only, and a usage trigger that alerts you |
| A tunnel | A public HTTPS address that forwards to port 8787 on your computer. Pick one whose address stays the same between runs, because OpenAI's webhook is set by hand. ngrok's free plan gives each account one such address: install the agent, run `ngrok config add-authtoken "<token>"` once, then `ngrok http 8787` |
| Two phones | The one that answers the test calls, and for two checks a second one |

Keys stay on the computer that runs the scripts: in `phase0/.env.local`, which git ignores. Don't paste them into a chat, an issue or a commit.

## Setup, once (about 30 minutes)

1. Copy `phase0/.env.example` to `phase0/.env.local` and fill in the keys, the numbers and the tunnel's address. Choose the trunk username and password yourself.
2. Start the tunnel to port 8787.
3. In OpenAI's dashboard, under Settings, Project, Webhooks, create an endpoint for `{P0_PUBLIC_URL}/hooks/openai` with the event `live.transport.incoming`. Put its signing secret in `OPENAI_WEBHOOK_SECRET`.
4. `bun phase0/src/cli.ts twilio-setup` creates a secure test trunk with your credentials and prints two lines, `P0_TRUNK_SID` and `P0_TRUNK_DOMAIN`. Add them to `.env.local`.
5. `bun phase0/src/cli.ts doctor` checks every variable, both keys, the tunnel, the number and the trunk. Fix what it reports before the first call.

## The checks

Run one at a time: `bun phase0/src/cli.ts <check>`. `bun phase0/src/cli.ts help` lists them. A check prints one line per finding:

| Line starts with | Meaning |
| --- | --- |
| `PASS`, `FAIL` | The row's question, answered |
| `MEASURED` | A number or a vendor's answer the design needs |
| `NOTE` | Context, such as what the documentation says |
| `MANUAL` | Something only you can see, such as what the phone displayed |

It exits 1 when a finding failed. Every call is hung up when the check ends, when it fails and when you press Ctrl+C.

| Check | Row of section 19 | What you do | Calls |
| --- | --- | --- | --- |
| `out-a` | GPT-Live outbound through Twilio termination: codec, caller ID, failure codes, whether ringing is billed | Answer, say hello, note the number displayed. Then once each with `--scenario=no-answer`, `decline`, `unassigned`, `bad-password` | 5 |
| `out-b` | The `X-DR-Task` header arrives in OpenAI's webhook; AMD timing | Answer and say hello. Again with `--amd=sync`, and once letting voicemail answer | 3 |
| `delegation` | Responses against client delegation: time from the question to the first audio | Answer both calls and ask "What are your opening hours?" five times each | 2 |
| `opening` | The opening within 1.5 s of "hello" | Answer and say hello at once | 1 |
| `reattach` | Sideband re-attach from another runner mid-call | Answer and keep talking for 30 s | 1 |
| `store-false` | `store: false`: the recording download and the sideband still work | Answer both calls, say a few words | 2 |
| `disaster-recovery` | Twilio's trunk disaster recovery URL | Needs `twilio-setup --attach-number` first. Call the Twilio number; don't answer the second phone; leave a message | 1, by you |
| `failover-codes` | Which SIP answers make Twilio try the next origination address | Needs the number on the trunk. Call the Twilio number when asked. Again with `--reject-code=503` and other codes | 1 each, by you |
| `attestation` | Outbound STIR/SHAKEN attestation and display | Read what the phone shows before answering | 1 or 2 |
| `webhook-by-api` | Whether an OpenAI webhook can be created by API | Nothing | None |
| `twilio-signature` | A Twilio signature method that doesn't need the auth token | Nothing for the first step | None, or 1 with `--verify-key-id` |
| `soak` | Bun against the real vendors for 24 hours | Leave it running. `--minutes=60` for a short run. Run it on Bun and again on Node 24 | None |

All of it takes about two hours at the phone, plus the day-long `soak`. The calls are short: expect a few dollars in total at both vendors.

`bun phase0/src/cli.ts record` only records, for a test of your own: it saves every webhook until you press Ctrl+C.

`twilio-setup --attach-number` sends calls to the test number into the test trunk. Run `twilio-teardown` when you have finished; it removes the trunk, its credentials and the association.

## Rows without a script

| Row | Why |
| --- | --- |
| The Voice UI end to end against the kit's database; the Voice UI synced to the kit's head | Manual, in `devresponse/devresponseapps` |
| pg-boss on Bun; embedding sizes; R2; Railway; tesseract.js | Scripts come in the next pull request: they need a database, storage keys or a Railway service, not a phone |
| turbopuffer and Kosha; Ultravox and ElevenLabs; Telnyx; Polar and Paddle | Scripts come when those accounts are open (before waves 3 and 4) |
| Railway's draining limits | Only if `reattach` fails |
| The Canadian equivalent of STIR/SHAKEN registration | A question for Twilio; `attestation` reports what a Canadian number gets |

## After a run

Each run writes a folder under `phase0/runs/`, which git ignores:

- `traffic.jsonl`: one record per line, in order (`src/fixture.ts`).
- `result.json`: the findings.

A check that changes the trunk also writes `<run>.trunk-before.json` beside the folder, with the real addresses, so the trunk can be restored by hand. It is not part of the run and is never shared.

Before anything is written, secrets are removed, phone numbers become fictional `555-01xx` numbers, account IDs become stand-ins, call audio is dropped and what was said is masked (QUESTIONS.md Q1). The terminal shows real IDs and numbers, so you can copy them; the files don't.

Read a run before sharing it. To hand a run to the integrator, copy its folder to `phase0/fixtures/` in a pull request. The fakes are then updated from it (P0-2): `src/replay.ts` reads a recording back as the contracts' `RawRequest` and `VoiceEvent`.

## Code

| File | Holds |
| --- | --- |
| `src/cli.ts` | The command line |
| `src/checks/` | One file per check; `index.ts` lists them |
| `src/recorder.ts` | The webhook listener behind the tunnel |
| `src/openai-live.ts`, `src/twilio.ts` | The vendors' APIs with plain `fetch` and `WebSocket`, as documented on 8 December 2026 |
| `src/redact.ts`, `src/fixture.ts` | What is removed, and the recording format |
| `src/signatures.ts` | Webhook signatures: Standard Webhooks (OpenAI) and Twilio's |
| `src/replay.ts` | Recordings as contract types |
| `src/env.ts` | The environment variables, as a Zod schema |

Tests: `bun test phase0` and `node toolchain/testing/src/run-node.ts phase0`. Open questions and where the vendors' documentation differs from the design: `QUESTIONS.md`.
