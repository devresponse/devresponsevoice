// Kysely types of the billing module's tables (db/migrations/*_billing_*.sql; QUESTIONS.md Q1 to Q4),
// typed by hand where a column holds JSON this package reads, or a bigint it writes as a number. pg answers
// `bigint` columns as strings: read them with `Number()` (packages/db: int8 parsing stays pg's
// default). Every query runs inside `scoped`, as the billing module (db/README.md, "Rules"); the
// organization's own row is read from core.orgs, which every module may read.

import { type AnyTransaction, inModule, type ModuleTables } from '@devresponse/voice-db';
import type { ColumnType, Generated, RawBuilder, Transaction, Updateable } from 'kysely';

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
  /** The month's AI credits, whole; left out, the allowances above say how many. */
  ai_credits?: number;
}

/**
 * The account. The generated type's columns of allowances per kind of use, overage prices and the
 * spending cap are from before credits: nothing reads or writes them.
 */
export interface BillingAccountsTable {
  org_id: string;
  state: string;
  provider: ColumnType<string | null, string | null | undefined, string | null>;
  provider_customer_id: ColumnType<string | null, string | null | undefined, string | null>;
  provider_subscription_id: ColumnType<string | null, string | null | undefined, string | null>;
  price_id: ColumnType<string | null, string | null | undefined, string | null>;
  currency: string;
  cycle_start: Date;
  cycle_end: Date;
  cycle_anchor: Date;
  managed_allowances: NullableJson<StoredAllowances>;
  call_limit_seconds: ColumnType<number | null, number | null | undefined, number | null>;
  /** A managed account's switch: `off`, or anything else for on. */
  outbound: Generated<string>;
  past_due_since: ColumnType<Date | null, Date | null | undefined, Date | null>;
  version: DefaultBigInt;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  plan_key: ColumnType<string | null, string | null | undefined, string | null>;
  plan_version: ColumnType<number | null, number | null | undefined, number | null>;
  trial_ends_at: ColumnType<Date | null, Date | null | undefined, Date | null>;
  paid_through: ColumnType<Date | null, Date | null | undefined, Date | null>;
  credited_cycle: ColumnType<Date | null, Date | null | undefined, Date | null>;
  free_until: ColumnType<Date | null, Date | null | undefined, Date | null>;
  tax_region: ColumnType<string | null, string | null | undefined, string | null>;
  /** Phone numbers bought beside the tier. */
  extra_numbers: Generated<number>;
}

