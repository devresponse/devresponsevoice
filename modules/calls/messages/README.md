# modules/appointments/service

`@devresponse/voice-appointments` (W1-APPT; design 2.1, 7.5, 10.3 to 10.5): appointments, messages and caller verification. It implements the contracts' `AppointmentService`, `MessageService` and `CallerVerification`, the staff emails, and the routes `/v1/appointments`, `/v1/messages`, `/v1/staff`, `/v1/availability-rules` and `/v1/contacts/{id}/pin`.

## What's here

| Path | What |
| --- | --- |
| `src/appointments.ts` | `PostgresAppointmentService`: findOpenings, bookAppointment, findMyAppointment, changeAppointment, `get`, `changeRequests`, with the `appointment.*` events |
| `src/routes.ts`, `src/appointment-api.ts` | `GET`, `POST /v1/appointments`, `GET`, `PATCH`, `DELETE /v1/appointments/{id}` (with `change_requests`; `reminder_call: true` needs `voice.outbound.manage` and is refused under `DR-Act-As`) |
| `src/messages.ts` | `PostgresMessageService`: takeMessage, with the callback made through `tasks.createCallback` in a savepoint, and `message.created`; recordVoicemail, the safety net's voicemails as messages (`source` `voicemail`; QUESTIONS.md Q19); recordChatMessage, what a text chat's visitor left (`chat`; contracts Q276); `get` |
| `src/routes.ts` (PINs) | `PUT`, `DELETE /v1/contacts/{id}/pin` (Contacts group; answers 204 and never the PIN; `DELETE` answers 204 when there was none) |
| `src/message-api.ts` | `GET /v1/messages` (newest first, `status` and `urgent` filters) and `PATCH /v1/messages/{id}` (handled or new again) |
| `src/verification.ts` | `PostgresCallerVerification`: verifyCaller (`pin`, `text_code`, `confirm_subject`), submitKeypad, `state`; `setContactPin` and `removeContactPin`, which `PUT` and `DELETE /v1/contacts/{id}/pin` call |
| `src/secrets.ts` | The slow hash of PINs (scrypt) and the hash of texted codes (QUESTIONS.md Q15) |
| `src/staff-emails.ts`, `src/jobs.ts` | The staff email after a call (`appointments.staff_email`) and after each safety-net voicemail (`appointments.voicemail_email`), and the nightly retention purge (`appointments.retention`, 03:27 UTC) |
| `src/retention.ts` | Messages and proof words go with the organization's transcripts (QUESTIONS.md Q14) |
| `src/slots.ts` | Slots from availability rules, and the opaque slot IDs |
| `src/time.ts` | Wall-clock time in the organization's zone: the one place local times become instants (contracts Q22) |
| `src/availability.ts` | Staff and availability rules: adding, changing and removing them |
| `src/staff-api.ts` | `GET`, `POST /v1/staff` and `/v1/availability-rules`, and `GET`, `PATCH`, `DELETE` on one (Facts group, `voice.agents.manage`; creation order; a rule's `ends` of 00:00 is midnight at the end of `day`; QUESTIONS.md Q20) |
| `src/deps.ts` | The other packages' services this one reads, resolved from `Services` when a method runs |
| `migrations/` | `staff`, `availability_rules`, `appointments`, `appointment_change_requests`, `appointment_tool_changes`, `messages` (with `source`: `call`, `voicemail` or `chat`), `contact_pins`, `contact_text_codes`, `call_verifications`, `call_verified_contacts`, `call_staff_emails` |
| `QUESTIONS.md` | What the design didn't answer, and the readings taken |

## Wiring

```ts
import {
  createAppointmentService,
  createMessageService,
  createVerificationService,
} from '@devresponse/voice-appointments';

services.domains.appointments = createAppointmentService(services);
services.domains.messages = createMessageService(services, {
  // Optional: the error tracker (QUESTIONS.md Q11). Failures are logged as error lines either way.
  onCallbackFailure: (error, report) => {},
});
services.domains.verification = createVerificationService(services, {
  numberGuard: referenceNumberGuard, // until W2-RULES's guard (QUESTIONS.md Q16); required
});
```

The service reads `knowledge`, `contacts`, `verification`, `tasks` and `events` from `services` each time a method runs (`domain(services, key)`), so it may be built before they are wired, and it and `verification` may read each other.

## Rules it keeps

- **Time** (contracts Q22). Slots are wall-clock times in `orgs.timezone`. A slot starts and ends on its date, contains no clock change, and neither starts nor ends at a time the clocks skip or repeat: one that breaks the rule is left out, never moved. Instants are stored as `timestamptz`.
- **Slots are never promised twice** (Q137). A live appointment holds its slot through `slot_key`, under a partial unique index; bookings for a staff member also take that staff member's transaction lock, and a slot of theirs is taken while any of their live appointments overlaps it (QUESTIONS.md Q7).
- **Closures close the openings** (QUESTIONS.md Q5).
- **Changes that wait for the staff** are stored in `appointment_change_requests`, raise `appointment.change_requested`, and leave the appointment as it was (Q241).
- **A message is never lost to its callback** (contracts Q234). The message is written first; createCallback runs in the savepoint `messages_callback`, and any failure answers `not_arranged`, is logged as an error with the organization and the message, and goes to `onCallbackFailure` (QUESTIONS.md Q11).
- **Verification** (contracts Q21, Q131, Q239). Attempts are per call; the PIN lock and the cap of texted codes count over all calls. A code goes out only from the organization's number on the call, through the carrier and account that hold it (`phone_numbers.carrier`, `credential_id` read with `byId`); when either can't be used the answer is `unavailable`, and nothing moves to another carrier or account (QUESTIONS.md Q17). PINs and codes are kept only as hashes.
- **Staff emails** (10.4; QUESTIONS.md Q18, Q19). Each change a call makes queues `appointments.staff_email` in its own transaction; the job waits for the call to end and emails each call reader, one mail each so no reader sees the others, what is new, with a link and none of the caller's details. Each safety-net voicemail queues `appointments.voicemail_email` in its import's transaction, and that job emails at once. Jobs carry IDs only.
- **Retries.** Booking the same slot again on the same call answers the same appointment; repeating a change on the same call answers the first result (`appointment_tool_changes`).

## Tests

`test/contract.test.ts` runs the contracts' `appointmentServiceContract`; `test/time-zones.test.ts` books across both clock changes in Toronto and Adelaide, and in Tokyo and Kolkata; `test/openings.test.ts` covers rules, closures, staff and events; `test/appointments-api.test.ts` the routes; `test/isolation.test.ts` checks every table's row-level security. They need Postgres 18 (packages/db README, "Testing").
