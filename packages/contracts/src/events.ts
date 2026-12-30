// The event catalog (20.1 row 6): every event's name, scope, where it goes and its payload, for the
// live events streams (10.9) and outgoing webhooks (10.5, 14.6). W1-EVT writes each event as an
// `events` row in the same transaction as the change (8, 10.9) through an EventSink, reads the rows
// below the safe horizon for the streams, and delivers webhooks with Standard Webhooks headers.
//
// Payloads are thin (7.7 "Thin payloads"): IDs, statuses, counts, codes and amounts. Never a title, a
// file name, a message body, a name or phone number, extracted text or a signed URL; `call.turn`
// alone carries text, one final transcript turn (10.9). Clients re-read the object an event names
// (10.9 "Data"). JSON, so snake_case keys and ISO 8601 timestamps.

import { z } from 'zod';
import {
  DirectionSchema,
  type EventId,
  EventIdSchema,
  IdSchema,
  LocalDateSchema,
  MoneyJsonSchema,
  type OrgId,
  type OrgTransaction,
  type Timestamp,
  TimestampSchema,
} from './common.ts';
import {
  DOC_STATUSES,
  DocCountsSchema,
  DocErrorSchema,
  DocProgressSchema,
  DocStageSchema,
  type DocStatus,
  DocStatusSchema,
} from './documents.ts';
import { AppointmentStatusSchema } from './domains/appointments.ts';
import { CallTaskReasonSchema, CallTaskStatusSchema } from './domains/tasks.ts';
import {
  ChangeAppointmentActionSchema,
  ConsentChannelSchema,
  ConsentStatusSchema,
  OutboundPurposeSchema,
  TaskOutcomeSchema,
} from './tools.ts';
import { BillingAccountStateSchema, BillingIntervalSchema } from './vendors/billing-provider.ts';
import { VendorSchema } from './vendors/credentials.ts';
import { DependencySchema } from './vendors/dependency.ts';
import type { VoiceEvent } from './vendors/voice-engine.ts';

// Building blocks -----------------------------------------------------------------------------------

const Count = z.number().int().nonnegative();

/**
 * A status, outcome or reason code from the vocabulary of the domain that owns the object, exactly
 * as that object's resource in `/v1` returns it, where neither the design nor a domain contract lists
 * the vocabulary (a call's status and outcome, a campaign's status, a transfer's failure). The catalog
 * checks the form only; clients treat them as open lists, as they do document statuses (7.7). Where a
 * domain contract lists the vocabulary (call tasks, appointments), the payload uses its schema.
 */
const DomainCode = z
  .string()
  .regex(/^[a-z][a-z0-9_]*$/, 'a lower snake_case code')
  .max(64);

/** An adapter ID from a binding's order, such as `gpt-live`, `ultravox` or `turbopuffer` (7.2). */
const AdapterId = z.string().min(1).max(64);

/** An outbound route: method, engine and carrier, such as `A-oa-tw` or `B-tw-uv` (4.2, 9.2). */
const RouteId = z.string().min(1).max(64);

/** A plan's key in `billing/catalog.json`, such as `starter` (14.3). */
const PlanKey = z.string().min(1).max(64);

/** Who spoke a transcript turn: as `VoiceEvent` `said`, the other party is `caller` on outbound calls too (10.6). */
const TURN_SPEAKERS = ['caller', 'agent'] as const satisfies ReadonlyArray<
  Extract<VoiceEvent, { type: 'said' }>['who']
>;

// Payloads: calls (10.5, 10.9) ------------------------------------------------------------------------

const CallStartedData = z.strictObject({
  call_id: IdSchema,
  agent_id: IdSchema,
  direction: DirectionSchema,
  /** The call task an outbound call runs for (L-5, 9.2); null for inbound. */
  task_id: IdSchema.nullable(),
});

/** 10.9: `call.updated` carries the status, the route and failover. */
const CallUpdatedData = z.strictObject({
  call_id: IdSchema,
  /** The call's status (8 `calls.status`), as `GET /v1/calls/{id}` returns it. */
  status: DomainCode,
  /** The outbound route the call is on now (9.2); null for inbound. */
  route: RouteId.nullable(),
  /**
   * True once the call has moved to the next route after a failure before ringing (9.2, OUT-7). It
   * stays true; the legs are in `GET /v1/calls/{id}` (8 `call_attempt_legs`).
   */
  failover: z.boolean(),
});

