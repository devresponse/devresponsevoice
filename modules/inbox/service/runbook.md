# Runbook: the unified inbox

## A message, call or chat is missing from the inbox

The inbox shows what the relay has applied. Check `inbox.projection_state` (platform): the source
module's `last_occurred_at` should be recent and `events_applied` growing. If it lags, the relay job
(`events.relay`) is behind or a consumer keeps failing: its log line "relay: skipped an event a
consumer keeps failing" names the event and the error (after 5 failures the event is skipped, so a
skipped item only comes back with the record's next event or a module's re-emit). Check the item with
`select * from inbox.items where source_module = … and source_id = …` as the organization.

## A conversation shows the wrong counts, preview or "needs action"

Run the rebuild for the organization: send job `inbox.rebuild` with `{ "orgId": "<org>" }` (or `null`
for all). It recomputes every conversation's summary from its items and drops empty ones; the run is in
`inbox.rebuilds` with its counts. It does not replay the channels: an item that is itself wrong needs
the source module to emit its record again.

## Snoozed conversations don't come back

`inbox.unsnooze` runs every minute as the platform. Look for its job failures; a conversation with
`status = 'snoozed'` and `snoozed_until` in the past is due and goes at the next run.

## A reply from the inbox never went out

The inbox only emits `inbox.reply.requested.v1`; the channel's consumer sends it. Look for the event in
`inbox.outbox`, then the channel's consumer (chat: `chat_inbox_replies`). A reply the channel refused
shows in the conversation as "A reply could not be sent: …" (`<module>.reply.failed.v1`).

## Closing a conversation didn't mark its messages handled

`inbox.conversation.closed.v1` lists the waiting requests; calls/messages' `calls_inbox_closed`
marks each handled (and emits its handled event, which clears `needs_action` here). A message already
gone or handled is skipped.

## inbox.items rows land in the default partition

`inbox.partitions` (daily, 02:17 UTC) creates this month's and the next three months' partitions. If it
failed for long, rows go to `inbox.items_default`, and creating that month's partition then fails until
those rows are moved: move them out (as the database owner), then run `select inbox.ensure_partitions()`.
