// The 14 tools an agent can call during a call (10.3). W1-TOOLS serves them at POST /mcp and
// POST /tools/{name}, one transaction per tool as the organization. Every call goes through one
// ToolDispatcher (domains/tool-dispatcher.ts), which applies the gates below and calls the domain
// service; with client delegation, the runner calls the same dispatcher directly (4.3: "The 14 tools
// are the same functions either way").
//
// Inputs and outputs are JSON with snake_case keys, because the model reads them. The `.describe()`
// texts are written for the model: W1-TOOLS publishes `z.toJSONSchema(input, { io: 'input' })` as
// the MCP `inputSchema` and as the HTTPS tools' parameters (10.2), so they are what the model learns
// each field from. JSDoc comments are for the people writing code against the contract.
//
// Dates and times the model reads are wall-clock values in the organization's time zone, never
// instants: the model reads them aloud and must not convert time zones itself.

import { z } from 'zod';
import {
  type CallContext,
  E164Schema,
  IdSchema,
  type LocalDate,
  LocalDateSchema,
  LocalTimeSchema,
  NonNegativeMoneyJsonSchema,
  TimeZoneSchema,
} from './common.ts';
import { FIND_OPENINGS_MAX_SLOTS, SEARCH_KNOWLEDGE_MAX_TOKENS } from './constants.ts';

// Shared vocabularies ---------------------------------------------------------------------------

/**
 * Why an outbound call is made (11.1; OUT-1 to OUT-3): `callback` (a callback the person asked for),
 * `reminder` and `confirmation` (of their own booking), `follow_up` (on their own request, nothing
 * sold), `reschedule` (10.3's reschedule tasks), and the campaign purposes `survey` and `selling`.
 * Shared by call tasks, consents, `recordPreference` and the dialer (DialTask).
 */
export const OutboundPurposeSchema = z.enum([
  'callback',
  'reminder',
  'confirmation',
  'follow_up',
  'reschedule',
  'survey',
  'selling',
]);
export type OutboundPurpose = z.infer<typeof OutboundPurposeSchema>;

/**
 * The purpose a consent record names: an outbound purpose, or `any`, which only a withdrawal may use
 * ("stop calling me", 11.3; L-2). A grant is always for one purpose (L-1, L-6).
 */
export const ConsentPurposeSchema = z.enum([...OutboundPurposeSchema.options, 'any']);
export type ConsentPurpose = z.infer<typeof ConsentPurposeSchema>;

/**
 * The consent a call task of each purpose stands on (11.1; QUESTIONS.md Q19). A task needs a grant for
 * its basis, and is blocked by a withdrawal for `any`, for its own purpose or for its basis
 * (`consentPurposesBlocking`; 11.2 steps 3 and 4). A callback needs no grant: the caller's request,
 * stored as the task's subject, is its basis. Consent asked at booking is recorded as `reminder`, and
 * covers the reminder, confirmation and reschedule calls about that booking. A follow-up needs its own
 * grant (11.1 says "Same", read conservatively).
 */
export const CONSENT_BASIS: Readonly<Record<OutboundPurpose, OutboundPurpose | null>> = {
  callback: null,
  reminder: 'reminder',
  confirmation: 'reminder',
  reschedule: 'reminder',
  follow_up: 'follow_up',
  survey: 'survey',
  selling: 'selling',
};

/** The consent purposes whose withdrawal blocks a task of this purpose: `any`, its own and its basis. */
export function consentPurposesBlocking(purpose: OutboundPurpose): ConsentPurpose[] {
  const basis = CONSENT_BASIS[purpose];
  return basis === null || basis === purpose ? ['any', purpose] : ['any', purpose, basis];
}

/** The channels consent is recorded for (11.2 step 4; IN-3 "text consent"). */
export const ConsentChannelSchema = z.enum(['voice', 'sms']);
export type ConsentChannel = z.infer<typeof ConsentChannelSchema>;

export const ConsentStatusSchema = z.enum(['granted', 'withdrawn']);
export type ConsentStatus = z.infer<typeof ConsentStatusSchema>;

/** A call task's outcome (OUT-4). */
export const TaskOutcomeSchema = z.enum(['completed', 'voicemail', 'no_answer', 'busy', 'failed', 'opted_out']);
export type TaskOutcome = z.infer<typeof TaskOutcomeSchema>;

/** The outcomes the agent itself can judge; the dialer sets `no_answer` and `busy`. */
export const AgentTaskOutcomeSchema = TaskOutcomeSchema.extract(['completed', 'voicemail', 'failed', 'opted_out']);
export type AgentTaskOutcome = z.infer<typeof AgentTaskOutcomeSchema>;

export const WeekdaySchema = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export type Weekday = z.infer<typeof WeekdaySchema>;

const WEEKDAYS_FROM_SUNDAY: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** The day of the week of a calendar date, or undefined when it isn't one. */
function weekdayOrUndefined(date: string): Weekday | undefined {
  return WEEKDAYS_FROM_SUNDAY[new Date(`${date}T00:00:00Z`).getUTCDay()];
}

/** The day of the week of a calendar date, for the `weekday` the tools give with every date (Q22). */
export function weekdayOf(date: LocalDate): Weekday {
  const weekday = weekdayOrUndefined(date);
  if (weekday === undefined) throw new RangeError(`not a date: ${date}`);
  return weekday;
}

/** How an appointment is made or changed (10.3 `mode`): at once, or as a request the organization confirms. */
export const BookingModeSchema = z.enum(['book', 'request']);
export type BookingMode = z.infer<typeof BookingModeSchema>;

