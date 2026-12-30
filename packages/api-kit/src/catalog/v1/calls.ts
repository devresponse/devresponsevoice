// 10.4 "Numbers", "Credentials", "Calls", "Appointments", "Messages", "Usage", "Webhooks" and
// "Audit". Fields follow design 8 (`phone_numbers`, `credentials`, `calls`, `call_turns`,
// `call_attempt_legs`, `appointments`, `messages`, `usage`, `webhook_endpoints`, `audit_log`).

import {
  AppointmentStatusSchema,
  ChangeAppointmentActionSchema,
  CredentialStatusSchema,
  DirectionSchema,
  EventTypeSchema,
  MessageCallbackSchema,
  MessageSourceSchema,
  PaidBySchema,
  VendorSchema,
  WEBHOOK_EVENT_TYPES,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse, redirectResponse } from '../../route.ts';
import {
  E164,
  Id,
  IdParams,
  SIGNED_URL_DESCRIPTION,
  SignedUrlSchema,
  Stamps,
  Timestamp,
  text,
  UsageKindSchema,
} from '../shared.ts';

// Numbers ----------------------------------------------------------------------------------------

export const PhoneNumberSchema = z
  .object({
    id: Id,
    phone: E164,
    agent_id: Id.nullable().meta({ description: 'The agent that answers it.' }),
    verified_caller_id: z.boolean().meta({ description: 'It may be shown as the caller ID on outbound calls.' }),
    releases_at: Timestamp.nullable().meta({
      description:
        'The plan has no room for it any more: it works until then and is released, unless the plan gets room. Null for a number that stays.',
    }),
    ...Stamps,
  })
  .meta({ id: 'PhoneNumber' });

export const AvailableNumberSchema = z
  .object({ phone: E164, locality: z.string().nullable(), region: z.string().nullable() })
  .meta({ id: 'AvailableNumber' });

export const listNumbers = defineRoute(
  { group: 'numbers' },
  {
    method: 'get',
    path: '/v1/numbers',
    operationId: 'listNumbers',
    tags: ['Numbers'],
    summary: "The organization's numbers",
    description: 'Each number with the agent that answers it.',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(PhoneNumberSchema, 'PhoneNumber'), 'A page of numbers.') },
  },
);

export const listAvailableNumbers = defineRoute(
  { group: 'numbers' },
  {
    method: 'get',
    path: '/v1/numbers/available',
    operationId: 'listAvailableNumbers',
    tags: ['Numbers'],
    summary: 'Numbers that can be bought now',
    request: {
      query: z.object({
        country: z
          .string()
          .regex(/^[A-Z]{2}$/)
          .default('CA')
          .meta({ description: 'ISO 3166 country code.' }),
        area_code: z
          .string()
          .regex(/^\d{3}$/)
          .optional(),
        limit: z.coerce.number().int().min(1).max(50).default(20).meta({ type: 'integer' }),
      }),
    },
    responses: {
      200: jsonResponse(
        z.object({ items: z.array(AvailableNumberSchema) }).meta({ id: 'AvailableNumbers' }),
        'Numbers on offer.',
      ),
    },
  },
);

export const buyNumber = defineRoute(
  { group: 'numbers' },
  {
    method: 'post',
    path: '/v1/numbers',
    operationId: 'buyNumber',
    tags: ['Numbers'],
    summary: 'Buy a number',
    description: "A number past the plan's allowance is billed, so this needs voice.billing.manage too.",
    request: {
      body: {
        content: {
          'application/json': { schema: z.object({ phone: E164, agent_id: Id.optional() }).meta({ id: 'NumberBuy' }) },
        },
        required: true,
      },
    },
    responses: { 201: jsonResponse(PhoneNumberSchema, 'The number.') },
  },
);

