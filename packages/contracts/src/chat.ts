// The public chat's wire format (design 21.3), which the server, the widget and any other client share.
// The request and the events are AG-UI's (https://docs.ag-ui.com, protocol of `@ag-ui/core` 1.0.x):
// `RunAgentInput` in, a stream of server-sent events out, of which Voice sends the ones below.
// modules/chat/service tests them against AG-UI's own schemas. JSON here follows AG-UI, so it is camelCase.

import { z } from 'zod';
import { type E164, IdSchema, TimestampSchema } from './common.ts';

/** Every number of the public chat (21). */
export const CHAT_LIMITS = {
  /** The longest message a visitor may send, in characters. */
  MESSAGE_MAX_CHARS: 2_000,
  /** The largest request body: a client may send the whole conversation back, as AG-UI clients do. */
  BODY_MAX_BYTES: 262_144,
  /** Messages a visitor may send in one conversation. */
  MESSAGES_PER_CONVERSATION: 200,
  /** Suggested questions on a widget. */
  SUGGESTIONS_MAX: 4,
  /** Websites on a widget. */
  WEBSITES_MAX: 20,
  /** A widget's name, title, greeting and suggested question, in characters. */
  NAME_MAX_CHARS: 100,
  TITLE_MAX_CHARS: 60,
  GREETING_MAX_CHARS: 500,
  SUGGESTION_MAX_CHARS: 100,
  /** 21.3: how long a session token works after its conversation started. */
  SESSION_DAYS: 30,
  /** Messages for the team and appointment requests a visitor may send in one conversation: each emails staff. */
  REQUESTS_PER_CONVERSATION: 5,
  /** A visitor's name, email address and short answers in a request, in characters. */
  REQUEST_FIELD_MAX_CHARS: 200,
  /** How long the assistant stays silent after the team's last message in a conversation (QUESTIONS.md Q276). */
  STAFF_HOURS: 24,
  /** 21.6: conversations are deleted this long after their last message. */
  RETENTION_DAYS: 90,
} as const;

/** 21.1: the free AI replies of an organization in a calendar month, until an operator sets another number. */
export const CHAT_DEFAULT_MONTHLY_AI_REPLIES = 300;

export const ChatAnswerLevelSchema = z.enum(['instant', 'ai']);
/** What a widget may answer with (21.1): `instant` never calls a model. */
export type ChatAnswerLevel = z.infer<typeof ChatAnswerLevelSchema>;

export const ChatSenderSchema = z.enum(['visitor', 'agent', 'staff']);
export type ChatSender = z.infer<typeof ChatSenderSchema>;

export const ChatLanguageSchema = z.enum(['en', 'fr']);
/** The languages the chat's own words exist in: the panel's labels and the instant answers. */
export type ChatLanguage = z.infer<typeof ChatLanguageSchema>;

/** A website a widget may be shown on: an https origin, a wildcard for its subdomains, or this computer. */
export const ChatWebsiteSchema = z
  .string()
  .max(253)
  .regex(
    /^(?:https:\/\/(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::[0-9]{1,5})?|http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?)$/,
    'a website such as https://www.example.com or https://*.example.com, in lower case, with no path',
  );

/**
 * How an answer was made: `instant` from facts and passages, `ai` by the model, `none` when nothing
 * was found to answer with.
 */
export const ChatAnsweredBySchema = z.enum(['instant', 'ai', 'none']);
export type ChatAnsweredBy = z.infer<typeof ChatAnsweredBySchema>;

/** Who answers a conversation (21.5): the assistant, or the team once one of them has written in it. */
export const ChatAnsweringSchema = z.enum(['agent', 'staff']);
export type ChatAnswering = z.infer<typeof ChatAnsweringSchema>;

/** What a visitor can ask of the team (21.1 level 3): a message passed on, or an appointment. */
export const ChatRequestKindSchema = z.enum(['message', 'appointment']);
export type ChatRequestKind = z.infer<typeof ChatRequestKindSchema>;

/** Where an answer comes from, as the visitor may see it: never an internal ID. */
export const ChatSourceSchema = z.strictObject({
  kind: z.enum(['hours', 'service', 'faq', 'document']),
  title: z.string().max(200).nullable(),
});
export type ChatSource = z.infer<typeof ChatSourceSchema>;