/** One final transcript turn, never word by word (10.9; 8 `call_turns`). The only payload that carries text. */
const CallTurnData = z.strictObject({
  call_id: IdSchema,
  /** The turn's number in the call: unique per call (8 `call_turns`). */
  seq: Count,
  speaker: z.enum(TURN_SPEAKERS),
  text: z.string().min(1),
  /** Milliseconds into the call (8 `call_turns.at_ms`). */
  at_ms: Count,
});

const CallEndedData = z.strictObject({
  call_id: IdSchema,
  agent_id: IdSchema,
  direction: DirectionSchema,
  task_id: IdSchema.nullable(),
  /** The call's outcome (8 `calls.outcome`; IN-8), as `GET /v1/calls/{id}` returns it; null when none was recorded. */
  outcome: DomainCode.nullable(),
  /** Connected time, rounded up to the whole second (8 `calls.billed_seconds`; 14.4). */
  billed_seconds: Count,
});

/** IN-4: the agent then offers to take a message. */
const CallTransferFailedData = z.strictObject({
  call_id: IdSchema,
  /** Why, as the engine or carrier reported it, such as `busy` or `no_answer`; null when it gave none. */
  reason: DomainCode.nullable(),
});

// Payloads: call tasks and campaigns (10.5, 10.9; OUT-4, 11.2) -------------------------------------------

const CallTaskUpdatedData = z.strictObject({
  task_id: IdSchema,
  /** Null for a task outside any campaign, such as a callback (OUT-1, OUT-8). */
  campaign_id: IdSchema.nullable(),
  /** The task's status (8 `call_tasks.status`), such as `scheduled` (10.4). */
  status: CallTaskStatusSchema,
  attempts: Count,
  next_attempt_at: TimestampSchema.nullable(),
});

/**
 * An attempt that didn't reach the phone (TaskService.finishAttempt `skipped`): mayCall refused it
 * (11.2), the minute reservation was refused (14.5), or every route failed before ringing (9.2).
 */
const CallTaskSkippedData = z.strictObject({
  task_id: IdSchema,
  campaign_id: IdSchema.nullable(),
  /**
   * Why, as `call_tasks.last_reason` (8) and the API's 422 `reason` (10.4) give it: a mayCall reason
   * such as `do_not_call`, `no_minutes_left` or `spending_cap_reached`, or `route_failed`.
   */
  reason: CallTaskReasonSchema,
  /** When the task will be tried again; null when it won't be (11.2). */
  next_attempt_at: TimestampSchema.nullable(),
});

/** The task reached its final outcome (OUT-4). */
const CallTaskCompletedData = z.strictObject({
  task_id: IdSchema,
  campaign_id: IdSchema.nullable(),
  outcome: TaskOutcomeSchema,
  attempts: Count,
  /** The task's last call; null when no call was placed. */
  call_id: IdSchema.nullable(),
});

/** One count per final outcome of OUT-4; `satisfies` keeps it in step with `TaskOutcomeSchema`. */
const CAMPAIGN_OUTCOME_COUNTS = {
  completed: Count,
  voicemail: Count,
  no_answer: Count,
  busy: Count,
  failed: Count,
  opted_out: Count,
} satisfies Record<z.infer<typeof TaskOutcomeSchema>, typeof Count>;

/** A campaign's tally (10.4 `GET …/results`): counts only. */
const CampaignTallyData = z.strictObject({
  campaign_id: IdSchema,
  /** The campaign's status, as `GET /v1/campaigns/{id}` returns it. */
  status: DomainCode,
  tasks_total: Count,
  /** Tasks with a final outcome. */
  tasks_done: Count,
  /** Final outcomes so far (OUT-4). */
  outcomes: z.strictObject(CAMPAIGN_OUTCOME_COUNTS),
});

// Payloads: messages, appointments, consents, credentials ---------------------------------------------

const MessageCreatedData = z.strictObject({
  message_id: IdSchema,
  /** The call it was taken on; null for a voicemail the safety net recorded while Voice was down (IN-10, 9.1), and for a text chat's message (21.1). */
  call_id: IdSchema.nullable(),
  urgent: z.boolean(),
  /**
   * The callback task takeMessage made (OUT-8; QUESTIONS.md Q18), as MessageRecord.callbackTaskId: set
   * exactly when the message's callback is `automatic` or `staff_will_call` (a `held` task when
   * auto-callback is off or a standing check fails); null when no callback was asked for, there was
   * no number to call back, or the callback could not be made (`not_arranged`; QUESTIONS.md Q234).
   */
  callback_task_id: IdSchema.nullable(),
});

