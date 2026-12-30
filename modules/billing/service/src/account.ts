// The billing account and its month as the rest of the module reads them: the row parsed, whose terms
// apply now, and how many credits the month brings (docs/design/billing-design.md, sections 2, 3 and 5).

import {
  BILLING_LIMITS,
  type BillingAccountEffect,
  type BillingAccountState,
  type BillingOutboundAccess,
  DomainError,
  type ManagedAllowances,
  type ManagedTerms,
  managedCreditsMilli,
  type OrgTransaction,
  type PlanLimitName,
  type PlanLimits,
} from '@devresponse/voice-contracts';
import type { Selectable } from 'kysely';
import { type Catalog, type PlanTerms, planTerms } from './catalog/catalog.ts';
import { addMonths, DEFAULT_CURRENCY } from './months.ts';
import type { BillingAccountsTable, BillingPeriodsTable, BillingTransaction, StoredAllowances } from './tables.ts';

const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * 86_400_000;

/** The account row, parsed. */
export interface LimitsAccount {
  state: BillingAccountState;
  currency: string;
  cycleStart: Date;
  cycleEnd: Date;
  /** Later months end whole months from here. */
  cycleAnchor: Date;
  /** On a trial and on a paid tier, also while its payment is late or its last period runs out. */
  plan: { key: string; version: number } | null;
  /** The price a subscriber pays; null on Free, on a trial and on a managed account. */
  priceId: string | null;
  /** Phone numbers bought beside the tier, while it applies. */
  extraNumbers: number;
  managed: ManagedAllowances | null;
  /** The operator's call limit on a managed account; null for the tier's own. */
  callLimitSeconds: number | null;
  /** The operator's switch on a managed account; a tier's outbound is in its features. */
  managedOutbound: boolean;
  pastDueSince: Date | null;
  trialEndsAt: Date | null;
  /** The end of what the customer has paid for. */
  paidThrough: Date | null;
  /** The end of a tier at no charge, which a promo code gave; null for any other. */
  freeUntil: Date | null;
  /** The month whose credits have come. */
  creditedCycle: Date | null;
  /** Where the customer is, for the sales tax we add ourselves. */
  taxRegion: string | null;
}

/** What the month has used so far (billing.periods), as numbers. Credits are thousandths. */
export interface MonthUse {
  /** What the tier or the operator gives for the month. */
  includedMilli: number;
  /** What a trial that started in the month gave. */
  trialMilli: number;
  usedMilli: number;
  absorbedMilli: number;
  outboundMilli: number;
  callSeconds: number;
  ownKeySeconds: number;
  outboundSeconds: number;
  textSegments: number;
  ownKeyTextSegments: number;
  textSegmentsReceived: number;
  transfers: number;
  aiChatReplies: number;
  aiEmailReplies: number;
  aiTextReplies: number;
  emails: number;
  emailsReceived: number;
  instantAnswers: number;
}

/** Each counter's column in billing.periods. */
export const MONTH_COLUMNS = {
  includedMilli: 'included_milli',
  trialMilli: 'trial_milli',
  usedMilli: 'used_milli',
  absorbedMilli: 'absorbed_milli',
  outboundMilli: 'outbound_milli',
  callSeconds: 'used_seconds',
  ownKeySeconds: 'own_key_seconds',
  outboundSeconds: 'outbound_seconds',
  textSegments: 'sms_segments',
  ownKeyTextSegments: 'own_key_sms_segments',
  textSegmentsReceived: 'sms_in_segments',
  transfers: 'transfers',
  aiChatReplies: 'ai_chat_replies',
  aiEmailReplies: 'ai_email_replies',
  aiTextReplies: 'ai_text_replies',
  emails: 'emails',
  emailsReceived: 'emails_received',
  instantAnswers: 'instant_answers',
} as const satisfies Record<keyof MonthUse, keyof BillingPeriodsTable>;

export function parseMonth(row: Selectable<BillingPeriodsTable>): MonthUse {
  return Object.fromEntries(
    Object.entries(MONTH_COLUMNS).map(([name, column]) => [name, Number(row[column])]),
  ) as unknown as MonthUse;
}

/** Every credit the month brought: the tier's or the operator's, and a trial's. */
export const monthBrought = (month: MonthUse): number => month.includedMilli + month.trialMilli;

export function parseAccount(row: Selectable<BillingAccountsTable>): LimitsAccount {
  return {
    state: row.state as BillingAccountState,
    currency: row.currency,
    cycleStart: row.cycle_start,
    cycleEnd: row.cycle_end,
    cycleAnchor: row.cycle_anchor,
    plan: row.plan_key === null || row.plan_version === null ? null : { key: row.plan_key, version: row.plan_version },
    priceId: row.price_id,
    extraNumbers: row.extra_numbers,
    managed: row.managed_allowances === null ? null : allowancesFromStored(row.managed_allowances),
    callLimitSeconds: row.call_limit_seconds,
    managedOutbound: row.outbound !== 'off',
    pastDueSince: row.past_due_since,
    trialEndsAt: row.trial_ends_at,
    paidThrough: row.paid_through,
    freeUntil: row.state === 'canceled' ? row.free_until : null,
    creditedCycle: row.credited_cycle,
    taxRegion: row.tax_region,
  };
}