export const patchNumber = defineRoute(
  { group: 'numbers' },
  {
    method: 'patch',
    path: '/v1/numbers/{id}',
    operationId: 'patchNumber',
    tags: ['Numbers'],
    summary: 'Change which agent answers a number',
    description:
      "From the next call on. Null is no agent: callers get the organization's safety net. It costs nothing.",
    request: {
      params: IdParams,
      body: {
        content: { 'application/json': { schema: z.object({ agent_id: Id.nullable() }).meta({ id: 'NumberPatch' }) } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(PhoneNumberSchema, 'The number as changed.') },
  },
);

export const releaseNumber = defineRoute(
  { group: 'numbers' },
  {
    method: 'delete',
    path: '/v1/numbers/{id}',
    operationId: 'releaseNumber',
    tags: ['Numbers'],
    summary: 'Release a number',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Released.') },
  },
);

// Credentials (7.5) -------------------------------------------------------------------------------

export const CredentialSchema = z
  .object({
    vendor: VendorSchema,
    source: z
      .enum(['org', 'default'])
      .meta({ description: "`org`: the organization's own key; `default`: the platform's." }),
    status: CredentialStatusSchema,
    public: z.record(z.string(), z.string()).meta({ description: 'The non-secret fields, such as an account ID.' }),
    secret_last4: z.string().nullable().meta({ description: 'The last 4 characters of the secret; never more.' }),
    checked_at: Timestamp.nullable(),
    updated_at: Timestamp.nullable(),
  })
  .meta({ id: 'Credential' });

export const OpenAiCredentialPutSchema = z
  .object({
    api_key: text(512),
    project_id: text(128).optional(),
    webhook_secret: text(256).optional().meta({
      description:
        'The `whsec_` signing secret of the webhook the organization adds in its OpenAI project, at `https://<edge>/hooks/openai/{route_token}` with this credential\'s `public.route_token` (7.5 "Webhooks"). Until it is saved the key stays `unverified`, and calls and jobs use the platform\'s. Left out, the one saved before stays.',
    }),
  })
  .meta({ id: 'OpenAiCredentialPut' });

export const TwilioCredentialPutSchema = z
  .object({ account_sid: text(64), auth_token: text(256) })
  .meta({ id: 'TwilioCredentialPut' });

const VendorParams = z.object({ vendor: VendorSchema.meta({ param: { name: 'vendor', in: 'path' } }) });

export const listCredentials = defineRoute(
  { group: 'credentials' },
  {
    method: 'get',
    path: '/v1/credentials',
    operationId: 'listCredentials',
    tags: ['Credentials'],
    summary: 'Which keys calls use for each vendor, and their status',
    responses: {
      200: jsonResponse(z.object({ items: z.array(CredentialSchema) }).meta({ id: 'Credentials' }), 'The credentials.'),
    },
  },
);

export const putOpenAiCredential = defineRoute(
  { group: 'credentials', planFeature: 'own_keys' },
  {
    method: 'put',
    path: '/v1/credentials/openai',
    operationId: 'putOpenAiCredential',
    tags: ['Credentials'],
    summary: "Use the organization's own OpenAI key",
    request: { body: { content: { 'application/json': { schema: OpenAiCredentialPutSchema } }, required: true } },
    responses: { 200: jsonResponse(CredentialSchema, 'The credential, unverified until checked.') },
  },
);

export const putTwilioCredential = defineRoute(
  { group: 'credentials', planFeature: 'own_keys' },
  {
    method: 'put',
    path: '/v1/credentials/twilio',
    operationId: 'putTwilioCredential',
    tags: ['Credentials'],
    summary: "Use the organization's own Twilio account",
    request: { body: { content: { 'application/json': { schema: TwilioCredentialPutSchema } }, required: true } },
    responses: { 200: jsonResponse(CredentialSchema, 'The credential, unverified until checked.') },
  },
);

export const verifyCredential = defineRoute(
  { group: 'credentials' },
  {
    method: 'post',
    path: '/v1/credentials/{vendor}/verify',
    operationId: 'verifyCredential',
    tags: ['Credentials'],
    summary: 'Check a key with its vendor now',
    request: { params: VendorParams },
    responses: { 200: jsonResponse(CredentialSchema, 'The credential with its new status.') },
  },
);

export const deleteCredential = defineRoute(
  { group: 'credentials' },
  {
    method: 'delete',
    path: '/v1/credentials/{vendor}',
    operationId: 'deleteCredential',
    tags: ['Credentials'],
    summary: "Go back to the platform's default key",
    request: { params: VendorParams },
    responses: { 204: emptyResponse('Removed; calls use the default key.') },
  },
);

// Calls ------------------------------------------------------------------------------------------

const CallStatusSchema = z.enum(['ringing', 'in_progress', 'ended', 'failed']).meta({ id: 'CallStatus' });

export const CallSchema = z
  .object({
    id: Id,
    direction: DirectionSchema,
    from: E164.nullable().meta({ description: 'Null when the caller withheld their number.' }),
    to: E164,
    agent_id: Id.nullable(),
    contact_id: Id.nullable(),
    task_id: Id.nullable(),
    engine: z.string().meta({ description: 'The voice engine adapter that ran the call.' }),
    carrier: z.string(),
    route: z.string().nullable(),
    status: CallStatusSchema,
    outcome: z.string().nullable().meta({ description: 'A stable snake_case code; treat the list as open.' }),
    started_at: Timestamp,
    answered_at: Timestamp.nullable(),
    ended_at: Timestamp.nullable(),
    billed_seconds: z.number().int().nonnegative(),
    summary: z.string().nullable(),
    has_recording: z.boolean(),
    archived_at: Timestamp.nullable(),
  })
  .meta({ id: 'Call' });

export const CallTurnSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    speaker: z.enum(['caller', 'agent']),
    text: z.string(),
    at_ms: z.number().int().nonnegative().meta({ description: 'Milliseconds from the start of the call.' }),
  })
  .meta({ id: 'CallTurn' });

