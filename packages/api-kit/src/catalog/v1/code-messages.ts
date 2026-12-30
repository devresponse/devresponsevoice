// One-time codes delivered for a system outside Voice, by text or automated call, and one-time links by
// email (contracts QUESTIONS.md Q280; modules/calls/messages). The caller makes and checks the code; Voice delivers it.

import {
  CODE_MESSAGES,
  CodeMessageChannelSchema,
  CodeMessageFailureSchema,
  CodeMessageLanguageSchema,
  CodeMessageReplySchema,
  CodeMessageStatusSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, IdParams, Stamps, Timestamp, text } from '../shared.ts';

const tags = ['Code messages'];

const Reference = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7E]+$/)
  .meta({ description: "Your own ID for this message. A second request with it answers the first one's message." });

const To = z
  .string()
  .meta({ description: 'For a text or a call, a number such as +15145550100. For an email, one address.' });

export const CodeMessageSchema = z
  .object({
    id: Id,
    reference: Reference,
    channel: CodeMessageChannelSchema,
    to: To,
    status: CodeMessageStatusSchema.meta({
      description:
        '`sent`: the carrier, or for an email the mail provider, took it. An email goes no further than that. `delivered`: the text arrived, or the person pressed 1 and heard the code.',
    }),
    reason: CodeMessageFailureSchema.nullable().meta({ description: 'Why it failed; null otherwise.' }),
    reply: CodeMessageReplySchema.nullable().meta({
      description: '`no`: the person said it is not them. `stop`: they opted out of texts from this number.',
    }),
    replied_at: Timestamp.nullable(),
    expires_at: Timestamp,
    ...Stamps,
  })
  .meta({ id: 'CodeMessage', description: 'The words and the code are never shown.' });

export const CodeMessageCreateSchema = z
  .object({
    reference: Reference,
    channel: CodeMessageChannelSchema,
    to: To,
    code: z
      .string()
      .regex(/^\d{4,8}$/)
      .optional()
      .meta({ description: 'The code, 4 to 8 digits. A text and a call need it; an email takes none.' }),
    subject: text(CODE_MESSAGES.EMAIL_MAX_SUBJECT_CHARS)
      .optional()
      .meta({ description: 'The subject of an email, which needs one; a text and a call take none.' }),
    text: text(CODE_MESSAGES.EMAIL_MAX_TEXT_CHARS).meta({
      description:
        `At most ${CODE_MESSAGES.MAX_TEXT_CHARS} characters for a text or a call. For an email: the whole plain text, with your one-time link in it. ` +
        'For a text: the whole text, with the code in it. For a call: who calls and why, without the code. Voice then asks the person to press 1 to hear the code, or 9 if it is not for them, so a voicemail never gets it.',
    }),
    language: CodeMessageLanguageSchema.optional().meta({ description: 'What a call speaks; `en` when absent.' }),
    expires_in: z
      .number()
      .int()
      .min(60)
      .max(CODE_MESSAGES.EMAIL_EXPIRES_MAX_SECONDS)
      .optional()
      .meta({
        description: `Seconds the code or link works, ${CODE_MESSAGES.EXPIRES_DEFAULT_SECONDS} when absent; at most ${CODE_MESSAGES.EXPIRES_MAX_SECONDS} for a text or a call. It is not sent or said after that.`,
      }),
  })
  .meta({ id: 'CodeMessageCreate' });

export const createCodeMessage = defineRoute(
  { group: 'code_messages', planFeature: 'one_time_codes' },
  {
    method: 'post',
    path: '/v1/code-messages',
    operationId: 'createCodeMessage',
    tags,
    summary: 'Send a one-time code by text or phone call, or a one-time link by email',
    description: `Answers before it is sent; read it again for what became of it. Answers 422 with the reason when the number may not be reached: \`not_nanp\`, \`restricted_number\`, \`do_not_call\` or \`opted_out\`. Answers 429 past ${CODE_MESSAGES.PER_NUMBER_PER_DAY} texts and calls to one number or ${CODE_MESSAGES.PER_ORG_PER_DAY} in all within 24 hours, and past ${CODE_MESSAGES.EMAILS_PER_ADDRESS_PER_DAY} emails to one address or ${CODE_MESSAGES.EMAILS_PER_ORG_PER_DAY} in all. An email goes from the organization's mailbox that sends (/v1/email/mailboxes), and is not kept with its conversations.`,
    request: { body: { content: { 'application/json': { schema: CodeMessageCreateSchema } }, required: true } },
    responses: { 202: jsonResponse(CodeMessageSchema, 'The message, queued, or as it is now for a known reference.') },
  },
);

export const listCodeMessages = defineRoute(
  { group: 'code_messages' },
  {
    method: 'get',
    path: '/v1/code-messages',
    operationId: 'listCodeMessages',
    tags,
    summary: 'Code messages, the longest unchanged first',
    description: `To follow what becomes of messages, ask again with \`updated_since\` a minute before the newest \`updated_at\` you have seen. Messages are kept ${CODE_MESSAGES.KEEP_DAYS} days.`,
    request: { query: PageQuerySchema.extend({ updated_since: Timestamp.optional() }) },
    responses: { 200: jsonResponse(pageSchema(CodeMessageSchema, 'CodeMessage'), 'A page of messages.') },
  },
);

export const getCodeMessage = defineRoute(
  { group: 'code_messages' },
  {
    method: 'get',
    path: '/v1/code-messages/{id}',
    operationId: 'getCodeMessage',
    tags,
    summary: 'One code message',
    request: { params: IdParams },
    responses: { 200: jsonResponse(CodeMessageSchema, 'The message.') },
  },
);

export const CODE_MESSAGE_ROUTES = [createCodeMessage, listCodeMessages, getCodeMessage] as const;
