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