export const CallLegSchema = z
  .object({ route: z.string(), failure_class: z.string().nullable(), detail: z.string().nullable(), at: Timestamp })
  .meta({ id: 'CallLeg', description: 'One attempt to place or take the call on one route.' });

export const CallDetailSchema = CallSchema.extend({
  turns: z.array(CallTurnSchema),
  legs: z.array(CallLegSchema),
}).meta({ id: 'CallDetail' });

export const listCalls = defineRoute(
  { group: 'calls' },
  {
    method: 'get',
    path: '/v1/calls',
    operationId: 'listCalls',
    tags: ['Calls'],
    summary: 'List calls, newest first',
    request: {
      query: PageQuerySchema.extend({
        direction: DirectionSchema.optional(),
        outcome: z.string().max(64).optional(),
        engine: z.string().max(64).optional(),
        carrier: z.string().max(64).optional(),
        archived: z.enum(['true', 'false']).optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(CallSchema, 'Call'), 'A page of calls.') },
  },
);

export const getCall = defineRoute(
  { group: 'calls' },
  {
    method: 'get',
    path: '/v1/calls/{id}',
    operationId: 'getCall',
    tags: ['Calls'],
    summary: 'A call with its turns and legs',
    request: { params: IdParams },
    responses: { 200: jsonResponse(CallDetailSchema, 'The call.') },
  },
);

export const getCallRecording = defineRoute(
  { group: 'calls' },
  {
    method: 'get',
    path: '/v1/calls/{id}/recording',
    operationId: 'getCallRecording',
    tags: ['Calls'],
    summary: 'The recording: a redirect to a signed URL valid 5 minutes, as an attachment',
    description: SIGNED_URL_DESCRIPTION,
    request: { params: IdParams },
    responses: {
      200: jsonResponse(SignedUrlSchema, 'The signed URL, when asked with `Accept: application/json`.'),
      302: redirectResponse('Redirect to the recording.'),
    },
  },
);

export const archiveCall = defineRoute(
  { group: 'calls' },
  {
    method: 'post',
    path: '/v1/calls/{id}/archive',
    operationId: 'archiveCall',
    tags: ['Calls'],
    summary: 'Archive a call',
    request: { params: IdParams },
    responses: { 200: jsonResponse(CallSchema, 'The call, archived.') },
  },
);

export const deleteCall = defineRoute(
  { group: 'calls' },
  {
    method: 'delete',
    path: '/v1/calls/{id}',
    operationId: 'deleteCall',
    tags: ['Calls'],
    summary: 'Delete a call for good, with its transcript and recording',
    description: 'Needs voice.calls.read and voice.agents.manage.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

// Appointments ------------------------------------------------------------------------------------

export const AppointmentChangeRequestSchema = z
  .object({
    id: Id,
    action: ChangeAppointmentActionSchema,
    slot_id: z.string().nullable().meta({ description: "The slot asked for, on a reschedule. It isn't held." }),
    call_id: Id,
    requested_at: Timestamp,
  })
  .meta({
    id: 'AppointmentChangeRequest',
    description: 'A change a caller asked for that waits for the staff (contracts Q241).',
  });

export const AppointmentSchema = z
  .object({
    id: Id,
    contact_id: Id,
    service_id: Id,
    staff_id: Id.nullable(),
    name: z.string(),
    starts_at: Timestamp,
    ends_at: Timestamp,
    status: AppointmentStatusSchema,
    reminder_call: z.boolean(),
    ...Stamps,
  })
  .meta({ id: 'Appointment' });

export const AppointmentDetailSchema = AppointmentSchema.extend({
  change_requests: z.array(AppointmentChangeRequestSchema).meta({ description: 'Oldest first.' }),
}).meta({ id: 'AppointmentDetail' });

export const AppointmentCreateSchema = z
  .object({
    contact_id: Id,
    service_id: Id,
    staff_id: Id.nullable().optional(),
    name: text(200),
    starts_at: Timestamp,
    status: AppointmentStatusSchema.extract(['requested', 'booked', 'confirmed']).optional(),
    reminder_call: z
      .boolean()
      .optional()
      .meta({ description: 'true also needs voice.outbound.manage, and is refused with DR-Act-As.' }),
  })
  .meta({ id: 'AppointmentCreate' });

export const AppointmentPatchSchema = z
  .object({
    staff_id: Id.nullable().optional(),
    name: text(200).optional(),
    starts_at: Timestamp.optional(),
    status: AppointmentStatusSchema.optional(),
    reminder_call: z
      .boolean()
      .optional()
      .meta({ description: 'true also needs voice.outbound.manage, and is refused with DR-Act-As.' }),
  })
  .meta({ id: 'AppointmentPatch' });

const reminderCallPermission = [
  {
    table: 'APPOINTMENT_FIELD_EXTRA_PERMISSIONS',
    when: '`reminder_call` is set to true',
    permission: 'voice.outbound.manage',
  },
] as const;

export const listAppointments = defineRoute(
  { group: 'appointments' },
  {
    method: 'get',
    path: '/v1/appointments',
    operationId: 'listAppointments',
    tags: ['Appointments'],
    summary: 'List appointments',
    request: {
      query: PageQuerySchema.extend({
        status: AppointmentStatusSchema.optional(),
        from: Timestamp.optional(),
        to: Timestamp.optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(AppointmentSchema, 'Appointment'), 'A page of appointments.') },
  },
);

export const createAppointment = defineRoute(
  { group: 'appointments', extraPermissions: reminderCallPermission },
  {
    method: 'post',
    path: '/v1/appointments',
    operationId: 'createAppointment',
    tags: ['Appointments'],
    summary: 'Book an appointment',
    request: { body: { content: { 'application/json': { schema: AppointmentCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(AppointmentSchema, 'The appointment.') },
  },
);

export const getAppointment = defineRoute(
  { group: 'appointments' },
  {
    method: 'get',
    path: '/v1/appointments/{id}',
    operationId: 'getAppointment',
    tags: ['Appointments'],
    summary: 'An appointment, with the changes callers asked for that wait for the staff',
    request: { params: IdParams },
    responses: { 200: jsonResponse(AppointmentDetailSchema, 'The appointment.') },
  },
);

export const patchAppointment = defineRoute(
  { group: 'appointments', ifMatch: true, extraPermissions: reminderCallPermission },
  {
    method: 'patch',
    path: '/v1/appointments/{id}',
    operationId: 'patchAppointment',
    tags: ['Appointments'],
    summary: 'Change an appointment',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: AppointmentPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(AppointmentSchema, 'The appointment as changed.') },
  },
);

export const deleteAppointment = defineRoute(
  { group: 'appointments', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/appointments/{id}',
    operationId: 'deleteAppointment',
    tags: ['Appointments'],
    summary: 'Delete an appointment for good',
    description:
      'Needs voice.calls.read and voice.agents.manage. To call an appointment off, set its status to `cancelled`.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

// Messages ---------------------------------------------------------------------------------------

const MessageStatusSchema = z.enum(['new', 'handled']).meta({ id: 'MessageStatus' });

export const MessageSchema = z
  .object({
    id: Id,
    source: MessageSourceSchema.meta({
      description:
        '`call` for a message the agent took on a call, `voicemail` for a voicemail the safety net recorded while the agent could not answer (IN-10), `chat` for one a visitor left in the text chat (21.1).',
    }),
    call_id: Id.nullable().meta({
      description:
        "Null for a voicemail the safety net recorded, for a text chat's message, and once the call is deleted (the message stays).",
    }),
    chat_conversation_id: Id.nullable().meta({
      description: 'The text chat it was left in, for `GET /v1/chat/conversations/{id}`. It goes when that is erased.',
    }),
    from: E164.nullable(),
    name: z.string().nullable(),
    callback_number: E164.nullable(),
    email: z.string().nullable().meta({ description: "The email address a text chat's visitor gave." }),
    body: z.string(),
    urgent: z.boolean(),
    callback: MessageCallbackSchema,
    callback_task_id: Id.nullable(),
    status: MessageStatusSchema,
    created_at: Timestamp,
    updated_at: Timestamp,
  })
  .meta({ id: 'Message' });

export const listMessages = defineRoute(
  { group: 'messages' },
  {
    method: 'get',
    path: '/v1/messages',
    operationId: 'listMessages',
    tags: ['Messages'],
    summary: 'List messages, newest first',
    request: {
      query: PageQuerySchema.extend({
        status: MessageStatusSchema.optional(),
        urgent: z.enum(['true', 'false']).optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(MessageSchema, 'Message'), 'A page of messages.') },
  },
);

export const patchMessage = defineRoute(
  { group: 'messages', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/messages/{id}',
    operationId: 'patchMessage',
    tags: ['Messages'],
    summary: 'Mark a message handled, or new again',
    request: {
      params: IdParams,
      body: {
        content: {
          'application/json': { schema: z.object({ status: MessageStatusSchema }).meta({ id: 'MessagePatch' }) },
        },
        required: true,
      },
    },
    responses: { 200: jsonResponse(MessageSchema, 'The message.') },
  },
);

export const getMessageRecording = defineRoute(
  { group: 'messages' },
  {
    method: 'get',
    path: '/v1/messages/{id}/recording',
    operationId: 'getMessageRecording',
    tags: ['Messages'],
    summary: "A voicemail's recording: a redirect to a signed URL valid 5 minutes, as an attachment",
    description: `Only a message whose \`source\` is \`voicemail\` has one (9.1 "Safety net"), until the organization's recording retention deletes it (12). Any other message answers 404. ${SIGNED_URL_DESCRIPTION}`,
    request: { params: IdParams },
    responses: {
      200: jsonResponse(SignedUrlSchema, 'The signed URL, when asked with `Accept: application/json`.'),
      302: redirectResponse('Redirect to the recording.'),
    },
  },
);

// Usage ------------------------------------------------------------------------------------------

export const UsageSchema = z
  .object({
    period: z.string().meta({ description: "The month, YYYY-MM, in the organization's time zone." }),
    lines: z.array(
      z.object({
        kind: UsageKindSchema,
        vendor: z.string(),
        paid_by: PaidBySchema,
        quantity: z.number().int().nonnegative(),
      }),
    ),
  })
  .meta({ id: 'Usage' });

export const getUsage = defineRoute(
  { group: 'usage' },
  {
    method: 'get',
    path: '/v1/usage',
    operationId: 'getUsage',
    tags: ['Usage'],
    summary: 'Usage per vendor and payer',
    request: {
      query: z.object({
        period: z
          .string()
          .regex(/^\d{4}-\d{2}$/)
          .optional()
          .meta({ description: 'YYYY-MM; this month when left out.' }),
      }),
    },
    responses: { 200: jsonResponse(UsageSchema, 'The usage.') },
  },
);

// Webhooks (10.5) -------------------------------------------------------------------------------

const WebhookEventTypeSchema = EventTypeSchema.refine(
  (type) => WEBHOOK_EVENT_TYPES.includes(type),
  'an event sent to webhooks',
);

export const WebhookSchema = z
  .object({
    id: Id,
    url: z.url(),
    events: z.array(EventTypeSchema).meta({ description: 'The events sent; empty sends every webhook event.' }),
    enabled: z.boolean(),
    secret_last4: z
      .string()
      .meta({ description: 'The signing secret is shown whole only when the endpoint is created.' }),
    ...Stamps,
  })
  .meta({ id: 'Webhook' });

export const WebhookCreatedSchema = WebhookSchema.extend({
  secret: z.string().meta({ description: 'The Standard Webhooks signing secret. Shown once.' }),
}).meta({ id: 'WebhookCreated' });

export const WebhookCreateSchema = z
  .object({
    url: z.url().max(2000).meta({ description: 'An https URL.' }),
    events: z.array(WebhookEventTypeSchema).max(100).optional(),
    enabled: z.boolean().optional(),
  })
  .meta({ id: 'WebhookCreate' });

export const WebhookDeliverySchema = z
  .object({
    id: Id,
    event_id: z.string(),
    event_type: EventTypeSchema,
    status: z.enum(['pending', 'delivered', 'failed']),
    attempts: z.number().int().nonnegative(),
    last_status_code: z.number().int().nullable(),
    next_attempt_at: Timestamp.nullable(),
    created_at: Timestamp,
  })
  .meta({ id: 'WebhookDelivery' });

const WebhookParams = IdParams;
const DeliveryParams = z.object({
  id: Id.meta({ param: { name: 'id', in: 'path' } }),
  delivery_id: Id.meta({ param: { name: 'delivery_id', in: 'path' } }),
});

export const listWebhooks = defineRoute(
  { group: 'webhooks' },
  {
    method: 'get',
    path: '/v1/webhooks',
    operationId: 'listWebhooks',
    tags: ['Webhooks'],
    summary: 'List webhook endpoints',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(WebhookSchema, 'Webhook'), 'A page of endpoints.') },
  },
);

export const createWebhook = defineRoute(
  { group: 'webhooks', planFeature: 'webhooks' },
  {
    method: 'post',
    path: '/v1/webhooks',
    operationId: 'createWebhook',
    tags: ['Webhooks'],
    summary: 'Add a webhook endpoint',
    request: { body: { content: { 'application/json': { schema: WebhookCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(WebhookCreatedSchema, 'The endpoint, with its signing secret.') },
  },
);

export const getWebhook = defineRoute(
  { group: 'webhooks' },
  {
    method: 'get',
    path: '/v1/webhooks/{id}',
    operationId: 'getWebhook',
    tags: ['Webhooks'],
    summary: 'Get a webhook endpoint',
    request: { params: WebhookParams },
    responses: { 200: jsonResponse(WebhookSchema, 'The endpoint.') },
  },
);

export const patchWebhook = defineRoute(
  { group: 'webhooks', ifMatch: true, planFeature: 'webhooks' },
  {
    method: 'patch',
    path: '/v1/webhooks/{id}',
    operationId: 'patchWebhook',
    tags: ['Webhooks'],
    summary: 'Change a webhook endpoint',
    request: {
      params: WebhookParams,
      body: {
        content: { 'application/json': { schema: WebhookCreateSchema.partial().meta({ id: 'WebhookPatch' }) } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(WebhookSchema, 'The endpoint as changed.') },
  },
);

export const deleteWebhook = defineRoute(
  { group: 'webhooks', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/webhooks/{id}',
    operationId: 'deleteWebhook',
    tags: ['Webhooks'],
    summary: 'Remove a webhook endpoint',
    request: { params: WebhookParams },
    responses: { 204: emptyResponse('Removed.') },
  },
);

export const listWebhookDeliveries = defineRoute(
  { group: 'webhooks' },
  {
    method: 'get',
    path: '/v1/webhooks/{id}/deliveries',
    operationId: 'listWebhookDeliveries',
    tags: ['Webhooks'],
    summary: "An endpoint's delivery log",
    request: { params: WebhookParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(WebhookDeliverySchema, 'WebhookDelivery'), 'A page of deliveries.') },
  },
);

export const replayWebhookDelivery = defineRoute(
  { group: 'webhooks', planFeature: 'webhooks' },
  {
    method: 'post',
    path: '/v1/webhooks/{id}/deliveries/{delivery_id}/replay',
    operationId: 'replayWebhookDelivery',
    tags: ['Webhooks'],
    summary: 'Send a delivery again',
    request: { params: DeliveryParams },
    responses: { 202: jsonResponse(WebhookDeliverySchema, 'The delivery, queued again.') },
  },
);

// Audit ------------------------------------------------------------------------------------------

export const AuditEntrySchema = z
  .object({
    id: Id,
    at: Timestamp,
    user_id: Id.meta({ description: 'The kit user.' }),
    source: z.string().meta({ description: "The token's source credential, `<kind>:<id>`." }),
    operator: z.boolean().meta({ description: 'DevResponse staff acting as the organization (DR-Act-As).' }),
    action: z.string(),
    method: z.string(),
    path: z.string(),
    target_id: Id.nullable(),
  })
  .meta({ id: 'AuditEntry' });

export const listAudit = defineRoute(
  { group: 'audit' },
  {
    method: 'get',
    path: '/v1/audit',
    operationId: 'listAudit',
    tags: ['Audit'],
    summary: "The organization's audit log, operator access included",
    request: { query: PageQuerySchema.extend({ operator: z.enum(['true', 'false']).optional() }) },
    responses: { 200: jsonResponse(pageSchema(AuditEntrySchema, 'AuditEntry'), 'A page of entries.') },
  },
);

export const CALL_ROUTES = [
  listNumbers,
  listAvailableNumbers,
  buyNumber,
  patchNumber,
  releaseNumber,
  listCredentials,
  putOpenAiCredential,
  putTwilioCredential,
  verifyCredential,
  deleteCredential,
  listCalls,
  getCall,
  getCallRecording,
  archiveCall,
  deleteCall,
  listAppointments,
  createAppointment,
  getAppointment,
  patchAppointment,
  deleteAppointment,
  listMessages,
  patchMessage,
  getMessageRecording,
  getUsage,
  listWebhooks,
  createWebhook,
  getWebhook,
  patchWebhook,
  deleteWebhook,
  listWebhookDeliveries,
  replayWebhookDelivery,
  listAudit,
] as const;
