# Runbook: call history

## Calls and recordings

- `a call names a recording that is in no store`: the call's `recording_key` points at an object neither store has. The API answers 404 for its recording. Check the runner's recording upload for that call.
- `an object could not be deleted from a store` with a `key` under `orgs/<org>/recordings/`, from `calls.delete_recording`: a call was deleted for good and its recording is still in that store. The job fails and is tried again on its own (60 s doubling to an hour, for about a day), so check that store's credentials and health. A `calls.delete_recording` job that becomes a dead letter (`job.dead`) has given up: fix the store, then retry it in `/v1/ops/jobs`, or delete the key in that store by hand.

## Call retention purge (`calls.retention_purge`, 03:17 UTC)

Logs `call retention purge done` with its counts (recordings, recordings kept, turns, summaries). `retention purge left recordings a store could not delete` means a store failed deletes: check that store's credentials and health; the keys stay on the calls and the next night tries again. Each organization's retention is its `calls.org_settings` row (`recording_retention_days`, `transcript_retention_days`), or the defaults without one. To run it now, retry its last run in `/v1/ops/jobs`.

## Hang-ups by the operator

`POST /v1/ops/calls/{id}/hangup` queues an `end` through the runner's commands and logs `call ended by the operator`. A 409 means the call has ended already, or is an outbound call with no task. Without W1-RUN's `calls` service wired it answers 500 (`ServiceNotWiredError`).
