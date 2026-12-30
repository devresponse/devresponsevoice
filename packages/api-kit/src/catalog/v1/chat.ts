// 21.4 "Admin API": chat widgets, the conversations they had, and the month's AI replies.

import {
  CHAT_LIMITS,
  ChatAnsweredBySchema,
  ChatAnsweringSchema,
  ChatAnswerLevelSchema,
  ChatChannelKindSchema,
  ChatColorSchema,
  ChatConversationChannelSchema,
  ChatDeliverySchema,
  ChatLanguageSchema,
  ChatSenderSchema,
  ChatSourceSchema,
  ChatWebsiteSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, Stamps, Timestamp, text } from '../shared.ts';

const tags = ['Chat'];

/** A widget's words in one language. A null title or greeting is the chat's own for that language. */
export const ChatWidgetTextsSchema = z
  .object({
    language: ChatLanguageSchema,
    title: text(CHAT_LIMITS.TITLE_MAX_CHARS).nullable().default(null),
    greeting: text(CHAT_LIMITS.GREETING_MAX_CHARS).nullable().default(null),
    suggestions: z
      .array(text(CHAT_LIMITS.SUGGESTION_MAX_CHARS))
      .max(CHAT_LIMITS.SUGGESTIONS_MAX)
      .default([])
      .meta({ description: 'Questions a visitor can ask with one press.' }),
  })
  .meta({ id: 'ChatWidgetTexts' });

const Texts = z
  .array(ChatWidgetTextsSchema)
  .min(1)
  .max(ChatLanguageSchema.options.length)
  .refine((all) => new Set(all.map((one) => one.language)).size === all.length, 'each language at most once')
  .meta({ description: 'The languages the widget offers, each at most once. The first is its default.' });

const Websites = z.array(ChatWebsiteSchema).max(CHAT_LIMITS.WEBSITES_MAX).meta({
  description:
    'The only websites that may show the widget, such as `https://www.example.com` or `https://*.example.com`. With none, it opens only as a page of its own.',
});

const AgentId = Id.nullable().meta({
  description: "The agent whose instructions the AI answers follow; null for the chat's own alone.",
});

export const ChatWidgetSchema = z
  .object({
    id: Id,
    key: z.string().meta({ description: "The public key the website's script names. Not a secret." }),
    name: z.string().meta({ description: 'Shown to staff.' }),
    agent_id: AgentId,
    websites: Websites,
    color: ChatColorSchema,
    texts: Texts,
    answer_level: ChatAnswerLevelSchema.meta({
      description:
        '`instant` answers from the facts and the knowledge base without a model. `ai` writes answers with a model, and falls back to `instant` when the free AI replies are used up or the model fails.',
    }),
    enabled: z.boolean(),
    ...Stamps,
  })
  .meta({ id: 'ChatWidget' });

export const ChatWidgetCreateSchema = z
  .object({
    name: text(CHAT_LIMITS.NAME_MAX_CHARS),
    agent_id: AgentId.default(null),
    websites: Websites.default([]),
    color: ChatColorSchema.default('#1f6feb'),
    texts: Texts.default([{ language: 'en', title: null, greeting: null, suggestions: [] }]),
    answer_level: ChatAnswerLevelSchema.default('ai'),
    enabled: z.boolean().default(true),
  })
  .meta({ id: 'ChatWidgetCreate' });

export const ChatWidgetPatchSchema = z
  .object({
    name: text(CHAT_LIMITS.NAME_MAX_CHARS).optional(),
    agent_id: AgentId.optional(),
    websites: Websites.optional(),
    color: ChatColorSchema.optional(),
    texts: Texts.optional(),
    answer_level: ChatAnswerLevelSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .meta({ id: 'ChatWidgetPatch' });

export const listChatWidgets = defineRoute(
  { group: 'chat.widgets' },
  {
    method: 'get',
    path: '/v1/chat/widgets',
    operationId: 'listChatWidgets',
    tags,
    summary: 'Chat widgets',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(ChatWidgetSchema, 'ChatWidget'), 'A page of widgets.') },
  },
);