/** `appointment.created`, `.changed` and `.cancelled` (10.5). */
const AppointmentData = z.strictObject({
  appointment_id: IdSchema,
  /** The appointment's status, as `GET /v1/appointments/{id}` returns it (10.3). */
  status: AppointmentStatusSchema,
});

/**
 * `appointment.change_requested` (10.5; Yuri, 8 December 2026, review item 21): a caller asked for a
 * change that waits for the staff (changeAppointment answered `requested`, 10.3).
 * `GET /v1/appointments/{id}` lists the appointment's requests as `change_requests`
 * (AppointmentService.changeRequests), and the staff email links to it (10.4 "Staff emails").
 */
const AppointmentChangeRequestedData = z.strictObject({
  appointment_id: IdSchema,
  /** What the caller asked: to cancel it, to move it, or to confirm they will come. */
  action: ChangeAppointmentActionSchema,
  /** The call it was asked on, whose transcript shows the request. */
  call_id: IdSchema,
});

/** A consent was granted or withdrawn (L-1; 8 `consents`, append-only). */
const ConsentChangedData = z.strictObject({
  consent_id: IdSchema,
  /** The contact with that number, read with `GET /v1/contacts/{id}/consents`; null when the number has no contact. */
  contact_id: IdSchema.nullable(),
  channel: ConsentChannelSchema,
  /** `any` covers every purpose: "stop calling me" (11.3). */
  purpose: z.union([OutboundPurposeSchema, z.literal('any')]),
  status: ConsentStatusSchema,
});

/**
 * A vendor refused an organization's own credential (7.5 "On failure"). Its calls use the operator's
 * default until a re-check passes.
 */
const CredentialInvalidData = z.strictObject({
  credential_id: IdSchema,
  vendor: VendorSchema,
});

// Payloads: knowledge documents (7.7) -------------------------------------------------------------------

/**
 * Every `knowledge_document.*` event but `.deleted` carries the document's state (7.7 "Thin
 * payloads": ID, status, stage, progress, attempts, counts and the error), with the statuses the
 * event allows (7.7 "Lifecycle").
 */
function documentStateData<const S extends readonly [DocStatus, ...DocStatus[]]>(statuses: S) {
  return z
    .strictObject({
      document_id: IdSchema,
      status: DocStatusSchema.extract(statuses),
      /** The current stage while `processing`; null in every other status. A failure's stage is `error.stage` (7.7). */
      stage: DocStageSchema.nullable(),
      progress: DocProgressSchema,
      /** Processing attempts so far, automatic retries included (7.7). */
      attempts: Count,
      counts: DocCountsSchema,
      /** Set when `failed`; while retries run inside `processing`, the last error (7.7). */
      error: DocErrorSchema.nullable(),
    })
    .superRefine((doc, ctx) => {
      const processing = doc.status === 'processing';
      if (processing !== (doc.stage !== null)) {
        ctx.addIssue({ code: 'custom', path: ['stage'], message: 'a stage is set exactly while processing (7.7)' });
      }
      if (!processing && doc.progress !== null) {
        ctx.addIssue({ code: 'custom', path: ['progress'], message: 'progress is null outside processing (7.7)' });
      }
      if (doc.status === 'failed' && doc.error === null) {
        ctx.addIssue({ code: 'custom', path: ['error'], message: 'a failed document carries its error (7.7)' });
      }
    });
}

const KnowledgeDocumentDeletedData = z.strictObject({
  document_id: IdSchema,
  /** The deletion record with each store's counts and verification time: `GET /v1/deletions/{id}` (7.7 step 5). */
  deletion_id: IdSchema,
});

// Payloads: billing (14.5, 14.6) ---------------------------------------------------------------------

/**
 * The plan in effect changed: an upgrade at once, a downgrade at the end of the provider's billing
 * period (never the monthly allowance cycle; QUESTIONS.md Q15, Q35), the return to Free (14.5).
 */
const BillingPlanChangedData = z.strictObject({
  plan: PlanKey,
  /** Null when the account had no plan before. */
  previous_plan: PlanKey.nullable(),
  /** Null on a plan with no price of its own: Free, or a managed plan (14.3). */
  interval: BillingIntervalSchema.nullable(),
  state: BillingAccountStateSchema,
});

