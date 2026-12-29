# Runbook: a dead man's switch fired

**Page:** `[DevResponse Voice] switch:<name>` (rule `dead_mans_switch`, modules/ops/observability `src/rules.ts`). Design 13.4 "Dead man's switches"; contracts `DEAD_MANS_SWITCHES`.

## What fired

Work that should run all the time stopped, or fell behind. Each switch's owner reports it after the work it watches (packages/db `reportDeadMansSwitch`); the evaluator, in one runner copy, reads every report each minute. A switch fires when:

- its last report is older than its `staleAfterMs`: the work stopped (or can't reach the database);
- or its report's age is past its `maxAgeMs`: the work runs but the oldest thing waiting is too old;
- or it never reported, once the evaluator has run for its `staleAfterMs` on this database.

The page says which, and since when. It resolves after its condition has been false for 5 minutes in a row, with a second page under the same subject.

## What callers notice

Depends on the switch, below. Most are invisible to callers at first; `job_queue` and `lease_sweeper` can reach calls within minutes.

## First checks, for every switch

1. Read the switches as `voice_ops_platform`: `select name, age_ms, reported_at, now() - reported_at as since from ops.dead_mans_switches order by name;` (or `GET /v1/ops/health`).
2. Is the runner up? `GET /v1/ops/health` lists the copies and when each was last seen. No runner copy: see "a deploy is stuck" in [the index](README.md).
3. Is the database reachable and not full? A report that can't be saved leaves the switch to go stale, by design.
4. Is this environment meant to run the switch? Local runs, CI and a staging without backups list the switches they don't run in `OBSERVABILITY_SWITCHES_OFF` (`wal_archive`, `backups`); the evaluator leaves them out.

## Job queue

`job_queue` (W1-OPS): pg-boss's queue age, the wait of the oldest job ready to run across queues. Stale after 5 minutes; fires past 10 minutes of waiting.

- **Callers notice:** texts, emails, the safety net's imports and document processing run late; calls themselves are not queued.
- **Checks:** `GET /v1/ops/jobs` and the jobs runbook ([packages/jobs/runbook.md](../../packages/jobs/runbook.md)). A stale report means the evaluator itself isn't running: see [the heartbeat runbook](heartbeat-quiet.md). An old age with runner copies up means workers are stuck or too few: look for a job running past its time in the runner's log, then restart the runner.
- **Confirm:** the age drops under 10 minutes in `ops.dead_mans_switches`.

## Lease sweeper

`lease_sweeper` (W1-RUN): a beat after each runner copy's sweep of call leases. Stale after 5 minutes.

- **Callers notice:** a call whose runner copy died is not picked up by another, so it can lose its tools, transcript or hang-up.
- **Checks and fix:** [modules/calls/runner/runbook.md, "The lease_sweeper switch went stale"](../../modules/calls/runner/runbook.md#the-lease_sweeper-switch-went-stale).

## WAL archive

`wal_archive` (W1-OPS): the age of WAL-G's last archived segment (`pg_stat_archiver.last_archived_time`). Stale after 5 minutes; fires past 5 minutes of age.

- **Callers notice:** nothing now. A restore can't reach the minutes not archived: the point-in-time window is shrinking.
- **Checks:** in the Postgres service's log, `archive_command` failures (WAL-G, R2 credentials, the bucket). `select * from pg_stat_archiver;` shows `failed_count` and `last_failed_time`. Fix in [infra/runbook.md, "Backups"](../../infra/runbook.md#backups-44-77).
- **Confirm:** `last_archived_time` is within a minute (`archive_timeout` is 1 minute).

## Safety net map

`safety_net_map` (W1-SAFE): the age of the oldest Twilio account's map confirmed at Twilio. Stale after 5 minutes; fires past 10 minutes.

- **Callers notice:** if Voice goes down now, the safety net may forward a number to an old backup, or take a voicemail where it should forward.
- **Checks and fix:** [modules/calls/safety-net/runbook.md, "The map is stale"](../../modules/calls/safety-net/runbook.md#the-map-is-stale).

## Search outbox

`search_outbox` (W1-KNOW): the age of the search index outbox's oldest row. Stale after 5 minutes; fires past 15 minutes.

- **Callers notice:** an external search index answers with old knowledge; deleted documents can still be found there.
- **Checks and fix:** [modules/knowledge/service/runbook.md, "A dead man's switch pages"](../../modules/knowledge/service/runbook.md#a-dead-mans-switch-pages).

## Queued document

`queued_document` (W1-KNOW): the wait of the oldest document queued for processing. Stale after 5 minutes; fires past 30 minutes.

- **Callers notice:** the agent doesn't know what was uploaded; staff see documents stuck in processing.
- **Checks and fix:** [modules/knowledge/service/runbook.md, "A dead man's switch pages"](../../modules/knowledge/service/runbook.md#a-dead-mans-switch-pages); the parser's own runbook if documents fail ([modules/knowledge/parser/runbook.md](../../modules/knowledge/parser/runbook.md)).

## Storage reconciler

`storage_reconciler` (W1-KNOW): a beat after the daily drift job ran for every organization. Fires after 26 hours without one.

- **Callers notice:** nothing. Orphaned files and missing objects go unnoticed.
- **Checks and fix:** [modules/knowledge/service/runbook.md, "A dead man's switch pages"](../../modules/knowledge/service/runbook.md#a-dead-mans-switch-pages).

## Backups

`backups` (W1-INFRA): the age of the oldest base backup kept, after each daily backup and its delete. Fires after 26 hours without a report, or when the oldest kept is past 32 days.

- **Callers notice:** nothing now. A restore may be impossible, or older than 30 days of data may be kept.
- **Checks and fix:** [infra/runbook.md, "Alert: the backups dead man's switch"](../../infra/runbook.md#alert-the-backups-dead-mans-switch-134).

## Who to tell

Nobody outside, unless callers were affected (then the incident steps in [the index](README.md)). Note the cause in the on-call log.
