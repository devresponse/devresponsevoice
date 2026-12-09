# packages/outbound/tasks

`@devresponse/voice-outbound-tasks` (W2-TASK; design 9.2, 10.3, 10.4, 11.1, 11.2): call tasks. Every outbound call runs for one (L-5): a task an owner makes through `POST /v1/call-tasks`, a booking reminder (Wave 2), a campaign's (W5-CAMP), or the callback a caller asks for on a call (OUT-8), which `takeMessage` makes through `createCallback`.

| Path | What |
| --- | --- |
| `migrations/` | `call_tasks` (packages/db SCHEMA.md, plus the two columns of QUESTIONS.md Q1), with forced row-level security |
| `src/service.ts` | `PostgresTaskService`, the contracts' `TaskService`, plus `cancel`; `TaskMayCall`, and `outboundDisabledMayCall`, the Wave 1 stand-in |
| `src/api.ts` | The task as the API answers it, one task and the list, with cursor paging |
| `src/routes.ts` | `POST /v1/call-tasks`, `GET /v1/call-tasks`, `GET /v1/call-tasks/{id}`, `POST /v1/call-tasks/{id}/cancel` |
| `src/deps.ts` | What the service reads from other packages, through `domain(services, key)` when a method runs |
| `src/factories.ts` | `createTaskService(services, { callbackDelaySeconds, mayCall })` |
| `src/purge.ts`, `src/jobs.ts` | `call_tasks.purge`, nightly at 03:43 UTC: deletes closed tasks past each organization's transcript retention |
| `src/tables.ts` | Kysely types of `call_tasks` |

## Wiring

```ts
import { createTaskService, outboundDisabledMayCall } from '@devresponse/voice-outbound-tasks';

domains.tasks = createTaskService(services, {
  callbackDelaySeconds: 900, // contracts Q111
  mayCall: outboundDisabledMayCall, // Wave 1 (briefs Q38); W2-DIAL's gatherer over W2-RULES's mayCall from Wave 2
});
```

The service reads `contacts` (W1-API), `messages` and `appointments` (W1-APPT), `consent` (W2-CONS) and `events` (W1-EVT) from `services` when a method runs, so the order of wiring doesn't matter: `messages` calls `tasks` from `takeMessage`, and `tasks` reads `messages`. Until `consent` is wired, only setTaskOutcome's `opted_out` needs it, and no call runs for a task in Wave 1.

## Routes

- `POST /v1/call-tasks` calls `domain(services, 'tasks').create`, so it asks the mayCall the server wired. A standing reason answers 422 `not_callable` with that `reason`; in Wave 1 always `outbound_disabled`.
- `GET /v1/call-tasks`: newest first, filtered by `status` and `campaign_id`, with cursor paging. Staff see held callbacks with `status=held`.
- `GET /v1/call-tasks/{id}`: 404 when it doesn't exist or is another organization's.
- `POST /v1/call-tasks/{id}/cancel`: a `held` or `scheduled` task becomes `cancelled`; a `cancelled` one answers unchanged; any other status is a 409. Staff acting for an organization may cancel (contracts Q242); every other write under `DR-Act-As` is refused by the scope check.

## What it does

- **mayCall.** `create` and `createCallback` ask the `mayCall` they were given before storing a task (contracts Q113, Q160, Q231). A standing reason (`MayCallStandingReasonSchema`) makes no task through `create`, and holds a callback; a refusal with no next time holds a callback too. Any other answer is left to the dialer.
- **Wave 1.** With `outboundDisabledMayCall`, every callback is `held` for the staff (`staff_will_call`), and `create` answers `{ created: false, reason: 'outbound_disabled' }`. Nothing dials.
- **Attempts.** `startAttempt` claims a due task in one statement, so of concurrent claims exactly one wins; `finishAttempt` locks the row. Retries are at least `OUTBOUND_RETRIES.MIN_GAP_MS` after the claim, at most `OUTBOUND_CAPS.ATTEMPTS_PER_TASK` calls, and `ROUTE_FAILED_SKIPS_PER_TASK` failed-route skips.
- **Erasing a person** (12; contracts Q273): `eraseContact` locks the contact's tasks and refuses with `conflict` while one is `in_progress`. Otherwise it announces each open one (`held`, `scheduled`) as cancelled, as `POST /v1/call-tasks/{id}/cancel` does, then deletes every task the contact has, the closed ones included. W1-API's `DELETE /v1/contacts/{id}` calls it in the step that erases a person, before production.
- **Events**, in the change's transaction: `call_task.updated` when a task is made (held included) or its status, attempts or next attempt change; `call_task.skipped` for each skipped attempt, before its `updated`; `call_task.completed` when a task reaches `done`, after its `updated`.
- **Retention** (briefs Q43, decided by Yuri): `call_tasks.purge` runs nightly at 03:43 UTC and deletes tasks that are `done`, `expired`, `not_callable` or `cancelled` once their organization's transcript retention (`orgs.transcript_retention_days`, else 1 calendar year) has passed since they closed, counted from `updated_at` (QUESTIONS.md Q7). Open tasks (`held`, `scheduled`, `in_progress`) are never purged, so a held callback stays until staff cancel it. A message keeps its `callback_task_id`, which has no foreign key: after the purge it names a task that answers 404, and the message stays.

## Tests

`bun test packages/outbound/tasks` and `node toolchain/testing/src/run-node.ts packages/outbound/tasks`, with `DATABASE_URL` (packages/db README, "Testing"). `test/contract.test.ts` runs the contracts' `taskServiceContract` with every feature; `test/service.test.ts` covers the Wave 1 stand-in, the events, cancel and tenant isolation; `test/purge.test.ts` the nightly purge.
