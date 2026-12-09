# Runbook: consent and do-not-call

## Someone says we called them after they said "stop calling me"

1. Find the number's records, as the organization: `GET /v1/contacts/{id}/consents`, or `ConsentService.history`. A voice, `any`, `withdrawn` record should be there, with the call as its source.
2. Check the number is on the list: `GET /v1/do-not-call?phone=…` answers `listed: true` and when the entry expires (1 calendar year after it was added).
3. If the record is there but the entry isn't, the entry expired, or was removed with `DELETE /v1/do-not-call` (the audit log says who). The record still makes `optedOut` true until a later grant on that channel, so the dialer still refuses the number.
4. If neither is there, the agent didn't call recordPreference: look at the call's transcript and tool calls.

## The nightly purge

`consent.do_not_call_purge` runs at 03:53 UTC on the runner. It deletes every organization's `do_not_call` rows whose `expires_at` has passed, 1,000 per transaction, and logs `do-not-call purge done` with the count. Lookups already ignore an expired entry, so a purge that fails or is late changes nothing for calling: it is retried 3 times, then goes to the dead letters (`GET /v1/ops/jobs`), where an operator can retry it. Consent records are never purged by it (briefs Q42).

## Alert: "do-not-call rows are stored under a key no longer in DO_NOT_CALL_HMAC_KEYS"

The purge found `entries` do-not-call rows (and `scrubs` scrub rows) whose `key_id` isn't in the variable. No lookup can find them, so those numbers are **callable again**. Act now:

1. Find which kids, with the counts below.
2. Put the missing `kid:secret` pairs back at the end of `DO_NOT_CALL_HMAC_KEYS` on the edge and the runner (from the secret store's history), and restart. The rows are found again at once.
3. If the secret is lost, the numbers can't be recovered from their HMACs. Ask the organizations to re-add them, and keep the rows until they expire (the purge removes them then).

## A number on the list isn't found

A lookup finds a row only under a kid that is still in `DO_NOT_CALL_HMAC_KEYS`. If a key left the variable too early, its rows can't be found until it is put back (at the end of the list). Count rows whose kid isn't in the variable, as the platform:

```sql
select key_id, count(*) from do_not_call where key_id <> all ($1::text[]) group by key_id;
select key_id, count(*) from dncl_scrubs where key_id <> all ($1::text[]) group by key_id;
```

with `$1` the kids in the variable.

## Rotating the do-not-call key

1. Make a secret: `openssl rand -base64 32`, and a new kid, such as the date.
2. Put the new pair first in `DO_NOT_CALL_HMAC_KEYS`, keeping every old pair after it: `new:secret,old:secret`. Set it on the edge and the runner at once, then restart them. New entries use the new key; old ones are still found.
3. A number added again moves to the new key in the same transaction.
4. An old pair may leave the variable only once no row names its kid: run the counts above with the old kid alone (`$1` = `{old}`, and `key_id = any` instead of `<> all`) and remove it only at 0. Entries last a year, so that is at least a year after the rotation; scrubs are kept until W5-CAMP replaces them.

Never change a secret in place under the same kid: every row under that kid would stop being found.

## A secret leaked

Rotate at once (above). The old key must still stay in the variable until its rows are gone, since the list can't be rehashed without the numbers. A leaked key lets someone test whether a given number is on an organization's list by trying it, only with read access to the table: check who had database access.