/** How a service can be booked by phone: a booking mode, or `none` (not by phone). */
export const ServiceBookingSchema = z.enum(['book', 'request', 'none']);
export type ServiceBooking = z.infer<typeof ServiceBookingSchema>;

/**
 * What happens to a callback the caller asked for (10.3, OUT-8; QUESTIONS.md Q18). A callback task is
 * created whenever a callback is asked for and there is a number to call:
 * - `automatic`: the task runs on its own. Auto-callback is on, and mayCall's standing checks pass for
 *   the number now (11.2 steps 1 to 4: outbound on, the number guard, blocks, consent).
 * - `staff_will_call`: the task is held for the organization's staff. Auto-callback is off, or a
 *   standing check fails: outbound is off, the number fails the number guard (an international number,
 *   for example), the contact is blocked, or the number is on the do-not-call list or opted out.
 * - `not_possible`: no number to call back (withheld, and none given). No task.
 * - `not_arranged`: a callback was asked for and there is a number, but the callback task could not be
 *   made (TaskService.createCallback failed). No task. The message is kept all the same, with the
 *   number to call back, so staff read the request in it; the agent promises no call (QUESTIONS.md
 *   Q234).
 * - `not_requested`: no callback was asked for. No task.
 * Only calling windows, caps and retries are decided when the task runs (11.2 steps 5 to 7), so the
 * agent never promises a time.
 */
export const MessageCallbackSchema = z.enum([
  'automatic',
  'staff_will_call',
  'not_possible',
  'not_arranged',
  'not_requested',
]);
export type MessageCallback = z.infer<typeof MessageCallbackSchema>;

/** How verifyCaller checks identity (10.3; IN-5, 11.3). */
export const VerifyCallerMethodSchema = z.enum(['pin', 'text_code', 'confirm_subject']);
export type VerifyCallerMethod = z.infer<typeof VerifyCallerMethodSchema>;

/**
 * The methods each direction accepts (`verifyMethodAllowed`); any other is refused with `not_allowed`
 * by the ToolDispatcher, and again by CallerVerification. Inbound, a change needs a keypad PIN or a
 * texted code (IN-5): the caller's word is never enough. `pin` works only on a call whose engine
 * reports key presses (`CallContext.keypad`): on the fallback engines the digits reach the model and
 * the transcript instead of the runner, so `pin` is refused and the agent uses `text_code` (4.1).
 * Outbound, the call went to the number on file, and only `confirm_subject` meets the identity rule
 * (OUT-6, 11.3).
 */
export const VERIFY_CALLER_METHODS: {
  readonly inbound: readonly VerifyCallerMethod[];
  readonly outbound: readonly VerifyCallerMethod[];
} = { inbound: ['pin', 'text_code'], outbound: ['confirm_subject'] };

/** Whether this call accepts a verifyCaller method: its direction's list, and `pin` only with a keypad (4.1). */
export function verifyMethodAllowed(ctx: CallContext, method: VerifyCallerMethod): boolean {
  if (!VERIFY_CALLER_METHODS[ctx.direction].includes(method)) return false;
  return method !== 'pin' || (ctx.direction === 'inbound' && ctx.keypad);
}

const Text = (max: number) => z.string().trim().min(1).max(max);

/** A day's weekday matches its date; a date that isn't one is left to the date's own check. */
const weekdayMatches = (value: { date: string; weekday: Weekday }): boolean =>
  weekdayOrUndefined(value.date) === undefined || weekdayOrUndefined(value.date) === value.weekday;

const DATE = "YYYY-MM-DD, in the organization's time zone";
const TIME = "HH:MM, 24-hour, in the organization's time zone";

// Shapes the outputs share ---------------------------------------------------------------------

/** One opening interval of the weekly hours (10.3 getOrgHours). */
export const ToolOpeningIntervalSchema = z
  .strictObject({
    day: WeekdaySchema.describe('The day of the week.'),
    opens: LocalTimeSchema.describe(`When it opens, ${TIME}.`),
    closes: LocalTimeSchema.or(z.literal('24:00')).describe(
      `When it closes, ${TIME}; always after opens. 24:00 is midnight at the end of the day. Hours past midnight continue in the next day's entry from 00:00.`,
    ),
  })
  .refine((interval) => interval.closes > interval.opens, {
    path: ['closes'],
    message: 'closes is after opens',
  });
export type ToolOpeningInterval = z.infer<typeof ToolOpeningIntervalSchema>;

/** A closure: days the organization is closed, overriding the weekly hours (10.3 getOrgHours; IN-2). */
export const ToolClosureSchema = z
  .strictObject({
    start_date: LocalDateSchema.describe(`The first day closed, ${DATE}.`),
    end_date: LocalDateSchema.describe(`The last day closed, inclusive, ${DATE}.`),
    note: z.string().nullable().describe('Why it is closed, such as "Christmas"; null when not given.'),
  })
  .refine((closure) => closure.end_date >= closure.start_date, {
    path: ['end_date'],
    message: 'end_date is on or after start_date',
  });
export type ToolClosure = z.infer<typeof ToolClosureSchema>;

