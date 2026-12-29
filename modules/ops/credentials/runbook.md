# Runbook: organization credentials

## An organization's key was refused

The log line `credential refused by its vendor` (error, `alert: credential`) names the credential, organization, vendor and `kind`. `auth`: the key is now `invalid`, `credential.invalid` is on the operator stream, and its calls use the default (for Twilio or Telnyx: its texts and outbound calls wait). `quota`: the key stays valid and the account's breaker moves work to the default meanwhile. The owners were emailed. Nothing to do unless they ask for help: their key returns by itself once a check passes.

- See all refused keys: `GET /v1/ops/credentials?status=invalid`.
- Check one now: `POST /v1/ops/credentials/{id}/recheck`.

## `organization's own carrier account is not answering`

The breaker on an organization's own Twilio or Telnyx account opened for errors or timeouts (W1-FAIL). Its texts and outbound calls wait; its owners were emailed (at most once a day). Nothing to do unless the carrier is down for everyone: then the vendor status pages and W1-FAIL's runbook apply.

## `no owners to tell about a credential`

The kit lists no owner for the organization (nobody holds `voice.credentials.manage` or administers its users). Tell the organization's contact by hand, and ask them to name an owner in the kit.

## `could not queue the owners email about a credential`

The jobs queue refused the email. The alert's log line is still there; send the email by hand or retry when the queue is back.

## The operator's own keys

They are `OPENAI_API_KEY`, `OPENAI_PROJECT_ID`, `OPENAI_WEBHOOK_SECRET`, `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and `TWILIO_AUTH_TOKEN`, in the hosting platform's secret store only (AGENTS.md, "Where keys live"). The edge and the runner read them at start; a change applies on restart. The operator's OpenAI webhook is `https://<edge>/hooks/openai/env_openai`.

## KMS

Organization keys are wrapped by the KMS key in `KMS_KEY_ID` (ca-central-1, our own key material, escrowed offline). Rows name the key ARN that wrapped them, so to rotate, import new material into a new key and point the alias at it: old rows still unwrap with the old key, which must stay enabled. If KMS is down, processes keep working with the data keys they already unwrapped; a process that starts while KMS is down can't read organization keys (the read fails, logged as `credential could not be read`). Work on an organization's own OpenAI key then uses the defaults; work on an organization's own carrier account waits, reason `unreadable`, as it does while the account is open (contracts Q202, Q247), and resumes once KMS answers. The secrets fallback is this runbook (design 7.1): restore KMS access, or the escrowed material into a new key.

## Saves and KMS latency

A save holds the credential's row lock and a pooled database connection while KMS wraps the new data key (one request, up to `KMS_TIMEOUT_MS`, 5 s by default). A slow KMS therefore slows saves and can hold connections, never calls: calls read keys already unwrapped. If saves time out, check KMS first (`checkKeyWrapper`, W1-OPS's API checks).

## The cache

A change applies in every process at once through `NOTIFY credentials_changed`, heard on the server's notification connection, or within 30 seconds while that connection is down (packages/db runbook).

## Trunk termination passwords

Each trunk's SIP digest password for engines dialling out through it (7.3) is in `ops.termination_credentials`, encrypted like organization keys. `drv ops prepare` and the rotation job set a new one in two steps: the new version waits until the carrier holds it, then becomes active. A `TerminationRotationBusyError` means another rotation of that trunk is in progress: try again in 10 minutes, after which a waiting version is treated as a crashed rotation and replaced. The rotation runs daily at 07:41 UTC for trunks whose password is 30 days old. `the carrier refused the new termination password; the old one stays active` (error, `alert: termination`) means the carrier failed the change: the old password still works, and the next daily run tries again. If it repeats for a trunk for several days, check the trunk's credential list at the carrier. If engine-dialled calls through a trunk fail authentication, compare the active version's `activated_at` with the carrier's credential list change time, and run prepare for that trunk again.
