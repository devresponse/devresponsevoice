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

## Q4. When a consent record stops being in use

Yuri decided on 9 December 2026 (briefs QUESTIONS.md Q42) that a record is in use until it is withdrawn, replaced by a newer record for the same number and purpose, or expires, and is purged 3 years after that; records have no expiry yet, so a record stays in use while `ConsentService.status` still reads it for some purpose of its number and channel. Two things that reading leaves open:

- **`optedOut` reads more than `status`.** It compares the newest grant on a channel with the newest withdrawal for `any` there. Deleting either could flip it: an old "stop calling me" later withdrawn purpose by purpose is no longer read by `status`, but deleting it would end the opt-out; an old grant replaced by a withdrawal can be what ends an older opt-out. Reading (the conservative one): the newest grant and the newest withdrawal for `any` on each number and channel also stay in use, until a newer record of the same kind exists. With both rules, the purge never changes an answer of the service (`test/retention.test.ts` checks every answer before and after).
- **When it stopped.** At the time of the record that ended it: for each purpose it covers, the earliest later record for that purpose or `any`, in the service's own order (a later `at`, a withdrawal over a grant at the same `at`, then the first appended), and the latest of those, together with the optedOut rule. It is deleted once that time is at or before now less 3 calendar years in UTC.

How it deletes from the append-only table: `consents` already lets `voice_platform` delete (`voice_platform_may_purge('consents')`, in this package's first migration), and only the platform can. The job runs as the platform, one organization at a time; every statement filters on `org_id`, and a record is only ever ended by one of the same organization, number and channel, so no new migration or function was needed. Batches are keyset pages by `seq`; a record whose ender an earlier batch deleted is judged against what is left, which can only end it later, never sooner.