// Whose terms apply ---------------------------------------------------------------------------------

/** Whether the account's own tier applies at `now`, rather than Free. */
function onPlan(account: LimitsAccount, now: Date): boolean {
  const at = now.getTime();
  switch (account.state) {
    case 'active':
      return true;
    case 'trial':
      return at < (account.trialEndsAt?.getTime() ?? 0);
    case 'past_due':
      return at < (graceEnd(account)?.getTime() ?? 0);
    case 'canceled':
      return at < (account.paidThrough ?? account.cycleEnd).getTime();
    default:
      return false;
  }
}

function graceEnd(account: LimitsAccount): Date | null {
  return account.pastDueSince === null ? null : new Date(account.pastDueSince.getTime() + GRACE_MS);
}

/** The tier whose terms apply at `now`: the account's own, Free, or the agreed one on a managed account. */
export async function termsAt(
  db: BillingTransaction,
  catalog: Catalog,
  account: LimitsAccount,
  now: Date,
): Promise<PlanTerms> {
  if (account.state === 'managed') return catalog.agreed;
  if (account.plan === null || !onPlan(account, now)) return catalog.free;
  return planTerms(db, catalog, account.plan.key, account.plan.version);
}

/**
 * When the account's own tier stops by itself: a trial, a grace period or a canceled plan. Null while
 * it runs on, on a managed account, and on Free.
 */
export function planEndsAt(account: LimitsAccount, now: Date): Date | null {
  if (!onPlan(account, now)) return null;
  switch (account.state) {
    case 'trial':
      return account.trialEndsAt;
    case 'past_due':
      return graceEnd(account);
    case 'canceled':
      return account.paidThrough ?? account.cycleEnd;
    default:
      return null;
  }
}

/** The tier's limits, with the phone numbers bought beside it; null when they are agreed. */
export function tierLimits(account: LimitsAccount, terms: PlanTerms): PlanLimits | null {
  if (terms.limits === null) return null;
  const extra = account.plan?.key === terms.key ? account.extraNumbers : 0;
  return { ...terms.limits, phone_numbers: terms.limits.phone_numbers + extra };
}

/** How many the account may have; null when there is no limit. On a managed account the operator said it. */
export function limitOf(account: LimitsAccount, terms: PlanTerms, limit: PlanLimitName): number | null {
  const limits = tierLimits(account, terms);
  if (limits !== null) return limits[limit];
  return account.managed !== null && limit === 'phone_numbers' ? account.managed.phoneNumbers : null;
}

/** Whether an organization's `orgs` row says it is suspended, by the operator or in the kit. */
export function isSuspended(org: { operator_suspended_at: Date | null; kit_status: string }): boolean {
  return org.operator_suspended_at !== null || org.kit_status === 'suspended' || org.kit_status === 'deleted';
}

/** What a tier's features say of outbound. */
export function outboundOf(terms: PlanTerms): Exclude<BillingOutboundAccess, 'paused'> {
  if (terms.features.includes('campaigns')) return 'all';
  return terms.features.includes('outbound') ? 'callbacks_and_reminders' : 'off';
}

/** BillingAccountEffect's table at `now`, with the terms termsAt answered. */
export function effectOf(
  account: LimitsAccount,
  terms: PlanTerms,
  suspended: boolean,
  now: Date,
): BillingAccountEffect {
  const limits = account.state === 'managed' ? 'managed' : onPlan(account, now) ? 'plan' : 'free';
  let outbound: BillingOutboundAccess = outboundOf(terms);
  if (account.state === 'past_due') outbound = 'paused';
  else if (limits === 'managed') outbound = account.managedOutbound ? 'all' : 'off';
  return {
    state: account.state,
    suspended,
    limits,
    callLimitSeconds: (limits === 'managed' ? account.callLimitSeconds : null) ?? terms.callLimitSeconds,
    outbound,
    graceEndsAt: account.state === 'past_due' ? graceEnd(account) : null,
    trialEndsAt: account.state === 'trial' ? account.trialEndsAt : null,
    paidUntil: account.state === 'canceled' ? (account.paidThrough ?? account.cycleEnd) : null,
    cycleStart: account.cycleStart,
    cycleEnd: account.cycleEnd,
  };
}

// The month's credits ---------------------------------------------------------------------------------

