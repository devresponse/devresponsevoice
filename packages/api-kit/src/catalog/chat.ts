// The public chat API (design 21.3): the widget's files, and a visitor's conversation. W2-CHAT
// implements it (modules/chat/service). The message request and its stream are AG-UI's; their schemas, and the
// rest of the wire format the widget shares, are the contracts' (src/chat.ts there).

import {
  CHAT_LIMITS,
  ChatPublicMessageSchema,
  ChatPublicMessagesSchema,
  ChatRatingSchema,
  ChatRequestInputSchema,
  ChatRunInputSchema,
  ChatSessionInputSchema,
  ChatSessionSchema,
  ChatWidgetPublicSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { definePublicRoute } from '../public-routes.ts';
import { emptyResponse, jsonResponse } from '../route.ts';
import { IdParams } from './shared.ts';

const tags = ['Public chat'];

/** `{key}`: a widget's public key, as the website's script names it. */
const KeyParams = z.object({
  key: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/)
    .meta({ param: { name: 'key', in: 'path' }, description: "The widget's public key." }),
});

const PublicMessages = ChatPublicMessagesSchema.extend({
  items: z.array(ChatPublicMessageSchema.meta({ id: 'ChatPublicMessage' })),
});

function file(type: string, description: string) {
  return { description, content: { [type]: { schema: z.string() } } } as const;
}

export const chatLoader = definePublicRoute(
  { auth: 'none' },
  {
    method: 'get',
    path: '/chat/v1/loader.js',
    operationId: 'chatLoader',
    tags,
    summary: 'The script a website adds',
    description: 'Adds the chat button to the page: `<script async src="…/chat/v1/loader.js" data-widget="…">`.',
    responses: { 200: file('text/javascript', 'The script.') },
  },
);

export const chatFrame = definePublicRoute(
  { auth: 'none' },
  {
    method: 'get',
    path: '/chat/v1/frame/{key}',
    operationId: 'chatFrame',
    tags,
    summary: "The chat panel's page",
    description: "Only the widget's own websites may frame it (`frame-ancestors`). It also opens as a page of its own.",
    request: { params: KeyParams },
    responses: { 200: file('text/html', 'The page.') },
  },
);

export const chatAsset = definePublicRoute(
  { auth: 'none' },
  {
    method: 'get',
    path: '/chat/v1/assets/{file}',
    operationId: 'chatAsset',
    tags,
    summary: "The panel's script and style",
    request: {
      params: z.object({
        file: z
          .string()
          .max(128)
          .regex(/^[a-z]+\.[a-z0-9]+\.(?:js|css)$/)
          .meta({ param: { name: 'file', in: 'path' }, description: 'A file the panel page names.' }),
      }),
    },
    responses: { 200: file('text/javascript', 'The file, which never changes under its name.') },
  },
);

export const chatWidget = definePublicRoute(
  { auth: 'none' },
  {
    method: 'get',
    path: '/chat/v1/widgets/{key}',
    operationId: 'chatWidget',
    tags,
    summary: 'What the panel shows before a chat starts',
    request: { params: KeyParams },
    responses: {
      200: jsonResponse(ChatWidgetPublicSchema.meta({ id: 'ChatWidgetPublic' }), "The widget's look and words."),
    },
  },
);

export const startChatSession = definePublicRoute(
  { auth: 'none' },
  {
    method: 'post',
    path: '/chat/v1/sessions',
    operationId: 'startChatSession',
    tags,
    summary: 'Start a conversation',
    description: 'Returns the session token once: only its hash is stored. The token names this one conversation.',
    request: {
      body: {
        content: { 'application/json': { schema: ChatSessionInputSchema.meta({ id: 'ChatSessionInput' }) } },
        required: true,
      },
    },
    responses: { 201: jsonResponse(ChatSessionSchema.meta({ id: 'ChatSession' }), 'The new conversation.') },
  },
);

export const sendChatMessage = definePublicRoute(
  { auth: 'session', bodyLimitBytes: CHAT_LIMITS.BODY_MAX_BYTES },
  {
    method: 'post',
    path: '/chat/v1/messages',
    operationId: 'sendChatMessage',
    tags,
    summary: 'Send a message and stream the answer',
    description:
      "The body is AG-UI's `RunAgentInput`: `threadId` is the conversation's ID, and the last message is the visitor's. Earlier messages are ignored, because the server keeps the conversation. The answer is a stream of AG-UI events: `RUN_STARTED`, `TEXT_MESSAGE_START`, `TEXT_MESSAGE_CONTENT`…, `TEXT_MESSAGE_END`, the custom event `voice.answer` with the answer's sources, and `RUN_FINISHED`; or `RUN_ERROR`. While the team answers the conversation, the run finishes with no text: read their answer with `GET /chat/v1/messages`. A message whose `id` was already sent answers 409.",
    request: {
      body: {
        content: { 'application/json': { schema: ChatRunInputSchema.meta({ id: 'ChatRunInput' }) } },
        required: true,
      },
    },
    responses: { 200: file('text/event-stream', 'The answer, as AG-UI events.') },
  },
);

export const listChatMessages = definePublicRoute(
  { auth: 'session' },
  {
    method: 'get',
    path: '/chat/v1/messages',
    operationId: 'listChatMessages',
    tags,
    summary: 'The conversation so far',
    request: {
      query: z.object({
        after: z.coerce
          .number()
          .int()
          .min(0)
          .max(2_147_483_647)
          .default(0)
          .meta({ type: 'integer', description: 'Only messages after this `seq`.' }),
      }),
    },
    responses: {
      200: jsonResponse(
        PublicMessages.meta({ id: 'ChatPublicMessages' }),
        'The messages, oldest first, and who answers now: `agent`, or `staff` while the team does.',
      ),
    },
  },
);

export const requestChatTeam = definePublicRoute(
  { auth: 'session' },
  {
    method: 'post',
    path: '/chat/v1/requests',
    operationId: 'requestChatTeam',
    tags,
    summary: 'Leave a message for the team, or ask for an appointment',
    description:
      'Emails the team that a visitor waits, and answers with what it added to the conversation. An appointment is only asked for: no time is held, and the team confirms it. One sent again with the same `id` answers 409.',
    request: {
      body: {
        content: { 'application/json': { schema: ChatRequestInputSchema.meta({ id: 'ChatRequestInput' }) } },
        required: true,
      },
    },
    responses: {
      201: jsonResponse(PublicMessages.meta({ id: 'ChatPublicMessages' }), 'The messages it added.'),
    },
  },
);

export const rateChatMessage = definePublicRoute(
  { auth: 'session' },
  {
    method: 'post',
    path: '/chat/v1/messages/{id}/rating',
    operationId: 'rateChatMessage',
    tags,
    summary: 'Say whether an answer helped',
    request: {
      params: IdParams,
      body: {
        content: { 'application/json': { schema: ChatRatingSchema.meta({ id: 'ChatRating' }) } },
        required: true,
      },
    },
    responses: { 204: emptyResponse('Kept.') },
  },
);

/** Every public chat route, for the app (app.ts). */
export const CHAT_ROUTE_CATALOG = [
  chatLoader,
  chatFrame,
  chatAsset,
  chatWidget,
  startChatSession,
  sendChatMessage,
  listChatMessages,
  requestChatTeam,
  rateChatMessage,
] as const;
