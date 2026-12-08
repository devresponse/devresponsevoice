# phase0

`@devresponse/voice-phase0`: the phase 0 scripts (work package P0-1, design section 19). Each one makes real calls on real accounts and answers one row of section 19 with a pass, a fail or a measurement. A traffic recorder saves every webhook, REST exchange and sideband message for the fakes in `packages/contracts` (P0-2).

Nothing here runs in CI against a vendor, and no script holds a secret. The tests use local stand-ins.

## What you need

| Thing | Detail |
| --- | --- |
| This repository with Bun 1.4.4 or newer | Step 1. Node 24 runs the same files: use `node` in place of `bun` below |
| An OpenAI project used only for these tests | An API key, the project ID (`proj_…`), a webhook endpoint and a monthly budget (step 3) |
| A Twilio account that is not a trial | An API key (SID and secret), the auth token and one number with voice. Calls allowed to Canada and the US only, and a usage trigger that alerts you (step 4) |
| A tunnel | A public HTTPS address that forwards to the recorder on your computer and stays the same between runs, because OpenAI's webhook is set by hand. ngrok's free plan gives each account one such address (step 2) |
| Two phones | The one that answers the test calls, and for two checks a second one |

Keys stay on the computer that runs the scripts, in `phase0/.env.local`, which git ignores. Don't paste them into a chat, an issue or a commit. A variable set in the shell wins over the file.

## Setup, once (about 45 minutes)

Do the steps in order. The commands are for PowerShell on Windows and run in the repository's folder unless a step says otherwise; on macOS or Linux, use the alternatives given.

### 1. Bun and the repository

1. Check for Bun with `bun --version`. If the command isn't recognized, install it with `powershell -c "irm bun.sh/install.ps1|iex"` (macOS or Linux: `curl -fsSL https://bun.sh/install | bash`), then close the terminal and open a new one so it finds Bun. If the version is older than 1.4.4, run `bun upgrade`.
2. Get the latest code and the dependencies: `git pull`, then `bun install`.
3. Make your settings file, unless you have one already: `copy phase0\.env.example phase0\.env.local` (macOS or Linux: `cp phase0/.env.example phase0/.env.local`). Copying again would replace the values you filled in. Open it with `notepad phase0\.env.local`; the steps below say what goes on each line.

### 2. The tunnel

These steps use ngrok's free plan. Another tunnel works too if its address stays the same and it forwards to `127.0.0.1:8787`.

