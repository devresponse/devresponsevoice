// "Every finished call, text and AI reply has a usage row and a charge, or a stated reason why it was
// free." The other modules charge a use in the transaction that finishes it, so one without its row is a
// way around the charge that somebody opened. Their tables are read as themselves, IDs only, and looked up
// here (QUESTIONS.md Q31).

import type { ModuleName, VoiceDatabase } from '@devresponse/voice-db';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type RawBuilder, sql } from 'kysely';
import { scoped } from '../tables.ts';
import type { Finding, Looked } from './findings.ts';

/** How many uses are looked up at once. */
const PAGE = 5_000;

interface Use {
  id: string;
  org_id: string;
  at: Date;
}

interface Source {
  module: ModuleName;
  kind: string;
  /** The uses between two moments that were charged for, after `last` in their order. */
  uses: (from: Date, to: Date, last: string) => RawBuilder<Use>;
  /** Whether the use `s` has its row. */
  counted: RawBuilder<boolean>;
}

const inUsage = (module: string) =>
  sql<boolean>`exists (select 1 from billing.usage u
    where u.org_id = s.org_id and u.source_module = ${module} and u.source_id = s.id)`;

const SOURCES: readonly Source[] = [
  {
    module: 'calls',
    kind: 'call_not_counted',
    uses: (from, to, last) => sql<Use>`
      select id, org_id, ended_at as at from calls.calls
       where ended_at >= ${from} and ended_at < ${to} and id > ${last} order by id limit ${PAGE}`,
    counted: sql<boolean>`exists (select 1 from billing.counted_calls c where c.org_id = s.org_id and c.call_id = s.id)`,
  },
  {
    module: 'sms',
    kind: 'text_not_counted',
    // One that never went costs nothing.
    uses: (from, to, last) => sql<Use>`
      select id, org_id, occurred_at as at from sms.messages
       where occurred_at >= ${from} and occurred_at < ${to} and id > ${last}
         and status in ('received', 'sent', 'delivered', 'undelivered') order by id limit ${PAGE}`,
    counted: inUsage('sms'),
  },
  {
    module: 'chat',
    kind: 'reply_not_counted',
    // An instant answer, or the line that a request was sent, never costs anything.
    uses: (from, to, last) => sql<Use>`
      select id, org_id, created_at as at from chat.messages
       where created_at >= ${from} and created_at < ${to} and id > ${last}
         and answered_by = 'ai' order by id limit ${PAGE}`,
    counted: inUsage('chat'),
  },
];

/** What happened from `from` until `to`. */
export async function checkUsage(db: Kysely<VoiceDatabase>, from: Date, to: Date): Promise<Looked> {
  const found: Finding[] = [];
  for (const source of SOURCES) {
    for (let last = ''; ; ) {
      const { uses, missing } = await withPlatform(db, async (tx) => {
        const { rows: uses } = await inModule(tx, source.module, (trx) => source.uses(from, to, last).execute(trx));
        if (uses.length === 0) return { uses, missing: [] };
        const missing = await scoped(tx, (trx) =>
          sql<{ id: string }>`
            select s.id from unnest(${uses.map((use) => use.id)}::text[], ${uses.map((use) => use.org_id)}::text[])
                   as s (id, org_id)
             where not ${source.counted}`.execute(trx),
        );
        return { uses, missing: missing.rows.map((row) => row.id) };
      });
      for (const use of uses.filter((one) => missing.includes(one.id))) {
        found.push({ kind: source.kind, subject: use.id, orgId: use.org_id, at: use.at, detail: {} });
      }
      const end = uses.at(-1);
      if (end === undefined || uses.length < PAGE) break;
      last = end.id;
    }
  }
  found.push(...(await freeWithoutReason(db, from, to)));
  return { found, since: from, unfinished: null };
}

/** Uses that cost nothing and don't say why. */
async function freeWithoutReason(db: Kysely<VoiceDatabase>, from: Date, to: Date): Promise<Finding[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.usage')
        .select(['id', 'org_id', 'at', 'kind', 'quantity', 'source_module', 'source_id'])
        .where('at', '>=', from)
        .where('at', '<', to)
        .where('revision', '=', 1)
        .where('quantity', '>', '0')
        .where('credits_milli', '=', '0')
        .where('absorbed_milli', '=', '0')
        .where('free_reason', 'is', null)
        .orderBy('id')
        .execute(),
    ),
  );
  return rows.map((row) => ({
    kind: 'free_without_reason',
    subject: row.id,
    orgId: row.org_id,
    at: row.at,
    detail: { use: row.kind, quantity: Number(row.quantity), source: `${row.source_module}:${row.source_id}` },
  }));
}