/** A service, as getServices shows it (10.3; IN-2). */
export const ToolServiceSchema = z.strictObject({
  id: IdSchema.describe('The service ID. Pass it as `service` to findOpenings and bookAppointment.'),
  name: z.string().describe("The service's name, as the organization calls it."),
  description: z.string().nullable().describe("What the service is; null when the organization didn't say."),
  duration_minutes: z
    .number()
    .int()
    .positive()
    .nullable()
    .describe("How long it takes, in minutes; null when it varies or isn't set."),
  price: z
    .strictObject({
      amount_minor: NonNegativeMoneyJsonSchema.shape.amount_minor.describe(
        "The amount in the currency's minor unit: 4000 with currency CAD is $40.00.",
      ),
      currency: NonNegativeMoneyJsonSchema.shape.currency.describe('The currency, such as CAD.'),
    })
    .nullable()
    .describe('The price; null when there is no single price.'),
  price_note: z
    .string()
    .nullable()
    .describe('Words about the price, such as "from $40" or "free consultation"; null when there are none.'),
  booking: ServiceBookingSchema.describe(
    'How it can be booked by phone: `book`, booked at once; `request`, the organization confirms it later; `none`, not by phone, so offer to take a message.',
  ),
});
export type ToolService = z.infer<typeof ToolServiceSchema>;

/** A passage searchKnowledge returns (7.6, 10.3). */
export const ToolPassageSchema = z
  .strictObject({
    text: z.string().describe("The passage, from the organization's own documents, FAQs or services."),
    kind: z.enum(['document', 'faq', 'service']).describe('Where it comes from.'),
    document_id: IdSchema.nullable().describe('The document it comes from; null for FAQs and services.'),
  })
  .refine((passage) => (passage.kind === 'document') === (passage.document_id !== null), {
    path: ['document_id'],
    message: 'a document passage names its document; FAQs and services name none',
  });
export type ToolPassage = z.infer<typeof ToolPassageSchema>;

/**
 * An open slot (10.3 findOpenings). Its `id` is opaque and taken back unchanged by bookAppointment
 * and changeAppointment, so the model never rebuilds a time; the date and times are for saying. Every
 * slot starts and ends on its `date` (never past 24:00), contains no clock change, and neither starts
 * nor ends at a time the clocks skip or repeat that day (QUESTIONS.md Q22).
 */
export const ToolSlotSchema = z
  .strictObject({
    id: IdSchema.describe('The slot ID. Pass it unchanged as `slot` to bookAppointment or changeAppointment.'),
    date: LocalDateSchema.describe(`The day, ${DATE}.`),
    weekday: WeekdaySchema.describe('The day of the week of `date`. Say it with the date.'),
    start_time: LocalTimeSchema.describe(`When it starts, ${TIME}.`),
    end_time: LocalTimeSchema.or(z.literal('24:00')).describe(
      `When it ends, ${TIME}; 24:00 is midnight at the end of the day.`,
    ),
    staff_name: z.string().nullable().describe("Who it is with; null when it doesn't matter."),
  })
  .refine((slot) => slot.end_time > slot.start_time, { path: ['end_time'], message: 'end_time is after start_time' })
  .refine(weekdayMatches, { path: ['weekday'], message: 'weekday is the day of the week of date' });
export type ToolSlot = z.infer<typeof ToolSlotSchema>;

/**
 * An appointment as findMyAppointment shows it (10.3 "masked list"; IN-5, OUT-6, 12 "Wrong-party
 * disclosure"). Until its owner is verified on this call, whichever way it was found, the name is
 * initials and `service` and `time` are null; the date and status show (QUESTIONS.md Q21).
 */
export const ToolAppointmentSchema = z
  .strictObject({
    id: IdSchema.describe('The appointment ID. Pass it to verifyCaller and changeAppointment.'),
    service: z
      .string()
      .nullable()
      .describe(
        'The service booked; null until the owner is verified on this call. Verify with verifyCaller first, and never guess.',
      ),
    date: LocalDateSchema.describe(`The day, ${DATE}.`),
    weekday: WeekdaySchema.describe('The day of the week of `date`. Say it with the date.'),
    time: LocalTimeSchema.nullable().describe(
      `When it starts, ${TIME}; null until the owner is verified on this call. Verify with verifyCaller first, and never guess.`,
    ),
    name_masked: z
      .string()
      .describe('The name it is under, as initials until its owner is verified. Never guess or say more than this.'),
    status: z
      .enum(['booked', 'requested', 'confirmed'])
      .describe(
        '`booked`: booked. `requested`: waiting for the organization to confirm it. `confirmed`: booked, and the customer confirmed they will come.',
      ),
  })
  .refine((appointment) => (appointment.service === null) === (appointment.time === null), {
    path: ['time'],
    message: 'service and time are both shown, once the owner is verified, or both null',
  })
  .refine(weekdayMatches, { path: ['weekday'], message: 'weekday is the day of the week of date' });
export type ToolAppointment = z.infer<typeof ToolAppointmentSchema>;

// Inputs and outputs ----------------------------------------------------------------------------

/** For tools that take no input: an empty object. */
export const ToolNoInputSchema = z.strictObject({});
export type ToolNoInput = z.infer<typeof ToolNoInputSchema>;

export const ToolOkOutputSchema = z.strictObject({ ok: z.literal(true).describe('Done.') });
export type ToolOkOutput = z.infer<typeof ToolOkOutputSchema>;

/** transferCall and endCall act after the agent's current speech ends (9.1 "Transfer"). */
export const ToolQueuedOutputSchema = z.strictObject({
  status: z.literal('queued').describe('It happens once you finish speaking.'),
});
export type ToolQueuedOutput = z.infer<typeof ToolQueuedOutputSchema>;

/**
 * getOrgHours (10.3). `today`, its weekday and `now` let the model work out "next Tuesday" for
 * findOpenings and findMyAppointment; the session instructions carry them too (10.2).
 */
