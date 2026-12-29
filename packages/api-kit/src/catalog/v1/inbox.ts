// The unified inbox (db/README.md, "The inbox"; modules/inbox/service): one Gmail-style list of
// conversations across calls, voicemails, chats, SMS and email, built from the channel modules' events
// and so eventually consistent with them. What the team does with a conversation (status, assignee,
// snooze, labels, notes, read state, saved views) belongs to the inbox; a reply is handed to the
// conversation's channel, and shows as an item once that channel has sent it.

import { E164Schema } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { CURSOR_MAX_LENGTH, PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, PersonName, Stamps, Timestamp, text } from '../shared.ts';

const tags = ['Inbox'];

/** How long a note or a reply may be. */
export const INBOX_TEXT_MAX_CHARS = 20_000;
/** How long an email reply's subject may be. */
export const INBOX_SUBJECT_MAX_CHARS = 300;
/** Labels and saved views: name length, as the inbox baseline checks it. */
export const INBOX_NAME_MAX_CHARS = 60;

export const InboxStatusSchema = z.enum(['open', 'snoozed', 'done', 'spam', 'trash']).meta({
  id: 'InboxStatus',
  description:
    '`open` is in the inbox; `snoozed` comes back at `snoozed_until`; `done` is archived, and the next message from the same person starts a new conversation; `spam` and `trash` are set aside.',
});
export type InboxStatus = z.infer<typeof InboxStatusSchema>;

export const InboxChannelSchema = z
  .enum(['call', 'voicemail', 'chat', 'telegram', 'whatsapp', 'sms', 'email', 'note', 'system'])
  .meta({ id: 'InboxChannel' });

export const InboxSortSchema = z.enum(['newest', 'oldest', 'needs_action']).meta({
  id: 'InboxSort',
  description:
    '`newest` (the default) by latest activity first; `oldest` the other way; `needs_action` puts conversations that wait for the team first, newest first within each.',
});

/** The channels a reply can go out on. */
export const InboxReplyChannelSchema = z.enum(['sms', 'email', 'chat']).meta({ id: 'InboxReplyChannel' });

const boolString = z.enum(['true', 'false']);

/** What a saved view keeps, and what the list filters by. */
export const InboxFilterSchema = z
  .object({
    status: z.array(InboxStatusSchema).min(1).optional(),
    assignee: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .meta({ description: 'A kit user ID, `me` for the caller, or `none` for unassigned conversations.' }),
    channel: InboxChannelSchema.optional(),
    needs_action: z.boolean().optional(),
    label_id: Id.optional(),
    contact_id: Id.optional(),
    unread: z.boolean().optional(),
    starred: z.boolean().optional(),
    q: z.string().min(1).max(200).optional().meta({ description: 'Words to find in the items.' }),
  })
  .strict()
  .meta({ id: 'InboxFilter' });
export type InboxFilter = z.infer<typeof InboxFilterSchema>;

export const InboxConversationSchema = z
  .object({
    id: Id,
    contact_id: Id.nullable().meta({ description: 'The contact, once one is known.' }),
    identity: z.string().nullable().meta({
      description:
        "Before a contact is known, who it is with: `phone:+15145550100`, `email:ana@example.com`, `chat:<chat conversation id>`, `telegram:<account>` or `whatsapp:<account>`. Null when there's a contact.",
    }),
    person_name: PersonName,
    status: InboxStatusSchema,
    assignee_id: z.string().nullable().meta({ description: 'A kit user ID; `GET /v1/inbox/teammates` names them.' }),
    snoozed_until: Timestamp.nullable(),
    subject: z.string().nullable(),
    preview: z.string().nullable().meta({ description: "The latest item's first 280 characters." }),
    channels: z.array(InboxChannelSchema),
    item_count: z.number().int().nonnegative(),
    first_item_at: Timestamp.nullable(),
    last_item_at: Timestamp.nullable(),
    last_incoming_at: Timestamp.nullable(),
    needs_action: z.boolean().meta({
      description:
        'A voicemail, a message or a chat request nobody handled yet, or a message the team has not answered.',
    }),
    unread: z.boolean().meta({ description: 'For the caller: something came in since they last read it.' }),
    starred: z.boolean().meta({ description: 'For the caller.' }),
    label_ids: z.array(Id),
    status_changed_at: Timestamp,
    ...Stamps,
  })
  .meta({ id: 'InboxConversation' });

