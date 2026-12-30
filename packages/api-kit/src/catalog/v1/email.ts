// The email channel (modules/email/service): the organization's mailboxes, and the threads its contacts
// and its team wrote by mail. Mail comes in through the webhook `/hooks/email/{routeToken}`
// (catalog/calls.ts) and goes out through the inbox's replies and the contracts' EmailService.

import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse, redirectResponse } from '../../route.ts';
import {
  Id,
  IdParams,
  PersonName,
  SIGNED_URL_DESCRIPTION,
  SignedUrlSchema,
  Stamps,
  Timestamp,
  text,
} from '../shared.ts';

const tags = ['Email'];

const Address = z
  .email()
  .max(254)
  .meta({ description: 'An email address, kept in lower case.', example: 'hello@maple.example' });

export const EmailMailboxSchema = z
  .object({
    id: Id,
    address: Address,
    display_name: z.string().nullable().meta({ description: 'The name mail from it shows, such as `Maple Dental`.' }),
    receives: z.boolean().meta({ description: 'Whether mail to it reaches the inbox.' }),
    sends: z.boolean().meta({ description: 'Whether the team writes to contacts from it.' }),
    enabled: z.boolean().meta({ description: 'False once disabled: it neither receives nor sends.' }),
    verified_at: Timestamp.nullable().meta({
      description:
        "When Voice could first send from the address itself: its domain is one Voice sends from. Until then mail goes from Voice's own sender, with replies to this address.",
    }),
    inbound_url: z.string().nullable().meta({
      description:
        "Where the mail service that receives the address's mail posts each mail (with Voice's inbound secret). Null while Voice's public origin is not set.",
    }),
    ...Stamps,
  })
  .meta({ id: 'EmailMailbox' });

export const EmailMailboxCreateSchema = z
  .object({
    address: Address,
    display_name: text(200).nullable().default(null),
    receives: z.boolean().default(true),
    sends: z.boolean().default(true),
  })
  .meta({ id: 'EmailMailboxCreate' });

export const EmailMailboxPatchSchema = z
  .object({
    display_name: text(200).nullable().optional(),
    receives: z.boolean().optional(),
    sends: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .meta({ id: 'EmailMailboxPatch' });

export const listEmailMailboxes = defineRoute(
  { group: 'email.mailboxes' },
  {
    method: 'get',
    path: '/v1/email/mailboxes',
    operationId: 'listEmailMailboxes',
    tags,
    summary: 'Mailboxes',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(EmailMailboxSchema, 'EmailMailbox'), 'A page of mailboxes.') },
  },
);

export const createEmailMailbox = defineRoute(
  { group: 'email.mailboxes', planFeature: 'email' },
  {
    method: 'post',
    path: '/v1/email/mailboxes',
    operationId: 'createEmailMailbox',
    tags,
    summary: 'Add a mailbox',
    description:
      'Answers 409 for an address another mailbox has. Adding an address of a mailbox the organization disabled enables it again.',
    request: { body: { content: { 'application/json': { schema: EmailMailboxCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(EmailMailboxSchema, 'The new mailbox.') },
  },
);

export const getEmailMailbox = defineRoute(
  { group: 'email.mailboxes' },
  {
    method: 'get',
    path: '/v1/email/mailboxes/{id}',
    operationId: 'getEmailMailbox',
    tags,
    summary: 'One mailbox',
    request: { params: IdParams },
    responses: { 200: jsonResponse(EmailMailboxSchema, 'The mailbox.') },
  },
);

export const patchEmailMailbox = defineRoute(
  { group: 'email.mailboxes', ifMatch: true, planFeature: 'email' },
  {
    method: 'patch',
    path: '/v1/email/mailboxes/{id}',
    operationId: 'patchEmailMailbox',
    tags,
    summary: 'Change a mailbox',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: EmailMailboxPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(EmailMailboxSchema, 'The mailbox as changed.') },
  },
);

export const deleteEmailMailbox = defineRoute(
  { group: 'email.mailboxes', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/email/mailboxes/{id}',
    operationId: 'deleteEmailMailbox',
    tags,
    summary: 'Delete a mailbox',
    description:
      'It stops receiving and sending at once. A mailbox with mail is disabled and keeps its threads until their retention ends; one without is deleted.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted or disabled.') },
  },
);

export const EmailThreadSchema = z
  .object({
    id: Id,
    mailbox_id: Id,
    counterpart: z.string().meta({ description: 'The address the organization writes with in this thread.' }),
    subject: z.string().nullable(),
    contact_id: Id.nullable().meta({ description: 'The contact the counterpart is, when one is known.' }),
    person_name: PersonName,
    message_count: z.number().int().nonnegative(),
    last_message_at: Timestamp,
    ...Stamps,
  })
  .meta({ id: 'EmailThread' });

