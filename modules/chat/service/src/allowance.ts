// What bounds AI replies (design 21.1; docs/design/billing-design.md): the organization's AI credits, the
// whole platform's replies in a UTC day, and a monthly number the operator may set for one organization
// on top. The last two are stored settings, read at every reply, so a change applies from the next one.
//
// A reply is counted before the model is asked, by one statement that counts only while the count is
// under the limit, so replies at the same moment can't pass it together. Then its credit is held, and
// charged with the answer that is stored (conversations.ts), or given back when there is none.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type MeteredUse, type OrgId, type OrgTransaction, type PaidBy, paidBy } from '@devresponse/voice-contracts';
import { type PlatformTransaction, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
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
    .select(['orgs.timezone', 'p.daily_ai_replies', 'o.monthly_ai_replies as own'])
    .executeTakeFirst();
}

/** Counts one AI reply, or null when the organization's own number or the platform's day is used up. */
export async function reserveReply(db: Kysely<VoiceDatabase>, orgId: OrgId, now: Date): Promise<Reservation | null> {
  try {
    return await withPlatform(db, (tx) =>
      scoped(tx, async (trx) => {
        const found = await limits(trx, orgId);
        if (found === undefined) return null;
        const { own } = found;
        // An insert would pass a limit of 0.
        if (own === 0 || found.daily_ai_replies < 1) return null;
        const reservation = { orgId, month: monthIn(now, found.timezone), day: dayOf(now) };
        const forOrg = await trx
          .insertInto('chat.usage')
          .values({ org_id: orgId, month: reservation.month, ai_replies: 1 })
          .onConflict((oc) => {
            const more = oc.columns(['org_id', 'month']).doUpdateSet({ ai_replies: sql`chat.usage.ai_replies + 1` });
            return own === null ? more : more.where('chat.usage.ai_replies', '<', own);
          })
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

/** The AI reply `messageId` as the billing module knows it. */
function replyUse(messageId: string, payer: PaidBy): MeteredUse {
  return { kind: 'ai_chat_reply', source: { module: 'chat', id: messageId }, quantity: 1, paidBy: payer };
}

/**
 * Whose account the organization's next AI reply runs on: a reply on its own costs it no credits, so
 * none have to be left for it.
 */
async function replyPayer(s: Services, orgId: OrgId): Promise<PaidBy> {
  const { vendor } = s.adapters.adapterFor('llm.chat', { orgId });
  return vendor === null ? 'deployment' : paidBy(await domain(s, 'credentials').credentialFor(orgId, vendor));
}

/** Holds the credit of the reply `messageId`; false when the credits left don't pay for it. */
export async function holdReply(s: Services, orgId: OrgId, messageId: string): Promise<boolean> {
  const use = replyUse(messageId, await replyPayer(s, orgId));
  return (await withOrg(s.db, orgId, (tx) => domain(s, 'limits').holdUse(tx, use))).allowed;
}

/** Gives the credit held for `messageId` back: there was no answer to charge for. */
export async function releaseReply(s: Services, orgId: OrgId, messageId: string): Promise<void> {
  await withOrg(s.db, orgId, (tx) => domain(s, 'limits').releaseUse(tx, replyUse(messageId, 'deployment')));
}

/** Charges the AI reply stored as `messageId`, in the transaction that stores it. One that broke off is free. */
export async function countReply(
  s: Services,
  tx: OrgTransaction,
  messageId: string,
  ai: { vendor: string; paidBy: PaidBy; brokeOff: boolean },
): Promise<void> {
  const free = ai.brokeOff ? ('broken_off' as const) : undefined;
  await domain(s, 'limits').countUse(tx, { ...replyUse(messageId, ai.paidBy), vendor: ai.vendor, free });
}

/** Records an answer from the saved facts, which costs nothing. */
export async function countInstantAnswer(s: Services, tx: OrgTransaction, messageId: string): Promise<void> {
  const use = { ...replyUse(messageId, 'deployment'), kind: 'instant_answer' as const, vendor: 'instant' };
  await domain(s, 'limits').countUse(tx, use);
}

/**
 * This month's use, and the organization's own number; null for no such organization. `creditReplies` is
 * how many more replies its credits pay for.
 */
export async function orgAllowance(tx: PlatformTransaction, orgId: string, now: Date, creditReplies: number) {
  return scoped(tx, (trx) => orgAllowanceIn(trx, orgId, now, creditReplies));
}

async function orgAllowanceIn(trx: ChatTrx, orgId: string, now: Date, creditReplies: number) {
  const found = await limits(trx, orgId);
  if (found === undefined) return null;
  const month = monthIn(now, found.timezone);
  const used = await trx
    .selectFrom('chat.usage')
    .select('ai_replies')
    .where('org_id', '=', orgId)
    .where('month', '=', month)
    .executeTakeFirst();
  const replies = used?.ai_replies ?? 0;
  const onCredits = replies + creditReplies;
  return {
    org_id: orgId,
    monthly_ai_replies: found.own,
    usage: {
      month,
      ai_replies: replies,
      monthly_limit: found.own === null ? onCredits : Math.min(found.own, onCredits),
    },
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
