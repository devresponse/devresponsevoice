// One-time emails to an organization's billing managers (docs/design/billing-design.md, sections 7 and
// 9): a trial or a tier at no charge about to end, a payment that didn't go through, a card to enter at a
// new payment provider, an automatic top-up that stopped. Each is a `billing.notices` row, written once in the transaction of what it is about; `billing.email_notices`
// finds the ones not sent and `billing.email_notice` sends one. The month's two alerts about credits are
// alerts.ts's, which sends its emails the same way.

import { BILLING_PAYMENTS, type Mail, type OrgId } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { type TellManagersDeps, tellManagers } from './alerts.ts';
import { type BillingTransaction, scoped } from './tables.ts';

/** The most notices one run of `billing.email_notices` sends jobs for; the rest wait for the next run. */
export const NOTICES_PER_RUN = 500;

/** What each notice says, by kind. The data holds what the text needs and no personal details. */
export interface NoticeData {
  trial_ending: { plan: string; ends_on: string };
  trial_last_day: { plan: string; ends_on: string };
  /** `until`: the day the tier is kept to. */
  payment_failed: { plan: string; until: string };
  payment_late: { plan: string; until: string };
  payment_moved_to_free: { plan: string };
  free_plan_ending: { plan: string; ends_on: string };
  free_plan_last_day: { plan: string; ends_on: string };
  card_needed: { plan: string; renews_on: string };
  top_up_off_card: Record<string, never>;
  top_up_off_pack: Record<string, never>;
  top_up_off_refund: Record<string, never>;
  top_up_month_max: { month_max: string };
  top_up_new_buyer: { month_max: string };
}
export type NoticeKind = keyof NoticeData;

/** Writes the notice, unless this key has one already. Answers whether it is new. */
export async function addNotice<K extends NoticeKind>(
  db: BillingTransaction,
  notice: { orgId: OrgId; kind: K; key: string; data: NoticeData[K]; now: Date },
): Promise<boolean> {
  const row = await db
    .insertInto('billing.notices')
    .values({
      id: newPrefixedId('bnotice', notice.now.getTime()),
      org_id: notice.orgId,
      kind: notice.kind,
      notice_key: notice.key,
      data: JSON.stringify(notice.data),
      created_at: notice.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'notice_key']).doNothing())
    .returning('id')
    .executeTakeFirst();
  return row !== undefined;
}

/** The notices not yet emailed, oldest first, across organizations (as the platform). */
export async function pendingNotices(
  db: Kysely<VoiceDatabase>,
  limit = NOTICES_PER_RUN,
): Promise<Array<{ id: string; orgId: OrgId }>> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.notices')
        .select(['id', 'org_id'])
        .where('emailed_at', 'is', null)
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => ({ id: row.id, orgId: row.org_id }));
}

const KEEP_IT = 'To keep these features, choose a plan under Plan and billing in DevResponse Voice.';
const AFTERWARDS =
  'After that your organization moves to the Free plan. Your settings, calls and messages stay, and what the Free plan has keeps working.';

const WITHOUT_CREDITS = 'Without credits, calls go to your safety net, and texts and AI replies wait for more credits.';

const PAY_IT = 'To pay it or to change the card, open Plan and billing in DevResponse Voice.';
const PAUSED = 'Outbound calls are paused until then. Incoming calls and chats keep working while you have credits.';

type NoticeMail = Pick<Mail, 'subject' | 'text' | 'tag'>;

