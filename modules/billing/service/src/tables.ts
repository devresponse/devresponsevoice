// Kysely types of the billing module's tables (db/migrations/*_billing_*.sql; QUESTIONS.md Q1 to Q4),
// typed by hand where a column holds JSON this package reads, or a bigint it writes as a number. pg answers
// `bigint` columns as strings: read them with `Number()` (packages/db: int8 parsing stays pg's
// default). Every query runs inside `scoped`, as the billing module (db/README.md, "Rules"); the
// organization's own row is read from core.orgs, which every module may read.

import { type AnyTransaction, inModule, type ModuleTables } from '@devresponse/voice-db';
import type { ColumnType, Generated, Transaction } from 'kysely';

type BigInt = ColumnType<string, number | string, number | string>;
type DefaultBigInt = ColumnType<string, number | string | undefined, number | string>;
type Json<T> = ColumnType<T, string, string>;
type NullableJson<T> = ColumnType<T | null, string | null, string | null>;

/** Allowances as stored (managed_allowances, plan_allowances): the API's snake_case. */
export interface StoredAllowances {
  voice_minutes: number;
  text_segments: number;
  transfers: number;
  phone_numbers: number;
}

/** Unit prices past the allowance, in the account's currency, in minor units. */
export interface StoredOveragePrices {
  per_minute: number;
  per_text_segment: number;
  per_transfer: number;
}

export interface BillingAccountsTable {
  org_id: string;
  state: string;
  provider: string | null;
  provider_customer_id: string | null;
  provider_subscription_id: string | null;
  price_id: string | null;
  currency: string;
  cycle_start: Date;
  cycle_end: Date;
  cycle_anchor: Date;
  cap_minor: ColumnType<string | null, number | string | null, number | string | null>;
  managed_allowances: NullableJson<StoredAllowances>;
  plan_allowances: NullableJson<StoredAllowances>;
  overage_prices: NullableJson<StoredOveragePrices>;
  call_limit_seconds: number | null;
  outbound: Generated<string>;
  overage_allowed: Generated<boolean>;
  past_due_since: Date | null;
  paid_until: Date | null;
  version: DefaultBigInt;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BillingPeriodsTable {
  org_id: string;
  cycle_start: Date;
  cycle_end: Date;
  included_seconds: BigInt;
  used_seconds: DefaultBigInt;
  overage_seconds: DefaultBigInt;
  outbound_seconds: DefaultBigInt;
  own_key_seconds: DefaultBigInt;
  sms_segments: DefaultBigInt;
  own_key_sms_segments: DefaultBigInt;
  emails: DefaultBigInt;
  ai_chat_replies: DefaultBigInt;
  transfers: DefaultBigInt;
  reserved_seconds: DefaultBigInt;
  overage_minor: DefaultBigInt;
  currency: string;
  inbound_blocked: Generated<boolean>;
  outbound_blocked: Generated<boolean>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BillingLiveCallsTable {
  org_id: string;
  call_id: string;
  direction: string;
  paid_by: string;
  reserved_seconds: Generated<number>;
  reserved_cycle_start: Date | null;
  connected_seconds: Generated<number>;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BillingCountedCallsTable {
  org_id: string;
  call_id: string;
  cycle_start: Date;
  direction: string;
  paid_by: string;
  allowance_seconds: number;
  overage_seconds: number;
  own_key_seconds: number;
  transfers: number;
  free: string | null;
  counted_at: Generated<Date>;
}

export interface BillingTextCountsTable {
  org_id: string;
  carrier_message_id: string;
  segments: number;
  paid_by: string;
  cycle_start: Date;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
}

export interface BillingAlertsTable {
  id: string;
  org_id: string;
  cycle_start: Date;
  kind: string;
  data: Json<Record<string, unknown>>;
  emailed_at: Date | null;
  email_outcome: string | null;
  created_at: Generated<Date>;
}

/** The generated tables whose bigint columns this package writes as numbers. */
type Generated_ = ModuleTables<'billing'>;
type WithNumbers<T, Required extends keyof T, Nullable extends keyof T = never> = Omit<T, Required | Nullable> &
  Record<Required, BigInt> &
  Record<Nullable, ColumnType<string | null, number | string | null, number | string | null>>;

export interface BillingTables {
  'billing.accounts': BillingAccountsTable;
  'billing.periods': BillingPeriodsTable;
  'billing.live_calls': BillingLiveCallsTable;
  'billing.counted_calls': BillingCountedCallsTable;
  'billing.text_counts': BillingTextCountsTable;
  'billing.alerts': BillingAlertsTable;
  'billing.plan_versions': WithNumbers<Generated_['billing.plan_versions'], never, 'credits_milli'>;
  'billing.prices': WithNumbers<Generated_['billing.prices'], 'amount_minor'>;
  'billing.packs': WithNumbers<Generated_['billing.packs'], 'credits_milli' | 'amount_minor'>;
  'billing.rates': WithNumbers<Generated_['billing.rates'], 'milli'>;
  'billing.credit_lots': WithNumbers<Generated_['billing.credit_lots'], 'granted' | 'remaining'>;
  'billing.credit_entries': WithNumbers<Generated_['billing.credit_entries'], 'amount', 'usage_id'>;
  'billing.credit_holds': WithNumbers<Generated_['billing.credit_holds'], 'milli'>;
}

/** Every table, with this package's own typed as above (core.orgs as generated). */
export type BillingDatabase = Omit<Generated_, keyof BillingTables> & BillingTables;
export type LimitsDatabase = BillingDatabase;
export type BillingTransaction = Transaction<BillingDatabase>;

/** Runs `work` as the billing module in `tx` (inModule), the only way this package reaches its tables. */
export function scoped<T>(tx: AnyTransaction, work: (db: BillingTransaction) => Promise<T>): Promise<T> {
  return inModule(tx, 'billing', work);
}
