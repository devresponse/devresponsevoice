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