export const GetOrgHoursOutputSchema = z
  .strictObject({
    time_zone: TimeZoneSchema.describe(
      "The organization's time zone. Every date and time the tools give or take is local to it.",
    ),
    today: LocalDateSchema.describe(`Today's date, ${DATE}. Work out dates such as "next Tuesday" from it.`),
    today_weekday: WeekdaySchema.describe('The day of the week today.'),
    now: LocalTimeSchema.describe(`The time now, ${TIME}.`),
    open_now: z.boolean().describe('Whether the organization is open right now, closures included.'),
    weekly: z
      .array(ToolOpeningIntervalSchema)
      .describe(
        'The regular weekly hours, one entry per opening interval: a day with a lunch break has two entries, and a day with none is closed.',
      ),
    closures: z
      .array(ToolClosureSchema)
      .describe('Upcoming closures, such as holidays, nearest first. They override the weekly hours.'),
  })
  .refine((hours) => weekdayMatches({ date: hours.today, weekday: hours.today_weekday }), {
    path: ['today_weekday'],
    message: 'today_weekday is the day of the week of today',
  });
export type GetOrgHoursOutput = z.infer<typeof GetOrgHoursOutputSchema>;

export const GetServicesOutputSchema = z.strictObject({
  services: z.array(ToolServiceSchema).describe('The services the organization offers.'),
});
export type GetServicesOutput = z.infer<typeof GetServicesOutputSchema>;

export const SearchKnowledgeInputSchema = z.strictObject({
  query: Text(500).describe('What the caller wants to know, as a short question.'),
});
export type SearchKnowledgeInput = z.infer<typeof SearchKnowledgeInputSchema>;

/**
 * How searchKnowledge counts tokens for its cap (7.6 "trimmed to 380 tokens"; QUESTIONS.md Q22). The
 * design names no tokenizer, each engine has its own, and contracts take no dependency, so the count
 * is OpenAI's two rules of thumb, about 4 characters or 3/4 of a word per token, taking the larger:
 * max(ceil(Unicode code points / 4), ceil(whitespace-separated words * 4 / 3)). It aims high, so a
 * result under the cap is likely under it for a real tokenizer too.
 */
export function knowledgeTokens(text: string): number {
  const codePoints = Array.from(text).length;
  const words = text.match(/\S+/g)?.length ?? 0;
  return Math.max(Math.ceil(codePoints / 4), Math.ceil((words * 4) / 3));
}

/** At most SEARCH_KNOWLEDGE_MAX_TOKENS tokens of passages in all, by `knowledgeTokens` (7.6). */
export const SearchKnowledgeOutputSchema = z
  .strictObject({
    passages: z
      .array(ToolPassageSchema)
      .describe(
        `The best matches first, at most ${SEARCH_KNOWLEDGE_MAX_TOKENS} tokens in all. Empty when nothing matched.`,
      ),
  })
  .refine(
    (output) =>
      output.passages.reduce((sum, passage) => sum + knowledgeTokens(passage.text), 0) <= SEARCH_KNOWLEDGE_MAX_TOKENS,
    { path: ['passages'], message: `at most ${SEARCH_KNOWLEDGE_MAX_TOKENS} tokens of passages in all` },
  );
export type SearchKnowledgeOutput = z.infer<typeof SearchKnowledgeOutputSchema>;

/**
 * takeMessage (10.3). `wants_callback` is how the caller asks for a callback, which the design's
 * input doesn't name (QUESTIONS.md Q18).
 */
export const TakeMessageInputSchema = z.strictObject({
  name: Text(120).optional().describe("The caller's name, if they gave it."),
  callback_number: E164Schema.optional().describe(
    'The number to call back, such as +15145550100, when it differs from the number they are calling from or theirs is withheld.',
  ),
  body: Text(2000).describe('The message, with every detail the caller wants passed on.'),
  urgent: z.boolean().optional().describe('True when the caller says it is urgent.'),
  wants_callback: z.boolean().optional().describe('True when the caller asks to be called back.'),
});
export type TakeMessageInput = z.infer<typeof TakeMessageInputSchema>;

export const TakeMessageOutputSchema = z
  .strictObject({
    message_id: IdSchema.describe('The message ID.'),
    callback: MessageCallbackSchema.describe(
      'What happens to the callback: `automatic`, we will call back on our own; `staff_will_call`, the staff will call back; `not_possible`, there is no number to call back, so ask for one or say so; `not_arranged`, the message was saved with the request and the number, but no callback could be set up, so say the message is passed on to the staff and promise no call; `not_requested`, none was asked for. Promise only what this says.',
    ),
    callback_task_id: IdSchema.nullable().describe('The callback task, when one was created; null otherwise.'),
  })
  .refine(
    (output) =>
      (output.callback_task_id !== null) === (output.callback === 'automatic' || output.callback === 'staff_will_call'),
    {
      path: ['callback_task_id'],
      message: 'a callback task exists exactly when the callback is automatic or staff_will_call',
    },
  );
export type TakeMessageOutput = z.infer<typeof TakeMessageOutputSchema>;

export const FindOpeningsInputSchema = z
  .strictObject({
    service: Text(120).describe('The service: its ID from getServices, or its name.'),
    date_from: LocalDateSchema.describe(`The first day to search, ${DATE}.`),
    date_to: LocalDateSchema.optional().describe(
      `The last day to search, inclusive, ${DATE}. Leave it out for the earliest openings from date_from on.`,
    ),
    staff: Text(120).optional().describe("A staff member's name, only when the caller asks for someone."),
  })
  .refine((input) => input.date_to === undefined || input.date_to >= input.date_from, {
    path: ['date_to'],
    message: 'date_to is on or after date_from',
  });