/**
 * `billing.allowance_80`: 80% of the month's AI credits are used; `billing.allowance_exhausted`: none of
 * any kind are left (docs/design/billing-design.md, section 5).
 */
const BillingAllowanceData = z.strictObject({
  /** The cycle's first day: cycles start on the subscription date (BL-6). */
  cycle: LocalDateSchema,
  /** `credits`; the others are of events from before AI credits. */
  allowance: z.enum(['credits', 'voice', 'text_segments', 'transfers']),
  /** Whole credits, rounded down; for the others seconds, segments or transfers. */
  used: Count,
  included: Count,
});

/** Overage reached the organization's monthly spending cap (BL-8, 14.5). */
const BillingCapReachedData = z
  .strictObject({
    cycle: LocalDateSchema,
    cap: MoneyJsonSchema,
    /** The cycle's overage so far (8 `billing_periods`). */
    overage: MoneyJsonSchema,
  })
  .refine((data) => data.cap.currency === data.overage.currency, {
    path: ['overage'],
    message: 'the cap and the overage are in one currency',
  });

/** A free trial is about to end (docs/design/billing-design.md, section 7). */
const BillingTrialEndingData = z.strictObject({
  ends_at: TimestampSchema,
});

/** Payment failed: inbound keeps working for the grace period, outbound pauses at once (14.5). */
const BillingPastDueData = z.strictObject({
  /** When the grace period ends and Free limits apply (14.5; 14.10 confirms its length). */
  grace_ends_at: TimestampSchema,
});

const BillingInvoicePaidData = z
  .strictObject({
    /** The invoice as `GET /v1/billing/invoices` lists it (14.6; 14.7 `billing_invoices`). */
    invoice_id: IdSchema,
    amount: MoneyJsonSchema,
    tax: MoneyJsonSchema,
  })
  .refine((data) => data.amount.currency === data.tax.currency, {
    path: ['tax'],
    message: 'the amount and the tax are in one currency',
  });

// Payloads: operator (7.3, 7.6, 10.4, 10.5) --------------------------------------------------------

/**
 * New work moved from one adapter to the next: automatically when the platform account's breaker
 * opened, or by `drv ops failover` (7.3). Work in progress is untouched.
 */
const VendorFailoverData = z
  .strictObject({
    dependency: DependencySchema,
    from_adapter: AdapterId,
    to_adapter: AdapterId,
    /** A kit user ID, or `auto` for an automatic switch, as `vendor_bindings` records it (7.2). */
    switched_by: IdSchema,
  })
  .refine((data) => data.from_adapter !== data.to_adapter, {
    path: ['to_adapter'],
    message: 'a failover moves to another adapter',
  });

/** Work moved back to the primary. Switch-back is manual (7.3), so an operator always made it. */
const VendorSwitchedBackData = z
  .strictObject({
    dependency: DependencySchema,
    from_adapter: AdapterId,
    to_adapter: AdapterId,
    /** The kit user who switched back. */
    switched_by: IdSchema,
  })
  .refine((data) => data.from_adapter !== data.to_adapter, {
    path: ['to_adapter'],
    message: 'a switch-back moves to another adapter',
  });

/** A job used up its retries and went to the dead letters (10.4 `GET /v1/ops/jobs?status=failed`; 20.5 F5). */
const JobDeadData = z.strictObject({
  /** Retry or cancel it with `POST /v1/ops/jobs/{id}/retry|cancel`. */
  job_id: IdSchema,
  /** The job's name, such as `billing.rate` (14.8). */
  job_name: z.string().min(1).max(128),
  /** The organization the job ran for; null for a job that runs for none. */
  org_id: IdSchema.nullable(),
  attempts: Count,
});

/**
 * An index generation's progress (7.6 "Generations": a rebuild or a re-embed writes generation n+1
 * while n answers; each organization flips once its counts match), from `kb_index_state` (8). The
 * organization is the envelope's `org_id`: the event is written in its transaction with the
 * `kb_index_state` change, and only the operator stream shows it (7.7 "Rebuilds").
 */
