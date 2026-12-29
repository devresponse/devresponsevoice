// The orphan sweep (review item 16; runbook "A call no runner followed"), `calls.orphan_sweep`: a call
// that is live in its record but was never handed to the runners has no one to follow it, end it or
// count it. Call setup hands an inbound call over in the transaction that records its answer, and an
// Out-B bridge once the engine accepted it, so such a call is left only when that hand-over failed
// (call setup's `handoff_failed`), or when the process stopped between writing the row and handing it
// over. Every ORPHAN_SWEEP_EVERY, calls with no `ended_at` and no `calls.state` row that started more
// than ORPHAN_AFTER_MS ago (well past an answer, and past a carrier's dial timeout) are handed over:
// a `calls.state` row with no holder and a NOTIFY, as `handOff` writes. The runner that takes one
// follows it if its engine still has it, hangs it up at its limits as any other, and finishes its
// record when the engine has it no more, or when it was never placed (call.ts `#follow`; the ring
// deadline for an outbound leg). Runs as the calls module's platform role, across organizations.

import type { Services } from '@devresponse/voice-api-kit';
import { withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { HANDOFF_CHANNEL } from './handoff.ts';
import { scoped } from './tables.ts';

/** A live call with no runner older than this is an orphan: 2 minutes. */
export const ORPHAN_AFTER_MS = 120_000;
/** Calls handed over per statement, so no run holds many locks for long. */
export const ORPHAN_BATCH = 200;

/** Hands every orphaned call over to the runners; resolves to the calls handed over. */
export async function handOverOrphans(services: Pick<Services, 'db' | 'logger'>): Promise<string[]> {
  const handed: string[] = [];
  for (;;) {
    const batch = await withPlatform(services.db, (tx) =>
      scoped(tx, async (db) => {
        const { rows } = await sql<{ call_id: string; org_id: string }>`
          insert into calls.state (call_id, org_id)
          select c.id, c.org_id
            from calls.calls c
           where c.ended_at is null
             and c.started_at < now() - make_interval(secs => ${ORPHAN_AFTER_MS / 1000})
             and not exists (select 1 from calls.state s where s.call_id = c.id)
           order by c.started_at
           limit ${ORPHAN_BATCH}
          on conflict (call_id) do nothing
          returning call_id, org_id`.execute(db);
        if (rows.length > 0) await sql`select pg_notify(${HANDOFF_CHANNEL}, '')`.execute(db);
        return rows;
      }),
    );
    for (const row of batch) {
      services.logger.warn('a live call no runner followed was handed over', {
        org_id: row.org_id,
        call_id: row.call_id,
      });
      handed.push(row.call_id);
    }
    if (batch.length < ORPHAN_BATCH) return handed;
  }
}
