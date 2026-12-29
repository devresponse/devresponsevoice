// 10.4 "Dashboard" (NF-21): the figures of the Voice UI's dashboard, counted once here so the screen, the
// API and Claude's tool (10.11) can't differ. Every section answers what its own list endpoint needs a
// permission for, and is null for a token that couldn't read that endpoint.

import {
  ChatChannelKindSchema,
  ChatConversationChannelSchema,
  ChatLanguageSchema,
  WeekdaySchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, LocalDate, Timestamp, TimeZone } from '../shared.ts';

const Count = z.number().int().nonnegative();

const DashboardPeriodSchema = z
  .object({
    days: z.number().int().positive(),
    time_zone: TimeZone,
    first_day: LocalDate,
    last_day: LocalDate.meta({ description: "Today in the organization's time zone, counted up to now." }),
    from: Timestamp,
    to: Timestamp,
    previous_from: Timestamp,
    previous_to: Timestamp.meta({
      description: 'The previous period ends at the same time of day, so a day still going on is compared fairly.',
    }),
  })
  .meta({ id: 'DashboardPeriod' });

const DashboardCallsSchema = z
  .object({
    answered: Count.meta({ description: 'Incoming calls that were answered, archived ones included.' }),
    previous_answered: Count,
    seconds: Count.meta({ description: 'Time on the phone of those calls, in seconds.' }),
    outside_hours: Count.nullable().meta({
      description: 'Those that started when the organization was closed; null when it has set no opening hours.',
    }),
    voicemails: Count.meta({ description: "Voicemails callers left when the agent couldn't pick up." }),
    endings: z.object({
      finished: Count,
      transferred: Count,
      silence: Count,
      call_limit: Count,
      in_progress: Count.meta({ description: 'Still going on.' }),
      other: Count.meta({ description: 'Such as a technical failure.' }),
    }),
    callers: z.object({
      once: Count.meta({ description: 'Calls from numbers that called once in the period.' }),
      repeat: Count.meta({ description: 'Calls from numbers that called more than once in the period.' }),
      hidden: Count.meta({ description: 'Calls that withheld their number.' }),
    }),
  })
  .meta({ id: 'DashboardCalls', description: 'Incoming calls (listCalls) and voicemails (listMessages).' });

const DashboardPlacedCallsSchema = z
  .object({
    reached: Count,
    voicemail: Count,
    no_answer: Count,
    not_connected: Count.meta({ description: "Busy, or couldn't be connected." }),
    scheduled: Count.meta({ description: 'Waiting to be made now, whatever the period.' }),
  })
  .meta({
    id: 'DashboardPlacedCalls',
    description: 'Call tasks whose last attempt was in the period, by their outcome (listCallTasks).',
  });

const DashboardChatsSchema = z
  .object({
    total: Count.meta({ description: 'Chats that began in the period and in which the visitor wrote something.' }),
    previous_total: Count,
    waiting_now: Count.meta({ description: 'Visitors waiting for a person now, whatever the period.' }),
    staff_joined: Count.meta({ description: "Chats the organization's own people wrote in." }),
    left_contact: Count.meta({ description: 'Chats whose visitor left a name, phone number or email address.' }),
    helpful: Count.meta({ description: 'Replies visitors rated helpful.' }),
    unhelpful: Count,
    replies: z.object({ instant: Count, ai: Count, staff: Count, none: Count }).meta({
      description: 'Replies by who wrote them: ready answers, AI, staff, and those that said no answer was found.',
    }),
    pages: z
      .array(z.object({ url: z.string(), chats: Count }))
      .meta({ description: 'The pages website chats started on, without their query, the busiest first; at most 5.' }),
    pages_other: Count.meta({ description: 'Website chats on other pages, or whose page is unknown.' }),
    channels: z.array(z.object({ channel: ChatConversationChannelSchema, chats: Count })),
    languages: z.array(z.object({ language: ChatLanguageSchema, chats: Count })),
    unanswered: Count.meta({ description: 'Chats with a question no answer was found for.' }),
    latest_unanswered: z
      .array(
        z.object({
          id: Id,
          channel: ChatConversationChannelSchema,
          started_at: Timestamp,
          first_message: z.string().meta({ description: "The visitor's first message, cut to 200 characters." }),
        }),
      )
      .meta({ description: 'The latest 3 of them.' }),
  })
  .meta({ id: 'DashboardChats', description: 'Chats on websites and in messaging apps (listChatConversations).' });

const DashboardTextsSchema = z
  .object({
    received: Count.meta({ description: "Texts people sent to the organization's numbers." }),
    previous_received: Count,
    sent: Count.meta({ description: 'Texts that went out, without verification codes and those that failed.' }),
  })
  .meta({ id: 'DashboardTexts', description: 'Text messages of the period (listSmsThreadMessages).' });

const DashboardEmailsSchema = z
  .object({
    received: Count.meta({ description: "Emails people sent to the organization's addresses, without spam." }),
    previous_received: Count,
    sent: Count.meta({ description: 'Emails that went out, without those that failed or bounced.' }),
  })
  .meta({ id: 'DashboardEmails', description: 'Emails of the period (listEmailThreadMessages).' });

const DashboardInboxSchema = z
  .object({
    needs_action_now: z
      .object({
        total: Count,
        texts: Count.meta({ description: 'Those whose latest message is a text nobody answered.' }),
        emails: Count.meta({ description: 'Those whose latest message is an email nobody answered.' }),
      })
      .meta({
        description:
          'Open conversations that wait for the team, whatever the period: what `listInboxConversations` lists with `needs_action=true`. The others wait because of a voicemail, a message or a chat, which `messages.new_now` and `chats.waiting_now` count too, so never add these figures up.',
      }),
  })
  .meta({ id: 'DashboardInbox', description: 'The unified inbox now (listInboxConversations).' });

