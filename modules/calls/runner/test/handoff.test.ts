// PostgresCallHandoff against callHandoffContract (9.1 step 5, 4b; contracts Q258, Q260) on Postgres
// 18, then what the suite leaves to the implementation: a rollback takes a hand-over and its events
// back, an ended call isn't handed over, and one organization can't read another's events.

import type { OrgId, VoiceEvent } from '@devresponse/voice-contracts';
import { type CallHandoffDriver, callHandoffContract } from '@devresponse/voice-contracts/suites';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { PostgresCallHandoff } from '../src/handoff.ts';
import { asOrg, asPlatform, callId, clearCalls, ensureOrg, insertCall } from './helpers.ts';

const database = useTestDatabase();

function driver(): CallHandoffDriver {
  return {
    inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
    async createCall(tx) {
      const id = callId();
      await insertCall(tx, id);
      return id;
    },
    waiting: () =>
      asPlatform(database.db, async (db) => {
        const rows = await db
          .selectFrom('calls.state')
          .select(['org_id', 'call_id'])
          .where('holder', 'is', null)
          .where(sql<boolean>`epoch = 0`)
          .execute();
        return rows.map((row) => ({ orgId: row.org_id, callId: row.call_id }));
      }),
    delivered: (orgId: OrgId, call: string) =>
      asPlatform(database.db, async (db) => {
        const rows = await db
          .selectFrom('calls.engine_events')
          .select('event')
          .where('org_id', '=', orgId)
          .where('call_id', '=', call)
          .orderBy('seq')
          .execute();
        return rows.map((row) => row.event as VoiceEvent);
      }),
  };
}

callHandoffContract('PostgresCallHandoff', {
  create: async () => {
    await clearCalls(database);
    for (const org of ['org_handoff_a', 'org_handoff_b']) await ensureOrg(database, org);
    return { subject: new PostgresCallHandoff(), driver: driver() };
  },
});

describe('PostgresCallHandoff on its database', () => {
  const handoff = new PostgresCallHandoff();
  const said: VoiceEvent = { id: 'evt_1', at: 1_000, type: 'said', who: 'caller', text: 'Hello', final: true };

  beforeEach(async () => {
    await clearCalls(database);
    for (const org of ['org_a', 'org_b']) await ensureOrg(database, org);
  });

  it('a rollback takes the hand-over and the events back', async () => {
    const id = callId();
    await withOrg(database.db, 'org_a', (tx) => insertCall(tx, id));
    await withOrg(database.db, 'org_a', async (tx) => {
      await handoff.handOff(tx, id);
      await handoff.deliverEvents(tx, id, [said]);
      throw new Error('roll back');
    }).catch(() => undefined);
    expect(await driver().waiting()).toEqual([]);
    expect(await driver().delivered('org_a', id)).toEqual([]);
  });

  it('a call that has ended is not handed over', async () => {
    const id = callId();
    await withOrg(database.db, 'org_a', async (tx) => {
      await insertCall(tx, id);
      await inModule(tx, 'calls', (db) =>
        db.updateTable('calls.calls').set({ ended_at: new Date(), status: 'ended' }).where('id', '=', id).execute(),
      );
      await handoff.handOff(tx, id);
    });
    expect(await driver().waiting()).toEqual([]);
  });

  it("drops the engine's events for a call that has ended (review 13)", async () => {
    const id = callId();
    await withOrg(database.db, 'org_a', async (tx) => {
      await insertCall(tx, id);
      await inModule(tx, 'calls', (db) =>
        db.updateTable('calls.calls').set({ ended_at: new Date(), status: 'ended' }).where('id', '=', id).execute(),
      );
    });
    await withOrg(database.db, 'org_a', (tx) => handoff.deliverEvents(tx, id, [said]));
    expect(await driver().delivered('org_a', id)).toEqual([]);
  });

  it("numbers each call's events in delivery order, from 1, skipping repeats", async () => {
    const first = callId();
    const second = callId();
    const event = (id: string): VoiceEvent => ({ ...said, id });
    await withOrg(database.db, 'org_a', async (tx) => {
      await insertCall(tx, first);
      await insertCall(tx, second);
      await handoff.deliverEvents(tx, first, [event('e1'), event('e2')]);
      await handoff.deliverEvents(tx, second, [event('e1')]);
    });
    await withOrg(database.db, 'org_a', (tx) => handoff.deliverEvents(tx, first, [event('e2'), event('e3')]));
    const rows = await asOrg(database.db, 'org_a', (db) =>
      db
        .selectFrom('calls.engine_events')
        .select(['call_id', 'event_id', 'seq'])
        .orderBy('call_id')
        .orderBy('seq')
        .execute(),
    );
    expect(rows.filter((row) => row.call_id === first).map((row) => [row.event_id, row.seq])).toEqual([
      ['e1', '1'],
      ['e2', '2'],
      ['e3', '3'],
    ]);
    expect(rows.filter((row) => row.call_id === second).map((row) => [row.event_id, row.seq])).toEqual([['e1', '1']]);
  });

  it('one organization can\'t read or write another\'s webhook events (AGENTS.md "Tenant isolation")', async () => {
    const id = callId();
    await withOrg(database.db, 'org_a', async (tx) => {
      await insertCall(tx, id);
      await handoff.deliverEvents(tx, id, [said]);
    });
    const seen = await asOrg(database.db, 'org_b', (db) =>
      db.selectFrom('calls.engine_events').select('event_id').execute(),
    );
    expect(seen).toEqual([]);
    const written = await asOrg(database.db, 'org_b', (db) =>
      db
        .insertInto('calls.engine_events')
        .values({ org_id: 'org_a', call_id: id, event_id: 'evt_x', seq: '99', event: JSON.stringify(said) })
        .execute(),
    ).then(
      () => 'written',
      () => 'refused',
    );
    expect(written).toBe('refused');
    const states = await asOrg(database.db, 'org_b', (db) => db.selectFrom('calls.state').select('call_id').execute());
    expect(states).toEqual([]);
  });
});
