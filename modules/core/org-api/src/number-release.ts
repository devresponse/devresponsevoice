// Phone numbers a plan has no room for any more (docs/design/billing-design.md, section 3, "After a
// downgrade"): "Extra phone numbers keep working for 30 days, then they are released after two warnings",
// and after a trial for 14 days. Billing says how many the organization may have and how long the others
// are kept (`Entitlements`); this reads it once a day for every organization with a number.
//
// Only numbers in the operator's account count and are released: one in the organization's own account at
// the carrier is theirs. The oldest ones are kept. A number is released only after both emails went out,
// and never while the organization is suspended: it can't buy a plan then, so the last week starts again
// with each day of the suspension, and with it the last email.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type Mail, type OrgId, type OrgTransaction, PHONE_NUMBER_RELEASE } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { core } from './db.ts';
import { type NumberRow, releaseNumber } from './numbers.ts';

const DAY_MS = 86_400_000;

/** The organizations that have a phone number in the operator's account (as the platform). */
export async function orgsWithNumbers(s: Services): Promise<OrgId[]> {
  const rows = await withPlatform(s.db, (tx) =>
    core(tx, (db) =>
      db
        .selectFrom('core.phone_numbers')
        .select('org_id')
        .distinct()
        .where('released_at', 'is', null)
        .where('credential_id', 'like', 'env:%')
        .orderBy('org_id')
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id as OrgId);
}

interface Warning {
  /** The first email about them, or the second. */
  step: 1 | 2;
  numbers: NumberRow[];
  releaseAt: Date;
}

const isDue = (row: NumberRow, now: Date): boolean =>
  row.release_warnings === 2 && row.release_at !== null && row.release_at <= now;

/** The organization's numbers, and the newest ones that its plan has no room for; null while it is suspended. */
async function numbersOf(
  s: Services,
  tx: OrgTransaction,
): Promise<{ rows: NumberRow[]; extra: NumberRow[]; keepDays: number | null } | null> {
  const limits = domain(s, 'limits');
  const { suspended } = await limits.effect(tx);
  if (suspended) return null;
  const allowed = await limits.limitOf(tx, 'phone_numbers');
  const keepDays = await limits.numberKeepDays(tx);
  return core(tx, async (db) => {
    // The same lock as buying a number: neither counts while the other changes the count.
    await sql`select 1 from core.orgs where id = ${tx.orgId} for no key update`.execute(db);
    const rows = await db
      .selectFrom('core.phone_numbers')
      .selectAll()
      .where('released_at', 'is', null)
      .where('credential_id', 'like', 'env:%')
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return { rows, extra: allowed === null || keepDays === null ? [] : rows.slice(allowed), keepDays };
  });
}

/** Leaves the last week, and the last email, for after the suspension. */
async function postpone(tx: OrgTransaction, now: Date): Promise<void> {
  const until = new Date(now.getTime() + PHONE_NUMBER_RELEASE.LAST_WARNING_DAYS * DAY_MS);
  await core(tx, (db) =>
    db
      .updateTable('core.phone_numbers')
      .set({
        release_at: sql<Date>`greatest(release_at, ${until}::timestamptz)`,
        release_warnings: sql<number>`least(release_warnings, 1)`,
      })
      .where('release_at', 'is not', null)
      .execute(),
  );
}

/** Sets or clears when each number goes. Answers what is due now; null while the organization is suspended. */
async function plan(s: Services, tx: OrgTransaction): Promise<{ warnings: Warning[]; release: NumberRow[] } | null> {
  const now = s.now();
  const found = await numbersOf(s, tx);
  if (found === null) {
    await postpone(tx, now);
    return null;
  }
  const { rows, extra, keepDays } = found;
  return core(tx, async (db) => {
    const kept = rows.filter((row) => row.release_at !== null && !extra.includes(row)).map((row) => row.id);
    if (kept.length > 0) {
      await db
        .updateTable('core.phone_numbers')
        .set({ release_at: null, release_warnings: 0 })
        .where('id', 'in', kept)
        .execute();
    }
    const release: NumberRow[] = [];
    const warnings = new Map<string, Warning>();
    for (const row of extra) {
      if (isDue(row, now)) {
        release.push(row);
        continue;
      }
      const lastWarning = now.getTime() + PHONE_NUMBER_RELEASE.LAST_WARNING_DAYS * DAY_MS;
      const step = row.release_warnings === 0 ? 1 : 2;
      if (step === 2 && (row.release_warnings === 2 || (row.release_at?.getTime() ?? 0) > lastWarning)) continue;
      // An email that goes out late still leaves its time, less the day until the next look.
      const least =
        row.release_at === null ? now.getTime() + (keepDays ?? 0) * DAY_MS : lastWarning - (step === 2 ? DAY_MS : 0);
      const releaseAt = new Date(Math.max(row.release_at?.getTime() ?? 0, least));
      if (releaseAt.getTime() !== row.release_at?.getTime()) {
        await db.updateTable('core.phone_numbers').set({ release_at: releaseAt }).where('id', '=', row.id).execute();
      }
      const key = `${step}:${releaseAt.toISOString()}`;
      const same = warnings.get(key) ?? { step, numbers: [], releaseAt };
      same.numbers.push(row);
      warnings.set(key, same);
    }
    return { warnings: [...warnings.values()], release };
  });
}

function warningMail({ step, numbers, releaseAt }: Warning, timeZone: string): Pick<Mail, 'subject' | 'text' | 'tag'> {
  const one = numbers.length === 1;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'long' }).format(releaseAt);
  const which = numbers.map((row) => row.e164).join(', ');
  return {
    subject: `${step === 2 ? 'Last reminder: your' : 'Your'} phone number${one ? '' : 's'} will be released on ${day}`,
    text: [
      `Your plan doesn't include ${one ? 'this phone number' : 'these phone numbers'} any more: ${which}.`,
      `${one ? 'It keeps' : 'They keep'} working until ${day}. Then ${one ? 'it is' : 'they are'} released, and somebody else may get ${one ? 'it' : 'them'}. We can't bring a released number back.`,
      `To keep ${one ? 'it' : 'them'}, choose a plan or add phone numbers under Plan and billing in DevResponse Voice before that day. If you would rather keep another number, release the ones you don't need under Phone numbers.`,
    ].join('\n\n'),
    tag: 'numbers.release',
  };
}