const DashboardAppointmentsSchema = z
  .object({
    total: Count.meta({ description: 'Appointments made in the period, whatever became of them.' }),
    previous_total: Count,
    statuses: z.object({ confirmed: Count, booked: Count, requested: Count, cancelled: Count }),
    services: z
      .array(z.object({ service_id: Id, name: z.string().nullable(), appointments: Count }))
      .meta({ description: 'The most booked first; at most 5. The name is null when the service was deleted.' }),
    services_other: Count,
    to_approve_now: Count.meta({ description: 'Requests that no one approved and whose time is still ahead.' }),
  })
  .meta({ id: 'DashboardAppointments', description: 'Appointments by when they were made (listAppointments).' });

const DashboardMessagesSchema = z
  .object({
    total: Count,
    previous_total: Count,
    by_phone: Count.meta({ description: 'Taken on a call or left as a voicemail.' }),
    by_chat: Count,
    handled: Count,
    urgent: Count,
    callbacks: Count.meta({ description: 'The person asked to be called back.' }),
    new_now: z
      .object({ total: Count, urgent: Count, callbacks: Count })
      .meta({ description: 'Every message not handled yet, whatever the period.' }),
  })
  .meta({ id: 'DashboardMessages', description: 'Messages and voicemails (listMessages).' });

const DashboardAgentSchema = z
  .object({
    agent_id: Id.nullable().meta({ description: "Null for chats answered under the chat's own instructions." }),
    name: z.string().nullable(),
    calls: Count,
    chats: Count,
    seconds: Count.meta({ description: 'Time on the phone, in seconds.' }),
    messages: Count.meta({ description: 'Messages it took on calls and in chats; voicemails are no agent’s.' }),
    handed_over: Count.meta({ description: 'Calls it transferred, and chats staff wrote in.' }),
  })
  .meta({ id: 'DashboardAgent' });

const DashboardSetupSchema = z
  .object({
    numbers: Count,
    numbers_without_agent: Count,
    chat_widgets: Count,
    chat_widgets_on: Count,
    chat_websites: Count.meta({ description: 'Websites that may show a chat window that is on.' }),
    chat_channels: z
      .array(z.object({ id: Id, kind: ChatChannelKindSchema, name: z.string(), failing: z.boolean() }))
      .meta({ description: 'The connected messaging apps.' }),
    faqs: Count,
    services: Count,
  })
  .meta({ id: 'DashboardSetup', description: 'What is set up now (listNumbers, listChatWidgets, listFaqs…).' });

const DashboardDocumentsSchema = z
  .object({
    ready: Count,
    failed: Count,
    latest_failed: z.array(z.object({ id: Id, title: z.string().nullable() })).meta({ description: 'At most 3.' }),
  })
  .meta({ id: 'DashboardDocuments', description: 'Knowledge documents now (listKnowledgeDocuments).' });

export const DashboardSchema = z
  .object({
    period: DashboardPeriodSchema,
    calls: DashboardCallsSchema.nullable(),
    placed_calls: DashboardPlacedCallsSchema.nullable(),
    chats: DashboardChatsSchema.nullable(),
    days: z
      .array(z.object({ date: LocalDate, calls: Count, chats: Count }))
      .nullable()
      .meta({ description: 'Answered incoming calls and chats of every day of the period, oldest first.' }),
    busiest: z
      .array(z.object({ weekday: WeekdaySchema, morning: Count, afternoon: Count, evening: Count, night: Count }))
      .nullable()
      .meta({
        description:
          'The same calls and chats by weekday, Monday first, and time of day: morning 6 to 12, afternoon 12 to 17, evening 17 to 22, night 22 to 6 (each weekday’s own hours before 6 and after 22).',
      }),
    texts: DashboardTextsSchema.nullable(),
    emails: DashboardEmailsSchema.nullable(),
    inbox: DashboardInboxSchema.nullable(),
    appointments: DashboardAppointmentsSchema.nullable(),
    messages: DashboardMessagesSchema.nullable(),
    contacts: z.object({ total: Count, added: Count }).nullable(),
    agents: z.array(DashboardAgentSchema).nullable().meta({ description: 'The busiest first.' }),
    setup: DashboardSetupSchema.nullable(),
    documents: DashboardDocumentsSchema.nullable(),
  })
  .meta({ id: 'Dashboard', description: 'A section is null when the token may not read what it counts.' });

export const getDashboard = defineRoute(
  { group: 'dashboard' },
  {
    method: 'get',
    path: '/v1/dashboard',
    operationId: 'getDashboard',
    tags: ['Dashboard'],
    summary: 'Totals for the dashboard: calls, chats, texts, emails, the inbox, bookings, messages and setup',
    description:
      "Counts the last `days` days, today included, in the organization's time zone, and the same span before them. The Voice UI's dashboard shows these figures as they are. The month's usage is in `getUsage` and `getChatUsage`, and the coming appointments in `listAppointments`.",
    request: {
      query: z.object({
        days: z.coerce.number().int().min(1).max(90).default(7).meta({ description: 'How many days, 7 by default.' }),
      }),
    },
    responses: { 200: jsonResponse(DashboardSchema, 'The totals.') },
  },
);

export const DASHBOARD_ROUTES = [getDashboard] as const;
