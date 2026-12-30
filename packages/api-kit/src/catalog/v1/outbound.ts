// 10.4 "Contacts", "Consents", "Do-not-call", "Call tasks" and "Campaigns" (OUT-1 to OUT-3, 11).
// With DR-Act-As, staff may only stop or restrict calling here (contracts `ACT_AS_WRITES`, Q242);
// the scope check enforces it from the path, and the routes need not say so again.

import {
  CallerPinSchema,
  CallTaskReasonSchema,
  CallTaskStatusSchema,
  CallTaskSubjectSchema,
  ConsentChannelSchema,
  ConsentPurposeSchema,
  ConsentSourceKindSchema,
  ConsentStatusSchema,
  OutboundPurposeSchema,
  TaskOutcomeSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { E164, Id, IdParams, Language, Stamps, Timestamp, TimeZone, text } from '../shared.ts';

// Contacts ---------------------------------------------------------------------------------------

export const ContactSchema = z
  .object({
    id: Id,
    phone: E164,
    name: z.string().nullable(),
    email: z.email().nullable(),
    timezone: TimeZone.nullable(),
    locale: Language.nullable(),
    blocked_at: Timestamp.nullable().meta({ description: 'Set while the contact is blocked: no calls in or out.' }),
    ...Stamps,
  })
  .meta({ id: 'Contact' });

export const ContactCreateSchema = z
  .object({
    phone: E164,
    name: text(200).nullable().optional(),
    email: z.email().max(320).nullable().optional(),
    timezone: TimeZone.nullable().optional(),
    locale: Language.nullable().optional(),
  })
  .meta({ id: 'ContactCreate' });

export const ContactPatchSchema = ContactCreateSchema.partial().meta({ id: 'ContactPatch' });

export const listContacts = defineRoute(
  { group: 'contacts' },
  {
    method: 'get',
    path: '/v1/contacts',
    operationId: 'listContacts',
    tags: ['Contacts'],
    summary: 'List contacts',
    request: { query: PageQuerySchema.extend({ blocked: z.enum(['true', 'false']).optional() }) },
    responses: { 200: jsonResponse(pageSchema(ContactSchema, 'Contact'), 'A page of contacts.') },
  },
);

export const createContact = defineRoute(
  { group: 'contacts', planFeature: 'contacts' },
  {
    method: 'post',
    path: '/v1/contacts',
    operationId: 'createContact',
    tags: ['Contacts'],
    summary: 'Add a contact',
    request: { body: { content: { 'application/json': { schema: ContactCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(ContactSchema, 'The contact.') },
  },
);

export const getContact = defineRoute(
  { group: 'contacts' },
  {
    method: 'get',
    path: '/v1/contacts/{id}',
    operationId: 'getContact',
    tags: ['Contacts'],
    summary: 'Get a contact',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ContactSchema, 'The contact.') },
  },
);

export const patchContact = defineRoute(
  { group: 'contacts', ifMatch: true, planFeature: 'contacts' },
  {
    method: 'patch',
    path: '/v1/contacts/{id}',
    operationId: 'patchContact',
    tags: ['Contacts'],
    summary: 'Correct a contact',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: ContactPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(ContactSchema, 'The contact as changed.') },
  },
);

export const deleteContact = defineRoute(
  { group: 'contacts', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/contacts/{id}',
    operationId: 'deleteContact',
    tags: ['Contacts'],
    summary: 'Delete a contact',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

export const blockContact = defineRoute(
  { group: 'contacts' },
  {
    method: 'post',
    path: '/v1/contacts/{id}/block',
    operationId: 'blockContact',
    tags: ['Contacts'],
    summary: 'Block a contact: no calls in or out',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ContactSchema, 'The contact, blocked.') },
  },
);

export const unblockContact = defineRoute(
  { group: 'contacts' },
  {
    method: 'post',
    path: '/v1/contacts/{id}/unblock',
    operationId: 'unblockContact',
    tags: ['Contacts'],
    summary: 'Unblock a contact',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ContactSchema, 'The contact, unblocked.') },
  },
);

// A contact's keypad PIN (IN-5; briefs QUESTIONS.md Q17): written, never shown.

export const ContactPinPutSchema = z
  .object({
    pin: CallerPinSchema.meta({
      description: 'The digits the caller keys in to prove who they are before an appointment changes (IN-5).',
    }),
  })
  .meta({ id: 'ContactPinPut' });

