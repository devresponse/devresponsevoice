// Kysely types of the chat module's tables (db/migrations/20261229000300_chat_baseline.sql), with the
// column types narrowed to the contracts' own, and the core tables chat reads. The generated types are
// in packages/db/src/schema/chat.ts.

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
import type { AllTables } from '@devresponse/voice-db';
import type { ColumnType, Generated as Defaulted } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** A row's version: bigint, read as text, bumped by trigger on each update (db/README.md, "Events"). */
type Version = ColumnType<string, never, never>;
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
  version: Version;
  updated_at: DefaultTimestamp;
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
  version: Version;
}

/** What a visitor left for the team (design 21.1 level 3): needs action in the inbox until handled. */
export interface ChatHandoffRequestsTable {
  id: string;
  org_id: string;
  conversation_id: string;
  contact_id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  body: string;
  urgent: Defaulted<boolean>;
  handled_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  handled_by: string | null;
  version: Version;
  created_at: DefaultTimestamp;
  updated_at: DefaultTimestamp;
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
  'chat.channels': ChatChannelsTable;
  'chat.widgets': ChatWidgetsTable;
  'chat.conversations': ChatConversationsTable;
  'chat.messages': ChatMessagesTable;
  'chat.handoff_requests': ChatHandoffRequestsTable;
  'chat.usage': ChatUsageTable;
  'chat.org_settings': ChatOrgSettingsTable;
  'chat.platform_settings': ChatPlatformSettingsTable;
  'chat.platform_usage': ChatPlatformUsageTable;
}

/** The core tables chat reads (every module may read core; db/README.md, "Rules"). */
export type CoreReads = Pick<AllTables, 'core.orgs' | 'core.agents' | 'core.contacts' | 'core.contact_identities'>;

/** What the chat module's queries see: its own tables and the core tables it reads. */
export type ChatDb = ChatTables & CoreReads;