export const InboxItemSchema = z
  .object({
    id: Id,
    conversation_id: Id,
    occurred_at: Timestamp,
    channel: InboxChannelSchema,
    kind: z.enum(['incoming', 'outgoing', 'note', 'activity']),
    source_module: z
      .string()
      .meta({ description: 'The module that holds the record: calls, chat, sms, email or inbox.' }),
    source_id: z.string().meta({ description: "The record's ID in that module, such as a call's or a message's." }),
    source_thread_id: z.string(),
    author_kind: z.enum(['contact', 'agent', 'staff', 'system']),
    author_id: z.string().nullable(),
    author_name: z.string().nullable(),
    subject: z.string().nullable(),
    preview: z.string().nullable().meta({ description: 'The first 280 characters.' }),
    note_text: z
      .string()
      .nullable()
      .meta({ description: "A note's whole text; null for every other item, whose text its own module keeps." }),
    body_ref: z.string().nullable(),
    attachments: z.array(z.unknown()),
    delivery: z.enum(['pending', 'sent', 'delivered', 'failed']).nullable(),
    needs_action: z.boolean(),
    ...Stamps,
  })
  .meta({ id: 'InboxItem' });

export const InboxConversationDetailSchema = InboxConversationSchema.extend({
  items: z.array(InboxItemSchema).meta({ description: 'The latest items, oldest first.' }),
  older_items_cursor: z
    .string()
    .nullable()
    .meta({ description: 'Pass as `cursor` for the items before these; null when there are none.' }),
}).meta({ id: 'InboxConversationDetail' });

export const InboxConversationPatchSchema = z
  .object({
    status: InboxStatusSchema.optional(),
    snoozed_until: Timestamp.nullable()
      .optional()
      .meta({ description: 'A future time snoozes the conversation until then; null wakes it.' }),
    assignee_id: z.string().min(1).max(128).nullable().optional(),
    subject: text(INBOX_SUBJECT_MAX_CHARS).nullable().optional(),
  })
  .strict()
  .meta({ id: 'InboxConversationPatch' });

export const InboxLabelSchema = z
  .object({
    id: Id,
    name: z.string(),
    color: z.string().nullable(),
    parent_id: Id.nullable(),
    position: z.number().int(),
    ...Stamps,
  })
  .meta({ id: 'InboxLabel' });

const Color = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/)
  .meta({ description: 'A color as #rrggbb.' });

export const InboxLabelCreateSchema = z
  .object({
    name: text(INBOX_NAME_MAX_CHARS),
    color: Color.nullable().default(null),
    parent_id: Id.nullable().default(null),
    position: z.number().int().min(0).max(10_000).default(0),
  })
  .strict()
  .meta({ id: 'InboxLabelCreate' });

