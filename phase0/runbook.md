# Runbook: phase0

## "Set these in phase0/.env.local or the shell"

The check names each variable that is missing or malformed. Values are never printed. Fill them in `phase0/.env.local`; a variable set in the shell wins over the file.

## `doctor` fails on the tunnel

1. The tunnel must forward to the port in `P0_PORT` (8787 unless set).
2. `P0_PUBLIC_URL` is the tunnel's `https://` address with no path and no trailing slash.
3. If the address changed, update `.env.local` and the webhook endpoint in OpenAI's dashboard.

## No webhook from OpenAI

1. The endpoint in the dashboard must be `{P0_PUBLIC_URL}/hooks/openai`, in the same project as `OPENAI_PROJECT_ID`, with the event `live.transport.incoming`.
2. "signature did NOT verify" in the recorder's lines means `OPENAI_WEBHOOK_SECRET` belongs to another endpoint. Copy the secret again.
3. OpenAI retries a failed delivery for up to 72 hours. A check ignores webhooks created before it started and rejects their calls.

## A Twilio callback's signature does not verify

Twilio signs the public URL. Check `P0_PUBLIC_URL` and `TWILIO_AUTH_TOKEN`. If a shared key was set with `twilio-signature --create`, callbacks under `/hooks/twilio/` are signed with that key; remove it with `twilio-signature --remove=<ids>`.

## A call was left up

Every check hangs up its calls when it ends, fails or is interrupted. If the terminal was closed or the computer lost power:

- A call placed by OpenAI ends when the callee hangs up, after 3 minutes of ringing, or after 2 hours.
- A call placed through Twilio has a time limit of 90 seconds or less. End it in the Console under Monitor, Logs, Calls.

## The trunk was left changed

`disaster-recovery` and `failover-codes` replace the test trunk's origination addresses and restore them at the end, also after Ctrl+C. If the process was killed, the file `phase0/runs/<run>.trunk-before.json`, beside the run's folder, holds the addresses and the disaster recovery URL as they were. Set them again in the Console under Elastic SIP Trunking, or run `twilio-teardown` and `twilio-setup` to start clean.

## `out-a` reports `transport.failed`

That is a finding, not a fault in the script: the code and message are what row 1 asks for. A 488 or a codec message points at QUESTIONS.md Q4 (OpenAI asks for Opus; Twilio trunks carry G.711). A 401, 403 or 407 points at the trunk's credentials: compare `P0_TRUNK_USERNAME` and `P0_TRUNK_PASSWORD` with the credential list in the Console.

## Something private is in a recording

Don't share the run. Delete its folder under `phase0/runs/`, and report what leaked so `src/redact.ts` gets a rule and a test. Nothing under `runs/` is committed by a script.

## Costs higher than expected

Stop `soak` if it is running, run `twilio-teardown`, and check both dashboards for calls still in progress. The OpenAI project's monthly budget and Twilio's usage trigger are the backstop; set both before the first call.
