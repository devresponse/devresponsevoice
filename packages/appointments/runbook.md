# Runbook: appointments

## A caller says no times are offered

findOpenings builds slots from the organization's `availability_rules` (weekday, window, dates it holds), cut into `slot_minutes` or the service's duration. Check, as the platform:

1. The service exists and its booking isn't `none` (W1-KNOW's facts): `not_allowed` and `not_found` come from there.
2. There are rules for that weekday and service (or for every service), valid on the dates asked.
3. No closure covers the day (`org_facts` kind closure): a closure closes every slot that day.
4. The slots aren't taken: a live appointment on the slot (`slot_key`), or, for a slot with a staff member, any live appointment of theirs that overlaps it.
5. The window is long enough for one slot of the service's duration.

On the nights the clocks change, slots that start or end at a skipped or repeated time, or that span the change, are never offered: that is by design (contracts Q22).

## Two appointments at the same time for one person

A slot with a staff member is never offered or booked while another live appointment of theirs overlaps it. Appointments written another way (staff through the API, once it exists, or a slot with nobody named) can still overlap: move one of them.

## A booking answers `conflict` again and again

Each `conflict` means the slot was taken between the search and the booking. If one slot keeps answering it, look for a live appointment holding it: `select id, status from appointments where org_id = $1 and slot_key = $2`.

## Locks

A booking or reschedule with a staff member takes a transaction lock on that person (`pg_advisory_xact_lock`), and changeAppointment locks the appointment row. A slow caller transaction holds other bookings of the same person until it ends: look in `pg_stat_activity` for long transactions waiting on `advisory` locks.

## Staff can't book through the API

- 422 on `POST /v1/appointments`: the contact, service or staff member isn't the organization's, or the service has no duration (an appointment needs an end; set the service's duration in its facts).
- 409: that staff member already has a live appointment overlapping that time. Move or cancel it, or book with nobody named.
- 403 on `reminder_call: true`: the key needs `voice.outbound.manage`; operators acting for an organization can never turn reminder calls on (design 10.4).

## Callers' callbacks come out `not_arranged`

takeMessage answers `not_arranged` when the task service failed to make the callback task. Each one logs the error line "a callback a caller asked for could not be arranged; the message was kept", with `orgId`, `messageId`, `callId` and the error. The message is in `GET /v1/messages` with its number to call back, so staff can call by hand. Fix the task service (W2-TASK) from the error; nothing here retries the callback on its own.