// The request -----------------------------------------------------------------------------------------

const AgUiTextPart = z.looseObject({ type: z.literal('text'), text: z.string() });
const AgUiMessage = z.looseObject({
  id: z.string(),
  role: z.string(),
  content: z.union([z.string(), z.array(z.union([AgUiTextPart, z.looseObject({ type: z.string() })]))]).optional(),
});

/**
 * AG-UI's `RunAgentInput`, of which Voice reads the thread, the run and the last user message: the
 * server keeps the conversation, so what a client says was said before is never trusted (21.3).
 */
export const ChatRunInputSchema = z.looseObject({
  threadId: IdSchema,
  runId: z.string().min(1).max(128),
  messages: z.array(AgUiMessage).min(1).max(1_000),
});
export type ChatRunInput = z.infer<typeof ChatRunInputSchema>;

/** The text of the request's last message when it is the visitor's, trimmed; null when there is none to answer. */
export function chatRunMessage(input: ChatRunInput): { id: string; text: string } | null {
  const last = input.messages.at(-1);
  if (last === undefined || last.role !== 'user' || last.content === undefined) return null;
  const text =
    typeof last.content === 'string'
      ? last.content
      : last.content
          .flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
          .join('\n');
  const trimmed = text.trim();
  return trimmed === '' ? null : { id: last.id, text: trimmed };
}

// The stream ------------------------------------------------------------------------------------------

/** The custom event that names an answer's sources and how it was made, sent before the answer ends. */
export const CHAT_ANSWER_EVENT = 'voice.answer';

export const ChatAnswerInfoSchema = z.strictObject({
  answeredBy: ChatAnsweredBySchema,
  sources: z.array(ChatSourceSchema),
  /** The form the client should offer with the answer, for a visitor who wants the team; null for none. */
  offer: ChatRequestKindSchema.nullable(),
});
export type ChatAnswerInfo = z.infer<typeof ChatAnswerInfoSchema>;

/**
 * The AG-UI events Voice sends, in the order of an answer. While the team answers the conversation, a
 * run finishes without a text message: the visitor's words wait for the team.
 */
export const ChatStreamEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('RUN_STARTED'), threadId: IdSchema, runId: z.string() }),
  z.strictObject({ type: z.literal('TEXT_MESSAGE_START'), messageId: IdSchema, role: z.literal('assistant') }),
  z.strictObject({ type: z.literal('TEXT_MESSAGE_CONTENT'), messageId: IdSchema, delta: z.string().min(1) }),
  z.strictObject({ type: z.literal('TEXT_MESSAGE_END'), messageId: IdSchema }),
  z.strictObject({ type: z.literal('CUSTOM'), name: z.literal(CHAT_ANSWER_EVENT), value: ChatAnswerInfoSchema }),
  z.strictObject({ type: z.literal('RUN_FINISHED'), threadId: IdSchema, runId: z.string() }),
  z.strictObject({ type: z.literal('RUN_ERROR'), message: z.string(), code: z.string() }),
]);
export type ChatStreamEvent = z.infer<typeof ChatStreamEventSchema>;

/** One event as a server-sent event. */
export function encodeChatEvent(event: ChatStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

// What the other public endpoints answer (21.3) -------------------------------------------------------

/** A colour as `#rrggbb`. */
export const ChatColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, 'a colour, such as #1f6feb');

/** `GET /chat/v1/widgets/{key}`: what the panel shows before a conversation starts. */
export const ChatWidgetPublicSchema = z.strictObject({
  key: z.string(),
  color: ChatColorSchema,
  /** One entry per language the widget offers. The first is its default. */
  texts: z
    .array(
      z.strictObject({
        language: ChatLanguageSchema,
        title: z.string(),
        greeting: z.string(),
        suggestions: z.array(z.string()),
      }),
    )
    .min(1),
  /** The human check's public key, when a session needs one (21.6). */
  human_check_site_key: z.string().nullable(),
});
export type ChatWidgetPublic = z.infer<typeof ChatWidgetPublicSchema>;

