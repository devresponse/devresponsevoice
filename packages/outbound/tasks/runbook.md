# Runbook: call tasks

## Staff say a callback a caller asked for is missing

1. Find the message (`messages`, W1-APPT) and its `callback` and `callback_task_id`. `not_arranged` means `createCallback` failed or no task service was wired: the message service logged an error line with the reason.
2. With a task ID, read it as the platform: `select id, status, next_attempt_at, last_reason from call_tasks where org_id = $1 and id = $2`.
3. `held`: it waits for the staff. In Wave 1 every callback is held (outbound is off). Staff see held callbacks with `GET /v1/call-tasks?status=held`, and close one with `POST /v1/call-tasks/{id}/cancel` once they have called back.

## `POST /v1/call-tasks` answers 422 `not_callable`

The `reason` is mayCall's (11.2). In Wave 1 it is always `outbound_disabled`: outbound calling isn't released. From Wave 2: `do_not_call`, `opted_out`, `no_consent` and the other standing reasons are the number's or the organization's state, not a fault.

## A task stays `in_progress`

The dialer claimed it (`claimed_at`) and never finished the attempt: it crashed between the claim and the finish. Nothing in this package unsticks it (no jobs before W2-DIAL); W2-DIAL's sweeper owns stale claims. To release one by hand, as the platform, only after checking that no call is live for it (`calls.task_id`): `update call_tasks set status = 'scheduled', next_attempt_at = now(), claimed_at = null, agent_outcome = null, agent_call_id = null where id = $1 and status = 'in_progress'`.

## A contact can't be deleted

`DELETE /v1/contacts/{id}` answers 409 while the contact has any call task, open or closed: `call_tasks.contact_id` has no action on delete (briefs Q41). Cancel the open ones; closed tasks are kept for the organization's transcript retention, then purged (below).

## The nightly purge of closed tasks

`call_tasks.purge` runs at 03:43 UTC (one run at a time, 3 retries 10 minutes apart, then the dead letters). It deletes `done`, `expired`, `not_callable` and `cancelled` tasks whose `updated_at` is older than the organization's `transcript_retention_days` (null: 1 calendar year), 500 rows per transaction, organization by organization, and logs `closed call tasks purged` with the count. Open tasks are never touched.

- **It failed, or was dead-lettered:** read the job's error (`GET /v1/ops/jobs`). Nothing is half done: each batch is its own transaction, and the next run picks up what is left. Retry it by ID once the cause is fixed.
- **A message's `callback_task_id` answers 404:** the task was closed and purged after its retention. Expected; the message stays.
- **A customer shortened their transcript retention:** the next night deletes everything now past it. A deleted task can't be brought back except from a backup.