export const InboxLabelPatchSchema = z
  .object({
    name: text(INBOX_NAME_MAX_CHARS).optional(),
    color: Color.nullable().optional(),
    parent_id: Id.nullable().optional(),
    position: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .meta({ id: 'InboxLabelPatch' });

export const InboxViewSchema = z
  .object({
    id: Id,
    name: z.string(),
    shared: z.boolean().meta({ description: 'Seen by the whole team; otherwise only by its author.' }),
    filter: InboxFilterSchema,
    sort: InboxSortSchema,
    position: z.number().int(),
    ...Stamps,
  })
  .meta({ id: 'InboxView' });

export const InboxViewCreateSchema = z
  .object({
    name: text(INBOX_NAME_MAX_CHARS),
    shared: z.boolean().default(false),
    filter: InboxFilterSchema.default({}),
    sort: InboxSortSchema.default('newest'),
    position: z.number().int().min(0).max(10_000).default(0),
  })
  .strict()
  .meta({ id: 'InboxViewCreate' });

export const InboxViewPatchSchema = z
  .object({
    name: text(INBOX_NAME_MAX_CHARS).optional(),
    shared: z.boolean().optional(),
    filter: InboxFilterSchema.optional(),
    sort: InboxSortSchema.optional(),
    position: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .meta({ id: 'InboxViewPatch' });

export const InboxNoteCreateSchema = z
  .object({ body: text(INBOX_TEXT_MAX_CHARS) })
  .strict()
  .meta({ id: 'InboxNoteCreate' });

export const InboxReadSchema = z
  .object({
    unread: z.boolean().default(false).meta({ description: 'true marks it unread again for the caller.' }),
    starred: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'InboxRead' });

export const InboxReplyCreateSchema = z
  .object({
    channel: InboxReplyChannelSchema.optional().meta({
      description: 'Default: the channel of the latest message that can be answered.',
    }),
    source_thread_id: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .meta({ description: "The channel's thread to answer in (an item's `source_thread_id`). Default: the latest." }),
    to: z
      .union([E164Schema, z.email()])
      .optional()
      .meta({ description: 'A number for SMS, an address for email. Default: the person the thread is with.' }),
    subject: text(INBOX_SUBJECT_MAX_CHARS).optional(),
    body_text: text(INBOX_TEXT_MAX_CHARS),
  })
  .strict()
  .meta({ id: 'InboxReplyCreate' });

export const InboxReplySchema = z
  .object({
    reply_id: Id,
    conversation_id: Id,
    channel: InboxReplyChannelSchema,
    source_thread_id: z.string(),
    status: z.literal('requested').meta({
      description: 'Handed to the channel, which sends it; it appears as an item of the conversation once sent.',
    }),
    requested_at: Timestamp,
  })
  .meta({ id: 'InboxReply' });

export const InboxTeammateSchema = z
  .object({
    id: z
      .string()
      .meta({ description: "The person's kit user ID, as `assignee_id` and a note's `author_id` hold it." }),
    name: z.string().nullable().meta({ description: 'Null when they have set none.' }),
    email: z.string(),
  })
  .meta({ id: 'InboxTeammate' });

const LabelParams = z.object({
  id: Id.meta({ param: { name: 'id', in: 'path' } }),
  label_id: Id.meta({ param: { name: 'label_id', in: 'path' } }),
});

export const InboxListQuerySchema = PageQuerySchema.extend({
  view_id: Id.optional().meta({ description: 'A saved view: its filter and sort, which the other parameters refine.' }),
  status: z
    .string()
    .regex(/^(open|snoozed|done|spam|trash)(,(open|snoozed|done|spam|trash))*$/)
    .optional()
    .meta({ description: 'One status or several, comma-separated. Default: `open`.' }),
  assignee: z.string().min(1).max(128).optional().meta({ description: 'A kit user ID, `me` or `none`.' }),
  channel: InboxChannelSchema.optional(),
  needs_action: boolString.optional(),
  label_id: Id.optional(),
  contact_id: Id.optional(),
  unread: boolString.optional(),
  starred: boolString.optional(),
  q: z.string().min(1).max(200).optional().meta({ description: 'Words to find in the items.' }),
  sort: InboxSortSchema.optional(),
});

export const listInboxConversations = defineRoute(
  { group: 'inbox' },
  {
    method: 'get',
    path: '/v1/inbox/conversations',
    operationId: 'listInboxConversations',
    tags,
    summary: 'Inbox conversations, the latest first',
    request: { query: InboxListQuerySchema },
    responses: {
      200: jsonResponse(pageSchema(InboxConversationSchema, 'InboxConversation'), 'A page of conversations.'),
    },
  },
);

export const getInboxConversation = defineRoute(
  { group: 'inbox' },
  {
    method: 'get',
    path: '/v1/inbox/conversations/{id}',
    operationId: 'getInboxConversation',
    tags,
    summary: 'One conversation with its latest items',
    description: 'The items come oldest first; `older_items_cursor` pages back to earlier ones.',
    request: {
      params: IdParams,
      query: z.object({
        cursor: z
          .string()
          .min(1)
          .max(CURSOR_MAX_LENGTH)
          .regex(/^[A-Za-z0-9_-]+$/)
          .optional()
          .meta({ description: 'The `older_items_cursor` of the answer before.' }),
        limit: PageQuerySchema.shape.limit,
      }),
    },
    responses: { 200: jsonResponse(InboxConversationDetailSchema, 'The conversation.') },
  },
);

export const patchInboxConversation = defineRoute(
  { group: 'inbox', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/inbox/conversations/{id}',
    operationId: 'patchInboxConversation',
    tags,
    summary: 'Mark done, open, spam or trash; snooze; assign',
    description:
      'Marking a conversation `done` also marks the voicemails, messages and chat requests in it handled, once their modules have taken the change (eventually consistent).',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxConversationPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(InboxConversationSchema, 'The conversation.') },
  },
);

export const createInboxNote = defineRoute(
  { group: 'inbox' },
  {
    method: 'post',
    path: '/v1/inbox/conversations/{id}/notes',
    operationId: 'createInboxNote',
    tags,
    summary: 'Add a note for the team',
    description: 'Only the team sees notes; nothing is sent.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxNoteCreateSchema } }, required: true },
    },
    responses: { 201: jsonResponse(InboxItemSchema, 'The note.') },
  },
);

export const createInboxReply = defineRoute(
  { group: 'inbox' },
  {
    method: 'post',
    path: '/v1/inbox/conversations/{id}/replies',
    operationId: 'createInboxReply',
    tags,
    summary: 'Reply by SMS, email or chat',
    description:
      "Hands the reply to the conversation's channel, which sends it. It appears as an item once the channel has stored it. Answers 409 when the conversation has no thread on a channel that can answer.",
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxReplyCreateSchema } }, required: true },
    },
    responses: { 202: jsonResponse(InboxReplySchema, 'The reply, on its way.') },
  },
);

