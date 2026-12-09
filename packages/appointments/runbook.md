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

## Callers can't get a texted code (`unavailable`)

The tool answers `unavailable` when the cap of codes per contact was reached (5 in 24 hours), when the organization's limits refuse a text, or when the code can't go out: the organization's number isn't in `phone_numbers`, its carrier isn't coded, its credential was removed or can't be read, or the send failed. A failed send logs the warning "a verification code could not be texted", with `orgId`, `callId` and `carrier`. Texts never move to another carrier or account: fix the carrier or the organization's own account (W1-CRED, W1-TW). Callers can still use the keypad PIN or leave a message.

The warning "VOICE_PUBLIC_ORIGIN is not set, so code texts go out without a status URL" (once per process) means code texts carry no status webhook, so a text whose segments the carrier did not report at once is never counted (contracts Q265). Set `VOICE_PUBLIC_ORIGIN` on the edge and runner.

## A caller's PIN is locked

After 5 wrong entries in a row, over all calls, the PIN is locked (`contact_pins.locked_at`). Only staff setting a new PIN unlock it; time doesn't. The digits are never stored, only a slow hash.

## Staff say they got no email about a call

Look at the job `appointments.staff_email` for the call (`/v1/ops/jobs`). Its log line `staff email` gives the outcome: `waiting_for_call` (the call hasn't ended; it looks again each minute, and gives up waiting 6 hours after the call started), `nothing_new`, `sent`, or `no_recipients`. `no_recipients` also logs the error "no call readers to tell that a call left something waiting": the organization has nobody with the call-reader role in the kit. A failed send retries with backoff. `call_staff_emails` shows what each call's email has told so far.

## Staff say they got no email about a voicemail

Each voicemail the safety net recorded and imported is a message with `source` `voicemail`, and has its own job `appointments.voicemail_email` (`/v1/ops/jobs`). Its log line `voicemail email` gives the outcome: `sent`, `no_recipients` (with the same error line as a call's email: nobody has the call-reader role in the kit), or `no_message` (the message was deleted since, or isn't a voicemail). A failed send retries with backoff. No voicemail message at all means the import hasn't run: see the safety net's runbook.

## The nightly purge

`appointments.retention` runs at 03:27 UTC. It deletes messages, and clears the proof words of `confirm_subject`, older than each organization's transcript retention (1 calendar year by default). It is safe to run again.