const SearchIndexProgressData = z.strictObject({
  adapter: AdapterId,
  /** The generation's number n, as in the space name `{env}-{org_id}-g{n}` (7.6). */
  generation: Count,
  /** The embedding model's fingerprint the generation's vectors come from (7.6; 8 `kb_vectors`). */
  fingerprint: z.string().min(1).max(256),
  /** `building` while it fills, `active` once flipped, `retired` when dropped (8 `kb_index_state.status`). */
  status: z.enum(['building', 'active', 'retired']),
  /** Chunks the generation holds so far (8 `kb_index_state` chunk count). */
  chunks_indexed: Count,
  /** The organization's chunks in Postgres, the system of record it must match (7.6); null until counted. */
  chunks_total: Count.nullable(),
  /** When its counts were verified against Postgres; null until then (8 `kb_index_state.verified_at`). */
  verified_at: TimestampSchema.nullable(),
});

// The catalog -----------------------------------------------------------------------------------

/**
 * An event's scope (20.1 row 6). `org` events belong to one organization: they are emitted in its
 * transaction and their envelope carries its `org_id`. `operator` events belong to the platform: they
 * are emitted outside any organization and their `org_id` is null. Which streams show an event is
 * separate: the operator stream also shows some organizations' events (10.4).
 */
export type EventAudience = 'org' | 'operator';

export interface EventDefinition<A extends EventAudience = EventAudience, P extends z.ZodType = z.ZodType> {
  audience: A;
  /** On the organization's own stream, `GET /v1/events/stream` (10.9). Never for operator events. */
  orgStream: boolean;
  /**
   * On the operator stream, `GET /v1/ops/events/stream`, for every organization: call events and
   * `credential.invalid` (10.4), plus the operator's own events and index rebuild progress (10.9).
   */
  operatorStream: boolean;
  /**
   * Sent as an outgoing webhook (10.5, 14.6), signed with Standard Webhooks headers and retried for 72
   * hours: an organization's events to its endpoints, operator events to the operator's.
   */
  webhook: boolean;
  /** The design sections that define the event. */
  section: string;
  description: string;
  /** The envelope's `data`: a strict snake_case object (7.7 "Thin payloads"). */
  payload: P;
}

function defineEvent<A extends EventAudience, P extends z.ZodType>(
  definition: EventDefinition<A, P>,
): EventDefinition<A, P> {
  return definition;
}

/**
 * Every event (10.5, 10.9, 14.6), by name. Names are `object.action`, the same on the streams and in
 * webhooks (10.9). The streams carry coarse `*.updated` and `*.progress` events that invalidate what
 * a screen shows; webhooks carry the outcomes integrations act on.
 */
