# Runbook: call runner

## A call was answered but no runner follows it

Call setup hands the call over by writing its `call_state` row (QUESTIONS.md Q2). As the platform:

```sql
select call_id, org_id, holder, epoch, lease_until from call_state where call_id = $1;
```

- No row: the hand-over never committed. Look in call setup's logs for the call.
- `holder` null: no runner has claimed it yet. Check that at least one runner copy is up and not draining.

## A transfer or a hang-up the agent asked for doesn't happen

The tools write `call_commands` rows; the runner that holds the call carries them out in order once the agent stops speaking.

```sql
select id, kind, status, created_at, handled_at from call_commands where call_id = $1 order by created_at;
```

A `queued` command that stays queued means no runner holds the call (above). transferCall refuses with `conflict` while an earlier transfer or end is `queued` or `running`.

## A runner copy crashed

Nothing to do: its leases lapse within 8 s and the other copies take its calls and follow them again (9.3; QUESTIONS.md Q4). Calls keep talking at the engine meanwhile, because the audio never passes through Voice. To see who holds what:

```sql
select holder, count(*), min(lease_until) from call_state group by holder;
```

A holder whose `lease_until` is in the past and stays there means no copy is sweeping: check that a runner copy is up and not draining.

## Deploying runners

A copy that gets SIGTERM drains: it takes no new calls, keeps its calls to their end, and exits once it holds none. That can take up to the plan's call limit (30 minutes by default), so the host must keep an old copy for that long (9.3). The new copies take every new call meanwhile.

## A call can't be followed

The log line "the call's engine credential is gone" means the organization removed the credential the call started with (QUESTIONS.md Q12). The call still runs at its engine. End it there through the engine's console if it must stop before the caller hangs up, then:

```sql
update calls set ended_at = now(), status = 'ended', outcome = 'completed' where id = $1;
delete from call_state where call_id = $1;
```

## A recording or a summary is missing

- `calls.recording` sends itself again while the engine still prepares the recording, and gives up a day after the call (log "still not ready a day after the call"). "does not start as its declared type" means the engine served something that wasn't audio of the type it declared: nothing was stored. Retry the job by ID once the engine is fixed.
- `calls.summary` writes nothing for a call with no turns, and never replaces a summary. A failing `llm.jobs` model fails the job, which pg-boss retries; the failover moves new work to the fallback model.

## The lease_sweeper switch went stale

Each runner copy reports `lease_sweeper` after a sweep that reached the database, at most once a minute. A stale switch means no runner copy is sweeping: every copy is down, draining, or can't reach the database. Calls handed over now go unfollowed (see the first section). Check that a runner copy is up and not draining, and look for `the sweep failed` in its logs.
