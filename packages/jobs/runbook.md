# Runbook: packages/jobs

Jobs run on pg-boss in the Voice database, schema `pgboss`, on the runner role. The adapter lookup reads `ops.vendor_bindings` every 5 seconds in every process.

## Seeing the queues

`jobs.metrics()` gives each queue's ready, deferred, active and failed counts and the age of its oldest ready job, as of pg-boss's last monitor pass. In SQL, as a superuser or `voice_jobs`: `SELECT name, state, count(*) FROM pgboss.job GROUP BY 1, 2;`. Never select `data` into a ticket or a chat: it holds IDs only, but they are still customer references.

## A job is dead-lettered (`job.dead`)

The event names the job, its ID, its organization and how many attempts it had. The runner's log has one line per failed attempt, with the error. Fix the cause, then retry it with `POST /v1/ops/jobs/{id}/retry` (or `jobs.retry(id)`). A job whose data its own schema refuses was dead-lettered after one attempt: a deploy changed the schema under queued jobs; retrying won't help until the job accepts the old shape, so cancel it and send a new one.

A `job failed` line says why under `error_message`, without keys, phone numbers and email addresses (`errorReason` in voice-core).

`job failed; the same job already waits for its retry` in the log is no loss: that job's retry does the work of both (QUESTIONS.md Q11).

## Jobs don't run

1. Is a runner up? Only `ROLE=runner` works queues and sends scheduled jobs; the edge only sends.
2. Is the queue paused? `SELECT name, paused FROM pgboss.queue;`
3. A singleton, stately or exclusive job runs one at a time: a stuck one holds the rest back until its `timeoutSeconds` passes, when pg-boss fails it and retries.
4. The runner's log: `pg-boss error` lines name database problems.

## "permission denied to set role voice_jobs"

The user in `DATABASE_URL` can't switch to pg-boss's role. The jobs migration grants `voice_jobs` to the user that runs it, unless that user is a superuser. Run the migrations as the user the service logs in as, or `GRANT voice_jobs TO <user>` as a superuser.

## pg-boss upgrades

pg-boss creates and upgrades its own tables in `pgboss` when a process starts, under an advisory lock, so two runners starting together migrate once. A pg-boss upgrade is a dependency change in `packages/jobs/package.json`; read its release notes for schema changes before merging, and roll back by restoring the database (13) if a migration goes wrong. pg-boss never touches other schemas: its role owns `pgboss` and nothing else.

## A job's policy changed but its queue didn't

pg-boss can't change a queue's policy in place; the runner logs `job policy differs from its queue; keeping the queue`, and the old policy stays in force. Drain the queue (let its jobs finish, or cancel them), delete it with pg-boss's `deleteQueue('<name>')` from a one-off script, and restart a runner: it creates the queue with the new policy.

## A schedule runs that no job defines

The runner removes every schedule no job defines when it starts. During a rolling deploy an older runner may add one back until it stops.

## The lookup

- `vendor bindings read failed; keeping the last bindings`: the database didn't answer. Processes go on with the bindings they had and retry every 5 seconds.
- `vendor binding refused; keeping the last good one`: a row breaks the binding rules (two live adapters, the active one not live, `auto` on `carrier.numbers` or `payments`). Fix the row; the database's own checks catch most of these.
- `vendor binding names an active adapter this build does not code`: the binding was switched to an adapter this build lacks, usually during a rollout. Switch back, or finish the deploy.
- A switch takes up to 5 seconds plus one read to reach every process; no restart is needed.

## The relay: events are late

`events.relay` carries every module's outbox to its consumers. It runs when an outbox is written (the runner LISTENs on `voice_outbox`), once when a runner starts, and every 5 seconds. Where each consumer is, per module, as `voice_jobs`: `SELECT * FROM voice.relay_cursors;`. It reads only rows whose transaction is below the oldest one still running, so a transaction left open anywhere in the cluster holds every event behind it: `SELECT pid, xact_start, state, query FROM pg_stat_activity WHERE backend_xid IS NOT NULL ORDER BY xact_start;`. A consumer that fails is held alone, at its event, while it waits for the next attempt (2 s, doubling to 5 minutes): `SELECT consumer, event_id, attempts, next_attempt_at, last_error FROM voice.relay_attempts;`, and the runner's log has a `relay: a consumer failed` line per attempt. Unpublished rows pile up in its module's outbox until it passes them.

## The relay dead-lettered an event

After 10 failed attempts the relay puts the event in `voice.relay_dead_letters` (consumer, event, module, type, organization, last error), logs `relay: dead-lettered an event`, and the consumer goes on with the next. It also queues `events.replay_dead_letter` for it, 5 minutes on; that job tries the event once more (and twice after), and if it still fails, the job is dead-lettered and `job.dead` names it. List them with `GET /v1/ops/jobs/dead-letters` (filter by `status` and `consumer`; it shows the error, never the event's payload). Fix the cause, then replay one with `POST /v1/ops/jobs/dead-letters/{consumer}/{event_id}/replay`, which queues `events.replay_dead_letter` for it at once (202), or `POST /v1/ops/jobs/{id}/retry` on a dead-lettered replay job. A replay skips the event as stale when the consumer has since applied a newer version of the same aggregate. To give up on one: `POST /v1/ops/jobs/dead-letters/{consumer}/{event_id}/discard`. Both answer 409 for a dead letter already replayed or discarded, and both are in the operator log. The outbox keeps a dead-lettered event, however old, until it is replayed or discarded. Without the API, as `voice_jobs`: `SELECT consumer, event_id, event_type, org_id, attempts, last_error, dead_at FROM voice.relay_dead_letters WHERE status = 'dead';`, `replayDeadLetter({ consumers, job, consumer, eventId })` and `discardDeadLetter(db, consumer, eventId)`; never paste the event's payload anywhere.
