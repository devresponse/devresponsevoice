# Questions: call tasks (W2-TASK)

Questions the design and the contracts didn't answer, with the reading this package took (AGENTS.md rule 9).

### Q1. Where are the claim's time and the call that set the agent's outcome kept?

**Contracts.** `CallTask.lastAttemptAt` is "when the last attempt that placed a call was started (claimed)", a retry is due at least 4 hours "after the attempt started", and the agent's outcome counts only for the call that set it (finishAttempt). SCHEMA.md's `call_tasks` has no column for the claim of the attempt in progress, nor for the call that set `agent_outcome`.

**Reading.** Two columns of this package's own beyond the spec: `claimed_at` (set by startAttempt, cleared by finishAttempt) and `agent_call_id` (set by setOutcome, cleared by startAttempt and finishAttempt). `last_attempt_at` keeps its meaning: it changes only when an attempt that placed a call finishes. **For the integrator:** add both to SCHEMA.md after the merge (`bun run spec:drift`).

### Q2. Extra checks and an index on `call_tasks`

**Reading.** Beyond the spec, the migration checks the status values, that `next_attempt_at` is set exactly while `scheduled` (the spec's note), that the claim, the agent's outcome and its call are set only while `in_progress`, a non-empty goal, and that `subject_ref` is an object. It adds `INDEX (org_id, created_at DESC, id DESC)` for `GET /v1/call-tasks` without a status. **For the integrator** with Q1.

### Q3. Which changes emit `call_task.updated`?

**Brief.** "whenever a task is made or its status, attempts or next attempt change, a held callback included".

**Reading.** Made (held or scheduled), claimed (`in_progress`), finished (always a new status) and cancelled. setTaskOutcome changes none of the three and emits nothing; answering an already cancelled task, or a retried finish, unchanged emits nothing. A skipped attempt emits `call_task.skipped` first and `call_task.updated` second; reaching `done` emits `call_task.updated` first and `call_task.completed` second, with `call_id` null when no call was placed (a task ended by failed routes).

### Q4. What mayCall does the service take?

**Brief.** "the shape of the fake's `FakeTaskMayCall`, defined in your own package: `(tx, task: MayCallTask, now: Date) => Promise<MayCallResult>`".

**Reading.** `TaskMayCall` accepts a plain or a promised answer, as `FakeTaskMayCall` does, so W2-RULES's synchronous mayCall fits without a wrapper. `outboundDisabledMayCall` is the Wave 1 stand-in. A callback asks mayCall only while auto-callback is on, as the fake does: with it off the callback is the staff's whatever mayCall says.

### Q5. Who sees held callbacks?

**Contracts.** The `call_tasks` route group needs `voice.outbound.manage` to read as well as to write (permissions.ts). Design 20.5 calls `GET /v1/call-tasks?status=held` "the staff's view" of held callbacks.

**Reading.** As declared: only people with `voice.outbound.manage` list or cancel held callbacks. Staff who read messages (`voice.calls.read`) see the callback on the message (`callback: staff_will_call`, `callback_task_id`) but can't list or close the task. **For Yuri, through the integrator:** whether reading tasks should also be allowed with `voice.calls.read`, which would be a contracts change.

**Decided** (Yuri, 9 December 2026, item 9 of the open decisions after Wave 1): `voice.calls.read` lists and reads call tasks; cancelling one stays with `voice.outbound.manage`. The integrator changes the `call_tasks` group's read permission in the contracts and the design; the routes need no change of their own. Built as contracts `CALL_TASKS_READ`: `voice.outbound.manage`, `voice.calls.read` or `voice.calls.manage`, the last because it reads messages too (contracts Q42); `test/api.test.ts` checks that a reader lists and reads tasks and is refused a cancel.

### Q6. What does `POST /v1/call-tasks` answer before `tasks` is wired?

**Reading.** The route asks `domain(services, 'tasks')`, so it uses the mayCall the server wired, and answers a logged 500 (`ServiceNotWiredError`) until the integrator wires `createTaskService`. The other three routes read and write the table directly and work as soon as the router is discovered; cancel emits through `domain(services, 'events')`.

### Q7. When did a task close, for the purge?

**Decided** (Yuri, 9 December 2026; briefs Q43): closed tasks are kept for the organization's transcript retention, "counted from when it closed". `call_tasks` has no close time of its own.

**Reading.** `updated_at`. Every change that closes a task (finishAttempt, cancel) is an UPDATE, and the `voice_touch_updated_at` trigger stamps it with the database's time. A closed task never changes again: setOutcome and startAttempt refuse it, a retried finish and a second cancel answer it unchanged without writing, and nothing else updates a closed row. So its `updated_at` is when it closed. The purge compares it with the service's clock (`services.now`), which in production is the same wall clock; with no transcript retention set, the cutoff is 1 calendar year before now, counted by the database as W1-API's purge counts transcripts. If a later change ever writes to a closed task (an operator's fix by hand, a migration that updates rows), that restarts its retention: a conservative error, keeping the task longer, never shorter. A `closed_at` column would remove that, at the cost of a migration and a spec change.
