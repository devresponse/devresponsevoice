# Questions: W2-CONS (consent and do-not-call)

Questions the design and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. Which of two records given at the same instant was appended first

The contracts order records by their own `at`, and records with the same `at` "in the order they were appended" (`ConsentService.history`; `GET /v1/contacts/{id}/consents`: "the last appended first"). SCHEMA.md's `consents` has no column that keeps that order: IDs are ULIDs, which sort by the millisecond but not within one.

Reading: a column of ours, `consents.seq bigint GENERATED ALWAYS AS IDENTITY`, never written by the service and never returned. It breaks ties only among records with the same `at`. Two transactions appending at once get their `seq` in the order they inserted, which is the order the contract means by "appended". **The integrator adds it to SCHEMA.md.**

## Q2. Checks of ours on the tables

SCHEMA.md gives the columns and keys but no checks beyond `CHECK (source_kind <> 'call' OR NOT in_writing)`.

Reading: the migration adds checks the service already enforces, so a write that skips it still can't store a broken record: `channel` is `voice` or `sms`, `status` `granted` or `withdrawn`, `source_kind` one of the four kinds, `wording` not blank, `purpose` `any` only on a withdrawal (contracts Q19), an HMAC of 32 bytes, and an entry's `expires_at` after its `at`. **The integrator adds them to SCHEMA.md.**

## Q3. Which entry a lookup matches

`do_not_call`'s key is `(org_id, e164_hmac)`; the brief's lookup is `e164_hmac = any(...)`.

Reading: a lookup matches a row on its kid and its HMAC together (`(key_id, e164_hmac) in (...)`), so a row is found only under the key that made it. With HMAC-SHA-256 the two readings find the same rows; this one also stops finding a row once its kid leaves `DO_NOT_CALL_HMAC_KEYS`, which is what the nightly purge's count of rows no key can find assumes (runbook.md).
