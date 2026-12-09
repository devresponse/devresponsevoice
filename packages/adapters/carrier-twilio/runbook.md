# Runbook: packages/adapters/carrier-twilio

Twilio is the live carrier (7.1): inbound trunks, numbers, texts and Out-B dialing. Telnyx is the fallback for new numbers and outbound routes; existing numbers and their texts stay with Twilio and wait while it is down (7.1; review item 65).

## One-time account setup (operator)

1. In each account the platform uses, open Voice dialing geographic permissions and turn off every country but Canada and the United States (12, toll fraud). `ensureTrunk` only turns CA and US on; it never turns a country off (QUESTIONS.md Q3).
2. Set the operator's default credential in the hosting platform's secret store: `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` (a standard API key, not the auth token) and `TWILIO_AUTH_TOKEN` (which only checks webhook signatures; 7.5).
3. Trust Hub: the business profile and the SHAKEN/STIR and CNAM trust products are created by hand until the adapter registers numbers itself (QUESTIONS.md Q9).

## The API check fails with `auth`

1. An organization's account: W1-CRED marks its credential invalid and tells its owners; its texts and outbound calls wait for it, and nothing moves to the operator's account (7.5; review item 64).
2. The operator's account: check the API key in Twilio's console (Account > API keys) and the secret store, create a new key, and redeploy. A closed account also answers `auth`.

## `quota`

Twilio answered error 20005, or the account reads as suspended: the account is unpaid or suspended. On the platform account it counts toward the breaker. Fix billing in Twilio's console; switching back is manual.

## `rate_limited`

Too many requests (429 or error 20429). It never opens a breaker; callers retry with backoff. Persistent: ask Twilio for a higher limit.

## A trunk can't be created: "Twilio's limit"

The account holds 100 trunks (7.5). Subaccounts aren't built yet (QUESTIONS.md Q5): free a trunk that no organization uses, and raise it with the integrator.

## Webhooks fail their signature

Twilio signs the exact public URL it called. Check that the edge rebuilds it from the configured public origin, not the Host it received behind the proxy (RawRequest.url), and that the credential's auth token is current: a new auth token in Twilio's console must be saved in Voice too.

## Termination calls refused (Out-A)

Check that the trunk has its credential list attached and a termination domain (`drv ops prepare`), that the password met Twilio's rule (12 characters, a digit, mixed case; QUESTIONS.md Q4), and that CA and US dialing are on.

## Caller ID verification stays pending or fails

Twilio calls the owner's number and asks for the code shown in the Voice UI. A call that ended without the right code reads as failed; start again. A number Twilio can't call reads as unsupported (QUESTIONS.md Q6).

## Checking keys against Twilio

See the README, "Running against Twilio": a read-only check with keys from the shell.

## Probe calls speak English in the wrong voice

English probe lines use `en-CA` with no named voice (QUESTIONS.md Q14). Set the voice for English (Canada) in Twilio's console, Voice > Text-to-Speech Language Mapping, in the account that places the probes.
