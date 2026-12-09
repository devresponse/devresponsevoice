# W2-TASK: Call tasks

Wave 2, with its held-callback half started early in Wave 1 for the pilot (design 20.5, "Start with Wave 1, for the pilot"): `call_tasks`, the `TaskService` that `takeMessage` creates callbacks through, and the staff's view of them. Until outbound is released, every callback is held for the staff (`staff_will_call`). Ready: Wave 0 is merged, Check 0 passed, and what this package reads is merged: contacts (W1-API), messages and appointments (W1-APPT, whose `takeMessage` already calls `createCallback` and keeps the message as `not_arranged` while no task service is wired) and events (W1-EVT). The call-task schemas of `/v1` and the table in the schema spec were corrected for this brief (`QUESTIONS.md` Q40). Card: design section 20.5.

```text
You are building work package W2-TASK "Call tasks" for DevResponse Voice, the part the pilot
needs first: held callbacks.
Repository: devresponse/devresponsevoice. Branch: wp/w2-task-<slug>, from main, one per pull request.
Read first: AGENTS.md; packages/contracts/README.md, then in packages/contracts only the files
and QUESTIONS.md entries listed under "The contracts W2-TASK reads" in docs/briefs/W2-TASK.md; and
design sections 2.2 and 10.4 ("Call tasks", "Act as an organization" and the example of creating a
call task), with the paragraph after the table in 10.3 (callbacks) and 11.1, which the callback's
consent basis needs, in docs/design/devresponse-voice-design.md. Read nothing else of the design
unless a question forces you to.
You own: packages/outbound/tasks/. Write nowhere else. Need a contract change? Open a contract
change request.
Build: the `call_tasks` table; the TaskService, whole, as its contract suite defines it (tasks made
by owners, callbacks made by takeMessage, the attempts the dialer will start and finish, retries and
expiry, setTaskOutcome); the endpoints POST/GET /v1/call-tasks, GET /v1/call-tasks/{id} and
POST /v1/call-tasks/{id}/cancel; the call_task events. mayCall reaches the service as a function
the integrator passes in; in Wave 1 it answers that outbound is off, so every callback is held for
the staff and nothing dials.
Done when: taskServiceContract passes on Bun and Node 24 against Postgres with every feature
(contacts, cancel, campaigns); a callback asked for on a call is stored, held for the staff and
listed; one organization never reads or changes another's tasks; plus the definition of done in
AGENTS.md.
Use only the fakes in packages/contracts for vendors and other domains.
Record anything the design doesn't answer in packages/outbound/tasks/QUESTIONS.md, choose the most
conservative reading, and flag it in the pull request.
```

## The contracts W2-TASK reads

Paths are in `packages/contracts/`. Don't read the rest of the package: it is about 60,000 lines.

| Read | For |
| --- | --- |
| `README.md` | How the package is laid out, and how a fake and a suite are used in a test |
| `src/domains/tasks.ts` | The interface you implement, with every rule: what `create` refuses and in which order, when a callback is held, how an attempt ends |
| `src/suites/tasks.ts` with `src/suites/instance.ts` | The suite you pass, its driver and its features (`contacts`, `cancel`, `campaigns`) |
| `src/fakes/tasks.ts` | The reference implementation, and `FakeTaskMayCall`, the shape of the mayCall your service is given |
| `MayCallTask`, `MayCallResult` and `MayCallStandingReasonSchema` in `src/domains/rules.ts` | What mayCall reads of a task, and which of its answers stop a task from being made or hold a callback |
| `ConsentService.recordFromCall` and `history` in `src/domains/consent.ts`; `FakeConsentService` in `src/fakes/consent.ts` | setTaskOutcome's `opted_out`, recorded as "stop calling me" |
| `ContactService` in `src/domains/contacts.ts`; `FakeContactService` in `src/fakes/contacts.ts` | The task's contact, and the contact a callback makes for a number the organization doesn't know |
| `MessageService.get` in `src/domains/messages.ts` and `AppointmentService.get` in `src/domains/appointments.ts`, with their fakes | A task's subject |
| `SetTaskOutcomeInputSchema`, `TaskOutcomeSchema`, `OutboundPurposeSchema` and `MessageCallback` in `src/tools.ts` | setTaskOutcome's input and the outcomes |
| `call_task.updated`, `call_task.skipped` and `call_task.completed` in `src/events.ts` | The events |
| `OUTBOUND_CAPS` and `OUTBOUND_RETRIES` in `src/constants.ts` | The 3 attempts, the 4-hour gap and the limit on failed routes |
| `QUESTIONS.md` entries Q18, Q20, Q23, Q111 to Q115, Q160, Q163, Q193, Q231, Q232, Q234 and Q242 | Callbacks and what the agent promises, the agent's outcomes, transfers, timing, statuses, which checks refuse a new task, the window, failed routes, what `create` checks, cancelling, paused organizations, held callbacks, a message whose callback couldn't be made, and what staff acting for an organization may do |

## Notes for this repository as it is today

