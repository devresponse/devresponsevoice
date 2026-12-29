// The free AI replies (design 21.1): each organization's in a calendar month of its own time zone, and
// the whole platform's in a UTC day. Both limits are stored settings, read at every reply, so a change
// applies from the next one. A reply is counted before the model is asked, by one statement that counts
// only while the count is under the limit, so replies at the same moment can't pass it together.

import type { OrgId } from '@devresponse/voice-contracts';
import { type PlatformTransaction, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { type ChatTrx, scoped } from './scope.ts';

/** The month `now` falls in, in `timeZone`, as `2027-01`. */
export function monthIn(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const part = (type: string) => parts.find((one) => one.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}`;
}

const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** One counted reply, to give back. */
export interface Reservation {
  orgId: OrgId;
  month: string;
  day: string;
}

/** Thrown to undo the organization's count when the platform's day is full. */
class DayIsFull extends Error {}

async function limits(trx: ChatTrx, orgId: string) {
  return trx
    .selectFrom('core.orgs as orgs')
    .innerJoin('chat.platform_settings as p', (join) => join.on('p.id', '=', true))
    .leftJoin('chat.org_settings as o', 'o.org_id', 'orgs.id')
    .where('orgs.id', '=', orgId)
    .select(['orgs.timezone', 'p.monthly_ai_replies', 'p.daily_ai_replies', 'o.monthly_ai_replies as own'])
    .executeTakeFirst();
}

/** Counts one AI reply, or null when the month's allowance or the day's limit is used up. */
export async function reserveReply(db: Kysely<VoiceDatabase>, orgId: OrgId, now: Date): Promise<Reservation | null> {
  try {
    return await withPlatform(db, (tx) =>
      scoped(tx, async (trx) => {
        const found = await limits(trx, orgId);
        if (found === undefined) return null;
        const monthly = found.own ?? found.monthly_ai_replies;
        // An insert would pass a limit of 0.
        if (monthly < 1 || found.daily_ai_replies < 1) return null;
        const reservation = { orgId, month: monthIn(now, found.timezone), day: dayOf(now) };
        const forOrg = await trx
          .insertInto('chat.usage')
          .values({ org_id: orgId, month: reservation.month, ai_replies: 1 })
          .onConflict((oc) =>
            oc
              .columns(['org_id', 'month'])
              .doUpdateSet({ ai_replies: sql`chat.usage.ai_replies + 1` })
              .where('chat.usage.ai_replies', '<', monthly),
          )
          .returning('ai_replies')
          .executeTakeFirst();
        if (forOrg === undefined) return null;
        // Last, because every organization's replies wait on this one row until the commit.
        const forPlatform = await trx
          .insertInto('chat.platform_usage')
          .values({ day: reservation.day, ai_replies: 1 })
          .onConflict((oc) =>
            oc
              .column('day')
              .doUpdateSet({ ai_replies: sql`chat.platform_usage.ai_replies + 1` })
              .where('chat.platform_usage.ai_replies', '<', found.daily_ai_replies),
          )
          .returning('ai_replies')
          .executeTakeFirst();
        if (forPlatform === undefined) throw new DayIsFull();
        return reservation;
      }),
    );
  } catch (error) {
    if (error instanceof DayIsFull) return null;
    throw error;
  }
}

/** Gives a counted reply back: the model failed before its first word. */
export async function giveBackReply(db: Kysely<VoiceDatabase>, reservation: Reservation): Promise<void> {
  await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      await trx
        .updateTable('chat.usage')
        .set({ ai_replies: sql`greatest(ai_replies - 1, 0)` })
        .where('org_id', '=', reservation.orgId)
        .where('month', '=', reservation.month)
        .execute();
      await trx
        .updateTable('chat.platform_usage')
        .set({ ai_replies: sql`greatest(ai_replies - 1, 0)` })
        .where('day', '=', reservation.day)
        .execute();
    }),
  );
}

/** This month's use and limit, and the organization's own allowance; null for no such organization. */
export async function orgAllowance(tx: PlatformTransaction, orgId: string, now: Date) {
  return scoped(tx, (trx) => orgAllowanceIn(trx, orgId, now));
}

async function orgAllowanceIn(trx: ChatTrx, orgId: string, now: Date) {
  const found = await limits(trx, orgId);
  if (found === undefined) return null;
  const month = monthIn(now, found.timezone);
  const used = await trx
    .selectFrom('chat.usage')
    .select('ai_replies')
    .where('org_id', '=', orgId)
    .where('month', '=', month)
    .executeTakeFirst();
  return {
    org_id: orgId,
    monthly_ai_replies: found.own,
    usage: { month, ai_replies: used?.ai_replies ?? 0, monthly_limit: found.own ?? found.monthly_ai_replies },
  };
}

export async function setOrgAllowance(tx: PlatformTransaction, orgId: string, replies: number | null): Promise<void> {
  await scoped(tx, (trx) =>
    trx
      .insertInto('chat.org_settings')
      .values({ org_id: orgId, monthly_ai_replies: replies })
      .onConflict((oc) => oc.column('org_id').doUpdateSet({ monthly_ai_replies: replies }))
      .execute(),
  );
}

export async function platformSettings(tx: PlatformTransaction, now: Date) {
  const { row, today } = await scoped(tx, async (db) => ({
    row: await db.selectFrom('chat.platform_settings').selectAll().executeTakeFirstOrThrow(),
    today: await db
      .selectFrom('chat.platform_usage')
      .select('ai_replies')
      .where('day', '=', dayOf(now))
      .executeTakeFirst(),
  }));
  return {
    monthly_ai_replies: row.monthly_ai_replies,
    daily_ai_replies: row.daily_ai_replies,
    ai_replies_today: today?.ai_replies ?? 0,
    updated_at: row.updated_at.toISOString(),
  };
}

export async function setPlatformSettings(
  tx: PlatformTransaction,
  change: { monthly_ai_replies?: number; daily_ai_replies?: number },
): Promise<void> {
  if (change.monthly_ai_replies === undefined && change.daily_ai_replies === undefined) return;
  await scoped(tx, (trx) => trx.updateTable('chat.platform_settings').set(change).execute());
}