export type FindOpeningsInput = z.infer<typeof FindOpeningsInputSchema>;

export const FindOpeningsOutputSchema = z.strictObject({
  slots: z
    .array(ToolSlotSchema)
    .max(FIND_OPENINGS_MAX_SLOTS)
    .describe(
      `Up to ${FIND_OPENINGS_MAX_SLOTS} open slots, earliest first. Empty when nothing is open in those days: say so and offer other days.`,
    ),
});
export type FindOpeningsOutput = z.infer<typeof FindOpeningsOutputSchema>;

/**
 * bookAppointment (10.3). `phone` is the number the caller gives when theirs is withheld, read back to
 * them, and the booking goes under it (Yuri, 8 December 2026, review item 26). AppointmentService
 * refuses a withheld caller's booking without it, and a `phone` on a call whose number is known.
 */
export const BookAppointmentInputSchema = z.strictObject({
  service: Text(120).describe('The same service you gave findOpenings.'),
  slot: IdSchema.describe('A slot `id` from findOpenings, unchanged.'),
  name: Text(120).describe('The name the appointment is under, as the caller gave it.'),
  mode: BookingModeSchema.describe(
    "The service's `booking` from getServices: `book` to book it now, `request` to ask the organization to confirm it.",
  ),
  phone: E164Schema.optional().describe(
    "Only when the caller's number is withheld: the number to book under, such as +15145550100. Ask for it, read it back, and pass it once they confirm it. Leave it out when their number is known.",
  ),
});
export type BookAppointmentInput = z.infer<typeof BookAppointmentInputSchema>;

/** The service answers `requested` when it turns a `book` into a request; the model says only what `status` says. */
export const BookAppointmentOutputSchema = z.strictObject({
  appointment_id: IdSchema.describe('The appointment ID.'),
  status: z
    .enum(['booked', 'requested'])
    .describe(
      '`booked`: it is booked. `requested`: the organization will confirm it, so tell the caller it is a request, not a booking. A `book` can come back as `requested`: say only what this says.',
    ),
});
export type BookAppointmentOutput = z.infer<typeof BookAppointmentOutputSchema>;

/** findMyAppointment (10.3): by the caller's number, or by name and date, never one of the two. */
export const FindMyAppointmentInputSchema = z
  .strictObject({
    name: Text(120)
      .optional()
      .describe(
        "The name the appointment is under. Give it with date when the caller's number finds nothing; leave both out to search by the caller's number.",
      ),
    date: LocalDateSchema.optional().describe(`The day of the appointment, ${DATE}. Give it with name.`),
  })
  .refine((input) => (input.name === undefined) === (input.date === undefined), {
    message: 'give both name and date, or neither',
  });
export type FindMyAppointmentInput = z.infer<typeof FindMyAppointmentInputSchema>;

/** Outbound, only the call's subject appointment is listed (OUT-6). */
export const FindMyAppointmentOutputSchema = z.strictObject({
  appointments: z
    .array(ToolAppointmentSchema)
    .describe('The appointments found, soonest first. Empty when none match: ask for the name and date.'),
});
export type FindMyAppointmentOutput = z.infer<typeof FindMyAppointmentOutputSchema>;

/**
 * verifyCaller (10.3). It verifies the owner of an appointment, the contact whose number on file gets
 * the texted code and whose PIN is checked; without `appointment_id`, the contact on the caller's
 * number (QUESTIONS.md Q21). A PIN is never passed as `value`: it is typed on the keypad and reaches
 * the runner as key presses (10.2) on engines that report them, so it stays out of the transcript; on
 * the others `pin` is refused (`verifyMethodAllowed`, 4.1). The outcome of a PIN reaches the model as
 * a session instruction, never as this tool's answer (10.2 `session.instructions.append`).
 */
export const VerifyCallerInputSchema = z
  .strictObject({
    method: VerifyCallerMethodSchema.describe(
      'Inbound: `pin`, the caller types their PIN on the keypad, or `text_code`, a code is texted to the number on file and the caller reads it back. Outbound: `confirm_subject`, the person who answered confirms they are the person this call is for.',
    ),
    appointment_id: IdSchema.optional().describe(
      'The appointment whose owner you are verifying, from findMyAppointment. Leave it out to verify the person whose number is calling.',
    ),
    value: Text(64)
      .optional()
      .describe(
        "`text_code`: leave it out to text a code, then call again with the code the caller reads back. `confirm_subject`: always give the person's own words confirming who they are, in one call. `pin`: never give it; the PIN is typed on the keypad, never said.",
      ),
  })
  .refine((input) => input.method !== 'pin' || input.value === undefined, {
    path: ['value'],
    message: 'a PIN is typed on the keypad, never passed as value',
  })
  .refine((input) => input.method !== 'confirm_subject' || input.value !== undefined, {
    path: ['value'],
    message: "confirm_subject needs the person's own words as value",
  });
export type VerifyCallerInput = z.infer<typeof VerifyCallerInputSchema>;

