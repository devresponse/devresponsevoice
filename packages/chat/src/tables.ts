// Kysely types of W2-CHAT's tables (migrations/; packages/db SCHEMA.md `chat_*`).

import type { Buffer } from 'node:buffer';
import type {
  ChatAnsweredBy,
  ChatAnswering,
  ChatAnswerLevel,
  ChatChannelKind,
  ChatConversationChannel,
  ChatDelivery,
  ChatLanguage,
  ChatSender,
  ChatSource,
} from '@devresponse/voice-contracts';
import type { ColumnType, Generated as Defaulted } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** JSON written as text and read back parsed. */
type Json<T> = ColumnType<T, string, string>;

/** A widget's words in one language; null words are the chat's own (texts.ts). */
export interface WidgetTexts {
  language: ChatLanguage;
  title: string | null;
  greeting: string | null;
  suggestions: string[];
}

export interface ChatWidgetsTable {
  id: string;
  org_id: string;
  public_key: string;
  agent_id: string | null;
  name: string;
  websites: string[];
  color: string;
  texts: Json<WidgetTexts[]>;
  answer_level: ChatAnswerLevel;
  enabled: Defaulted<boolean>;
  deleted_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface ChatChannelsTable {
  id: string;
  org_id: string;
  widget_id: string;
  kind: ChatChannelKind;
  account_id: string;
  name: string;
  url: string;
  secrets_ciphertext: Buffer;
  key_last4: string;
  route_token: string;
  secret_hash: Buffer;
  failed_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface ChatConversationsTable {
  id: string;
  org_id: string;
  widget_id: string;
  channel: Defaulted<ChatConversationChannel>;
  session_hash: Buffer | null;
  session_expires_at: Timestamp;
  language: ChatLanguage;
  page_url: string | null;
  message_count: Defaulted<number>;
  answering_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  last_message_at: Timestamp;
  created_at: DefaultTimestamp;
  answering: Defaulted<ChatAnswering>;
  staff_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  waiting_since: ColumnType<Date | null, Date | null | undefined, Date | null>;
  visitor_name: string | null;
  visitor_phone: string | null;
  visitor_email: string | null;
  request_count: Defaulted<number>;
  channel_id: string | null;
  channel_conversation: string | null;
  answered_seq: Defaulted<number>;
  contact_id: string | null;
}

export interface ChatMessagesTable {
  id: string;
  org_id: string;
  conversation_id: string;
  seq: number;
  sender: ChatSender;
  text: string;
  client_id: string | null;
  answered_by: ChatAnsweredBy | null;
  sources: ColumnType<ChatSource[], string | undefined, string>;
  model: string | null;
  paid_by: string | null;
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  created_at: DefaultTimestamp;
  author_id: string | null;
  helpful: boolean | null;
  delivery: ChatDelivery | null;
}

export interface ChatUsageTable {
  org_id: string;
  month: string;
  ai_replies: number;
}

export interface ChatOrgSettingsTable {
  org_id: string;
  monthly_ai_replies: number | null;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface ChatPlatformSettingsTable {
  id: Defaulted<boolean>;
  monthly_ai_replies: number;
  daily_ai_replies: number;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
}

export interface ChatPlatformUsageTable {
  day: ColumnType<Date | string, string, string>;
  ai_replies: number;
}

export interface ChatTables {
  chat_channels: ChatChannelsTable;
  chat_widgets: ChatWidgetsTable;
  chat_conversations: ChatConversationsTable;
  chat_messages: ChatMessagesTable;
  chat_usage: ChatUsageTable;
  chat_org_settings: ChatOrgSettingsTable;
  chat_platform_settings: ChatPlatformSettingsTable;
  chat_platform_usage: ChatPlatformUsageTable;
}
