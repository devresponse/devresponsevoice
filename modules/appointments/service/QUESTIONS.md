# Questions: W1-APPT (appointments, messages, verification)

Questions the design and the contracts don't answer, with the reading this package took (AGENTS.md rule 9). Each is flagged in the pull request that adds it.

**Module database (2026-12-29).** The readings below were taken before the database was split by module, and name the old tables. Since the port: the staff are `core.staff` (Q1); `availability_rules`, `appointments`, `appointment_change_requests` and `appointment_tool_changes` are `appointments.availability_rules`, `appointments.appointments`, `appointments.change_requests` and `appointments.tool_changes`; the service catalogue is `appointments.services`, with `/v1/services` moved here from the knowledge package. Messages, safety-net voicemails, PINs, texted codes and a call's verification moved to the calls module's package `modules/calls/messages` (Q10 to Q17, Q19): `messages` is `calls.callback_requests` (calls), `calls.voicemails` (`source` `safety_net`) and the chat module's `chat.handoff_requests` (chat); `contact_pins`, `contact_text_codes`, `call_verifications` and `call_verified_contacts` are `calls.contact_pins`, `calls.verification_codes`, `calls.verifications` and `calls.verified_contacts`; `call_staff_emails` is `calls.staff_notices`. The jobs `appointments.voicemail_email` and `appointments.retention` are now `calls.voicemail_email` and `calls.messages_retention`, the voicemail email's idempotency key `calls.voicemail_email:{messageId}:{userId}`, and the retention days are `calls.org_settings.transcript_retention_days`.

## Q1. A table for staff

SCHEMA.md lists no table for the staff members appointments are with, whom findOpenings' `staff` names and `appointments.staff_id` points at (docs/briefs/W1-APPT.md).

