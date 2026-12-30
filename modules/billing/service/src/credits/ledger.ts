// The credit ledger (docs/design/billing-design.md, sections 3 and 8). Every function runs as the
// billing module, in the organization's transaction, and every one that changes a balance needs the
// lock on the organization's billing.accounts row first (`lockAccount`), so two uses at the same
// moment are decided one after the other, on one balance.
//
// - A lot is credits granted together, with one end. The lot that ends first is used first; one that
//   never ends, last; then the older one.
// - An entry is one change to one lot. A lot's `remaining` is always the sum of its entries.
// - A hold sets credits aside for something still running. It isn't an entry: nothing was used yet.
// - Nothing makes a balance negative: a use larger than what is left takes what is left, and the
//   rest is absorbed, which the caller records on the use (billing.usage).
// - Every grant and use has a key; the same key again changes nothing.

import type { OrgId } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { sql } from 'kysely';
import type { BillingTransaction } from '../tables.ts';

export type CreditKind = 'trial' | 'promo' | 'plan' | 'pack' | 'gift';

export interface CreditLot {
  id: string;
  kind: CreditKind;
  /** Thousandths of a credit, as every amount here. */
  granted: number;
  remaining: number;
  startsAt: Date;
  /** Null: never, while the account is open. */
  expiresAt: Date | null;
  frozenAt: Date | null;
  sourceKey: string;
  note: string | null;
}

export interface CreditBalance {
  /** What the usable lots hold. */
  remaining: number;
  /** What running calls, texts and replies hold of it. */
  held: number;
  /** What a new use may take: `remaining` less `held`, 0 or more. */
  available: number;
  /** The usable lots, in the order they are used. */
  lots: CreditLot[];
}

/** Takes the organization's lock: every change of a balance waits here for the one before it. */
export async function lockAccount(db: BillingTransaction, orgId: OrgId): Promise<void> {
  const row = await db
    .selectFrom('billing.accounts')
    .select('org_id')
    .where('org_id', '=', orgId)
    .forUpdate()
    .executeTakeFirst();
  if (row === undefined) throw new Error('credits belong to an open billing account');
}

/** The lots with credits left that haven't ended at `now`, those that end first before the others. */
export async function openLots(db: BillingTransaction, orgId: OrgId, now: Date): Promise<CreditLot[]> {
  const rows = await db
    .selectFrom('billing.credit_lots')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('remaining', '>', '0')
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
    .orderBy(sql`expires_at asc nulls last`)
    .orderBy('starts_at')
    .orderBy('id')
    .execute();
  return rows.map(lotOf);
}

/** The lots a use may take from at `now`, in the order it does. */
export async function usableLots(db: BillingTransaction, orgId: OrgId, now: Date): Promise<CreditLot[]> {
  return (await openLots(db, orgId, now)).filter((lot) => isUsable(lot, now));
}

/** Whether a use may take from an open lot: it has started, and its payment isn't disputed. */
export function isUsable(lot: Pick<CreditLot, 'startsAt' | 'frozenAt'>, now: Date): boolean {
  return lot.frozenAt === null && lot.startsAt <= now;
}

export function lotOf(row: {
  id: string;
  kind: string;
  granted: string;
  remaining: string;
  starts_at: Date;
  expires_at: Date | null;
  frozen_at: Date | null;
  source_key: string;
  note: string | null;
}): CreditLot {
  return {
    id: row.id,
    kind: row.kind as CreditKind,
    granted: Number(row.granted),
    remaining: Number(row.remaining),
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    frozenAt: row.frozen_at,
    sourceKey: row.source_key,
    note: row.note,
  };
}

/** The balance at `now`; `exceptHold` leaves one hold out, for the thing that holds it. */
export async function creditBalance(
  db: BillingTransaction,
  orgId: OrgId,
  now: Date,
  exceptHold: string | null = null,
): Promise<CreditBalance> {
  const lots = await usableLots(db, orgId, now);
  let holds = db
    .selectFrom('billing.credit_holds')
    .select((eb) => eb.fn.sum<string | null>('milli').as('held'))
    .where('org_id', '=', orgId)
    .where('expires_at', '>', now);
  if (exceptHold !== null) holds = holds.where('hold_key', '!=', exceptHold);
  const held = Number((await holds.executeTakeFirst())?.held ?? 0);
  const remaining = lots.reduce((sum, lot) => sum + lot.remaining, 0);
  return { remaining, held, available: Math.max(0, remaining - held), lots };
}

function amount(name: string, milli: number): void {
  if (!Number.isSafeInteger(milli) || milli < 0) {
    throw new TypeError(`${name} is a whole number of thousandths of a credit, 0 or more`);
  }
}

export interface CreditGrant {
  orgId: OrgId;
  kind: CreditKind;
  milli: number;
  startsAt: Date;
  expiresAt: Date | null;
  sourceKey: string;
  note?: string | null;
  now: Date;
}