export const markInboxConversationRead = defineRoute(
  { group: 'inbox' },
  {
    method: 'post',
    path: '/v1/inbox/conversations/{id}/read',
    operationId: 'markInboxConversationRead',
    tags,
    summary: 'Mark read or unread, star or unstar, for the caller',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxReadSchema } }, required: true },
    },
    responses: { 200: jsonResponse(InboxConversationSchema, 'The conversation.') },
  },
);

export const addInboxConversationLabel = defineRoute(
  { group: 'inbox' },
  {
    method: 'put',
    path: '/v1/inbox/conversations/{id}/labels/{label_id}',
    operationId: 'addInboxConversationLabel',
    tags,
    summary: 'Put a label on a conversation',
    request: { params: LabelParams },
    responses: { 200: jsonResponse(InboxConversationSchema, 'The conversation.') },
  },
);

export const removeInboxConversationLabel = defineRoute(
  { group: 'inbox' },
  {
    method: 'delete',
    path: '/v1/inbox/conversations/{id}/labels/{label_id}',
    operationId: 'removeInboxConversationLabel',
    tags,
    summary: 'Take a label off a conversation',
    request: { params: LabelParams },
    responses: { 204: emptyResponse('Taken off.') },
  },
);

export const listInboxTeammates = defineRoute(
  { group: 'inbox' },
  {
    method: 'get',
    path: '/v1/inbox/teammates',
    operationId: 'listInboxTeammates',
    tags,
    summary: 'The people a conversation can be assigned to',
    description:
      "The organization's active members who may read calls, and so the inbox, as the kit names them now or did in the last 10 minutes. Answers 503 while the kit can't be reached.",
    responses: {
      200: jsonResponse(
        z.object({ items: z.array(InboxTeammateSchema) }).meta({ id: 'InboxTeammates' }),
        'The teammates, all of them.',
      ),
    },
  },
);

export const listInboxLabels = defineRoute(
  { group: 'inbox' },
  {
    method: 'get',
    path: '/v1/inbox/labels',
    operationId: 'listInboxLabels',
    tags,
    summary: 'Labels',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(InboxLabelSchema, 'InboxLabel'), 'A page of labels, in order.') },
  },
);

export const createInboxLabel = defineRoute(
  { group: 'inbox' },
  {
    method: 'post',
    path: '/v1/inbox/labels',
    operationId: 'createInboxLabel',
    tags,
    summary: 'Create a label',
    request: { body: { content: { 'application/json': { schema: InboxLabelCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(InboxLabelSchema, 'The label.') },
  },
);

export const patchInboxLabel = defineRoute(
  { group: 'inbox', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/inbox/labels/{id}',
    operationId: 'patchInboxLabel',
    tags,
    summary: 'Rename, recolor or move a label',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxLabelPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(InboxLabelSchema, 'The label.') },
  },
);

export const deleteInboxLabel = defineRoute(
  { group: 'inbox' },
  {
    method: 'delete',
    path: '/v1/inbox/labels/{id}',
    operationId: 'deleteInboxLabel',
    tags,
    summary: 'Delete a label',
    description: 'It comes off every conversation, and its sub-labels are deleted with it.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

export const listInboxViews = defineRoute(
  { group: 'inbox' },
  {
    method: 'get',
    path: '/v1/inbox/views',
    operationId: 'listInboxViews',
    tags,
    summary: "Saved views: the team's and the caller's own",
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(InboxViewSchema, 'InboxView'), 'A page of views, in order.') },
  },
);

export const createInboxView = defineRoute(
  { group: 'inbox' },
  {
    method: 'post',
    path: '/v1/inbox/views',
    operationId: 'createInboxView',
    tags,
    summary: 'Save a view',
    request: { body: { content: { 'application/json': { schema: InboxViewCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(InboxViewSchema, 'The view.') },
  },
);

export const patchInboxView = defineRoute(
  { group: 'inbox', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/inbox/views/{id}',
    operationId: 'patchInboxView',
    tags,
    summary: 'Change a saved view',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: InboxViewPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(InboxViewSchema, 'The view.') },
  },
);

export const deleteInboxView = defineRoute(
  { group: 'inbox' },
  {
    method: 'delete',
    path: '/v1/inbox/views/{id}',
    operationId: 'deleteInboxView',
    tags,
    summary: 'Delete a saved view',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

export const INBOX_ROUTES = [
  listInboxConversations,
  getInboxConversation,
  patchInboxConversation,
  createInboxNote,
  createInboxReply,
  markInboxConversationRead,
  addInboxConversationLabel,
  removeInboxConversationLabel,
  listInboxTeammates,
  listInboxLabels,
  createInboxLabel,
  patchInboxLabel,
  deleteInboxLabel,
  listInboxViews,
  createInboxView,
  patchInboxView,
  deleteInboxView,
] as const;