export const VerifyCallerOutputSchema = z.strictObject({
  status: z
    .enum(['verified', 'not_verified', 'code_sent', 'awaiting_keypad'])
    .describe(
      "`verified`: go ahead. `not_verified`: it didn't match, so share nothing more. `code_sent`: a code was texted; ask the caller to read it back. `awaiting_keypad`: ask the caller to type their PIN on the keypad now; the result comes to you as an instruction, so don't call verifyCaller again while they type.",
    ),
  attempts_left: z
    .number()
    .int()
    .min(0)
    .describe(
      'Checks left on this call. Each code texted and each keypad entry started uses one, so resend a code only when asked. At 0, offer to take a message instead.',
    ),
});
export type VerifyCallerOutput = z.infer<typeof VerifyCallerOutputSchema>;

/**
 * changeAppointment (10.3). Inbound, the ToolDispatcher refuses it with `not_verified` until
 * verifyCaller succeeded with `pin` or `text_code` (`after_verification`), and AppointmentService
 * answers `not_verified` when the verified contact doesn't own the appointment (IN-5). Outbound, only
 * the call's subject (OUT-6), after `confirm_subject`. On a service whose booking is `request`, a
 * cancellation or a confirmation takes effect at once and only a new time waits for the organization;
 * on a `none` service every change waits (Yuri, 8 December 2026, review item 27).
 */
/** What changeAppointment does to an appointment: cancel it, move it, or confirm the customer will come. */
export const ChangeAppointmentActionSchema = z.enum(['cancel', 'reschedule', 'confirm']);
export type ChangeAppointmentAction = z.infer<typeof ChangeAppointmentActionSchema>;

export const ChangeAppointmentInputSchema = z
  .strictObject({
    appointment_id: IdSchema.describe('The appointment, from findMyAppointment.'),
    action: ChangeAppointmentActionSchema.describe(
      '`cancel`; `reschedule` to a new slot; or `confirm` that the customer will come.',
    ),
    slot: IdSchema.optional().describe('Only to reschedule: a slot `id` from findOpenings, unchanged.'),
    mode: BookingModeSchema.describe(
      "`book` to make the change now, `request` to ask the organization to make it. To cancel or confirm, pass `book`. To reschedule, pass `book` only when the service's `booking` from getServices is `book`, else `request`.",
    ),
  })
  .refine((input) => input.action !== 'reschedule' || input.slot !== undefined, {
    path: ['slot'],
    message: 'a reschedule needs a slot',
  })
  .refine((input) => input.action === 'reschedule' || input.slot === undefined, {
    path: ['slot'],
    message: 'only a reschedule takes a slot',
  });
export type ChangeAppointmentInput = z.infer<typeof ChangeAppointmentInputSchema>;

export const ChangeAppointmentOutputSchema = z
  .strictObject({
    result: z
      .enum(['cancelled', 'rescheduled', 'confirmed', 'requested', 'refused'])
      .describe(
        'What happened. `requested`: the organization will make the change, so tell the caller it is a request. `refused`: nothing changed; say why.',
      ),
    reason: z
      .string()
      .nullable()
      .describe('Why the change was refused, in words you can say to the caller; null unless refused.'),
  })
  .refine((output) => (output.result === 'refused') === (output.reason !== null), {
    path: ['reason'],
    message: 'a reason is given exactly when the change is refused',
  });
export type ChangeAppointmentOutput = z.infer<typeof ChangeAppointmentOutputSchema>;

/**
 * recordPreference (10.3; L-1, L-2, 11.3). `wording` is the proof L-1 asks for, stored in
 * `consents.wording` with the call as the source (QUESTIONS.md Q19). `any` is for withdrawals only.
 */
export const RecordPreferenceInputSchema = z
  .strictObject({
    channel: ConsentChannelSchema.describe('`voice` for calls, `sms` for texts.'),
    purpose: ConsentPurposeSchema.describe(
      'What the calls or texts are for. Consent asked when booking is `reminder`: it covers reminders, confirmations and rescheduling of that booking. `any` only with withdrawn: "stop calling me" is voice, any, withdrawn, and puts the number on the do-not-call list.',
    ),
    status: ConsentStatusSchema.describe(
      '`granted` when the person agrees; `withdrawn` when they refuse or ask to stop.',
    ),
    wording: Text(500).describe(
      "Your question and the person's answer, word for word: the proof of what they agreed to.",
    ),
  })
  .refine((input) => input.purpose !== 'any' || input.status === 'withdrawn', {
    path: ['purpose'],
    message: 'any is only for withdrawals ("stop calling me")',
  });
export type RecordPreferenceInput = z.infer<typeof RecordPreferenceInputSchema>;

export const RecordPreferenceOutputSchema = z.strictObject({
  consent_id: IdSchema.describe('The consent record ID.'),
});
export type RecordPreferenceOutput = z.infer<typeof RecordPreferenceOutputSchema>;

export const NoteUnansweredQuestionInputSchema = z.strictObject({
  question: Text(500).describe("The question you couldn't answer, in the caller's words."),
});
export type NoteUnansweredQuestionInput = z.infer<typeof NoteUnansweredQuestionInputSchema>;

export const TransferCallInputSchema = z.strictObject({
  target: Text(120).describe('The name of one of your transfer targets, exactly as your instructions give it.'),
});
export type TransferCallInput = z.infer<typeof TransferCallInputSchema>;

export const EndCallInputSchema = z.strictObject({
  reason: Text(200).describe('Why the call ends, in a few words, such as "caller said goodbye".'),
});
export type EndCallInput = z.infer<typeof EndCallInputSchema>;

/**
 * setTaskOutcome (10.3; OUT-4). `opted_out` means "stop calling me": TaskService also records voice,
 * any, withdrawn for the callee's number in the same transaction, which puts it on the do-not-call
 * list, unless the call already recorded that withdrawal (11.3, L-2; QUESTIONS.md Q20).
 */
