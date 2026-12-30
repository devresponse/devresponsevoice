// What the checks found, and what became of it (billing.findings). One row for each thing that is wrong,
// however many nights it is found. It is over when a later look at the same thing finds it right, or when
// an operator accepts it; one that comes back, or changes, is open again.

import { BILLING_CHECKS, DomainError, type OrgId } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { type BillingDatabase, type BillingTransaction, scoped } from '../tables.ts';

export type CheckName = 'balances' | 'usage' | 'payments' | 'catalog' | 'plan_roles';

export interface Finding {
  kind: string;
  /** The ID of what it is about. */
  subject: string;
  orgId: OrgId | null;
  /** When it happened, for what is only looked at for some days; left out for what is looked at every time. */
  at?: Date;
  /** IDs and amounts only: it is shown to operators and kept. */
  detail: Record<string, string | number | boolean | null | readonly string[]>;
}

/** What one check answers. */
export interface Looked {
  found: Finding[];
  /** It looked at what happened since then: an older finding stays as it is. */
  since: Date;
  /** Why it couldn't look at all of it: then nothing it didn't find is over. */
  unfinished: string | null;
}

type FindingRow = Selectable<BillingDatabase['billing.findings']>;

/** Keeps what a check found, and closes what it looked at again and found right. */
export async function keepFindings(
  db: Kysely<VoiceDatabase>,
  name: CheckName,
  looked: Looked,
  now: Date,
): Promise<void> {
  const kept = looked.found.slice(0, BILLING_CHECKS.FINDINGS_MAX);
  await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      for (const finding of kept) await keep(trx, name, finding, now);
      if (looked.unfinished !== null || kept.length < looked.found.length) return;
      await trx
        .updateTable('billing.findings')
        .set({ gone_at: now })
        .where('check_name', '=', name)
        .where('gone_at', 'is', null)
        .where('seen_at', '<', now)
        .where((eb) => eb.or([eb('about_at', 'is', null), eb('about_at', '>=', looked.since)]))
        .execute();
    }),
  );
}

async function keep(db: BillingTransaction, name: CheckName, finding: Finding, now: Date): Promise<void> {
  // Accepted as it was: with other amounts, or back after it was over, somebody has to look again.
  const same = sql<boolean>`(billing.findings.gone_at is null and billing.findings.detail = excluded.detail)`;
  await db
    .insertInto('billing.findings')
    .values({
      id: newPrefixedId('bfind', now.getTime()),
      check_name: name,
      kind: finding.kind,
      subject: finding.subject,
      org_id: finding.orgId,
      detail: JSON.stringify(finding.detail),
      about_at: finding.at ?? null,
      found_at: now,
      seen_at: now,
    })
    .onConflict((oc) =>
      oc.columns(['check_name', 'kind', 'subject']).doUpdateSet({
        detail: sql`excluded.detail`,
        about_at: sql`excluded.about_at`,
        seen_at: now,
        gone_at: null,
        found_at: sql`case when billing.findings.gone_at is null then billing.findings.found_at else excluded.found_at end`,
        accepted_at: sql`case when ${same} then billing.findings.accepted_at end`,
        accepted_by: sql`case when ${same} then billing.findings.accepted_by end`,
        accepted_note: sql`case when ${same} then billing.findings.accepted_note end`,
      }),
    )
    .execute();
}

const open = (db: BillingTransaction) =>
  db.selectFrom('billing.findings').where('gone_at', 'is', null).where('accepted_at', 'is', null);

/** How many findings are open, by check. */
export async function openFindings(db: Kysely<VoiceDatabase>): Promise<Partial<Record<CheckName, number>>> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      open(trx)
        .select(['check_name', (eb) => eb.fn.countAll<string>().as('count')])
        .groupBy('check_name')
        .execute(),
    ),
  );
  return Object.fromEntries(rows.map((row) => [row.check_name, Number(row.count)]));
}

/**
 * Whether automatic top-ups wait: "A mismatch in the first or third check also pauses new top-ups". They
 * charge a card with nobody there, by a balance that may be wrong.
 */
export async function topUpsPaused(db: Kysely<VoiceDatabase>): Promise<boolean> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      open(trx).select('id').where('check_name', 'in', ['balances', 'payments']).limit(1).executeTakeFirst(),
    ),
  );
  return row !== undefined;
}

/** The newest open findings, for the operator's page. */
export async function newestFindings(db: Kysely<VoiceDatabase>, limit: number) {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) => open(trx).selectAll().orderBy('found_at', 'desc').orderBy('id', 'desc').limit(limit).execute()),
  );
  return rows.map(findingView);
}

/** An operator says that a finding is explained. Again, by anybody, changes nothing. */
export async function acceptFinding(
  db: Kysely<VoiceDatabase>,
  input: { id: string; note: string; by: string; now: Date },
) {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const found = await trx
        .selectFrom('billing.findings')
        .selectAll()
        .where('id', '=', input.id)
        .forUpdate()
        .executeTakeFirst();
      if (found === undefined) throw new DomainError('not_found', `There is no finding ${input.id}.`);
      if (found.gone_at !== null) throw new DomainError('conflict', 'A later check found this right: it is over.');
      if (found.accepted_at !== null) return found;
      return trx
        .updateTable('billing.findings')
        .set({ accepted_at: input.now, accepted_by: input.by, accepted_note: input.note })
        .where('id', '=', input.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    }),
  );
  return findingView(row);
}

function findingView(row: FindingRow) {
  return {
    id: row.id,
    check: row.check_name as CheckName,
    kind: row.kind,
    subject: row.subject,
    org_id: row.org_id,
    detail: row.detail,
    found_at: row.found_at.toISOString(),
    seen_at: row.seen_at.toISOString(),
    accepted_at: row.accepted_at?.toISOString() ?? null,
    accepted_by: row.accepted_by,
    accepted_note: row.accepted_note,
  };
}