export const createChatWidget = defineRoute(
  { group: 'chat.widgets' },
  {
    method: 'post',
    path: '/v1/chat/widgets',
    operationId: 'createChatWidget',
    tags,
    summary: 'Create a chat widget',
    request: { body: { content: { 'application/json': { schema: ChatWidgetCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(ChatWidgetSchema, 'The new widget.') },
  },
);

export const getChatWidget = defineRoute(
  { group: 'chat.widgets' },
  {
    method: 'get',
    path: '/v1/chat/widgets/{id}',
    operationId: 'getChatWidget',
    tags,
    summary: 'One chat widget',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ChatWidgetSchema, 'The widget.') },
  },
);

export const patchChatWidget = defineRoute(
  { group: 'chat.widgets', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/chat/widgets/{id}',
    operationId: 'patchChatWidget',
    tags,
    summary: 'Change a chat widget',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: ChatWidgetPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(ChatWidgetSchema, 'The widget as changed.') },
  },
);

export const deleteChatWidget = defineRoute(
  { group: 'chat.widgets', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/chat/widgets/{id}',
    operationId: 'deleteChatWidget',
    tags,
    summary: 'Delete a chat widget',
    description:
      'It stops answering at once. Its conversations stay until their retention ends. Answers 409 while a messaging app is connected to it: disconnect that first, or connect it to another widget.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Deleted.') },
  },
);

const ChannelKey = z.string().trim().min(1).max(512).meta({
  description: "The account's key in the app, such as a Telegram bot's token. Never shown again.",
  writeOnly: true,
});

export const ChatChannelSchema = z
  .object({
    id: Id,
    kind: ChatChannelKindSchema,
    widget_id: Id.meta({ description: 'The widget whose agent, words and answer level it answers with.' }),
    name: z.string().meta({ description: "The account's name in the app, such as `@maple_dental_bot`." }),
    url: z.string().meta({ description: 'Opens a chat with the account: a link for a website, or a QR code.' }),
    key_last4: z.string(),
    failed_at: Timestamp.nullable().meta({
      description: 'Since when the app refuses the key, so nobody is answered there; null while it works.',
    }),
    ...Stamps,
  })
  .meta({ id: 'ChatChannel' });

export const ChatChannelCreateSchema = z
  .object({ kind: ChatChannelKindSchema, widget_id: Id, key: ChannelKey })
  .meta({ id: 'ChatChannelCreate' });

export const ChatChannelPatchSchema = z
  .object({
    widget_id: Id.optional(),
    key: ChannelKey.optional().meta({
      description:
        "A new key of the same account. It also has the app send the account's messages here again, so saving the same key repairs a connection another service took.",
    }),
  })
  .meta({ id: 'ChatChannelPatch' });

export const listChatChannels = defineRoute(
  { group: 'chat.channels' },
  {
    method: 'get',
    path: '/v1/chat/channels',
    operationId: 'listChatChannels',
    tags,
    summary: 'Messaging apps connected to the chat',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(ChatChannelSchema, 'ChatChannel'), 'A page of connections.') },
  },
);

export const createChatChannel = defineRoute(
  { group: 'chat.channels' },
  {
    method: 'post',
    path: '/v1/chat/channels',
    operationId: 'createChatChannel',
    tags,
    summary: 'Connect an account of a messaging app',
    description:
      "Checks the key with the app and has it send the account's messages here. Answers 409 for an account that is connected already.",
    request: { body: { content: { 'application/json': { schema: ChatChannelCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(ChatChannelSchema, 'The connection.') },
  },
);

export const getChatChannel = defineRoute(
  { group: 'chat.channels' },
  {
    method: 'get',
    path: '/v1/chat/channels/{id}',
    operationId: 'getChatChannel',
    tags,
    summary: 'One connection to a messaging app',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ChatChannelSchema, 'The connection.') },
  },
);

export const patchChatChannel = defineRoute(
  { group: 'chat.channels', ifMatch: true },
  {
    method: 'patch',
    path: '/v1/chat/channels/{id}',
    operationId: 'patchChatChannel',
    tags,
    summary: 'Change the key or the widget of a connection',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: ChatChannelPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(ChatChannelSchema, 'The connection as changed.') },
  },
);