/** A managed account's month: the operator's own number, or what its allowances cost. */
export function managedMilli(catalog: Catalog, allowances: ManagedAllowances): number {
  return managedCreditsMilli(allowances, (event) => catalog.rate(event));
}

/** Refuses allowances whose credits are more than a month can hold (`invalid_input`). */
export function checkManagedCredits(catalog: Catalog, allowances: ManagedAllowances): void {
  const counts = Number.isSafeInteger(allowances.voiceMinutes * 60) || allowances.aiCredits != null;
  if (counts && Number.isSafeInteger(managedMilli(catalog, allowances))) return;
  throw new DomainError('invalid_input', 'These allowances come to more AI credits than a month can hold.');
}

/**
 * The credits the account's month brings now, or null while it brings none: a trial has its own, once,
 * and a paid month waits for its payment.
 */
export function monthMilli(
  catalog: Catalog,
  account: LimitsAccount,
  effect: BillingAccountEffect,
  terms: PlanTerms,
): number | null {
  if (effect.limits === 'managed') return account.managed === null ? 0 : managedMilli(catalog, account.managed);
  if (effect.limits === 'free') return terms.creditsMilli ?? 0;
  if (account.state === 'trial') return null;
  const paid = account.paidThrough !== null && account.paidThrough.getTime() > account.cycleStart.getTime();
  return paid ? (terms.creditsMilli ?? 0) : null;
}

// Managed terms --------------------------------------------------------------------------------------

/** A managed account's terms (BillingLimits.managedTerms), or null for any other account. */
export function managedTermsOf(account: LimitsAccount): ManagedTerms | null {
  if (account.state !== 'managed' || account.managed === null) return null;
  return {
    allowances: { ...account.managed },
    callLimitSeconds: account.callLimitSeconds,
    outboundAllowed: account.managedOutbound,
  };
}

function allowancesFromStored(stored: StoredAllowances): ManagedAllowances {
  return {
    voiceMinutes: stored.voice_minutes,
    textSegments: stored.text_segments,
    transfers: stored.transfers,
    phoneNumbers: stored.phone_numbers ?? 0,
    ...(stored.ai_credits == null ? {} : { aiCredits: stored.ai_credits }),
  };
}

/** Allowances as stored, after checking each is a whole number of 0 or more (`invalid_input`). */
export function storedAllowances(allowances: ManagedAllowances): StoredAllowances {
  const { voiceMinutes, textSegments, transfers, phoneNumbers, aiCredits } = allowances;
  for (const [name, value] of Object.entries({ voiceMinutes, textSegments, transfers, phoneNumbers, aiCredits })) {
    if (name === 'aiCredits' && value == null) continue;
    if (!Number.isInteger(value) || (value as number) < 0) {
      throw new DomainError('invalid_input', `allowances.${name} must be a whole number, 0 or more.`);
    }
  }
  return {
    voice_minutes: voiceMinutes,
    text_segments: textSegments,
    transfers,
    phone_numbers: phoneNumbers,
    ...(aiCredits == null ? {} : { ai_credits: aiCredits }),
  };
}

/** Checks a call limit is a whole number of seconds, 1 or more (`invalid_input`). */
export function checkCallLimit(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 1) {
    throw new DomainError('invalid_input', 'callLimitSeconds must be a whole number of seconds, 1 or more.');
  }
}

// Rows -----------------------------------------------------------------------------------------------

export function selectAccount(db: BillingTransaction, orgId: string, lock: boolean) {
  const query = db.selectFrom('billing.accounts').selectAll().where('org_id', '=', orgId);
  return (lock ? query.forUpdate() : query).executeTakeFirst();
}

export function selectMonth(db: BillingTransaction, orgId: string, cycleStart: Date) {
  return db
    .selectFrom('billing.periods')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('cycle_start', '=', cycleStart)
    .executeTakeFirst();
}

/** Opens the organization's account as `free`, its first month starting now (contracts Q253). */
export async function openFreeAccount(db: BillingTransaction, tx: OrgTransaction, now: Date): Promise<void> {
  const end = addMonths(now, 1);
  await db
    .insertInto('billing.accounts')
    .values({
      org_id: tx.orgId,
      state: 'free',
      currency: DEFAULT_CURRENCY,
      cycle_start: now,
      cycle_end: end,
      cycle_anchor: now,
      managed_allowances: null,
    })
    .onConflict((oc) => oc.column('org_id').doNothing())
    .execute();
}

export async function openMonth(
  db: BillingTransaction,
  orgId: string,
  month: { start: Date; end: Date; currency: string },
): Promise<void> {
  await db
    .insertInto('billing.periods')
    .values({ org_id: orgId, cycle_start: month.start, cycle_end: month.end, currency: month.currency })
    .onConflict((oc) => oc.columns(['org_id', 'cycle_start']).doNothing())
    .execute();
}