/** Adds a lot, unless one with this source exists already. A grant of 0 adds nothing. */
export async function grantCredits(db: BillingTransaction, grant: CreditGrant): Promise<CreditLot | null> {
  amount('milli', grant.milli);
  if (grant.milli === 0) return null;
  const id = newPrefixedId('lot', grant.now.getTime());
  const row = await db
    .insertInto('billing.credit_lots')
    .values({
      id,
      org_id: grant.orgId,
      kind: grant.kind,
      granted: grant.milli,
      remaining: grant.milli,
      starts_at: grant.startsAt,
      expires_at: grant.expiresAt,
      source_key: grant.sourceKey,
      note: grant.note ?? null,
      created_at: grant.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'source_key']).doNothing())
    .returningAll()
    .executeTakeFirst();
  if (row === undefined) return null;
  await db
    .insertInto('billing.credit_entries')
    .values({
      org_id: grant.orgId,
      lot_id: id,
      amount: grant.milli,
      reason: 'grant',
      entry_key: 'grant',
      at: grant.now,
    })
    .execute();
  return lotOf(row);
}

export interface CreditHold {
  orgId: OrgId;
  /** What holds them, such as call:<id>. The same key again replaces the hold. */
  key: string;
  /** What to hold in all; less when less is available. */
  milli: number;
  /** When the hold lapses by itself, for a process that died. */
  expiresAt: Date;
  now: Date;
}

/** Holds credits for something running and answers how much it holds, 0 when nothing is left. */
export async function holdCredits(db: BillingTransaction, hold: CreditHold): Promise<number> {
  amount('milli', hold.milli);
  const { available } = await creditBalance(db, hold.orgId, hold.now, hold.key);
  const milli = Math.min(hold.milli, available);
  if (milli === 0) {
    await releaseHold(db, hold.orgId, hold.key);
    return 0;
  }
  await db
    .insertInto('billing.credit_holds')
    .values({ org_id: hold.orgId, hold_key: hold.key, milli, expires_at: hold.expiresAt })
    .onConflict((oc) => oc.columns(['org_id', 'hold_key']).doUpdateSet({ milli, expires_at: hold.expiresAt }))
    .execute();
  return milli;
}

/** Gives a hold back; one that isn't there is given back already. */
export async function releaseHold(db: BillingTransaction, orgId: OrgId, key: string): Promise<void> {
  await db.deleteFrom('billing.credit_holds').where('org_id', '=', orgId).where('hold_key', '=', key).execute();
}

/** Deletes the holds that ran out a day ago or more: nothing counts them. Runs as the platform. */
export async function forgetHolds(db: BillingTransaction, now: Date): Promise<void> {
  const before = new Date(now.getTime() - 86_400_000);
  await db.deleteFrom('billing.credit_holds').where('expires_at', '<', before).execute();
}

export interface CreditUse {
  orgId: OrgId;
  key: string;
  milli: number;
  usageId: string | null;
  rateVersion: number | null;
  now: Date;
}

/**
 * Takes a use's credits from the lots, the one that ends first before the others. Takes what is left
 * when that is less, and says how much it couldn't take. The same key again answers what it took.
 */
export async function useCredits(
  db: BillingTransaction,
  use: CreditUse,
): Promise<{ charged: number; absorbed: number }> {
  amount('milli', use.milli);
  const before = await db
    .selectFrom('billing.credit_entries')
    .select((eb) => eb.fn.sum<string | null>('amount').as('sum'))
    .where('org_id', '=', use.orgId)
    .where('entry_key', '=', use.key)
    .executeTakeFirst();
  if (before?.sum != null) {
    const charged = -Number(before.sum);
    return { charged, absorbed: Math.max(0, use.milli - charged) };
  }
  let left = use.milli;
  for (const lot of await usableLots(db, use.orgId, use.now)) {
    if (left === 0) break;
    const taken = Math.min(left, lot.remaining);
    left -= taken;
    await changeLot(db, lot.id, -taken, { ...use, reason: 'use' });
  }
  return { charged: use.milli - left, absorbed: left };
}

/**
 * Gives back part of what earlier uses took, to the lots they took it from, the last one first: a text
 * the carrier refused, or counted as shorter. A lot that has ended meanwhile gets its credits back and
 * stays ended. Answers what was given back.
 */
export async function returnCredits(
  db: BillingTransaction,
  input: CreditUse & { ofUsage: readonly string[]; reason?: 'return' | 'correct' },
): Promise<number> {
  amount('milli', input.milli);
  if (input.milli === 0 || input.ofUsage.length === 0) return 0;
  const done = await db
    .selectFrom('billing.credit_entries')
    .select((eb) => eb.fn.sum<string | null>('amount').as('sum'))
    .where('org_id', '=', input.orgId)
    .where('entry_key', '=', input.key)
    .executeTakeFirst();
  if (done?.sum != null) return Number(done.sum);
  const taken = await db
    .selectFrom('billing.credit_entries')
    .select((eb) => ['lot_id', eb.fn.sum<string>('amount').as('sum'), eb.fn.max('id').as('newest')])
    .where('org_id', '=', input.orgId)
    .where('usage_id', 'in', input.ofUsage)
    .groupBy('lot_id')
    .orderBy('newest', 'desc')
    .execute();
  let left = input.milli;
  for (const { lot_id, sum } of taken) {
    if (left === 0) break;
    const back = Math.min(left, Math.max(0, -Number(sum)));
    if (back === 0) continue;
    left -= back;
    await changeLot(db, lot_id, back, { ...input, reason: input.reason ?? 'return' });
  }
  return input.milli - left;
}