export const deleteChatChannel = defineRoute(
  { group: 'chat.channels', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/chat/channels/{id}',
    operationId: 'deleteChatChannel',
    tags,
    summary: 'Disconnect an account of a messaging app',
    description:
      'Nobody is answered there any more, and the key is deleted. The conversations stay until their retention ends.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Disconnected.') },
  },
);

const conversationFields = {
  id: Id,
  widget_id: Id,
  channel: ChatConversationChannelSchema.meta({
    description: "`web` for a website's chat, or the messaging app it takes place in.",
  }),
  language: ChatLanguageSchema,
  page_url: z.string().nullable().meta({ description: "The website's page it was opened on, without its query." }),
  message_count: z.number().int().nonnegative(),
  first_message: z.string().nullable().meta({ description: 'What the visitor asked first.' }),
  answering: ChatAnsweringSchema.meta({
    description: `Who answers: \`agent\`, or \`staff\` once the team has written, until ${CHAT_LIMITS.STAFF_HOURS} hours after its last message.`,
  }),
  waiting_since: Timestamp.nullable().meta({
    description: 'Since when the visitor waits for the team: after a request, or a message while staff answers.',
  }),
  visitor_name: z.string().nullable().meta({
    description: 'As the visitor gave it, or their name in the messaging app. Not verified, like the next two.',
  }),
  visitor_phone: z.string().nullable(),
  visitor_email: z.string().nullable(),
  session_expires_at: Timestamp.meta({ description: "After it, the visitor can't read a reply any more." }),
  created_at: Timestamp,
  last_message_at: Timestamp,
};

export const ChatConversationSchema = z.object(conversationFields).meta({ id: 'ChatConversation' });

export const ChatMessageSchema = z
  .object({
    id: Id,
    seq: z.number().int().positive(),
    sender: ChatSenderSchema,
    text: z.string(),
    answered_by: ChatAnsweredBySchema.nullable().meta({
      description: 'How an answer was made; `none` marks a question nothing was found for. Null on other messages.',
    }),
    sources: z.array(ChatSourceSchema),
    model: z.string().nullable().meta({ description: 'The model of an AI answer.' }),
    helpful: z.boolean().nullable().meta({ description: 'What the visitor said of an answer; null until they do.' }),
    delivery: ChatDeliverySchema.nullable().meta({
      description:
        'Our messages in a messaging app: `waiting` until the app took it, `failed` when it never will, such as for a person who blocked the account. Null on other messages.',
    }),
    author_id: z
      .string()
      .nullable()
      .meta({ description: "Who wrote the team's message: a kit user's ID, or a key's." }),
    created_at: Timestamp,
  })
  .meta({ id: 'ChatMessage' });

export const ChatConversationDetailSchema = z
  .object({ ...conversationFields, messages: z.array(ChatMessageSchema) })
  .meta({ id: 'ChatConversationDetail' });

export const listChatConversations = defineRoute(
  { group: 'chat.conversations' },
  {
    method: 'get',
    path: '/v1/chat/conversations',
    operationId: 'listChatConversations',
    tags,
    summary: 'Chat conversations, the latest first',
    request: {
      query: PageQuerySchema.extend({
        widget_id: Id.optional(),
        unanswered: z
          .enum(['true'])
          .optional()
          .meta({ description: 'Only conversations with a question nothing was found for.' }),
        unhelpful: z
          .enum(['true'])
          .optional()
          .meta({ description: 'Only conversations with an answer the visitor said did not help.' }),
        waiting: z
          .enum(['true'])
          .optional()
          .meta({ description: 'Only conversations whose visitor waits for the team.' }),
      }),
    },
    responses: {
      200: jsonResponse(pageSchema(ChatConversationSchema, 'ChatConversation'), 'A page of conversations.'),
    },
  },
);

