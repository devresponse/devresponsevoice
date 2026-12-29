// Text threads and their messages (W2-SMS; modules/sms/service): what texts on the organization's
// numbers leave behind, read like calls and messages (`voice.calls.read` or `voice.calls.manage`).
// The team answers a text from the unified inbox, which hands the reply to the sms module.

import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import { E164, Id, IdParams, PersonName, Stamps, Timestamp } from '../shared.ts';

const tags = ['Texts'];

export const SmsThreadSchema = z
  .object({
    id: Id,
    phone_number_id: Id.meta({ description: "The organization's number the texts went to and from." }),
    number: E164.nullable().meta({ description: 'That number; null once it is no longer on file.' }),
    other_number: E164.meta({ description: "The other person's number." }),
    contact_id: Id.nullable().meta({ description: 'The contact the other number belongs to, if any.' }),
    person_name: PersonName,
    last_message_at: Timestamp,
    opted_out_at: Timestamp.nullable().meta({
      description: 'When the person replied STOP to this number; null while texts may go to them.',
    }),
    ...Stamps,
  })
  .meta({ id: 'SmsThread' });

export const SmsMessageSchema = z
  .object({
    id: Id,
    thread_id: Id,
    direction: z.enum(['incoming', 'outgoing']),
    body: z.string().meta({ description: 'A verification code text shows each digit of the code as •.' }),
    status: z.enum(['received', 'queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed']),
    error_code: z.string().nullable(),
    segments: z.number().int().min(0),
    purpose: z.enum(['verification', 'reply', 'notice']).nullable().meta({ description: 'Null for an incoming text.' }),
    sent_by: z
      .object({ kind: z.enum(['staff', 'agent', 'system']), id: z.string().nullable() })
      .nullable()
      .meta({ description: 'Who sent an outgoing text; null for an incoming one.' }),
    occurred_at: Timestamp,
    status_at: Timestamp,
  })
  .meta({ id: 'SmsMessage' });

export const listSmsThreads = defineRoute(
  { group: 'sms' },
  {
    method: 'get',
    path: '/v1/sms/threads',
    operationId: 'listSmsThreads',
    tags,
    summary: 'Text threads, the latest first',
    request: {
      query: PageQuerySchema.extend({
        contact_id: Id.optional().meta({ description: "Only this contact's threads." }),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(SmsThreadSchema, 'SmsThread'), 'A page of threads.') },
  },
);

export const listSmsThreadMessages = defineRoute(
  { group: 'sms' },
  {
    method: 'get',
    path: '/v1/sms/threads/{id}/messages',
    operationId: 'listSmsThreadMessages',
    tags,
    summary: "A thread's texts, the latest first",
    request: { params: IdParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(SmsMessageSchema, 'SmsMessage'), 'A page of texts.') },
  },
);

export const SMS_ROUTES = [listSmsThreads, listSmsThreadMessages] as const;
