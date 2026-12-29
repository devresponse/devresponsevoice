# modules/appointments/service

`@devresponse/voice-appointments` (W1-APPT; design 2.1, 7.5, 10.3 to 10.5): the appointments module. It owns the service catalogue (`appointments.services`), availability rules, appointments and the changes that wait for the staff; implements the contracts' `AppointmentService`; sends the staff email after a call; and serves `/v1/appointments`, `/v1/services`, `/v1/staff` and `/v1/availability-rules`. Messages and caller verification moved to the calls module (`modules/calls/messages`, `@devresponse/voice-calls-messages`).

## What's here

| Path | What |
| --- | --- |
| `src/appointments.ts` | `PostgresAppointmentService`: findOpenings, bookAppointment, findMyAppointment, changeAppointment, `get`, `changeRequests`, with the `appointment.*` events |
| `src/routes.ts`, `src/appointment-api.ts` | `GET`, `POST /v1/appointments`, `GET`, `PATCH`, `DELETE /v1/appointments/{id}` (with `change_requests`; `reminder_call: true` needs `voice.outbound.manage` and is refused under `DR-Act-As`) |
| `src/services.ts`, `src/service-routes.ts` | The service catalogue (`ServiceStore`) and `/v1/services` (moved from the knowledge package, the API unchanged); every change emits `appointments.service.created.v1`, `.updated.v1` or `.deleted.v1` with `{ service_id, service }`, `service` being what `GET /v1/services/{id}` answers |
| `src/staff-emails.ts`, `src/jobs.ts` | The staff email after a call (`appointments.staff_email`), what it has told kept in `calls.staff_notices` |
| `src/consumers.ts` | `appointments_call_messages` (on `calls.callback.requested.v1`, queues the call's staff email) and `appointments_call_deleted` (on `calls.call.deleted.v1`, forgets the call: appointments keep their row with no source, the changes and tool changes it left go) |
| `src/core-staff.ts` | The staff are the core module's (`core.staff`): the only code here that writes them, each function a nested `inModule(tx, 'core', …)` |
| `src/call-notices.ts` | The calls module's rows the staff email reads and writes (`calls.calls`, `calls.callback_requests`, `calls.staff_notices`), each function a nested `inModule(tx, 'calls', …)` |
| `src/db.ts` | `scoped` (runs as the appointments module) and `apptDb` |
| `src/slots.ts` | Slots from availability rules, and the opaque slot IDs |
| `src/time.ts` | Wall-clock time in the organization's zone: the one place local times become instants (contracts Q22) |
| `src/availability.ts` | Staff (in `core.staff`) and availability rules: adding, changing and removing them |
| `src/staff-api.ts` | `GET`, `POST /v1/staff` and `/v1/availability-rules`, and `GET`, `PATCH`, `DELETE` on one (Facts group, `voice.agents.manage`; creation order; a rule's `ends` of 00:00 is midnight at the end of `day`; QUESTIONS.md Q20) |
| `src/deps.ts` | The other packages' services this one reads, resolved from `Services` when a method runs: opening hours and closures from `knowledge.openingHours` |
| tables | `appointments.services`, `appointments.availability_rules`, `appointments.appointments`, `appointments.change_requests`, `appointments.tool_changes` (`db/migrations/20261229000600_appointments_baseline.sql`) |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## Wiring

```ts
import { createAppointmentService } from '@devresponse/voice-appointments';

services.domains.appointments = createAppointmentService(services);
```

The service reads `knowledge`, `contacts`, `verification`, `tasks` and `events` from `services` each time a method runs (`domain(services, key)`), so it may be built before they are wired, and it and `verification` may read each other. Routes, jobs, consumers and the runbook are found by the server's discovery.

## Rules it keeps

- **Every query runs as the module that owns its table**: `appointments.*` inside `scoped`, `core.staff` in core-staff.ts, the calls rows in call-notices.ts. No statement touches two modules' schemas, other than reading `core`.
- **Time** (contracts Q22). Slots are wall-clock times in `core.orgs.timezone`. A slot starts and ends on its date, contains no clock change, and neither starts nor ends at a time the clocks skip or repeat: one that breaks the rule is left out, never moved. Instants are stored as `timestamptz`.
- **Slots are never promised twice** (Q137). A live appointment holds its slot through `slot_key`, under a partial unique index; bookings for a staff member also take that staff member's transaction lock, and a slot of theirs is taken while any of their live appointments overlaps it (QUESTIONS.md Q7).
- **Closures close the openings** (QUESTIONS.md Q5).
- **Changes that wait for the staff** are stored in `appointments.change_requests`, raise `appointment.change_requested` and `appointments.change.requested.v1`, and leave the appointment as it was (Q241).
- **Events.** Each booking emits `appointments.appointment.booked.v1`, each change `appointments.appointment.updated.v1`, in the same transaction, beside the public `appointment.*` events.
- **Staff emails** (10.4; QUESTIONS.md Q18). Each booking or change a call makes queues `appointments.staff_email` in its own transaction, and each message taken on a call queues it through the consumer `appointments_call_messages`; the job waits for the call to end and emails each call reader, one mail each so no reader sees the others, what is new, with a link and none of the caller's details. Jobs carry IDs only. The voicemail email is the calls module's (`calls.voicemail_email`).
- **Retries.** Booking the same slot again on the same call answers the same appointment; repeating a change on the same call answers the first result (`appointments.tool_changes`).

## Tests

`test/contract.test.ts` runs the contracts' `appointmentServiceContract`; `test/time-zones.test.ts` books across both clock changes in Toronto and Adelaide, and in Tokyo and Kolkata; `test/openings.test.ts` covers rules, closures, staff and events; `test/appointments-api.test.ts` and `test/services.test.ts` the routes; `test/events.test.ts` the module events and consumers; `test/isolation.test.ts` checks every table's row-level security. They need Postgres 18 (packages/db README, "Testing").