export type NumbersLook = { warned: number; released: number } | 'suspended';

/** Warns about the organization's numbers beyond its plan, and releases the ones whose time is over. */
export async function lookAtNumbers(s: Services, orgId: OrgId, logger: Logger): Promise<NumbersLook> {
  const due = await withOrg(s.db, orgId, (tx) => plan(s, tx));
  if (due === null) return 'suspended';
  for (const warning of due.warnings) await warn(s, orgId, warning, logger);
  let released = 0;
  for (const { id } of due.release) {
    // The emails and the numbers before it took their time: a plan bought meanwhile saves this one.
    const isBeyond = await withOrg(s.db, orgId, async (tx) => {
      const found = await numbersOf(s, tx);
      return found?.extra.some((row) => row.id === id && isDue(row, s.now())) === true;
    });
    if (!isBeyond) continue;
    await releaseNumber(s, orgId, id);
    released += 1;
    logger.info('released a phone number beyond the plan', { org_id: orgId, number: id });
  }
  return { warned: due.warnings.reduce((sum, { numbers }) => sum + numbers.length, 0), released };
}

async function warn(s: Services, orgId: OrgId, warning: Warning, logger: Logger): Promise<void> {
  const { step, numbers, releaseAt } = warning;
  const ids = numbers.map((row) => row.id);
  const managers = await domain(s, 'people').list(orgId, 'billing_managers');
  if (managers.length === 0) {
    logger.error('nobody to tell that a phone number is released soon', { alert: 'billing', org_id: orgId, step });
  } else {
    const { timezone } = await withOrg(s.db, orgId, (tx) =>
      core(tx, (db) => db.selectFrom('core.orgs').select('timezone').where('id', '=', orgId).executeTakeFirstOrThrow()),
    );
    const mail: Mail = {
      to: managers.map((person) => person.email),
      ...warningMail(warning, timezone),
      idempotencyKey: `numbers.release:${ids[0]}:${step}:${releaseAt.toISOString()}`,
    };
    await domain(s, 'failover').withFailover('email', (mailer) => mailer.send(mail));
  }
  await withOrg(s.db, orgId, (tx) =>
    core(tx, (db) =>
      db
        .updateTable('core.phone_numbers')
        .set({ release_warnings: step })
        .where('id', 'in', ids)
        .where('release_at', '=', releaseAt)
        .execute(),
    ),
  );
}
