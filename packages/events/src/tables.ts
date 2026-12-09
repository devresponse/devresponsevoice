// Kysely types of W1-EVT's own tables (migrations/20261209030100_events_webhooks.sql), widened onto
// the shared ones: `orgDb<EventsDatabase>(tx)`.

import type { VoiceDatabase } from '@devresponse/voice-db';
import type { ColumnType, Generated, JSONColumnType } from 'kysely';

type Timestamp = ColumnType<Date, Date | string | undefined, Date | string>;
type NullableTimestamp = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;

export interface WebhookEndpointsTable {
  id: string;
  /** Null for the operator's own endpoints (QUESTIONS.md Q5). */
  org_id: string | null;
  url: string;
  secret_ciphertext: Uint8Array;
  secret_last4: string;
  event_types: Generated<string[]>;
  enabled: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export type DeliveryStatus = 'pending' | 'delivered' | 'failed';

export interface WebhookDeliveriesTable {
  id: string;
  org_id: string | null;
  endpoint_id: string;
  /** bigint, read back as a decimal string. */
  event_id: ColumnType<string, string, string>;
  payload: JSONColumnType<Record<string, unknown>>;
  status: ColumnType<DeliveryStatus, DeliveryStatus | undefined, DeliveryStatus>;
  attempts: Generated<number>;
  next_attempt_at: NullableTimestamp;
  retry_until: Timestamp;
  last_status: ColumnType<number | null, number | null | undefined, number | null>;
  delivered_at: NullableTimestamp;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface EventsTables {
  webhook_endpoints: WebhookEndpointsTable;
  webhook_deliveries: WebhookDeliveriesTable;
}

export type EventsDatabase = EventsTables & VoiceDatabase;