const MAILS: { [K in NoticeKind]: (data: NoticeData[K]) => NoticeMail } = {
  trial_ending: ({ plan, ends_on }) => ({
    subject: `Your ${plan} trial ends in three days`,
    text: [`Your free trial of the ${plan} plan ends on ${ends_on}.`, AFTERWARDS, KEEP_IT].join('\n\n'),
    tag: 'billing.trial_ending',
  }),
  trial_last_day: ({ plan, ends_on }) => ({
    subject: `Last day of your ${plan} trial`,
    text: [`Your free trial of the ${plan} plan ends within a day, on ${ends_on}.`, AFTERWARDS, KEEP_IT].join('\n\n'),
    tag: 'billing.trial_ending',
  }),
  payment_failed: ({ plan, until }) => ({
    subject: `The payment for your ${plan} plan didn't go through`,
    text: [
      `We couldn't take the payment for your ${plan} plan. Your organization keeps the plan until ${until}.`,
      PAUSED,
      PAY_IT,
    ].join('\n\n'),
    tag: 'billing.payment_late',
  }),
  payment_late: ({ plan, until }) => ({
    subject: `Your ${plan} plan is still not paid`,
    text: [
      `The payment for your ${plan} plan is still open. On ${until} your organization moves to the Free plan.`,
      PAUSED,
      PAY_IT,
    ].join('\n\n'),
    tag: 'billing.payment_late',
  }),
  payment_moved_to_free: ({ plan }) => ({
    subject: 'Your organization is on the Free plan now',
    text: [
      `The payment for your ${plan} plan didn't go through for a week, so your organization is on the Free plan. Your settings, calls and messages stay.`,
      `Once it is paid, the ${plan} plan comes back with this month's credits. ${PAY_IT}`,
    ].join('\n\n'),
    tag: 'billing.payment_late',
  }),
  free_plan_ending: ({ plan, ends_on }) => ({
    subject: `Your free ${plan} plan ends in three days`,
    text: [`The ${plan} plan you have at no charge ends on ${ends_on}.`, AFTERWARDS, KEEP_IT].join('\n\n'),
    tag: 'billing.free_plan_ending',
  }),
  free_plan_last_day: ({ plan, ends_on }) => ({
    subject: `Last day of your free ${plan} plan`,
    text: [`The ${plan} plan you have at no charge ends within a day, on ${ends_on}.`, AFTERWARDS, KEEP_IT].join(
      '\n\n',
    ),
    tag: 'billing.free_plan_ending',
  }),
  card_needed: ({ plan, renews_on }) => ({
    subject: `Please enter your card again before ${renews_on}`,
    text: [
      `The company that handles our card payments changes, and cards don't move from the old one to the new one. Your ${plan} plan renews on ${renews_on}.`,
      'To keep it, open Plan and billing in DevResponse Voice before then, choose to change the card, and enter it again. Nothing is charged before that day. Your plan, its price and your credits stay the same.',
      "If the payment can't be taken that day, your organization keeps the plan for one more week while you enter the card.",
    ].join('\n\n'),
    tag: 'billing.card_needed',
  }),
  top_up_off_card: () => ({
    subject: 'Automatic top-up is off: your card was refused',
    text: [
      'Your card was refused three times in a row for a pack of AI credits, so automatic top-up is off. Nothing was charged.',
      WITHOUT_CREDITS,
      'To switch it on again, change the card and then automatic top-up under Plan and billing in DevResponse Voice. You can also buy a pack there yourself.',
    ].join('\n\n'),
    tag: 'billing.top_up',
  }),
  top_up_off_pack: () => ({
    subject: "Automatic top-up is off: your pack isn't sold any more",
    text: [
      "The pack of AI credits that your automatic top-up buys isn't sold any more, so automatic top-up is off. Nothing was charged.",
      WITHOUT_CREDITS,
      'To switch it on again, choose another pack under Plan and billing in DevResponse Voice.',
    ].join('\n\n'),
    tag: 'billing.top_up',
  }),
  top_up_off_refund: () => ({
    subject: 'Automatic top-up is off: a payment went back',
    text: [
      "A payment for your organization was paid back, or your bank took it back. So automatic top-up is off, and your card isn't charged for more AI credits.",
      WITHOUT_CREDITS,
      'You can switch it on again under Plan and billing in DevResponse Voice.',
    ].join('\n\n'),
    tag: 'billing.top_up',
  }),
  top_up_month_max: ({ month_max }) => ({
    subject: "This month's automatic top-ups are used up",
    text: [
      `Your AI credits are low, and one more automatic top-up would cost more than the ${month_max} a month you allowed. No more are bought until your next month starts.`,
      WITHOUT_CREDITS,
      'You can buy a pack yourself, or allow more a month, under Plan and billing in DevResponse Voice.',
    ].join('\n\n'),
    tag: 'billing.top_up',
  }),
  top_up_new_buyer: () => ({
    subject: "This month's automatic top-ups are used up",
    text: [
      `Your AI credits are low. In the first ${BILLING_PAYMENTS.NEW_BUYER_DAYS} days an organization can buy packs for up to $${BILLING_PAYMENTS.NEW_BUYER_PACKS_MINOR / 100}, and one more automatic top-up would pass that. No more are bought until your next month starts.`,
      WITHOUT_CREDITS,
      'If you need more now, move to a higher plan under Plan and billing in DevResponse Voice, or ask us.',
    ].join('\n\n'),
    tag: 'billing.top_up',
  }),
};

/** The email of a notice; null for a kind this release doesn't know. */
export function noticeMail(kind: string, data: unknown): NoticeMail | null {
  if (!Object.hasOwn(MAILS, kind)) return null;
  return (MAILS[kind as NoticeKind] as (data: unknown) => NoticeMail)(data);
}

/** Emails the billing managers about one notice (the `billing.email_notice` job's run). Throws to be retried. */
export async function emailNotice(
  deps: TellManagersDeps & { db: Kysely<VoiceDatabase>; now: () => Date },
  input: { orgId: OrgId; noticeId: string },
): Promise<'sent' | 'no_billing_managers' | 'already_done' | 'gone' | 'unknown'> {
  const notice = await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.notices')
        .select(['kind', 'data', 'emailed_at'])
        .where('org_id', '=', input.orgId)
        .where('id', '=', input.noticeId)
        .executeTakeFirst(),
    ),
  );
  if (notice === undefined) return 'gone';
  if (notice.emailed_at !== null) return 'already_done';
  const mail = noticeMail(notice.kind, notice.data);
  const outcome =
    mail === null
      ? null
      : await tellManagers(deps, {
          orgId: input.orgId,
          about: notice.kind,
          mail,
          idempotencyKey: `billing.email_notice:${input.noticeId}`,
        });
  await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.notices')
        .set({ emailed_at: deps.now(), email_outcome: outcome })
        .where('org_id', '=', input.orgId)
        .where('id', '=', input.noticeId)
        .where('emailed_at', 'is', null)
        .execute(),
    ),
  );
  return outcome ?? 'unknown';
}