/** A message as the visitor sees it. */
export const ChatPublicMessageSchema = z.strictObject({
  id: IdSchema,
  /** The message's place in the conversation, from 1. */
  seq: z.number().int().positive(),
  sender: ChatSenderSchema,
  text: z.string(),
  answered_by: ChatAnsweredBySchema.nullable(),
  sources: z.array(ChatSourceSchema),
  /** Whether the visitor found an answer helpful; null until they say, and on other messages. */
  helpful: z.boolean().nullable(),
  created_at: TimestampSchema,
});
export type ChatPublicMessage = z.infer<typeof ChatPublicMessageSchema>;

/** `POST /chat/v1/sessions`. */
export const ChatSessionInputSchema = z.strictObject({
  widget_key: z.string().min(1).max(64),
  /** One of the widget's; another, or none, gets its default. */
  language: ChatLanguageSchema.optional(),
  /** The website's page the chat was opened on; its query and fragment are dropped. */
  page_url: z.string().max(2_000).optional(),
  human_check_token: z.string().max(4_096).optional(),
});
export type ChatSessionInput = z.infer<typeof ChatSessionInputSchema>;

export const ChatSessionSchema = z.strictObject({
  /** The bearer of the other endpoints. Shown once. */
  session_token: z.string(),
  /** AG-UI's `threadId`. */
  conversation_id: IdSchema,
  expires_at: TimestampSchema,
});
export type ChatSession = z.infer<typeof ChatSessionSchema>;

/** `GET /chat/v1/messages`. */
export const ChatPublicMessagesSchema = z.strictObject({
  items: z.array(ChatPublicMessageSchema),
  answering: ChatAnsweringSchema,
  /** The visitor waits for the team, so a reply may come at any time. */
  waiting: z.boolean(),
});
export type ChatPublicMessages = z.infer<typeof ChatPublicMessagesSchema>;

/** `POST /chat/v1/messages/{id}/rating`: null takes it back. */
export const ChatRatingSchema = z.strictObject({ helpful: z.boolean().nullable() });
export type ChatRating = z.infer<typeof ChatRatingSchema>;

const Field = z.string().trim().min(1).max(CHAT_LIMITS.REQUEST_FIELD_MAX_CHARS);

/**
 * A phone number as a person writes it, as E.164: with its country code after a `+`, or a Canadian or
 * US number without one. Null when it is neither.
 */
export function chatPhone(written: string): E164 | null {
  const digits = written.replace(/[\s().-]/g, '');
  if (!/^\+?[0-9]+$/.test(digits)) return null;
  let number = digits;
  if (/^[2-9][0-9]{9}$/.test(digits)) number = `+1${digits}`;
  else if (/^1[2-9][0-9]{9}$/.test(digits)) number = `+${digits}`;
  return /^\+[1-9][0-9]{7,14}$/.test(number) ? number : null;
}

/** `POST /chat/v1/requests`: a message for the team, or a request for an appointment. */
export const ChatRequestInputSchema = z
  .strictObject({
    /** The client's own ID for it: one sent twice is taken once. */
    id: z.string().min(1).max(128),
    kind: ChatRequestKindSchema,
    name: Field,
    /** A phone number, an email address, or both: how the team reaches a visitor who has left. */
    phone: Field.refine((written) => chatPhone(written) !== null, 'a phone number, such as 416 555 0100').optional(),
    email: z.email().max(CHAT_LIMITS.REQUEST_FIELD_MAX_CHARS).optional(),
    /** Appointments only: what for, and which days and times suit, in the visitor's own words. */
    service: Field.optional(),
    preferred_time: Field.optional(),
    text: z.string().trim().max(CHAT_LIMITS.MESSAGE_MAX_CHARS).default(''),
  })
  .refine((input) => input.phone !== undefined || input.email !== undefined, {
    path: ['phone'],
    message: 'a phone number or an email address',
  })
  .refine((input) => input.kind === 'appointment' || input.text !== '', { path: ['text'], message: 'the message' })
  .refine((input) => input.kind === 'message' || input.preferred_time !== undefined, {
    path: ['preferred_time'],
    message: 'when the appointment should be',
  });
export type ChatRequestInput = z.infer<typeof ChatRequestInputSchema>;
