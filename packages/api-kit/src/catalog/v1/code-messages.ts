// One-time codes delivered for a system outside Voice, by text or automated call (contracts QUESTIONS.md
// Q280; modules/calls/messages). The caller makes and checks the code; Voice delivers it.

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
import { E164, Id, IdParams, Stamps, Timestamp, text } from '../shared.ts';

const tags = ['Code messages'];

const Reference = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7E]+$/)
  .meta({ description: "Your own ID for this message. A second request with it answers the first one's message." });

export const CodeMessageSchema = z
  .object({
    id: Id,
    reference: Reference,
    channel: CodeMessageChannelSchema,
    to: E164,
    status: CodeMessageStatusSchema.meta({
      description:
        '`sent`: the carrier took it. `delivered`: the text arrived, or the person pressed 1 and heard the code.',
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
    to: E164,
    code: z
      .string()
      .regex(/^\d{4,8}$/)
      .meta({ description: 'The code, 4 to 8 digits.' }),
    text: text(CODE_MESSAGES.MAX_TEXT_CHARS).meta({
      description:
        'For a text: the whole text, with the code in it. For a call: who calls and why, without the code. Voice then asks the person to press 1 to hear the code, or 9 if it is not for them, so a voicemail never gets it.',
    }),
    language: CodeMessageLanguageSchema.optional().meta({ description: 'What a call speaks; `en` when absent.' }),
    expires_in: z
      .number()
      .int()
      .min(60)
      .max(CODE_MESSAGES.EXPIRES_MAX_SECONDS)
      .optional()
      .meta({
        description: `Seconds the code works, ${CODE_MESSAGES.EXPIRES_DEFAULT_SECONDS} when absent. It is not sent or said after that.`,
      }),
  })
  .meta({ id: 'CodeMessageCreate' });

export const createCodeMessage = defineRoute(
  { group: 'code_messages' },
  {
    method: 'post',
    path: '/v1/code-messages',
    operationId: 'createCodeMessage',
    tags,
    summary: 'Send a one-time code by text or phone call',
    description: `Answers before it is sent; read it again for what became of it. Answers 422 with the reason when the number may not be reached: \`not_nanp\`, \`restricted_number\`, \`do_not_call\` or \`opted_out\`. Answers 429 past ${CODE_MESSAGES.PER_NUMBER_PER_DAY} messages to one number or ${CODE_MESSAGES.PER_ORG_PER_DAY} in all within 24 hours.`,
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
