# Runbook: do-not-call rows are under a key no longer configured

**Page:** `[DevResponse Voice] log:do_not_call_unknown_key` (rule `do_not_call_unknown_key`, packages/observability `src/signals.ts`). Design 11 (do-not-call), 13.4 "Paging and response".

## What fired

The nightly job `consent.do_not_call_purge` (03:53 UTC, packages/outbound/consent) logged `do-not-call rows are stored under a key no longer in DO_NOT_CALL_HMAC_KEYS`, with the counts `entries` and `scrubs`. Do-not-call numbers are stored as HMACs under a key ID; a key was dropped from `DO_NOT_CALL_HMAC_KEYS` while rows still use it, so no lookup can find those rows. The page stays firing for 25 hours after the line, so it resolves only once a night's purge no longer logs it.

## What callers notice

People who asked not to be called **can be called again** by outbound calls and campaigns: their numbers are no longer recognized as do-not-call. Treat it as urgent.

## First checks

1. The line in the runner's log around 03:53 UTC: its `entries` and `scrubs` counts.
2. Which key IDs the rows use, and which the variable holds: the counts query in [packages/outbound/consent's runbook](../../packages/outbound/consent/runbook.md#alert-do-not-call-rows-are-stored-under-a-key-no-longer-in-do_not_call_hmac_keys).
3. The secret store's history for `DO_NOT_CALL_HMAC_KEYS` on the edge and the runner: when a pair was removed or changed.

## The fix

- Put the old `kid:secret` pair back at the end of `DO_NOT_CALL_HMAC_KEYS` on the edge and the runner, and restart both. The rows are found again at once.
- Then follow [rotating the do-not-call key](../../packages/outbound/consent/runbook.md#rotating-the-do-not-call-key): an old pair leaves the variable only once no row names its key ID.
- If the secret is lost, the numbers can't be recovered from their HMACs: see the consent runbook's alert section.

## How to confirm

The counts query finds no row under a key ID missing from the variable. The next nightly purge logs no such line, and the page resolves 25 hours after the last one.

## Who to tell

If outbound calls ran while the key was missing, the organizations whose do-not-call entries were affected, so they can check whom they called. Yuri, for the compliance record.
