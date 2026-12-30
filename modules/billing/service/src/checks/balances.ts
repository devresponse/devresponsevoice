// "Each balance equals the sum of its permanent rows": the credits left in each lot are its entries
// together, what a use was charged is what its entries took, and a month's counters are its uses together.

import type { VoiceDatabase } from '@devresponse/voice-db';
import { withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { scoped } from '../tables.ts';
import type { Finding, Looked } from './findings.ts';

interface Row {
  id: string;
  org_id: string;
  /** What the row says, and what the rows below it come to: thousandths of a credit. */
  says: string;
  sum: string;
  /** When the use was, or the month ended; a lot is looked at every time. */
  at?: Date;
}

/** Every lot, and the uses and months since `since`. Each query sees one moment, so nothing is locked. */
export async function checkBalances(db: Kysely<VoiceDatabase>, since: Date): Promise<Looked> {
  const found = await withPlatform(db, (tx) =>
    scoped(tx, async (trx): Promise<Finding[]> => {
      const lots = await sql<Row>`
        select l.id, l.org_id, l.remaining as says, coalesce(sum(e.amount), 0) as sum
          from billing.credit_lots l
          left join billing.credit_entries e on e.org_id = l.org_id and e.lot_id = l.id
         group by l.id, l.org_id, l.remaining
        having l.remaining <> coalesce(sum(e.amount), 0)
         order by l.id`.execute(trx);
      const uses = await sql<Row>`
        select u.id::text as id, u.org_id, u.at, u.credits_milli as says, coalesce(-sum(e.amount), 0) as sum
          from billing.usage u
          left join billing.credit_entries e on e.org_id = u.org_id and e.usage_id = u.id
         where u.at >= ${since}
         group by u.id, u.org_id, u.at, u.credits_milli
        having u.credits_milli <> coalesce(-sum(e.amount), 0)
         order by u.id`.execute(trx);
      const months = await sql<Row>`
        select p.org_id || ':' || p.cycle_start::date as id, p.org_id, p.cycle_end as at, p.used_milli as says,
               coalesce(sum(u.credits_milli), 0) as sum
          from billing.periods p
          left join billing.usage u on u.org_id = p.org_id and u.cycle_start = p.cycle_start
         where p.cycle_end >= ${since}
         group by p.org_id, p.cycle_start, p.cycle_end, p.used_milli
        having p.used_milli <> coalesce(sum(u.credits_milli), 0)
         order by 1`.execute(trx);
      return [
        ...lots.rows.map((row) => finding('lot_differs', row)),
        ...uses.rows.map((row) => finding('use_differs', row)),
        ...months.rows.map((row) => finding('month_differs', row)),
      ];
    }),
  );
  return { found, since, unfinished: null };
}

const finding = (kind: string, row: Row): Finding => ({
  kind,
  subject: row.id,
  orgId: row.org_id,
  ...(row.at === undefined ? {} : { at: row.at }),
  detail: { says_milli: Number(row.says), rows_milli: Number(row.sum) },
});