1. Sign up at [ngrok.com](https://ngrok.com) and copy your authtoken from the dashboard's "Your Authtoken" page.
2. Install the agent with `winget install ngrok -s msstore`, or from the Microsoft Store (macOS: `brew install ngrok`). Then open a new terminal.
3. Save the token on this computer, once: `ngrok config add-authtoken "<your authtoken>"`. Paste it only there.
4. Start the tunnel in a terminal of its own: `ngrok http 127.0.0.1:8787`. Give the address and the port, not just `8787`: the recorder listens only on 127.0.0.1, and on Windows `localhost` can reach another program on port 8787 first (Cloudflare's `wrangler dev` uses 8787, for example). If you set `P0_PORT` to another port, use that port here.
5. The `Forwarding` line shows your address, such as `https://your-name.ngrok-free.app`. It is the same every time you start ngrok. Put it in `.env.local` exactly, with no slash or path at the end: `P0_PUBLIC_URL=https://your-name.ngrok-free.app`.
6. Leave that window open while you test. It lists every request that comes through, which tells you whether a request reached your computer. Stop it with Ctrl+C when you finish, because the address is public while it runs.

Free ngrok shows a warning page to web browsers only, so OpenAI's and Twilio's webhooks and the doctor never see it. Its free limits (20,000 requests and 1 GB a month) are far more than these checks need.

### 3. OpenAI

1. Use a project that holds nothing else, with a monthly budget set on it.
2. `OPENAI_API_KEY`: a secret key created for that project.
3. `OPENAI_PROJECT_ID`: under Settings, Project, General. It starts with `proj_`.
4. Under Settings, Project, Webhooks, create an endpoint. Its URL is your address followed by `/hooks/openai`, such as `https://your-name.ngrok-free.app/hooks/openai`, and its event type is `live.transport.incoming`. Put its signing secret in `OPENAI_WEBHOOK_SECRET`. Since the address never changes, you do this once; if it does change, edit the endpoint.

### 4. Twilio

1. The account must not be a trial: a trial account can call only verified numbers.
2. `TWILIO_ACCOUNT_SID` (starts with `AC`) and `TWILIO_AUTH_TOKEN`: under Account Info on the Console's home page.
3. `TWILIO_API_KEY_SID` (starts with `SK`) and `TWILIO_API_KEY_SECRET`: create a Standard key under Account, API keys & tokens. The secret is shown only when you create it.
4. `P0_TWILIO_NUMBER`: your Twilio number with voice, from Phone Numbers, Manage, Active numbers. Buy a Canadian or US local number with voice there if you have none. It is the caller ID of the test calls.
5. `P0_CALLEE_NUMBER`: your mobile, the phone that answers the test calls.
6. Optional: `P0_SECOND_NUMBER`, a second phone for the `disaster-recovery` check, and `P0_VERIFIED_CALLER_ID`, a number verified with Twilio as a caller ID (Phone Numbers, Manage, Verified Caller IDs).
7. Under Voice, Settings, Geo permissions, allow calls to Canada and the US only, and add a usage trigger that alerts you.

Write every phone number in E.164: a plus sign, the country code and the number, with no spaces or dashes, such as `+14155550100`.

### 5. The test trunk

1. Choose a username and a password for the trunk and put them in `.env.local`. You make both up; the next command creates them on Twilio.
   - `P0_TRUNK_USERNAME`: 4 to 64 letters, digits, dots, dashes or underscores.
   - `P0_TRUNK_PASSWORD`: 12 or more characters, with an upper-case letter, a lower-case letter and a digit.
2. Run `bun phase0/src/cli.ts twilio-setup`. It creates a secure trunk named `phase0-test`, with a credential list of the same name, and prints two lines, `P0_TRUNK_SID=TK…` and `P0_TRUNK_DOMAIN=phase0-….pstn.twilio.com`. Copy both into `.env.local`. Running it again reuses what it made.
3. It leaves your number alone. Only `twilio-setup --attach-number` changes where calls to the number go (into the trunk), and only `disaster-recovery` and `failover-codes` need that. If you change the trunk password later, run `twilio-teardown` and then `twilio-setup` again.

### 6. The doctor

With ngrok running, run `bun phase0/src/cli.ts doctor`. It checks every variable, the recorder, the tunnel, both keys, the number and the trunk, and calls nobody. You are ready when every line says `PASS`, `NOTE` or `MANUAL`:

- `NOTE ... not set (optional)` is an optional variable you left out.
- `MANUAL The OpenAI webhook endpoint` is a reminder that the doctor can't see the endpoint: check in OpenAI's dashboard that it points at your address followed by `/hooks/openai`.

#### When the doctor fails

| The line | What it means | What to do |
| --- | --- | --- |
| `<NAME>: not set` | The variable is missing from `.env.local` | Fill it in (steps 2 to 5). A check that needs it says `not checked: <NAME> must be set first` |
| `<NAME>: must be …` | The value has the wrong form | Fix it as the line says, such as E.164 for a phone number |
| `The recorder answers on the local port` | Another program holds port 8787 | Close that program, or set `P0_PORT` to a free port and start ngrok on it |
| `The tunnel reaches the recorder: … ERR_NGROK_3200` | The address is offline: ngrok isn't running, or `P0_PUBLIC_URL` isn't its address | Start ngrok (step 2) and copy its `Forwarding` address exactly |
| `The tunnel reaches the recorder: … ERR_NGROK_8012` | ngrok runs but can't reach the recorder | Start it as `ngrok http 127.0.0.1:8787` |
| `The tunnel reaches the recorder: HTTP 403`, or another status | Something other than the recorder answered. The line names the server if it gave a name | Check `P0_PUBLIC_URL` against the `Forwarding` line and start ngrok as in step 2, then run the doctor again and watch the ngrok window. If a `GET /healthz` line appears there with that status, a different program answered on the port ngrok points at. If no line appears, the request never reached your ngrok: the address belongs to something else, or security software or a network filter is blocking ngrok addresses |
| `The OpenAI key works` | OpenAI refused the key | Create a new key in the test project |
| `The Twilio API key works` | Twilio refused the API key | Check that the SID and secret are a pair from this account |
| `The Twilio account is not a trial` | The account is a trial | Upgrade it in the Console |
| `P0_TWILIO_NUMBER belongs to the account and takes voice calls` | The number isn't on this account, or has no voice | Copy it from Active numbers, in E.164 |
| `The test trunk is ready` | The trunk is missing or changed | Run `twilio-setup` again and copy the two lines it prints |

### 7. The first call

Start with `bun phase0/src/cli.ts opening`. Your phone rings: answer and say hello at once. Then go through the checks below, one at a time.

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

`twilio-setup --attach-number` sends calls to the test number into the test trunk, for `disaster-recovery` and `failover-codes`.

## When you finish

1. Stop ngrok with Ctrl+C.
2. Run `bun phase0/src/cli.ts twilio-teardown`. It removes the trunk, its credentials and, if you attached it, the number's link to the trunk.
3. Keep `phase0/.env.local` for the next run, or delete it. It never leaves your computer.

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