export const EVENT_CATALOG = {
  'call.started': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: true,
    webhook: true,
    section: '10.5, 10.9',
    description: 'A call began: an inbound call was accepted, or an outbound call was placed (9.1, 9.2).',
    payload: CallStartedData,
  }),
  'call.updated': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: true,
    webhook: false,
    section: '10.9',
    description: "A call's status or route changed, or it failed over to the next route (9.2).",
    payload: CallUpdatedData,
  }),
  'call.turn': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '10.9',
    description: 'One final transcript turn, never word by word.',
    payload: CallTurnData,
  }),
  'call.ended': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: true,
    webhook: true,
    section: '10.5, 10.9',
    description: 'A call ended, with its outcome and billed seconds (IN-8).',
    payload: CallEndedData,
  }),
  'call.transfer_failed': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: false,
    webhook: true,
    section: '10.5; IN-4',
    description: 'A transfer to a staff number failed; the agent offers to take a message (IN-4).',
    payload: CallTransferFailedData,
  }),
  'call_task.updated': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '10.9',
    description: "A call task's status, attempts or next attempt changed.",
    payload: CallTaskUpdatedData,
  }),
  'call_task.skipped': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: false,
    webhook: true,
    section: '10.5; 11.2',
    description:
      'An attempt did not reach the phone: the rules engine or the minute reservation refused it, or every route failed before ringing. With its reason and the next time to try (11.2, 14.5, 9.2).',
    payload: CallTaskSkippedData,
  }),
  'call_task.completed': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: false,
    webhook: true,
    section: '10.5; OUT-4',
    description: 'A call task reached its final outcome (OUT-4).',
    payload: CallTaskCompletedData,
  }),
  'message.created': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '10.5, 10.9',
    description:
      'A message was taken on a call, imported from a safety-net voicemail, or left in a text chat (IN-3, IN-10, 21.1).',
    payload: MessageCreatedData,
  }),
  'appointment.created': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '10.5, 10.9',
    description: 'An appointment was booked or requested.',
    payload: AppointmentData,
  }),
  'appointment.changed': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '10.5, 10.9',
    description: 'An appointment was rescheduled, confirmed or otherwise changed.',
    payload: AppointmentData,
  }),
  'appointment.cancelled': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '10.5, 10.9',
    description: 'An appointment was cancelled.',
    payload: AppointmentData,
  }),
  'appointment.change_requested': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '10.5, 10.9; review item 21',
    description: 'A caller asked for a change that waits for the staff: a cancellation, a new time or a confirmation.',
    payload: AppointmentChangeRequestedData,
  }),
  'campaign.progress': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '10.9; 7.7',
    description: "A campaign's tally changed. Stream only: a progress webhook would be stale when it landed (7.7).",
    payload: CampaignTallyData,
  }),
  'campaign.completed': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: false,
    webhook: true,
    section: '10.5; 7.7',
    description: 'A campaign finished, with its final tally.',
    payload: CampaignTallyData,
  }),
  'consent.changed': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: false,
    webhook: true,
    section: '10.5; L-1',
    description: 'A consent was granted or withdrawn (L-1, 11.3).',
    payload: ConsentChangedData,
  }),
  'credential.invalid': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: true,
    webhook: true,
    section: '10.4, 10.5, 10.9; 7.5',
    description:
      "A vendor refused the organization's own credential; calls use the default until a re-check passes (7.5).",
    payload: CredentialInvalidData,
  }),
  'knowledge_document.created': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '7.7, 10.9',
    description: 'A document was attached and queued for processing (7.7).',
    payload: documentStateData(['queued']),
  }),
  'knowledge_document.progress': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '7.7, 10.9',
    description:
      "A processing document's stage changed or its progress moved: at most one every 3 seconds per document (7.7).",
    payload: documentStateData(['processing']),
  }),
  'knowledge_document.ready': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '7.7, 10.5, 10.9',
    description: "A document's chunks are confirmed in the active search index: calls can use it (7.6, 7.7).",
    payload: documentStateData(['ready']),
  }),
  'knowledge_document.failed': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '7.7, 10.5, 10.9',
    description: 'A document failed: an error that is not retried, or automatic retries used up (7.7).',
    payload: documentStateData(['failed']),
  }),
  'knowledge_document.updated': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: false,
    section: '7.7, 10.9',
    description:
      'A document was reprocessed (`queued`), its deletion accepted (`deleting`), or its details edited (7.7).',
    payload: documentStateData(DOC_STATUSES),
  }),
  'knowledge_document.deleted': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '7.7, 10.5, 10.9',
    description: "A document's purge was verified in every store; it is gone (7.7 step 5).",
    payload: KnowledgeDocumentDeletedData,
  }),
  'billing.plan_changed': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.6; 14.5',
    description: "The account's plan changed (14.5).",
    payload: BillingPlanChangedData,
  }),
  // The billing managers the next three events' emails go to are the kit's `billing_managers`
  // (KitOrganizationSchema in tokens.ts; QUESTIONS.md Q209), with addresses from the people lookup
  // (PeopleDirectory, Q243).
  // The list may be empty: W1-LIM then alerts the operator instead.
  'billing.allowance_80': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.5, 14.6',
    description: "80% of the month's AI credits are used; billing managers are emailed.",
    payload: BillingAllowanceData,
  }),
  'billing.allowance_exhausted': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.5, 14.6',
    description: 'No AI credits are left; billing managers are emailed.',
    payload: BillingAllowanceData,
  }),
  'billing.cap_reached': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.5, 14.6; BL-8',
    description: "Overage reached the organization's spending cap. Not sent any more: AI credits replaced overage.",
    payload: BillingCapReachedData,
  }),
  'billing.trial_ending': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.6',
    description: 'The free trial ends in three days, and again on its last day; billing managers are emailed.',
    payload: BillingTrialEndingData,
  }),
  'billing.past_due': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.6; 14.5',
    description: 'A payment failed: the grace period started and outbound calls paused (14.5).',
    payload: BillingPastDueData,
  }),
  'billing.invoice_paid': defineEvent({
    audience: 'org',
    orgStream: true,
    operatorStream: false,
    webhook: true,
    section: '14.6',
    description: 'An invoice was paid (14.6).',
    payload: BillingInvoicePaidData,
  }),
  'vendor.failover': defineEvent({
    audience: 'operator',
    orgStream: false,
    operatorStream: true,
    webhook: true,
    section: '7.3, 10.5, 10.9',
    description: 'New work on a dependency moved to its next adapter (7.3).',
    payload: VendorFailoverData,
  }),
  'vendor.switched_back': defineEvent({
    audience: 'operator',
    orgStream: false,
    operatorStream: true,
    webhook: true,
    section: '7.3, 10.5, 10.9',
    description: 'An operator switched a dependency back to its primary adapter (7.3).',
    payload: VendorSwitchedBackData,
  }),
  'job.dead': defineEvent({
    audience: 'operator',
    orgStream: false,
    operatorStream: true,
    webhook: true,
    section: '10.4, 10.5, 10.9',
    description: 'A job used up its retries and went to the dead letters.',
    payload: JobDeadData,
  }),
  'search_index.progress': defineEvent({
    audience: 'org',
    orgStream: false,
    operatorStream: true,
    webhook: false,
    section: '7.6, 7.7, 10.9',
    description:
      "An organization's index generation filled, flipped or was retired; operators only. While it fills, at most one every 3 seconds per generation, as for document progress (7.6, 7.7; QUESTIONS.md Q27).",
    payload: SearchIndexProgressData,
  }),
} as const;

