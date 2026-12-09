# packages/appointments

`@devresponse/voice-appointments` (W1-APPT; design 2.1, 7.5, 10.3 to 10.5): appointments, messages and caller verification. It implements the contracts' `AppointmentService` and the `/v1/appointments` routes; `MessageService`, `CallerVerification`, the message routes and the staff emails follow in later pull requests.

## What's here

| Path | What |
| --- | --- |
| `src/appointments.ts` | `PostgresAppointmentService`: findOpenings, bookAppointment, findMyAppointment, changeAppointment, `get`, `changeRequests`, with the `appointment.*` events |
| `src/routes.ts`, `src/appointment-api.ts` | `GET`, `POST /v1/appointments`, `GET`, `PATCH`, `DELETE /v1/appointments/{id}` (with `change_requests`; `reminder_call: true` needs `voice.outbound.manage` and is refused under `DR-Act-As`) |
| `src/slots.ts` | Slots from availability rules, and the opaque slot IDs |
| `src/time.ts` | Wall-clock time in the organization's zone: the one place local times become instants (contracts Q22) |
| `src/availability.ts` | Staff and availability rules, written by these functions until routes exist (briefs QUESTIONS.md Q17) |
| `src/deps.ts` | The other packages' services this one reads, resolved from `Services` when a method runs |
| `migrations/` | `staff`, `availability_rules`, `appointments`, `appointment_change_requests`, `appointment_tool_changes` |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## Wiring

```ts
import { createAppointmentService } from '@devresponse/voice-appointments';

services.domains.appointments = createAppointmentService(services);
```

The service reads `knowledge`, `contacts`, `verification`, `tasks` and `events` from `services` each time a method runs (`domain(services, key)`), so it may be built before they are wired, and it and `verification` may read each other.

## Rules it keeps

- **Time** (contracts Q22). Slots are wall-clock times in `orgs.timezone`. A slot starts and ends on its date, contains no clock change, and neither starts nor ends at a time the clocks skip or repeat: one that breaks the rule is left out, never moved. Instants are stored as `timestamptz`.
- **Slots are never promised twice** (Q137). A live appointment holds its slot through `slot_key`, under a partial unique index; bookings for a staff member also take that staff member's transaction lock, and a slot of theirs is taken while any of their live appointments overlaps it (QUESTIONS.md Q7).
- **Closures close the openings** (QUESTIONS.md Q5).
- **Changes that wait for the staff** are stored in `appointment_change_requests`, raise `appointment.change_requested`, and leave the appointment as it was (Q241).
- **Retries.** Booking the same slot again on the same call answers the same appointment; repeating a change on the same call answers the first result (`appointment_tool_changes`).

## Tests

`test/contract.test.ts` runs the contracts' `appointmentServiceContract`; `test/time-zones.test.ts` books across both clock changes in Toronto and Adelaide, and in Tokyo and Kolkata; `test/openings.test.ts` covers rules, closures, staff and events; `test/appointments-api.test.ts` the routes; `test/isolation.test.ts` checks every table's row-level security. They need Postgres 18 (packages/db README, "Testing").
