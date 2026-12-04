// Appointments and caller verification (W1-APPT; IN-3, IN-5; 10.3). AppointmentService serves the
// four appointment tools. CallerVerification serves verifyCaller, takes the keypad PIN from the
// runner, and tells the tool server and the services what the call has verified (QUESTIONS.md Q21).

import { z } from 'zod';
import type { AppointmentId, CallContext, CallId, ContactId, OrgTransaction, ServiceId, StaffId } from '../common.ts';
import type {
  BookAppointmentInput,
  BookAppointmentOutput,
  ChangeAppointmentInput,
  ChangeAppointmentOutput,
  FindMyAppointmentInput,
  FindMyAppointmentOutput,
  FindOpeningsInput,
  FindOpeningsOutput,
  VerifyCallerInput,
  VerifyCallerMethod,
  VerifyCallerOutput,
} from '../tools.ts';

/**
 * An appointment's status (8 `appointments`), as `/v1/appointments` and the `appointment.*` events
 * give it (10.5): `requested` (waiting for the organization to confirm it), `booked`, `confirmed`
 * (booked, and the customer confirmed they will come), `cancelled`. A change asked as a request
 * leaves the status as it was until the organization makes it.
 */
export const AppointmentStatusSchema = z.enum(['requested', 'booked', 'confirmed', 'cancelled']);
export type AppointmentStatus = z.infer<typeof AppointmentStatusSchema>;

/** An appointment, in process (8 `appointments`; 10.4 Appointments). */
export interface AppointmentRecord {
  id: AppointmentId;
  /**
   * Its owner: the contact verified before a change on a call (IN-5), who gets the texted code and
   * whose PIN is checked, and who reminder calls go to (OUT-2).
   */
  contactId: ContactId;
  serviceId: ServiceId;
  /** Who it is with; null when it doesn't matter. */
  staffId: StaffId | null;
  /** The name it is under, as the caller or the organization gave it (10.3 bookAppointment `name`). */
  name: string;
  startsAt: Date;
  endsAt: Date;
  status: AppointmentStatus;
  /** Reminder calls are on for it (OUT-2; 10.4 `reminder_call`). */
  reminderCall: boolean;
  createdAt: Date;
}

/**
 * Appointments (W1-APPT; 10.3, IN-3, IN-5). Every method runs in the organization's transaction and
 * sees only its appointments, slots and services: another organization's are `not_found` (12).
 * Dates and times the tools give or take are the organization's wall clock, DST included
 * (QUESTIONS.md Q22). The `appointment.*` events are the implementation's (W1-EVT).
 */
export interface AppointmentService {
  /**
   * findOpenings (10.3; IN-3): open slots for the service (KnowledgeService.findService: its ID or its
   * name) from the organization's availability rules (8 `availability_rules`), from `date_from` to
   * `date_to` (or the earliest from `date_from` on, within the implementation's search horizon), with
   * the staff member named, earliest first, at most FIND_OPENINGS_MAX_SLOTS; none starts before now.
   * A slot's `id` is opaque, works only in this organization, and holds until the slot is taken or
   * passes. Every slot follows ToolSlotSchema's rule (QUESTIONS.md Q22): it starts and ends on its
   * date, contains no clock change, and neither starts nor ends at a time the clocks skip or repeat
   * that day. A slot of the availability that breaks the rule is left out, never moved or shortened,
   * and its ID is unknown to bookAppointment and changeAppointment. An empty list when nothing is open.
   *
   * Refuses with:
   * - `not_found`: no such service, or no staff member by that name.
   * - `not_allowed`: the service's booking is `none` (not by phone: the agent offers a message).
   * - `invalid_input`: a `date_to` before today.
   *
   * Called by W1-TOOLS: inbound, and outbound on reschedule tasks.
   */
  findOpenings(tx: OrgTransaction, ctx: CallContext, input: FindOpeningsInput): Promise<FindOpeningsOutput>;

  /**
   * bookAppointment (10.3; IN-3): books the slot under the name given, for the contact with the
   * caller's number (`ctx.phone`), made with that name when the organization has none (8 `contacts`).
   * It is `booked` when both the service's booking and `mode` are `book`; a `request` on either side
   * makes it `requested`, for the organization to confirm. A `requested` appointment holds its slot as
   * a `booked` one does, until it is cancelled or moved: findOpenings no longer offers the slot, and
   * booking it again answers `conflict`. A slot is never promised twice (QUESTIONS.md Q137), also
   * when two calls book it at the same time: one gets the appointment and the other `conflict`.
   * Booking the same slot again on the same call answers the same appointment, so a retried tool call
   * never books twice.
   *
   * Refuses with:
   * - `not_found`: no such service; a slot ID that is unknown, passed or another organization's.
   * - `invalid_input`: the slot is for another service than `service`.
   * - `conflict`: the slot was taken since findOpenings, also by a booking made at the same time
   *   (search again).
   * - `not_allowed`: the service's booking is `none`; the caller's number is withheld, so there is no
   *   one to book for (the agent takes a message instead); an outbound call (W1-TOOLS doesn't offer it).
   *
   * Called by W1-TOOLS, inbound.
   */
  bookAppointment(tx: OrgTransaction, ctx: CallContext, input: BookAppointmentInput): Promise<BookAppointmentOutput>;