/** An event's name: the envelope's `type` and the `events.type` column (8). */
export type EventType = keyof typeof EVENT_CATALOG;
export const EVENT_TYPES = Object.keys(EVENT_CATALOG) as EventType[];
export const EventTypeSchema = z.enum(EVENT_TYPES as [EventType, ...EventType[]]);

/** The envelope's `data` for an event type. */
export type EventData<T extends EventType> = z.infer<(typeof EVENT_CATALOG)[T]['payload']>;
export type EventAudienceOf<T extends EventType> = (typeof EVENT_CATALOG)[T]['audience'];
export type OrgEventType = { [K in EventType]: EventAudienceOf<K> extends 'org' ? K : never }[EventType];
export type OperatorEventType = Exclude<EventType, OrgEventType>;

export function isEventType(value: unknown): value is EventType {
  return typeof value === 'string' && Object.hasOwn(EVENT_CATALOG, value);
}

export function isOrgEventType(type: EventType): type is OrgEventType {
  return EVENT_CATALOG[type].audience === 'org';
}

/** `GET /v1/events/stream`: an organization's own events (10.9 "Events"; 14.6). */
export const ORG_STREAM_EVENT_TYPES: readonly OrgEventType[] = EVENT_TYPES.filter(
  (type): type is OrgEventType => isOrgEventType(type) && EVENT_CATALOG[type].orgStream,
);

/**
 * `GET /v1/ops/events/stream`: every organization's call events and `credential.invalid` (10.4), the
 * operator's own events and index rebuild progress (10.9).
 */
export const OPERATOR_STREAM_EVENT_TYPES: readonly EventType[] = EVENT_TYPES.filter(
  (type) => EVENT_CATALOG[type].operatorStream,
);

/** Outgoing webhooks (10.5, 14.6). An organization's endpoints get its own; operator events go to the operator's. */
export const WEBHOOK_EVENT_TYPES: readonly EventType[] = EVENT_TYPES.filter((type) => EVENT_CATALOG[type].webhook);

// The envelope ------------------------------------------------------------------------------------

/**
 * What the stream and webhooks carry, the same for both (10.5, 10.9): one `events` row (8). On the
 * stream it is one server-sent event whose `id` is the envelope's `id`; as a webhook it is the body,
 * with `webhook-id` set to the same `id`, so receivers remove duplicates the same way on both (10.5).
 */
export type EventEnvelope<T extends EventType = EventType> = {
  [K in T]: {
    /** The `events` row ID (`EventIdSchema`). */
    id: EventId;
    type: K;
    /** When the event was written (8 `events.at`). */
    timestamp: Timestamp;
    /** The organization; null for operator events (10.9 "Scope"). */
    org_id: EventAudienceOf<K> extends 'org' ? OrgId : null;
    data: EventData<K>;
  };
}[T];

function buildEnvelopeSchema(type: EventType) {
  const definition: EventDefinition = EVENT_CATALOG[type];
  return z.strictObject({
    id: EventIdSchema,
    type: z.literal(type),
    timestamp: TimestampSchema,
    org_id: definition.audience === 'org' ? IdSchema : z.null(),
    data: definition.payload,
  });
}

const ENVELOPE_SCHEMAS = new Map(EVENT_TYPES.map((type) => [type, buildEnvelopeSchema(type)] as const));