/**
 * Takes unused credits back from the lots whose source starts with `source`, the newest first: a month
 * whose terms now bring fewer. Answers how much went, less than asked when less is unused.
 */
export async function withdrawCredits(
  db: BillingTransaction,
  input: { orgId: OrgId; source: string; milli: number; now: Date },
): Promise<number> {
  amount('milli', input.milli);
  const lots = await db
    .selectFrom('billing.credit_lots')
    .select(['id', 'remaining'])
    .where('org_id', '=', input.orgId)
    .where('remaining', '>', '0')
    .where(sql<boolean>`starts_with(source_key, ${input.source})`)
    .orderBy('id', 'desc')
    .execute();
  const key = newPrefixedId('correct', input.now.getTime());
  let left = input.milli;
  for (const lot of lots) {
    if (left === 0) break;
    const taken = Math.min(left, Number(lot.remaining));
    left -= taken;
    const entry = { orgId: input.orgId, key, usageId: null, rateVersion: null, now: input.now };
    await changeLot(db, lot.id, -taken, { ...entry, reason: 'correct' });
  }
  return input.milli - left;
}

/** Closes a lot now: what is left of it goes, with the reason. Answers how much went. */
export async function closeLot(
  db: BillingTransaction,
  input: { orgId: OrgId; lotId: string; reason: 'expire' | 'refund' | 'correct'; now: Date },
): Promise<number> {
  const lot = await db
    .selectFrom('billing.credit_lots')
    .select(['remaining'])
    .where('org_id', '=', input.orgId)
    .where('id', '=', input.lotId)
    .executeTakeFirst();
  const left = Number(lot?.remaining ?? 0);
  if (left === 0) return 0;
  // A text corrected after its lot ended can give credits back to it, so a lot may close more than once.
  const closings = await db
    .selectFrom('billing.credit_entries')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('org_id', '=', input.orgId)
    .where('lot_id', '=', input.lotId)
    .where('reason', '=', input.reason)
    .executeTakeFirst();
  await changeLot(db, input.lotId, -left, {
    orgId: input.orgId,
    key: `${input.reason}:${Number(closings?.count ?? 0) + 1}`,
    usageId: null,
    rateVersion: null,
    now: input.now,
    reason: input.reason,
  });
  return left;
}

/** Writes off what is left in the organization's lots that have ended, so the record says where it went. */
export async function closeEndedLots(db: BillingTransaction, orgId: OrgId, now: Date): Promise<number> {
  const ended = await db
    .selectFrom('billing.credit_lots')
    .select('id')
    .where('org_id', '=', orgId)
    .where('remaining', '>', '0')
    .where('expires_at', '<=', now)
    .execute();
  let gone = 0;
  for (const { id } of ended) gone += await closeLot(db, { orgId, lotId: id, reason: 'expire', now });
  return gone;
}

/** One entry and the lot's new balance: the only place either is written after a grant. */
async function changeLot(
  db: BillingTransaction,
  lotId: string,
  change: number,
  entry: {
    orgId: OrgId;
    key: string;
    usageId: string | null;
    rateVersion: number | null;
    now: Date;
    reason: 'use' | 'return' | 'expire' | 'refund' | 'correct';
  },
): Promise<void> {
  if (change === 0) return;
  await db
    .insertInto('billing.credit_entries')
    .values({
      org_id: entry.orgId,
      lot_id: lotId,
      amount: change,
      reason: entry.reason,
      usage_id: entry.usageId,
      rate_version: entry.rateVersion,
      entry_key: entry.key,
      at: entry.now,
    })
    .execute();
  await db
    .updateTable('billing.credit_lots')
    .set({ remaining: sql<string>`remaining + ${change}` })
    .where('org_id', '=', entry.orgId)
    .where('id', '=', lotId)
    .execute();
}

/** Lots whose balance isn't the sum of their entries: always none (the nightly check, section 10). */
export async function unbalancedLots(
  db: BillingTransaction,
): Promise<Array<{ orgId: string; lotId: string; remaining: number; entries: number }>> {
  const rows = await db
    .selectFrom('billing.credit_lots as l')
    .leftJoin('billing.credit_entries as e', 'e.lot_id', 'l.id')
    .select((eb) => ['l.org_id', 'l.id', 'l.remaining', eb.fn.sum<string | null>('e.amount').as('entries')])
    .groupBy(['l.org_id', 'l.id', 'l.remaining'])
    .having(sql<boolean>`l.remaining <> coalesce(sum(e.amount), 0)`)
    .limit(1_000)
    .execute();
  return rows.map((row) => ({
    orgId: row.org_id,
    lotId: row.id,
    remaining: Number(row.remaining),
    entries: Number(row.entries ?? 0),
  }));
}