- **Several pull requests.** One branch per pull request, each `wp/w2-task-<slug>` (AGENTS.md rule 8). A suggested order: the table and the service, passing the suite; then the routes and the events.
- **The folder doesn't exist yet.** `packages/outbound/tasks/` is `@devresponse/voice-outbound-tasks`, a domain package, which may import the contracts, `packages/core`, `packages/db`, the API kit, `packages/jobs` and the test API (`workspace-layout.json`). Read the READMEs of `packages/core`, `packages/db`, `packages/api-kit` and `packages/jobs`, not their sources.
- **What waits for Wave 2** (`QUESTIONS.md` Q38). Build the whole service now: the suite defines every method, and the attempt methods are changes to your own rows that nothing calls until the dialer (W2-DIAL) exists. Booking reminders (the tasks made from W1-APPT's appointments with `reminder_call`), the dialer and the inputs it gathers for mayCall come in Wave 2.
- **mayCall.** `create` and `createCallback` ask mayCall before storing a task (contracts Q113, Q160, Q231). Take it as a factory option with the shape of the fake's `FakeTaskMayCall`, defined in your own package: `(tx, task: MayCallTask, now: Date) => Promise<MayCallResult>`. Only a standing reason (`MayCallStandingReasonSchema`) changes what the service does. Your test harness passes a stub that answers what the suite's `setMayCallAnswer` set. In Wave 1 the server passes a stand-in that answers `{ allow: false, reason: 'outbound_disabled', nextAttemptAt: null }` for every task, which is what the rules engine would answer anyway, since nothing sets `orgs.outbound_enabled_at` before Wave 2. So every callback is `held` and its message says `staff_will_call`, and `POST /v1/call-tasks` answers 422. In Wave 2 the integrator passes the dialer's gatherer over W2-RULES's mayCall instead, with no change to your package.
- **The service and its wiring.** Export a factory, such as `createTaskService(services, { callbackDelaySeconds, mayCall })`, that the integrator wires as `domains.tasks` with `callbackDelaySeconds` 900 (contracts Q111). Read the other services when a method runs, with `domain(services, key)`: `contacts` (W1-API), `messages` and `appointments` (W1-APPT), `consent` (W2-CONS, built beside you) and `events` (W1-EVT). Never construct them: the message service calls yours from `takeMessage`, so the two need each other, and the server builds each once. `orgs.auto_callback` is read from the organization's own row in its transaction. Times come from `services.now`, never the database's clock. Your test harness passes fakes; the suite's `recordPreference` and `consentHistory` go to the consent service you give it.
- **Your table.** `call_tasks` is in the schema spec (`packages/db/SCHEMA.md`, "W2"): create it in your own migration as the spec gives it, with forced row-level security (`voice_org_table`, packages/db README). `campaign_id` has no foreign key until W5-CAMP creates `campaigns` (contracts Q163: the suite's `seedCampaign` may answer any `cmp_` ID, and until then only the purpose `selling` makes a task selling). The contact's foreign key has no action on delete (`QUESTIONS.md` Q41). Migrations are named `<UTC timestamp>_outbound-tasks_<what>.sql` (AGENTS.md rule 5), later than the latest on `main`. Tables beyond the spec need the integrator to add them to `SCHEMA.md` after the merge.
- **The routes** (`packages/api-kit/src/catalog/v1/outbound.ts`; your `routes.ts` exports an `OpenAPIHono` on the catalog's own route objects, as the other packages' do):
  - `POST /v1/call-tasks`: `create`. When it answers `{ created: false, reason }`, throw the API kit's `new ApiProblem('not_callable', { reason })`, a 422 whose body carries `reason` (design 10.4's example; core `API_PROBLEM_CODES`). The service's refusals become 404 and 422 as usual. The API kit handles `Idempotency-Key`.
  - `GET /v1/call-tasks`: newest first, filtered by `status` and `campaign_id`, paged with the API kit's cursor paging. Staff see held callbacks with `status=held`.
  - `GET /v1/call-tasks/{id}`: 404 when it doesn't exist or is another organization's.
  - `POST /v1/call-tasks/{id}/cancel`: a `held` or `scheduled` task becomes `cancelled` (the suite's `cancelTask` does the same). A `cancelled` one answers unchanged; `in_progress`, `done`, `expired` and `not_callable` answer 409. Staff close a held callback this way once they have called back themselves (`CallTaskStatusSchema`: "Staff call back themselves; the API can cancel it"). Staff acting for an organization may cancel (contracts Q242); the scope check enforces the rest from the path.
- **The events.** In the same transaction, through `domain(services, 'events')`: `call_task.updated` whenever a task is made or its status, attempts or next attempt change, a held callback included, so the staff's screens update; `call_task.skipped` for each skipped attempt; `call_task.completed` when a task reaches `done`.
- **Not in Wave 1.** No purge of closed tasks: a held callback stays until staff cancel it, and how long closed tasks are kept is an open question for Yuri (`QUESTIONS.md` Q43). No jobs: nothing runs a task on a timer before the dialer.
- **Tenant isolation.** A test proves that one organization can't read, cancel or change another's tasks, through the service and through every route (AGENTS.md "Tenant isolation"). The suite's own isolation tests run against your harness too.
- **Made-up secrets in tests.** Use only fictional numbers (`+1 NPA 555 01xx`), and build any made-up key at run time from short parts.