Reading: W1-APPT adds `staff` (`id` `stf_…`, `org_id`, `name`, `created_at`, `updated_at`; forced row-level security). `availability_rules.staff_id` references it with `ON DELETE CASCADE` (a removed person's windows go), and `appointments.staff_id` with `ON DELETE SET NULL (staff_id)` (their bookings stay, with nobody named). **The integrator adds it to SCHEMA.md.** Yuri approved routes for staff and rules (briefs QUESTIONS.md Q17; design change #95): `/v1/staff` and `/v1/availability-rules` (src/staff-api.ts) write them through src/availability.ts.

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

## Q9a. Slots with nobody named

Review item 24 (2026-12-29): two bookings by phone on slots with no staff member could overlap, since only each slot's own `slot_key` held it. The design doesn't say whether such slots share one resource.

Reading, the conservative one: slots with nobody named are one resource of the organization, the organization itself. A booking or reschedule by phone onto such a slot takes the organization's lock for them and is a `conflict` when any live appointment with nobody named overlaps it, and findOpenings leaves such slots out. An exclusion constraint (`appointments_unstaffed_slots_no_overlap`) keeps two live bookings made on such slots from overlapping. Appointments the team makes through the API with nobody named still never conflict (Q9), though they take the same lock and the slots they overlap. A staff member's appointments are kept apart the same way by `appointments_staff_no_overlap` (23P01 answers `conflict`). An organization that wants parallel bookings names a staff member (or a room as one) on each rule. **Needs Yuri's confirmation.**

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

## Q13. Tables for a call's verification, and the PIN's contact

SCHEMA.md has no table for what a call verified (brief: "add your own, deleted with its call").

Reading: `call_verifications` (organization and call as the key; attempts left, `subject_confirmed`, the proof words, and the check waiting: method, contact, since, and a texted code only as a hash) and `call_verified_contacts` (each contact verified, with the method and time, in order by `seq`). Both go with the call (`ON DELETE CASCADE` from `calls`, the second through the first). `contact_pins` follows SCHEMA.md, but its foreign key to `contacts` is `ON DELETE CASCADE`, so deleting a contact (W1-API) isn't blocked by its PIN. **The integrator adds both tables, and the cascade, to SCHEMA.md.** `contact_text_codes` is append-only as SCHEMA.md says, and may be purged by the platform.

## Q14. How long the proof words are kept

contracts Q134 leaves it open.

Reading, the conservative one: with the organization's transcripts (`transcript_retention_days`, else 1 calendar year), by the nightly retention job that also clears message bodies (a later pull request), and at once with the call.

## Q15. How PINs and codes are hashed

Brief: "A code is kept only as a hash, and a PIN only as a slow hash."

Reading: a PIN with scrypt (N = 2^14, r = 8, p = 1, a random 16-byte salt), stored with its cost so it can be raised later (`scrypt$14$8$1$<salt>$<hash>`); a code with SHA-256 over a random salt (`sha256$<salt>$<hash>`), since it lives only for its call and the call's attempts and the cap bound guessing. Both compare in constant time, and a code read back ignores spaces and dashes. Codes are six digits from `crypto.randomInt`.

## Q16. The number guard, and where it comes from

The brief says to take the number guard as a factory option and pass `referenceNumberGuard` until W2-RULES exports its own. `referenceNumberGuard` lives in `@devresponse/voice-contracts/fakes`, which code outside tests may not import (composition check).

Reading: `numberGuard` is a required option of `createVerificationService`, with no default, so nothing ships with a test double by accident.

**Settled (integrator, #111):** the contracts now export `referenceNumberGuard` from their main entry, and apps/server builds the service with `createVerificationService(services, { numberGuard: referenceNumberGuard })` on the edge and the runner. W2-RULES's guard replaces it when it merges. The option stays required.

## Q17. When a code can't go out

The contract says `unavailable` when the organization's own carrier account can't be used, or the carrier that holds the number is down. `byId` returns a credential with no status, and nothing here may call `credentialFor`.

Readings:
- The sender is the organization's number on the call: the number called on an inbound call (`calls.to_number`), the number calling from on an outbound one, found in `phone_numbers` by `e164`. No such row: `unavailable`.
- `unavailable`, using no attempt and storing nothing, when `byId` throws (an unreadable key, Q247) or answers null, when the number's carrier isn't coded (`adapter` answers null), and when `sendText` throws: an own account that is `invalid` or whose breaker is open shows up as the carrier refusing. A failed send is logged as a warning with the organization, call and carrier.
- The allowance is asked with `paidBy` from the credential (`org` for the organization's own account). The sender is read before the allowance, so the `unavailable` of a sender that can't be used comes before an allowance refusal; both are `unavailable`.
- The text's segments are counted (`countTextSegments`) when the carrier gives the count at once; `sms.status` settles the rest (W1-TW).
- The text reads "Your verification code is NNNNNN. Read it back to the assistant on the call." The design gives no wording.

## Q18. The staff emails

Design 10.4 "Staff emails" and the brief set what the email says and to whom; a few details are left over.

Readings:
- **What triggers it.** A message taken on a call, a booking, and a move, cancellation or change request made on a call (changeAppointment answering `rescheduled`, `cancelled` or `requested`). A confirmation leaves nothing for the staff and queues nothing. Changes staff make through the API queue nothing (Q10).
- **One email per call, told once.** The job counts what the call left (messages, bookings, changes) and emails only what no earlier email for the call told (`call_staff_emails`, deleted with the call; **the integrator adds it to SCHEMA.md**). The idempotency key is the call and the counts, so a retried run never sends twice where the adapter supports keys. Policy `stately`, keyed by the call.
- **Waiting for the call.** While `calls.ended_at` is null the job sends itself again a minute later. After 6 hours from the call's start (`STAFF_EMAIL_WAIT_LIMIT_MS`) it emails anyway and logs a warning, so a call that never got its end doesn't hold the email for ever.
- **Wording and links.** The subject is "A caller left a message", with "Urgent: " in front when a message was marked urgent, or "A call changed your appointments". Messages link to `VOICE_UI_ORIGIN/messages` and bookings or changes to `VOICE_UI_ORIGIN/calls/{id}`. **These paths are W1-UI's to honour.** Without `VOICE_UI_ORIGIN` the email goes out with no links, and a warning is logged. The email carries no name, number or words.
- **Nobody to email.** An empty `call_readers` list logs an error line (the operator's alert, as W1-LIM does), and the call is recorded as told, so it isn't tried again. A lookup error, or an email that fails, throws, so the job is retried.
- **One mail per reader.** Each reader gets a mail of their own (the mail contract has no Bcc), so no reader sees the others' addresses. Each mail carries its own idempotency key (`...:{counts}:{userId}`), so a retry after a partial send doesn't send a reader twice where the adapter honors the key.
- **Env.** No new variable: `VOICE_UI_ORIGIN` is the API kit's, read by the edge and runner roles.

## Q19. The voicemail email

10.4 also emails the call readers for each voicemail the safety net records (IN-10). W1-SAFE imports the voicemail as a message with no call.

Reading, **built by the integrator** with the contract (contracts Q147, Q266): `MessageService.recordVoicemail` stores the voicemail as a `messages` row with `source` `voicemail` (`call_id` null; `from_number` and `callback_number` the caller's number; the contracts' `voicemailMessageBody`, which says how long it is, since what the caller said is in the recording; `callback` `not_requested`; `created_at` the time the carrier recorded it), links the caller's contact, emits `message.created` with `call_id` null, and queues `appointments.voicemail_email` with `{ orgId, messageId }` in the same transaction (policy `stately`, keyed by the message). A voicemail has no call to wait for, so the job emails the call readers at once: "A caller left a voicemail", a link to `VOICE_UI_ORIGIN/messages`, none of the caller's details, one mail per reader through failover with the key `appointments.voicemail_email:{messageId}:{userId}`. An empty `call_readers` list logs Q18's error line (the operator's alert) and sends nothing; a message gone since, or not a voicemail, has nothing to tell (`no_message`). One email per voicemail, as 10.4 says, so an outage that leaves many voicemails sends as many emails.

## Q20. A rule that names someone else's staff member or service

`POST` and `PATCH /v1/availability-rules` take `staff_id` and `service_id`. The integrator left the answer for one that isn't this organization's to W1-APPT: a 404 or a validation problem.

Reading: **a 422** (`invalid_input`) with a field error on `/body/staff_id` or `/body/service_id`. The path names the rule, so a 404 would read as "the rule is missing", and a staff member or service of another organization answers exactly as an unknown one does, so nothing about other organizations leaks. A service counts only when `KnowledgeService.findService` answers one with exactly that ID (it also matches names). A `PATCH` checks only the references it names, so a rule keeps a service that was removed since; findOpenings already skips such a rule.

## Q21. Status URLs on code texts

Contracts Q265 (#112): a text's status webhook is `/hooks/{carrier}/{routeToken}/sms` with the sending number as `number`, and call setup counts the text's segments only when that number is the organization's with the webhook's credential.

Reading: each code text carries `${VOICE_PUBLIC_ORIGIN}/hooks/{carrier}/{routeToken}/sms?number={from}`. The route token is the credential the text is actually sent with, the one `phone_numbers.credential_id` names (`byId`), which is what call setup matches the status against; `credentialFor` would name the organization's active account, which may not hold the number. Without `VOICE_PUBLIC_ORIGIN` the code still goes out, with no status URL, and the service logs one warning: a caller proving who they are matters more than counting a text's segments.
