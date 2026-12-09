# Questions: W1-APPT (appointments, messages, verification)

Questions the design and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

## Q1. A table for staff

SCHEMA.md lists no table for the staff members appointments are with, whom findOpenings' `staff` names and `appointments.staff_id` points at (docs/briefs/W1-APPT.md).

Reading: W1-APPT adds `staff` (`id` `stf_…`, `org_id`, `name`, `created_at`, `updated_at`; forced row-level security). `availability_rules.staff_id` references it with `ON DELETE CASCADE` (a removed person's windows go), and `appointments.staff_id` with `ON DELETE SET NULL (staff_id)` (their bookings stay, with nobody named). **The integrator adds it to SCHEMA.md.** Until Yuri decides on routes for staff and rules (briefs QUESTIONS.md Q17), `addStaff`, `listStaff`, `removeStaff`, `addAvailabilityRule` and `removeAvailabilityRule` (src/availability.ts) are how they are written.

## Q2. How long a slot is

SCHEMA.md's `availability_rules` gives a weekly window but not how it is cut into slots.

Reading: a column of ours, `slot_minutes` (null or at least 1). A window is cut from its start into pieces of `slot_minutes`, else the service's `durationMinutes` (KnowledgeService.findService), else one slot for the whole window; a last piece shorter than that is dropped. A rule with `service_id` null holds for every service. Slots that two rules both make are offered once. Slots that start together are listed with nobody named first, then by staff member.

## Q3. Columns of ours on `appointments` and `appointment_change_requests`

- `appointments.name`: the name the appointment is under (contracts `AppointmentRecord.name`; 10.3 bookAppointment `name`), which SCHEMA.md doesn't list.
- `appointments.slot_key`: the slot ID the appointment holds, null for one at a time of its own. A partial unique index on `(org_id, slot_key)` over live appointments is what makes two bookings of one slot end with one appointment (contracts Q137).
- `appointments.version`: grows with every change made at once, so a retried changeAppointment is told from a new one.
- `appointment_change_requests.seq`: insertion order, so requests made at the same instant are listed in the order they were made.
- `appointment_change_requests` references its appointment with `ON DELETE CASCADE`, and the platform may delete from it (`voice_platform_may_purge`), so deleting an appointment or purging an organization takes its requests with it.

**The integrator adds these to SCHEMA.md.**

## Q4. A table for retried changes

changeAppointment answers the first result when the same change is repeated on the same call. The contract says what, not where.

Reading: `appointment_tool_changes` (organization, call, appointment, the input as `[action, slot, mode]`, the appointment's version after the change, the result), unique per organization, call, appointment and input, deleted with its call or its appointment. A repeat answers the stored result while the appointment's version is still the one stored; a change made since makes it a new change. Refusals aren't stored: a repeat is refused again for the same reason. **The integrator adds it to SCHEMA.md.**

## Q5. Closures close the openings

Whether a closure (W1-KNOW's facts, through `KnowledgeService.openingHours`) closes the openings on its days isn't in the contract (docs/briefs/W1-APPT.md).

Reading, the conservative one: it does. findOpenings offers no slot on a day a closure covers, and a slot ID on such a day is unknown to bookAppointment and changeAppointment (`not_found`). The weekly opening hours don't limit the openings: availability rules may lie outside them, for a service given after hours.

## Q6. The search horizon

findOpenings without `date_to` searches "within the implementation's search horizon" (contracts AppointmentService).

Reading: 60 days, `date_from` (or today, when `date_from` has passed) included, as the contracts' fake: `SEARCH_HORIZON_DAYS`, which the factory's caller may change.

## Q7. A staff member's other bookings

A slot belongs to one service, but a staff member is one person.

Reading: a slot with a staff member is taken while any live appointment of that staff member overlaps it, whatever its service; bookings for one staff member take a transaction lock on them (`pg_advisory_xact_lock`), so two calls booking overlapping slots of one person at the same time end with one booking and one `conflict`. A slot with nobody named is taken only by an appointment on that very slot.

## Q8. How long an appointment staff book through the API lasts

`POST /v1/appointments` takes `starts_at` but no end (AppointmentCreateSchema), and `appointments.ends_at` is required.

Reading: it lasts the service's duration (`OfferedService.durationMinutes`). A service with no duration is refused with 422, asking for the duration to be set, rather than guessing a length. `PATCH` with a new `starts_at` keeps the appointment's length. An appointment made or moved through the API holds no slot of the rules (`slot_key` null); a staff member's slots that it overlaps are taken all the same (Q7).

## Q9. Staff booking one person twice

The design lets staff book and change appointments freely through the API.

Reading, the conservative one: staff may book any time, outside the rules too, but never one staff member twice at the same time: `POST` and `PATCH` answer 409 `conflict` when a live appointment of that staff member overlaps, under the same lock as bookings by phone. An appointment with nobody named never conflicts.

## Q10. Events when staff delete an appointment

The event catalog has `appointment.created`, `.changed`, `.cancelled` and `.change_requested`, and no deletion event (10.5).

Reading: deleting a live appointment (`DELETE /v1/appointments/{id}`) emits `appointment.cancelled` with status `cancelled`, so webhook receivers stop counting on it; deleting one already cancelled emits nothing. `PATCH` emits `appointment.cancelled` when it cancels, else `appointment.changed` when anything changed, and nothing when nothing did. Changes made through the API queue no staff email: 10.4 "Staff emails" are for what a call left.

## Q11. Reporting a callback that couldn't be arranged

takeMessage must report a failed createCallback "as an error to the log and the error tracker (15)" (contracts MessageService; Q234), and no package offers an error tracker yet (W1-OPS).

Reading: the service logs one `error` line with `orgId`, `messageId`, `callId` and the error (never the message body), and calls the factory option `onCallbackFailure(error, report)` with the error as thrown, for W1-OPS to wire to the tracker. Until it is wired, the error line is the report. createCallback runs inside the savepoint `messages_callback`, so a failed statement undoes only the callback's writes; the test's failing TaskService runs `select 1 / 0` to prove it.

## Q12. Messages beyond the contract

The contract and SCHEMA.md leave a few things to the implementation.

Readings:
- `contact_id` is the contact the caller's own number belongs to (`ContactService.findByNumber`), else null; no contact is made for it (createCallback makes one for a callback's number).
- The callback goal quotes the message, as the contracts' fake does: "Call back the person who left this message: …".
- `GET /v1/messages` is newest first by `created_at`, then ID; its cursor carries the time to the microsecond. `status` is `handled` once `handled_at` is set; marking a handled message handled again keeps the first time.
- There is no GET of one message, so `PATCH /v1/messages/{id}` answers the message's ETag (`etagOf` of the message as listed), and a stale `If-Match` answers 412 with the current one. A list item's ETag is not given otherwise. **W1-UI** reads it from the PATCH answer or the 412.
- A message stays when its call is deleted, with `call_id` null (SCHEMA.md). Its body and the caller's name go with the organization's transcripts (the nightly job comes with the staff emails, in a later pull request).