  /**
   * findMyAppointment (10.3; IN-5, OUT-6): the appointments that are `requested`, `booked` or
   * `confirmed` and start today or later, soonest first.
   * - Inbound, with no input: those of the contact with the caller's number; none when it is
   *   withheld or no contact has it. With `name` and `date`: those on that date under that name,
   *   ignoring case.
   * - Outbound: only the call's subject appointment (TaskService.get(ctx.taskId)), and only when it
   *   matches; no other appointment exists on the call (`subject_only`).
   * `name_masked` is the name's initials, such as `J. D.`, and `service` and `time` are null, until the
   * appointment's owner is verified on this call (CallerVerification.state: inbound by `pin` or
   * `text_code`, outbound by `confirm_subject`); after, the full name, the service and the time
   * (ToolAppointmentSchema).
   *
   * Refuses nothing: an empty list when none match. Called by W1-TOOLS; outbound, W1-TOOLS first
   * requires `confirm_subject` (`outboundNeedsIdentity`).
   */
  findMyAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: FindMyAppointmentInput,
  ): Promise<FindMyAppointmentOutput>;

  /**
   * changeAppointment (10.3; IN-5, OUT-6): cancels it, reschedules it to a slot from findOpenings, or
   * confirms the customer will come. When the service's booking is `request` or `none`, or `mode` is
   * `request`, nothing changes and the change is recorded for the organization to make: `requested`.
   * Otherwise `cancelled`, `rescheduled` or `confirmed`. It answers `refused`, with a reason the agent
   * can say, when the appointment can't take the change as it stands: it is cancelled, it has passed,
   * or, to confirm, it is still `requested`. Repeating the same change on the same call answers the
   * first result and changes nothing more (a retried tool call).
   *
   * Slots and status (QUESTIONS.md Q137): `cancelled` frees the appointment's slot, and `rescheduled`
   * frees the old slot and holds the new one, so findOpenings offers the freed slot again. A reschedule
   * takes the new slot's staff member (none when the slot has none). It makes a `confirmed`
   * appointment `booked`, because the customer confirmed the old time, not the new one; a `booked` or
   * `requested` one keeps its status. A change answered `requested` holds no slot and frees none: the
   * slot asked for stays open to others until the organization makes the change.
   *
   * Refuses with:
   * - `not_found`: no such appointment, or another organization's; on an outbound call, any
   *   appointment but the task's subject (`subject_only`); a slot ID that is unknown, passed or
   *   another organization's.
   * - `not_verified`: inbound, the appointment's owner wasn't verified on this call by `pin` or
   *   `text_code`, even if someone else was (IN-5); outbound, `confirm_subject` hasn't succeeded (OUT-6).
   * - `invalid_input`: the slot is for another service than the appointment's.
   * - `conflict`: the slot was taken since findOpenings.
   *
   * Called by W1-TOOLS: inbound after verification, outbound on the call's subject.
   */
  changeAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: ChangeAppointmentInput,
  ): Promise<ChangeAppointmentOutput>;

  /**
   * The appointment, or null when it doesn't exist (or is another organization's). Refuses nothing.
   * Called by TaskService to check a task's subject and its contact (10.4; OUT-2), and by W2-DIAL.
   */
  get(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentRecord | null>;
}

/** A contact verified on a call (IN-5, OUT-6; QUESTIONS.md Q21). */
export interface VerifiedContact {
  contactId: ContactId;
  /** `pin` or `text_code` on an inbound call (IN-5), `confirm_subject` on an outbound one (OUT-6). */
  method: VerifyCallerMethod;
  at: Date;
}

/**
 * A check verifyCaller started that waits for its value (10.3 verifyCaller; 10.2 keypad). One at a
 * time: starting another replaces it.
 */
export interface PendingVerification {
  /**
   * `pin`: the runner collects the digits from the keypad and calls submitKeypad. `text_code`: a code
   * was texted, and verifyCaller takes it back as `value`.
   */
  method: Extract<VerifyCallerMethod, 'pin' | 'text_code'>;
  /** Whose PIN is checked, or whose number on file the code went to. */
  contactId: ContactId;
  since: Date;
}

/**
 * What a call has verified so far (10.3 verifyCaller; IN-5, OUT-6). It lasts until the call ends
 * (QUESTIONS.md Q21).
 */
export interface CallVerificationState {
  callId: CallId;
  /** Each contact verified on the call, in order. */
  verified: VerifiedContact[];
  /** verifyCaller(confirm_subject) succeeded: the outbound identity rule is met (OUT-6, 11.3). */
  subjectConfirmed: boolean;
  /** The check waiting for its value; null when there is none. */
  pending: PendingVerification | null;
  /** Checks the call may still start (VerifyCallerOutput `attempts_left`). */
  attemptsLeft: number;
}