export const putContactPin = defineRoute(
  { group: 'contacts', planFeature: 'contacts' },
  {
    method: 'put',
    path: '/v1/contacts/{id}/pin',
    operationId: 'putContactPin',
    tags: ['Contacts'],
    summary: "Set a contact's keypad PIN",
    description:
      'Replaces any earlier PIN and lifts the lock that wrong entries put on it. The PIN is kept only as a slow hash and never shown again.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: ContactPinPutSchema } }, required: true },
    },
    responses: { 204: emptyResponse('Set.') },
  },
);

export const deleteContactPin = defineRoute(
  { group: 'contacts' },
  {
    method: 'delete',
    path: '/v1/contacts/{id}/pin',
    operationId: 'deleteContactPin',
    tags: ['Contacts'],
    summary: "Remove a contact's keypad PIN",
    description: 'Also answers 204 when the contact has none. Callers then prove who they are by a texted code only.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Removed.') },
  },
);

// Consents (L-1) -----------------------------------------------------------------------------------

/** Where a consent record or a do-not-call entry came from (contracts `ConsentSourceSchema`). */
const ConsentSourceSchema = z.object({ kind: ConsentSourceKindSchema, ref: Id }).meta({
  id: 'ConsentSource',
  description:
    "`call`: the call's ID. `message`: the message's ID. `api`: for a consent, the organization's own reference; for a do-not-call entry, the kit user who added it. `import`: the campaign's ID.",
});

export const ConsentSchema = z
  .object({
    id: Id,
    contact_id: Id.nullable(),
    phone: E164,
    channel: ConsentChannelSchema,
    purpose: ConsentPurposeSchema,
    status: ConsentStatusSchema,
    source: ConsentSourceSchema,
    wording: z.string().meta({ description: 'What the person agreed to or refused, word for word: the proof (L-1).' }),
    in_writing: z.boolean().meta({
      description: 'Given in writing (L-6): never for a call, always for a text reply, and as attested for the rest.',
    }),
    at: Timestamp,
  })
  .meta({ id: 'Consent', description: 'One consent record. Records are never changed; a withdrawal is a new record.' });

export const ConsentCreateSchema = z
  .object({
    contact_id: Id,
    channel: ConsentChannelSchema,
    purpose: ConsentPurposeSchema.meta({ description: '`any` only for a withdrawal.' }),
    status: ConsentStatusSchema,
    wording: text(2000).meta({
      description: 'The consent text the person agreed to or refused, word for word: the proof (L-1).',
    }),
    source_ref: text(128).meta({ description: "Where the consent was given, in the organization's own records." }),
    in_writing: z.boolean().optional().meta({
      description: 'The organization attests it was given in writing, on a form whose text is the wording (L-6).',
    }),
    at: Timestamp.optional().meta({ description: 'When it was given; defaults to now.' }),
  })
  .meta({ id: 'ConsentCreate' });

export const listContactConsents = defineRoute(
  { group: 'consents' },
  {
    method: 'get',
    path: '/v1/contacts/{id}/consents',
    operationId: 'listContactConsents',
    tags: ['Consents'],
    summary: "A contact's consent records, newest first",
    request: { params: IdParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(ConsentSchema, 'Consent'), 'A page of consents.') },
  },
);