/** The envelope schema of one event type. */
export function eventEnvelopeSchema<T extends EventType>(type: T): z.ZodType<EventEnvelope<T>> {
  const schema = ENVELOPE_SCHEMAS.get(type);
  if (schema === undefined) throw new TypeError(`not an event type: ${String(type)}`);
  return schema as unknown as z.ZodType<EventEnvelope<T>>;
}

type EnvelopeObjectSchema = ReturnType<typeof buildEnvelopeSchema>;

/** Any event's envelope, chosen by its `type`. */
export const EventEnvelopeSchema = z.discriminatedUnion('type', [...ENVELOPE_SCHEMAS.values()] as [
  EnvelopeObjectSchema,
  ...EnvelopeObjectSchema[],
]) as unknown as z.ZodType<EventEnvelope>;

/** Parses an envelope of a known type. Throws a ZodError when it isn't a valid envelope of that type. */
export function parseEventEnvelope<T extends EventType>(type: T, input: unknown): EventEnvelope<T> {
  return eventEnvelopeSchema(type).parse(input);
}

/**
 * Parses any event's envelope. Returns null for a type this catalog doesn't know, because readers
 * treat event types as an open list, as statuses are (7.7): an event added later breaks nothing.
 * Throws a ZodError when a known type's envelope is invalid.
 */
export function parseAnyEventEnvelope(input: unknown): EventEnvelope | null {
  if (typeof input === 'object' && input !== null && 'type' in input) {
    const { type } = input;
    if (typeof type === 'string' && !isEventType(type)) return null;
  }
  return EventEnvelopeSchema.parse(input);
}

/** Checks an event's data against the catalog, as `emit` does. Throws a ZodError when it doesn't match. */
export function parseEventData<T extends EventType>(type: T, data: unknown): EventData<T> {
  const definition: EventDefinition = EVENT_CATALOG[type];
  return definition.payload.parse(data) as EventData<T>;
}

/** Orders event IDs as the integers they are: `'9'` comes before `'10'`. */
export function compareEventIds(a: EventId, b: EventId): number {
  const x = BigInt(EventIdSchema.parse(a));
  const y = BigInt(EventIdSchema.parse(b));
  if (x < y) return -1;
  return x > y ? 1 : 0;
}

/**
 * The Standard Webhooks headers every outgoing webhook carries (10.5). The signature is
 * `v1,<base64 HMAC-SHA256>` of `{webhook-id}.{webhook-timestamp}.{body}` with the endpoint's secret.
 */
export const STANDARD_WEBHOOK_HEADERS = {
  /** The event's `id`, as on the stream (10.5). */
  id: 'webhook-id',
  /** Seconds since the Unix epoch when the delivery was signed. */
  timestamp: 'webhook-timestamp',
  signature: 'webhook-signature',
} as const;

// Emitting ----------------------------------------------------------------------------------------

/** What a caller emits: an event's type and its data, which must match (20.1 row 6). */
export type EventInput<T extends EventType = EventType> = { [K in T]: { type: K; data: EventData<K> } }[T];

/**
 * The events a transaction may emit (20.6). In an organization's transaction, its events: the
 * organization comes from `tx.orgId`, never from the caller. In any other transaction type, the
 * operator's events, which run outside any organization.
 */
export type EmittableEventType<Tx> = Tx extends OrgTransaction ? OrgEventType : OperatorEventType;

/**
 * `emit(tx, event)` (20.6), built by W1-EVT. Writes the event as an `events` row in the caller's
 * transaction, so it commits or rolls back with the change it reports (10.9 "Source"). The stream
 * sends events in order of transaction and then ID, each once no older transaction is still running,
 * so a higher ID can arrive before a lower one, and clients drop an ID they already have (10.9
 * "Ordering" and "Reconnect"; modules/webhooks/service QUESTIONS.md Q1). Domain services take an
 * `EventSink<OrgTransaction>`; operator events use the transaction type W1-EVT chooses.
 *
 * `emit` checks the data against the catalog and rejects a wrong one, an organization's event outside
 * its transaction, and an operator event inside one. It resolves to the event's ID: IDs increase in
 * emit order (a bigserial), and an ID used by a rolled-back event is never reused.
 */
export interface EventSink<Tx = OrgTransaction> {
  emit(tx: Tx, event: EventInput<EmittableEventType<Tx>>): Promise<EventId>;
}
