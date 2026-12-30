// Every organization's billing account for the operator's list (GET /v1/ops/billing/accounts), read as
// the platform in a few queries whatever the page's size. It only reads: an account whose next month
// hasn't been opened yet shows the last one, as the organization's own page did until it opens it. An
// organization Voice has never asked about has no account yet and isn't listed.

import type { BillingAccountState } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { effectOf, isSuspended, MONTH_COLUMNS, type MonthUse, parseAccount, parseMonth, termsAt } from './account.ts';
import type { Catalog } from './catalog/catalog.ts';
import { type CreditLot, isUsable, lotOf } from './credits/ledger.ts';
import { scoped } from './tables.ts';
import { opsAccountView } from './views.ts';

const NOTHING_USED = Object.fromEntries(Object.keys(MONTH_COLUMNS).map((name) => [name, 0])) as unknown as MonthUse;

/** Accounts by organization ID, past `after`. */
export async function accountsPage(
  db: Kysely<VoiceDatabase>,
  catalog: Catalog,
  now: Date,
  options: { limit: number; after?: string | undefined; state?: BillingAccountState | undefined },
) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      let query = trx
        .selectFrom('billing.accounts')
        .selectAll()
        .orderBy('org_id')
        .limit(options.limit + 1);
      if (options.after !== undefined) query = query.where('org_id', '>', options.after);
      if (options.state !== undefined) query = query.where('state', '=', options.state);
      const found = await query.execute();
      const rows = found.slice(0, options.limit);
      const ids = rows.map((row) => row.org_id);
      const next = found.length > options.limit ? (ids.at(-1) ?? null) : null;
      if (ids.length === 0) return { items: [], next };

      const orgs = new Map(
        (
          await trx
            .selectFrom('core.orgs')
            .select(['id', 'name', 'timezone', 'operator_suspended_at', 'kit_status'])
            .where('id', 'in', ids)
            .execute()
        ).map((org) => [org.id, org]),
      );
      const months = new Map(
        (
          await trx
            .selectFrom('billing.periods as p')
            .innerJoin('billing.accounts as a', (join) =>
              join.onRef('a.org_id', '=', 'p.org_id').onRef('a.cycle_start', '=', 'p.cycle_start'),
            )
            .selectAll('p')
            .where('p.org_id', 'in', ids)
            .execute()
        ).map((month) => [month.org_id, parseMonth(month)]),
      );
      const held = new Map(
        (
          await trx
            .selectFrom('billing.credit_holds')
            .select((eb) => ['org_id', eb.fn.sum<string>('milli').as('milli')])
            .where('org_id', 'in', ids)
            .where('expires_at', '>', now)
            .groupBy('org_id')
            .execute()
        ).map((row) => [row.org_id, Number(row.milli)]),
      );
      const subscribed = new Set(
        (
          await trx
            .selectFrom('billing.subscriptions')
            .select('org_id')
            .where('org_id', 'in', ids)
            .where('status', '<>', 'ended')
            .execute()
        ).map((row) => row.org_id),
      );
      const lots = new Map<string, CreditLot[]>();
      const open = await trx
        .selectFrom('billing.credit_lots')
        .selectAll()
        .where('org_id', 'in', ids)
        .where('remaining', '>', '0')
        .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
        .orderBy(sql`expires_at asc nulls last`)
        .orderBy('starts_at')
        .orderBy('id')
        .execute();
      for (const lot of open) {
        const parsed = lotOf(lot);
        if (isUsable(parsed, now)) lots.set(lot.org_id, [...(lots.get(lot.org_id) ?? []), parsed]);
      }

      const items = [];
      for (const row of rows) {
        const org = orgs.get(row.org_id);
        if (org === undefined) throw new Error('unreachable: an account belongs to an organization');
        const account = parseAccount(row);
        const terms = await termsAt(trx, catalog, account, now);
        const mine = lots.get(row.org_id) ?? [];
        const remaining = mine.reduce((sum, lot) => sum + lot.remaining, 0);
        const holds = held.get(row.org_id) ?? 0;
        const snapshot = {
          account,
          terms,
          month: months.get(row.org_id) ?? NOTHING_USED,
          effect: effectOf(account, terms, isSuspended(org), now),
          orgName: org.name,
          timeZone: org.timezone,
        };
        const balance = { remaining, held: holds, available: Math.max(0, remaining - holds), lots: mine };
        items.push(opsAccountView(row.org_id, snapshot, balance, catalog, subscribed.has(row.org_id)));
      }
      return { items, next };
    }),
  );
}