export const createConsent = defineRoute(
  { group: 'consents' },
  {
    method: 'post',
    path: '/v1/consents',
    operationId: 'createConsent',
    tags: ['Consents'],
    summary: 'Record a consent or a withdrawal',
    request: { body: { content: { 'application/json': { schema: ConsentCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(ConsentSchema, 'The record.') },
  },
);

// Do-not-call (L-2) ------------------------------------------------------------------------------

export const DoNotCallEntrySchema = z
  .object({
    source: ConsentSourceSchema,
    at: Timestamp.meta({ description: 'When the number was last added.' }),
    expires_at: Timestamp.meta({ description: 'One calendar year later (L-2); from then on it no longer counts.' }),
  })
  .meta({
    id: 'DoNotCallEntry',
    description: 'One entry. The list stores a keyed hash of each number, never the number itself.',
  });

const DoNotCallQuerySchema = z.object({
  phone: E164.meta({ description: 'The number to look up or remove.' }),
});

export const getDoNotCall = defineRoute(
  { group: 'do_not_call' },
  {
    method: 'get',
    path: '/v1/do-not-call',
    operationId: 'getDoNotCall',
    tags: ['Do-not-call'],
    summary: 'Whether a number is on the do-not-call list',
    request: { query: DoNotCallQuerySchema },
    responses: {
      200: jsonResponse(
        z.object({ listed: z.boolean(), entry: DoNotCallEntrySchema.nullable() }).meta({ id: 'DoNotCallLookup' }),
        "The number's entry, if any.",
      ),
    },
  },
);

export const addDoNotCall = defineRoute(
  { group: 'do_not_call' },
  {
    method: 'post',
    path: '/v1/do-not-call',
    operationId: 'addDoNotCall',
    tags: ['Do-not-call'],
    summary: 'Add a number to the do-not-call list',
    request: {
      body: {
        content: { 'application/json': { schema: z.object({ phone: E164 }).meta({ id: 'DoNotCallCreate' }) } },
        required: true,
      },
    },
    responses: { 201: jsonResponse(DoNotCallEntrySchema, 'The entry.') },
  },
);

export const removeDoNotCall = defineRoute(
  { group: 'do_not_call' },
  {
    method: 'delete',
    path: '/v1/do-not-call',
    operationId: 'removeDoNotCall',
    tags: ['Do-not-call'],
    summary: 'Remove a number from the do-not-call list',
    request: { query: DoNotCallQuerySchema },
    responses: { 204: emptyResponse("Removed, or it wasn't listed.") },
  },
);

// Call tasks (OUT-1) ------------------------------------------------------------------------------

export const CallTaskSchema = z
  .object({
    id: Id,
    contact_id: Id,
    phone: E164.meta({ description: "The number to call: the contact's when the task was made." }),
    purpose: OutboundPurposeSchema,
    goal: z.string(),
    subject: CallTaskSubjectSchema.nullable(),
    campaign_id: Id.nullable(),
    status: CallTaskStatusSchema,
    not_before: Timestamp,
    not_after: Timestamp.nullable().meta({ description: 'When it expires; null for none, as a callback has.' }),
    allow_transfer: z.boolean(),
    attempts: z.number().int().nonnegative(),
    next_attempt_at: Timestamp.nullable(),
    last_reason: CallTaskReasonSchema.nullable(),
    outcome: TaskOutcomeSchema.nullable(),
    ...Stamps,
  })
  .meta({ id: 'CallTask' });

export const CallTaskCreateSchema = z
  .object({
    contact_id: Id,
    purpose: OutboundPurposeSchema,
    goal: text(1000),
    subject: CallTaskSubjectSchema.nullable().optional(),
    not_before: Timestamp.optional(),
    not_after: Timestamp.nullable().optional().meta({ description: 'When it expires; none when absent.' }),
    allow_transfer: z
      .boolean()
      .optional()
      .meta({ description: 'Offer the transfer tool on its calls; false when absent.' }),
  })
  .meta({ id: 'CallTaskCreate' });

export const createCallTask = defineRoute(
  { group: 'call_tasks', planFeature: 'outbound' },
  {
    method: 'post',
    path: '/v1/call-tasks',
    operationId: 'createCallTask',
    tags: ['Call tasks'],
    summary: 'Plan an outbound call',
    description: 'Answers 422 with the reason, such as `do_not_call`, when the number may not be called.',
    request: { body: { content: { 'application/json': { schema: CallTaskCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(CallTaskSchema, 'The task.') },
  },
);

export const listCallTasks = defineRoute(
  { group: 'call_tasks' },
  {
    method: 'get',
    path: '/v1/call-tasks',
    operationId: 'listCallTasks',
    tags: ['Call tasks'],
    summary: 'List call tasks',
    request: {
      query: PageQuerySchema.extend({ status: CallTaskStatusSchema.optional(), campaign_id: Id.optional() }),
    },
    responses: { 200: jsonResponse(pageSchema(CallTaskSchema, 'CallTask'), 'A page of tasks.') },
  },
);

export const getCallTask = defineRoute(
  { group: 'call_tasks' },
  {
    method: 'get',
    path: '/v1/call-tasks/{id}',
    operationId: 'getCallTask',
    tags: ['Call tasks'],
    summary: 'Get a call task',
    request: { params: IdParams },
    responses: { 200: jsonResponse(CallTaskSchema, 'The task.') },
  },
);

export const cancelCallTask = defineRoute(
  { group: 'call_tasks' },
  {
    method: 'post',
    path: '/v1/call-tasks/{id}/cancel',
    operationId: 'cancelCallTask',
    tags: ['Call tasks'],
    summary: 'Cancel a call task',
    request: { params: IdParams },
    responses: { 200: jsonResponse(CallTaskSchema, 'The task, cancelled.') },
  },
);

// Campaigns (OUT-3) -------------------------------------------------------------------------------

const CampaignStatusSchema = z.enum(['draft', 'running', 'paused', 'done', 'cancelled']).meta({ id: 'CampaignStatus' });

export const CampaignSchema = z
  .object({
    id: Id,
    name: z.string(),
    purpose: OutboundPurposeSchema,
    goal: z.string(),
    status: CampaignStatusSchema,
    selling: z.boolean(),
    pacing: z.object({ calls_per_hour: z.number().int().positive() }),
    ...Stamps,
  })
  .meta({ id: 'Campaign' });

export const CampaignCreateSchema = z
  .object({
    name: text(200),
    purpose: OutboundPurposeSchema,
    goal: text(1000),
    pacing: z.object({ calls_per_hour: z.number().int().min(1).max(1000) }).optional(),
  })
  .meta({ id: 'CampaignCreate' });

export const CampaignContactsSchema = z
  .object({
    contact_ids: z.array(Id).min(1).max(1000),
    consent_source: text(200).meta({ description: "Where these contacts' consent was obtained (L-1)." }),
  })
  .meta({ id: 'CampaignContacts' });

export const CampaignResultsSchema = z
  .object({
    campaign_id: Id,
    status: CampaignStatusSchema,
    tasks_total: z.number().int().nonnegative(),
    tasks_done: z.number().int().nonnegative(),
    outcomes: z.record(TaskOutcomeSchema, z.number().int().nonnegative()),
  })
  .meta({ id: 'CampaignResults' });

export const createCampaign = defineRoute(
  { group: 'campaigns', planFeature: 'campaigns' },
  {
    method: 'post',
    path: '/v1/campaigns',
    operationId: 'createCampaign',
    tags: ['Campaigns'],
    summary: 'Create a campaign',
    request: { body: { content: { 'application/json': { schema: CampaignCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(CampaignSchema, 'The campaign, as a draft.') },
  },
);

export const listCampaigns = defineRoute(
  { group: 'campaigns' },
  {
    method: 'get',
    path: '/v1/campaigns',
    operationId: 'listCampaigns',
    tags: ['Campaigns'],
    summary: 'List campaigns',
    request: { query: PageQuerySchema.extend({ status: CampaignStatusSchema.optional() }) },
    responses: { 200: jsonResponse(pageSchema(CampaignSchema, 'Campaign'), 'A page of campaigns.') },
  },
);

export const addCampaignContacts = defineRoute(
  { group: 'campaigns', planFeature: 'campaigns' },
  {
    method: 'post',
    path: '/v1/campaigns/{id}/contacts',
    operationId: 'addCampaignContacts',
    tags: ['Campaigns'],
    summary: 'Add contacts to a campaign',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: CampaignContactsSchema } }, required: true },
    },
    responses: {
      200: jsonResponse(
        z
          .object({ added: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() })
          .meta({ id: 'CampaignContactsAdded' }),
        'How many were added.',
      ),
    },
  },
);

function campaignAction(action: 'start' | 'pause' | 'cancel', summary: string) {
  return defineRoute(
    // Pausing and cancelling work on every tier, also after a downgrade.
    { group: 'campaigns', ...(action === 'start' ? { planFeature: 'campaigns' as const } : {}) },
    {
      method: 'post',
      path: `/v1/campaigns/{id}/${action}`,
      operationId: `${action}Campaign`,
      tags: ['Campaigns'],
      summary,
      request: { params: IdParams },
      responses: { 200: jsonResponse(CampaignSchema, 'The campaign.') },
    },
  );
}

export const startCampaign = campaignAction('start', 'Start or resume a campaign');
export const pauseCampaign = campaignAction('pause', 'Pause a campaign');
export const cancelCampaign = campaignAction('cancel', 'Cancel a campaign and its open tasks');

export const getCampaignResults = defineRoute(
  { group: 'campaigns' },
  {
    method: 'get',
    path: '/v1/campaigns/{id}/results',
    operationId: 'getCampaignResults',
    tags: ['Campaigns'],
    summary: "A campaign's tally by outcome",
    request: { params: IdParams },
    responses: { 200: jsonResponse(CampaignResultsSchema, 'The results.') },
  },
);

export const OUTBOUND_ROUTES = [
  listContacts,
  createContact,
  getContact,
  patchContact,
  deleteContact,
  blockContact,
  unblockContact,
  putContactPin,
  deleteContactPin,
  listContactConsents,
  createConsent,
  getDoNotCall,
  addDoNotCall,
  removeDoNotCall,
  createCallTask,
  listCallTasks,
  getCallTask,
  cancelCallTask,
  createCampaign,
  listCampaigns,
  addCampaignContacts,
  startCampaign,
  pauseCampaign,
  cancelCampaign,
  getCampaignResults,
] as const;
