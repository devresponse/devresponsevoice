# Runbook: organization credentials

## An organization's key was refused

The log line `credential refused by its vendor` (error, `alert: credential`) names the credential, organization, vendor and `kind`. `auth`: the key is now `invalid`, `credential.invalid` is on the operator stream, and its calls use the default (for Twilio or Telnyx: its texts and outbound calls wait). `quota`: the key stays valid and the account's breaker moves work to the default meanwhile. The owners were emailed. Nothing to do unless they ask for help: their key returns by itself once a check passes.

- See all refused keys: `GET /v1/ops/credentials?status=invalid`.
- Check one now: `POST /v1/ops/credentials/{id}/recheck`.

## `no owners to tell about a credential`

The kit lists no owner for the organization (nobody holds `voice.credentials.manage` or administers its users). Tell the organization's contact by hand, and ask them to name an owner in the kit.

## `could not queue the owners email about a credential`

The jobs queue refused the email. The alert's log line is still there; send the email by hand or retry when the queue is back.

## The operator's own keys

They are `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and `TWILIO_AUTH_TOKEN`, in the hosting platform's secret store only (AGENTS.md, "Where keys live"). The edge and the runner read them at start; a change applies on restart. The operator's OpenAI webhook is `https://<edge>/hooks/openai/env_openai`.

## KMS

Organization keys are wrapped by the KMS key in `KMS_KEY_ID` (ca-central-1, our own key material, escrowed offline). Rows name the key ARN that wrapped them, so to rotate, import new material into a new key and point the alias at it: old rows still unwrap with the old key, which must stay enabled. If KMS is down, processes keep working with the data keys they already unwrapped; a process that starts while KMS is down can't read organization keys, and their work uses the defaults (the read fails, logged). The secrets fallback is this runbook (design 7.1): restore KMS access, or the escrowed material into a new key.

## The cache

A change applies in every process at once through `NOTIFY credentials_changed`, or within 30 seconds if a process isn't listening (`credentials listener lost its connection; retrying` in its log).