export const getChatConversation = defineRoute(
  { group: 'chat.conversations' },
  {
    method: 'get',
    path: '/v1/chat/conversations/{id}',
    operationId: 'getChatConversation',
    tags,
    summary: 'One conversation with its messages',
    request: { params: IdParams },
    responses: { 200: jsonResponse(ChatConversationDetailSchema, 'The conversation.') },
  },
);

export const patchChatConversation = defineRoute(
  { group: 'chat.conversations' },
  {
    method: 'patch',
    path: '/v1/chat/conversations/{id}',
    operationId: 'patchChatConversation',
    tags,
    summary: 'Take a conversation over, or hand it back',
    description:
      '`staff` stops the automated answers, so the visitor waits for the team. `agent` lets them go on, and marks the visitor as no longer waiting.',
    request: {
      params: IdParams,
      body: {
        content: {
          'application/json': {
            schema: z.object({ answering: ChatAnsweringSchema }).meta({ id: 'ChatConversationPatch' }),
          },
        },
        required: true,
      },
    },
    responses: { 200: jsonResponse(ChatConversationSchema, 'The conversation as changed.') },
  },
);

export const replyToChatConversation = defineRoute(
  { group: 'chat.conversations' },
  {
    method: 'post',
    path: '/v1/chat/conversations/{id}/messages',
    operationId: 'replyToChatConversation',
    tags,
    summary: 'Write to the visitor as the team',
    description:
      "The visitor sees it in the chat, and the team answers from then on. Answers 409 once the visitor's session has ended: reach them by the phone number or email address they left.",
    request: {
      params: IdParams,
      body: {
        content: {
          'application/json': {
            schema: z.object({ text: text(CHAT_LIMITS.MESSAGE_MAX_CHARS) }).meta({ id: 'ChatReply' }),
          },
        },
        required: true,
      },
    },
    responses: { 201: jsonResponse(ChatMessageSchema, 'The message.') },
  },
);

export const deleteChatConversation = defineRoute(
  { group: 'chat.conversations' },
  {
    method: 'delete',
    path: '/v1/chat/conversations/{id}',
    operationId: 'deleteChatConversation',
    tags,
    summary: 'Erase a conversation',
    description:
      "Deletes it with its messages, and what the visitor left for the team, for good. The visitor's session ends.",
    request: { params: IdParams },
    responses: { 204: emptyResponse('Erased.') },
  },
);

export const ChatUsageSchema = z
  .object({
    month: z
      .string()
      .regex(/^[0-9]{4}-[0-9]{2}$/)
      .meta({ description: "The calendar month in the organization's time zone, such as 2027-01." }),
    ai_replies: z.number().int().nonnegative(),
    monthly_limit: z.number().int().nonnegative().meta({
      description:
        "The AI replies this month can hold: those sent and the ones the credits left still pay for, or the operator's own number for the organization when that is less.",
    }),
  })
  .meta({ id: 'ChatUsage' });

export const getChatUsage = defineRoute(
  { group: 'chat.usage' },
  {
    method: 'get',
    path: '/v1/chat/usage',
    operationId: 'getChatUsage',
    tags,
    summary: "This month's AI replies and the limit",
    responses: { 200: jsonResponse(ChatUsageSchema, "This month's use.") },
  },
);

export const CHAT_ROUTES = [
  listChatChannels,
  createChatChannel,
  getChatChannel,
  patchChatChannel,
  deleteChatChannel,
  listChatWidgets,
  createChatWidget,
  getChatWidget,
  patchChatWidget,
  deleteChatWidget,
  listChatConversations,
  getChatConversation,
  patchChatConversation,
  replyToChatConversation,
  deleteChatConversation,
  getChatUsage,
] as const;