export interface BillingPeriodsTable {
  org_id: string;
  cycle_start: Date;
  cycle_end: Date;
  /** Call seconds on the deployment's accounts. */
  used_seconds: DefaultBigInt;
  outbound_seconds: DefaultBigInt;
  own_key_seconds: DefaultBigInt;
  sms_segments: DefaultBigInt;
  own_key_sms_segments: DefaultBigInt;
  emails: DefaultBigInt;
  emails_received: DefaultBigInt;
  ai_chat_replies: DefaultBigInt;
  transfers: DefaultBigInt;
  currency: string;
  created_at: Generated<Date>;
  updated_at: Generated<Date>;
  included_milli: DefaultBigInt;
  trial_milli: DefaultBigInt;
  used_milli: DefaultBigInt;
  absorbed_milli: DefaultBigInt;
  outbound_milli: DefaultBigInt;
  sms_in_segments: DefaultBigInt;
  ai_email_replies: DefaultBigInt;
  ai_text_replies: DefaultBigInt;
  instant_answers: DefaultBigInt;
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
  transfers: number;
  free: string | null;
  billed_seconds: number;
  credits_milli: BigInt;
  absorbed_milli: BigInt;
  counted_at: Generated<Date>;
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

/** What a check of billing came to (checks/run.ts). */
export interface StoredCheckResult {
  checks: Array<{
    name: 'balances' | 'usage' | 'payments' | 'catalog' | 'plan_roles';
    found: number;
    unfinished: string | null;
  }>;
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
  'billing.alerts': BillingAlertsTable;
  'billing.plan_versions': WithNumbers<Generated_['billing.plan_versions'], never, 'credits_milli'>;
  'billing.prices': WithNumbers<Generated_['billing.prices'], 'amount_minor'>;
  'billing.packs': WithNumbers<Generated_['billing.packs'], 'credits_milli' | 'amount_minor'>;
  'billing.rates': WithNumbers<Generated_['billing.rates'], 'milli'>;
  'billing.usage': Omit<Generated_['billing.usage'], 'quantity' | 'credits_milli' | 'absorbed_milli'> & {
    quantity: BigInt;
    credits_milli: DefaultBigInt;
    absorbed_milli: DefaultBigInt;
  };
  'billing.credit_lots': WithNumbers<Generated_['billing.credit_lots'], 'granted' | 'remaining'>;
  'billing.credit_entries': WithNumbers<Generated_['billing.credit_entries'], 'amount', 'usage_id'>;
  'billing.credit_holds': WithNumbers<Generated_['billing.credit_holds'], 'milli'>;
  'billing.credit_gifts': WithNumbers<Generated_['billing.credit_gifts'], 'milli'>;
  'billing.plan_pushes': WithNumbers<Generated_['billing.plan_pushes'], 'version'>;
  'billing.enrolments': WithNumbers<Generated_['billing.enrolments'], 'version'>;
  'billing.product_holds': WithNumbers<Generated_['billing.product_holds'], 'milli', 'settled_milli' | 'charged_milli'>;
  'billing.trials': WithNumbers<Generated_['billing.trials'], 'credits_milli'>;
  'billing.notices': Omit<Generated_['billing.notices'], 'data'> & { data: Json<Record<string, unknown>> };
  'billing.orders': WithNumbers<Generated_['billing.orders'], 'amount_minor'>;
  'billing.invoices': Omit<
    WithNumbers<Generated_['billing.invoices'], 'amount_minor' | 'tax_minor'>,
    'refunded_minor'
  > & {
    refunded_minor: DefaultBigInt;
  };
  'billing.refunds': WithNumbers<Generated_['billing.refunds'], 'amount_minor', 'total_minor'>;
  'billing.disputes': WithNumbers<Generated_['billing.disputes'], 'total_minor'>;
  'billing.auto_top_ups': WithNumbers<Generated_['billing.auto_top_ups'], 'below_milli' | 'month_max_minor'>;
  'billing.promo_campaigns': WithNumbers<
    Generated_['billing.promo_campaigns'],
    never,
    'amount_off_minor' | 'credits_milli'
  >;
  'billing.promo_redemptions': WithNumbers<
    Generated_['billing.promo_redemptions'],
    never,
    'amount_off_minor' | 'credits_milli'
  >;
  'billing.checks': Omit<Generated_['billing.checks'], 'result'> & { result: Json<StoredCheckResult> };
  'billing.findings': Omit<Generated_['billing.findings'], 'detail'> & {
    detail: Json<Record<string, unknown>>;
  };
}

/** Every table, with this package's own typed as above (core.orgs as generated). */
export type BillingDatabase = Omit<Generated_, keyof BillingTables> & BillingTables;
export type LimitsDatabase = BillingDatabase;
/** What an update of a table may set: values, or expressions of them. */
export type ChangeOf<T extends keyof BillingDatabase> = {
  [C in keyof Updateable<BillingDatabase[T]>]?:
    | Updateable<BillingDatabase[T]>[C]
    | RawBuilder<NonNullable<Updateable<BillingDatabase[T]>[C]>>;
};
export type BillingTransaction = Transaction<BillingDatabase>;

/** Runs `work` as the billing module in `tx` (inModule), the only way this package reaches its tables. */
export function scoped<T>(tx: AnyTransaction, work: (db: BillingTransaction) => Promise<T>): Promise<T> {
  return inModule(tx, 'billing', work);
}
