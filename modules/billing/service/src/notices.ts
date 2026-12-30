// One-time emails to an organization's billing managers (docs/design/billing-design.md, sections 7 and
// 9): a trial about to end. Each is a `billing.notices` row, written once in the transaction of what it
// is about; `billing.email_notices` finds the ones not sent and `billing.email_notice` sends one. The
// month's two alerts about credits are alerts.ts's, which sends its emails the same way.

import type { Mail, OrgId } from '@devresponse/voice-contracts';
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
