# Runbook: events and webhooks

Owner: W1-EVT (`modules/webhooks/service`). Design 8, 10.5, 10.9.

## The live events streams are late or silent

1. **Is a transaction holding the horizon?** The stream sends only events of transactions older than the oldest one still running (10.9 "Ordering"), so one long transaction anywhere in the database holds every stream back. Find it:
   ```sql
   select pid, application_name, state, xact_start, now() - xact_start as age, left(query, 80)
     from pg_stat_activity where backend_xid is not null order by xact_start limit 10;
   ```
   End a stuck one with `select pg_terminate_backend(<pid>);`. The streams catch up on the next poll; nothing is lost.
2. **Are events being written?** `select max(id), max(at) from events;` as the platform.
3. **Edge logs:** `events read failed; retrying` means the edge can't read `events` (database down, or migrations not applied). It retries every second.
4. Clients resume with `Last-Event-ID` up to 24 hours back, so a restart of the edge loses nothing.

## Webhooks are not arriving

1. Look at the endpoint's log: `GET /v1/webhooks/{id}/deliveries` (the customer, or staff with `DR-Act-As`, which is read-only). `last_status_code` null means no HTTP answer: a timeout (10 s), a network error, or a URL refused because its host now resolves to an internal address.
2. **Is the dispatcher running?** `events.webhook_dispatch` runs every 5 seconds on the runner. Due deliveries waiting long:
   ```sql
   select count(*), min(next_attempt_at) from webhooks.deliveries where status = 'pending' and next_attempt_at < now() - interval '1 minute';
   ```
   A count that keeps growing means the runner isn't working jobs (`GET /v1/ops/jobs`).
3. **Key service down:** the log shows `webhook secret unavailable; deferring`. The delivery is tried again a minute later without counting an attempt, so the backoff doesn't grow during the outage; its 72-hour window still runs. Only an unwired key service (`ServiceNotWiredError`) or a database error makes a delivery job throw.
4. After a receiver's outage, failed deliveries are replayed one by one with `POST /v1/webhooks/{id}/deliveries/{delivery_id}/replay`; each gets a fresh 72-hour window.

## The operator's own endpoints

Operator events (`vendor.failover`, `vendor.switched_back`, `job.dead`) go to endpoints with a null `org_id` (QUESTIONS.md Q5). Add one from a shell on the runner, with the real KeyWrapper, using `addOperatorWebhook({ db, keyWrapper }, { url, events })` from `@devresponse/voice-events`; it prints the secret once. Store the secret only in the receiving system's secret store. List with `listOperatorWebhooks`, remove with `removeOperatorWebhook`.

## A signing secret leaked

Create a new endpoint for the same URL (a new secret), switch the receiver to it, then delete the old endpoint. Deleting an endpoint drops its pending deliveries.

## Retention

`events.purge` (every 10 minutes) deletes `events` rows older than 24 hours and finished deliveries older than 30 days. Pending deliveries are kept until they finish or their 72 hours run out.