export const SetTaskOutcomeInputSchema = z.strictObject({
  outcome: AgentTaskOutcomeSchema.describe(
    "`completed`: the call did what it was for. `voicemail`: you reached voicemail. `failed`: it couldn't be done. `opted_out`: the person asked not to be called again; this also puts their number on the do-not-call list.",
  ),
  note: Text(500).optional().describe('A short note for the organization, such as what the person decided.'),
});
export type SetTaskOutcomeInput = z.infer<typeof SetTaskOutcomeInputSchema>;

// The catalog -----------------------------------------------------------------------------------

/**
 * When a tool is offered on an inbound call (10.3). Call setup mints only offered tools into the
 * call token (6.3), and the ToolDispatcher checks every gate again before it calls a service:
 * - `yes` / `no`
 * - `after_verification`: offered, but the ToolDispatcher refuses it with `not_verified` until
 *   verifyCaller succeeded with `pin` or `text_code` on this call (CallerVerification's state); the
 *   domain service also checks that the verified contact owns what is changed (IN-5).
 */
export type InboundAvailability = 'yes' | 'no' | 'after_verification';

/**
 * When a tool is offered on an outbound call (10.3). Whoever mints an outbound call's token, the
 * dialer for an engine-dials (Out-A) placement or call setup when it accepts an Out-B bridge (6.2; 9.2
 * "Out-B bridge" step 3), mints only the tools offered for the call's task into it (6.3), and the
 * ToolDispatcher checks every gate again before it calls a service:
 * - `yes` / `no`
 * - `reschedule_tasks`: only when the call's task has the purpose `reschedule`; otherwise `not_allowed`
 * - `subject_only`: limited to the call's subject, the appointment the task is about; AppointmentService
 *   answers anything else `not_found` (OUT-6)
 * - `if_allowed`: only when the call's task allows transfers (`allow_transfer`, off by default;
 *   QUESTIONS.md Q23); otherwise `not_allowed`
 */
export type OutboundAvailability = 'yes' | 'no' | 'reschedule_tasks' | 'subject_only' | 'if_allowed';

/** A tool's input is always a JSON object, because an MCP `inputSchema` must be one (10.2). */
export interface ToolDefinition<I extends z.ZodObject = z.ZodObject, O extends z.ZodObject = z.ZodObject> {
  /** For the model. */
  description: string;
  input: I;
  output: O;
  inbound: InboundAvailability;
  outbound: OutboundAvailability;
  /**
   * Outbound: the ToolDispatcher refuses it with `not_verified` until verifyCaller(confirm_subject)
   * succeeded on the call, because until then nothing about the reason for the call or the person
   * called may be said: only what the opening itself says, which is that an AI agent is calling, that
   * the call is recorded, the organization's name and callback number, and in Canada its email or
   * mailing address (L-4; 9.2 "Opening"; OUT-6, 11.3; QUESTIONS.md Q21). That covers the tools for the call's subject
   * (findMyAppointment and changeAppointment, and findOpenings to reschedule it) and those that give
   * the organization's hours, services and knowledge (getOrgHours, getServices, searchKnowledge). Tools
   * that disclose neither and must work before identity is confirmed don't need it: verifyCaller;
   * recordPreference, so that a withdrawal such as "stop calling me" is recorded at once (L-2;
   * ConsentService refuses a grant until then); takeMessage; noteUnansweredQuestion; transferCall;
   * endCall; setTaskOutcome.
   */
  outboundNeedsIdentity: boolean;
}

function tool<I extends z.ZodObject, O extends z.ZodObject>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return definition;
}