export const EmailAttachmentSchema = z
  .object({
    id: Id,
    file_name: z.string(),
    content_type: z.string(),
    size_bytes: z.number().int().nonnegative(),
    inline: z.boolean().meta({ description: 'Shown inside the HTML body rather than attached.' }),
  })
  .meta({ id: 'EmailAttachment' });

export const EmailMessageSchema = z
  .object({
    id: Id,
    thread_id: Id,
    direction: z.enum(['inbound', 'outbound']),
    from_address: z.string(),
    from_name: z.string().nullable(),
    to: z.array(z.string()),
    cc: z.array(z.string()),
    subject: z.string().nullable(),
    snippet: z.string().nullable().meta({ description: 'The first 280 characters of the text.' }),
    status: z.enum(['received', 'queued', 'sending', 'sent', 'delivered', 'bounced', 'failed', 'spam']),
    error: z.string().nullable().meta({
      description:
        "Why a mail wasn't sent or came back: `suppressed` (the address bounced or complained before), `allowance_used` (no AI credits left for it), `fair_use` (more emails in a day than are free), `suspended`, a vendor failure kind, `bounce` or `complaint`.",
    }),
    attachments: z.array(EmailAttachmentSchema),
    reply_id: z.string().nullable().meta({ description: 'The inbox reply this mail sent.' }),
    sent_by_kind: z.enum(['staff', 'agent', 'system']).nullable(),
    sent_by_id: z.string().nullable(),
    occurred_at: Timestamp.meta({ description: 'When it was received or written.' }),
    status_at: Timestamp,
  })
  .meta({ id: 'EmailMessage' });

export const EmailBodySchema = z
  .object({
    id: Id,
    text: z.string().meta({ description: "The mail's text, or the text of its HTML when it had no text part." }),
  })
  .meta({ id: 'EmailBody' });

export const listEmailThreads = defineRoute(
  { group: 'email.threads' },
  {
    method: 'get',
    path: '/v1/email/threads',
    operationId: 'listEmailThreads',
    tags,
    summary: 'Email threads, the latest first',
    request: {
      query: PageQuerySchema.extend({
        mailbox_id: Id.optional(),
        contact_id: Id.optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(EmailThreadSchema, 'EmailThread'), 'A page of threads.') },
  },
);

export const listEmailThreadMessages = defineRoute(
  { group: 'email.threads' },
  {
    method: 'get',
    path: '/v1/email/threads/{id}/messages',
    operationId: 'listEmailThreadMessages',
    tags,
    summary: "A thread's mails, oldest first",
    request: { params: IdParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(EmailMessageSchema, 'EmailMessage'), 'A page of mails.') },
  },
);

export const getEmailMessage = defineRoute(
  { group: 'email.threads' },
  {
    method: 'get',
    path: '/v1/email/messages/{id}',
    operationId: 'getEmailMessage',
    tags,
    summary: 'One mail with its attachments',
    request: { params: IdParams },
    responses: { 200: jsonResponse(EmailMessageSchema, 'The mail.') },
  },
);

export const getEmailAttachmentFile = defineRoute(
  { group: 'email.threads' },
  {
    method: 'get',
    path: '/v1/email/messages/{id}/attachments/{attachment_id}/file',
    operationId: 'getEmailAttachmentFile',
    tags,
    summary: 'An attached file: a redirect to a signed URL valid 5 minutes, as an attachment',
    description: `${SIGNED_URL_DESCRIPTION} The file is as the sender sent it: nothing has checked it for malware. Answers 404 once retention deleted it.`,
    request: {
      params: IdParams.extend({ attachment_id: Id.meta({ param: { name: 'attachment_id', in: 'path' } }) }),
    },
    responses: {
      200: jsonResponse(SignedUrlSchema, 'The signed URL, when asked with `Accept: application/json`.'),
      302: redirectResponse('Redirect to the file.'),
    },
  },
);

export const getEmailMessageBody = defineRoute(
  { group: 'email.threads' },
  {
    method: 'get',
    path: '/v1/email/messages/{id}/body',
    operationId: 'getEmailMessageBody',
    tags,
    summary: "A mail's text",
    description: 'Read from storage. Answers 404 once retention deleted it.',
    request: { params: IdParams },
    responses: { 200: jsonResponse(EmailBodySchema, 'The text.') },
  },
);

export const EMAIL_ROUTES = [
  listEmailMailboxes,
  createEmailMailbox,
  getEmailMailbox,
  patchEmailMailbox,
  deleteEmailMailbox,
  listEmailThreads,
  listEmailThreadMessages,
  getEmailMessage,
  getEmailMessageBody,
  getEmailAttachmentFile,
] as const;