/** What every CallerVerification implementation, the fake included, takes (IN-5: attempts per call). */
export interface CallerVerificationOptions {
  /**
   * How many `pin` and `text_code` checks one call may start: each code texted and each keypad entry
   * listened for uses one. The design gives no number (QUESTIONS.md Q131: read as 3).
   */
  attemptsPerCall: number;
}

/**
 * Caller verification (W1-APPT; IN-5, OUT-6, 11.3; QUESTIONS.md Q21). Attempts and results are per
 * call. Every method runs in the organization's transaction; a call, contact or appointment of
 * another organization is `not_found`, or, for `state`, a call with nothing verified.
 */
export interface CallerVerification {
  /**
   * verifyCaller (10.3). Whom it verifies: inbound, the owner of `appointment_id`, or without it the
   * contact with the caller's number; outbound, the task's contact (TaskService.get(ctx.taskId)).
   * - `pin` (inbound): starts a keypad check and answers `awaiting_keypad`; the runner collects the
   *   digits and calls submitKeypad.
   * - `text_code` (inbound): without `value`, texts a new code to the contact's number on file from
   *   the organization's number (Carrier.sendText), replacing any earlier code, and answers
   *   `code_sent`. With `value`, checks it against the code pending for that contact: `verified` or
   *   `not_verified`, and the code is spent either way.
   * - `confirm_subject` (outbound): `value` holds the person's own words confirming who they are,
   *   kept as the proof; answers `verified`. The words are kept in W1-APPT's record of the call's
   *   verification, by organization and call, with the VerifiedContact they prove; `state` doesn't
   *   return them. Only the words that verified the contact are kept: a repeat on the call answers
   *   `verified` without a new check and keeps the first words (QUESTIONS.md Q134).
   * Starting a `pin` or `text_code` check uses one attempt (`attemptsPerCall`). With none left, a
   * start answers `not_verified` with `attempts_left: 0` and texts nothing. `confirm_subject` uses
   * none. A contact already verified on the call by a method its direction accepts answers `verified`
   * without a new check. Every answer carries the attempts left.
   *
   * Refuses with:
   * - `not_allowed`: a method this call doesn't accept (verifyMethodAllowed(ctx, method): the
   *   direction's VERIFY_CALLER_METHODS, and `pin` only when `ctx.keypad`, false on the fallback
   *   engines; 4.1; W1-TOOLS refuses it first); `pin` when the contact has no PIN on file: use
   *   `text_code`.
   * - `not_found`: no such appointment; outbound, an `appointment_id` other than the task's subject,
   *   or a call whose task doesn't exist (TaskService.get answers null), with or without
   *   `appointment_id` (QUESTIONS.md Q136); inbound without `appointment_id`, no contact has the
   *   caller's number (or it is withheld), so the agent finds the appointment first and passes its ID.
   * - `invalid_input`: `text_code` with a `value` while no code is pending for that contact;
   *   `confirm_subject` without `value`; `pin` with a `value`, because a PIN goes through the keypad
   *   only (11.3; VerifyCallerInputSchema refuses both too).
   * No refusal uses an attempt. The method is checked first, then the value, then whom to verify.
   *
   * Called by W1-TOOLS.
   */
  verify(tx: OrgTransaction, ctx: CallContext, input: VerifyCallerInput): Promise<VerifyCallerOutput>;

  /**
   * The PIN typed after verify answered `awaiting_keypad` (10.2 `transport.dtmf.received`): the digits
   * 0–9 the caller typed, without the closing `#`, or an empty string when they typed nothing before
   * the runner stopped waiting. Checks them against the pending contact's PIN and answers `verified`
   * or `not_verified`; the keypad check ends either way. The runner tells the model the outcome (10.2
   * `session.instructions.append`, "PIN outcome"), so a PIN never reaches the transcript or a tool's
   * input.
   *
   * Refuses with `conflict` when no keypad check is pending on the call, and `invalid_input` for any
   * character but 0–9. Called by W1-RUN.
   */
  submitKeypad(tx: OrgTransaction, ctx: CallContext, digits: string): Promise<VerifyCallerOutput>;

  /**
   * What the call has verified so far; for a call that verified nothing, an empty state with every
   * attempt left. Refuses nothing. Called by:
   * - W1-TOOLS, to gate `after_verification` tools (an entry by `pin` or `text_code` in `verified`)
   *   and an outbound call's `outboundNeedsIdentity` tools (`subjectConfirmed`);
   * - AppointmentService, to check an appointment's owner and to unmask names;
   * - ConsentService, before it records a grant on an outbound call;
   * - W1-RUN, which collects keypad digits while `pending.method` is `pin`.
   */
  state(tx: OrgTransaction, callId: CallId): Promise<CallVerificationState>;
}