export const TOOLS = {
  getOrgHours: tool({
    description:
      "The organization's time zone, today's date and the time now, its weekly opening hours, whether it is open now, and upcoming closures.",
    input: ToolNoInputSchema,
    output: GetOrgHoursOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: true,
  }),
  getServices: tool({
    description:
      'The services the organization offers, with durations, prices and whether each can be booked by phone.',
    input: ToolNoInputSchema,
    output: GetServicesOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: true,
  }),
  searchKnowledge: tool({
    description: `Searches the organization's documents, FAQs and services, and returns up to ${SEARCH_KNOWLEDGE_MAX_TOKENS} tokens of passages. Answer only from them; if they don't answer the question, say so and call noteUnansweredQuestion.`,
    input: SearchKnowledgeInputSchema,
    output: SearchKnowledgeOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: true,
  }),
  takeMessage: tool({
    description:
      'Takes a message for the organization. Set wants_callback when the caller asks to be called back, then tell them what `callback` says will happen.',
    input: TakeMessageInputSchema,
    output: TakeMessageOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
  findOpenings: tool({
    description: `Finds up to ${FIND_OPENINGS_MAX_SLOTS} open appointment slots for a service, earliest first.`,
    input: FindOpeningsInputSchema,
    output: FindOpeningsOutputSchema,
    inbound: 'yes',
    outbound: 'reschedule_tasks',
    outboundNeedsIdentity: true,
  }),
  bookAppointment: tool({
    description:
      "Books a slot from findOpenings, or requests it when the service's booking is `request`. When the caller's number is withheld, ask for the number to book under and pass it as phone. Tell the caller what `status` says.",
    input: BookAppointmentInputSchema,
    output: BookAppointmentOutputSchema,
    inbound: 'yes',
    outbound: 'no',
    outboundNeedsIdentity: false,
  }),
  findMyAppointment: tool({
    description:
      "Finds the caller's appointments: by the number they are calling from, or by the name and date they give. Until the owner is verified with verifyCaller, the name is initials and the service and time are hidden: don't guess them.",
    input: FindMyAppointmentInputSchema,
    output: FindMyAppointmentOutputSchema,
    inbound: 'yes',
    outbound: 'subject_only',
    outboundNeedsIdentity: true,
  }),
  verifyCaller: tool({
    description:
      "Checks who you are speaking to. Inbound, before changing an appointment: a keypad PIN or a code texted to the number on file; if pin is refused, use text_code. With pin, the caller types on the keypad and the result comes to you as an instruction: wait for it, and don't call verifyCaller again while they type, because each new pin or text_code check replaces the pending one and uses a try. Outbound, before sharing any details: the person confirms, in their own words, that they are who the call is for.",
    input: VerifyCallerInputSchema,
    output: VerifyCallerOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
  changeAppointment: tool({
    description:
      "Cancels, reschedules or confirms an appointment. Verify its owner with verifyCaller first. When the service's booking is `request`, a cancellation or a confirmation still takes effect at once and only a new time is a request. Tell the caller what `result` says.",
    input: ChangeAppointmentInputSchema,
    output: ChangeAppointmentOutputSchema,
    inbound: 'after_verification',
    outbound: 'subject_only',
    outboundNeedsIdentity: true,
  }),
  recordPreference: tool({
    description:
      'Records what the person agrees to or refuses: calls or texts, for a purpose. When they say "stop calling me", record voice, any, withdrawn at once. When the caller\'s number is withheld nothing can be recorded and you get not_allowed: take an urgent message with takeMessage giving the number they want removed or what they agreed to, so the staff record it.',
    input: RecordPreferenceInputSchema,
    output: RecordPreferenceOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
  noteUnansweredQuestion: tool({
    description: "Notes a question you couldn't answer, so the organization can add the answer.",
    input: NoteUnansweredQuestionInputSchema,
    output: ToolOkOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
  transferCall: tool({
    description: 'Transfers the call to one of your transfer targets once you finish speaking.',
    input: TransferCallInputSchema,
    output: ToolQueuedOutputSchema,
    inbound: 'yes',
    outbound: 'if_allowed',
    outboundNeedsIdentity: false,
  }),
  endCall: tool({
    description: 'Ends the call once you finish speaking. Say goodbye first.',
    input: EndCallInputSchema,
    output: ToolQueuedOutputSchema,
    inbound: 'yes',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
  setTaskOutcome: tool({
    description: 'Records how this outbound call went against its purpose. Call it once, before you end the call.',
    input: SetTaskOutcomeInputSchema,
    output: ToolOkOutputSchema,
    inbound: 'no',
    outbound: 'yes',
    outboundNeedsIdentity: false,
  }),
} as const;

export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as ToolName[];
export const ToolNameSchema = z.enum(TOOL_NAMES as [ToolName, ...ToolName[]]);

export type ToolInput<N extends ToolName> = z.infer<(typeof TOOLS)[N]['input']>;
export type ToolOutput<N extends ToolName> = z.infer<(typeof TOOLS)[N]['output']>;

/** Why a tool call failed, in words the model can act on (10.3). */
export const ToolErrorCodeSchema = z.enum([
  'invalid_input',
  'not_allowed',
  'not_verified',
  'not_found',
  'conflict',
  'unavailable',
]);
export type ToolErrorCode = z.infer<typeof ToolErrorCodeSchema>;

/**
 * A tool call that failed (10.3; QUESTIONS.md Q25). The ToolDispatcher makes one from any failure,
 * the same on every path:
 * - Input that fails the tool's schema is `invalid_input`, with the schema's issues in `message`; never
 *   the validator's default 400.
 * - A DomainError the tool's service method throws keeps its code and message (`toToolError`).
 * - Anything else (a VendorError, a database error, a bug, or a DomainError thrown by a read of the
 *   call's facts or by the commit) rolls the tool's transaction back and is logged with its detail.
 *   The model gets `unavailable` with a fixed message, and none of the detail.
 *
 * How it reaches the model:
 * - `/mcp`: a CallToolResult with `isError: true` and one text content block holding this whole
 *   object as JSON, without `structuredContent`, so a client that checks `structuredContent` against
 *   the published `outputSchema` doesn't reject it. A success carries the output as
 *   `structuredContent` and as JSON text. `/mcp` publishes each tool's output schema as its
 *   `outputSchema`.
 * - `/tools/{name}`: HTTP 200 with this object as the body, so every engine passes it to its model;
 *   provisional until phase 0 confirms each engine, GPT-Live's MCP client included (20.1 row 1).
 * - Client delegation: the runner hands the same object to the engine as the tool's result.
 * A missing, expired or revoked call token, or a tool the token doesn't allow, is not a tool error:
 * the shared handler answers with problem+json 401 or 403 (6.3, 10.4).
 */
export const ToolErrorSchema = z.strictObject({
  error: z.strictObject({
    code: ToolErrorCodeSchema.describe(
      "`invalid_input`: fix the input and try again. `not_allowed`: not on this call. `not_verified`: verify with verifyCaller first. `not_found`: no such item. `conflict`: it just changed, such as a slot taken; search again. `unavailable`: it can't be done right now; offer to take a message.",
    ),
    message: z.string().describe('What went wrong, in words you can act on.'),
  }),
});
export type ToolError = z.infer<typeof ToolErrorSchema>;
