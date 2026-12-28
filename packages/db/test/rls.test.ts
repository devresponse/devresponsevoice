// Module and tenant isolation (db/README.md, "Roles"; AGENTS.md, "Tenant isolation"): one
// organization can't read another's rows, a module writes only its own schema and reads core, and
// what withOrg, withPlatform and inModule promise (contracts Q24).

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { expectConcurrentTransactions } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { consumeEvent, emit, type VoiceEvent } from '../src/outbox.ts';
import {
  currentModule,
  inModule,
  isOpenTransaction,
  orgDb,
  transactionOf,
  withOrg,
  withPlatform,
} from '../src/transactions.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const A = 'org_a';
const B = 'org_b';
const ids = { agentA: newId('agent'), agentB: newId('agent'), contactA: newId('contact'), contactB: newId('contact') };
const callA = newId('call');

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(A);
  await database.seedOrg(B);
  for (const [org, agent, contact] of [
    [A, ids.agentA, ids.contactA],
    [B, ids.agentB, ids.contactB],
  ] as const) {
    await withOrg(database.db, org, (tx) =>
      inModule(tx, 'core', async (db) => {
        await db.insertInto('core.agents').values({ id: agent, org_id: org, name: 'Front desk' }).execute();
        await db.insertInto('core.contacts').values({ id: contact, org_id: org, display_name: 'Sam' }).execute();
      }),
    );
  }
  await withOrg(database.db, A, (tx) =>
    inModule(tx, 'calls', async (db) => {
      await db
        .insertInto('calls.calls')
        .values({
          id: callA,
          org_id: A,
          agent_id: ids.agentA,
          direction: 'inbound',
          to_number: '+15145550199',
          engine: 'gpt-live',
          status: 'in_progress',
        })
        .execute();
      await db
        .insertInto('calls.turns')
        .values({ org_id: A, call_id: callA, seq: 0, speaker: 'caller', text: 'Hello', at_ms: 10 })
        .execute();
    }),
  );
});

describe('tenant isolation', () => {
  it("one organization can't read another's rows, in core or in a module", async () => {
    const seen = await withOrg(database.db, B, async (tx) => ({
      contacts: await inModule(tx, 'core', (db) => db.selectFrom('core.contacts').select('id').execute()),
      calls: await inModule(tx, 'calls', (db) => db.selectFrom('calls.calls').select('id').execute()),
      turns: await inModule(tx, 'calls', (db) => db.selectFrom('calls.turns').select('seq').execute()),
    }));
    expect(seen).toEqual({ contacts: [{ id: ids.contactB }], calls: [], turns: [] });
  });

  it("can't write a row for another organization", async () => {
    await expect(
      withOrg(database.db, B, (tx) =>
        inModule(tx, 'core', (db) =>
          db
            .insertInto('core.contacts')
            .values({ id: newId('contact'), org_id: A })
            .execute(),
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("can't change another organization's rows: they don't exist for it", async () => {
    const changed = await withOrg(database.db, B, (tx) =>
      inModule(tx, 'calls', (db) =>
        db.updateTable('calls.calls').set({ status: 'ended' }).where('id', '=', callA).executeTakeFirst(),
      ),
    );
    expect(changed.numUpdatedRows).toBe(0n);
  });

  it('keeps append-only tables append-only', async () => {
    await expect(
      withOrg(database.db, A, (tx) =>
        inModule(tx, 'calls', (db) => db.deleteFrom('calls.turns').where('call_id', '=', callA).execute()),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('lets the platform see every organization', async () => {
    const seen = await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (db) => db.selectFrom('core.orgs').select('id').orderBy('id').execute()),
    );
    expect(seen.map((r) => r.id).filter((id) => id === A || id === B)).toEqual([A, B]);
  });
});

describe('module isolation', () => {
  it('reads nothing outside a module: the transaction runs as voice_none', async () => {
    await expect(
      withOrg(database.db, A, (tx) => sql`select id from core.contacts`.execute(transactionOf(tx))),
    ).rejects.toThrow(/permission denied/);
  });

  it("lets a module read core, its own organization's rows only", async () => {
    const seen = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'calls', (db) => db.selectFrom('core.contacts').select('id').execute()),
    );
    expect(seen).toEqual([{ id: ids.contactA }]);
  });

  it('never lets another module write core', async () => {
    await expect(
      withOrg(database.db, A, (tx) =>
        inModule(tx, 'calls', (db) =>
          db.updateTable('core.contacts').set({ display_name: 'X' }).where('id', '=', ids.contactA).execute(),
        ),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("never lets a module read another module's schema", async () => {
    await expect(
      withOrg(database.db, A, (tx) =>
        inModule(tx, 'chat', (db) => db.selectFrom('calls.calls').select('id').execute()),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('nests: a module calling another stays one transaction and gets its role back', async () => {
    const roles = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'inbox', async (outer) => {
        const before = (await sql<{ r: string }>`select current_user as r`.execute(outer)).rows[0]?.r;
        const inner = await inModule(tx, 'calls', async (db) => {
          expect(currentModule(tx)).toBe('calls');
          return (await sql<{ r: string }>`select current_user as r`.execute(db)).rows[0]?.r;
        });
        const after = (await sql<{ r: string }>`select current_user as r`.execute(outer)).rows[0]?.r;
        return [before, inner, after, currentModule(tx)];
      }),
    );
    expect(roles).toEqual(['voice_inbox', 'voice_calls', 'voice_inbox', 'inbox']);
  });

  it('refuses two modules running side by side on one transaction', async () => {
    await expect(
      withOrg(database.db, A, (tx) =>
        Promise.all([
          inModule(tx, 'calls', () => new Promise((resolve) => setTimeout(resolve, 20))),
          (async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return inModule(tx, 'chat', async () => undefined);
          })(),
        ]),
      ),
    ).rejects.toThrow(/entered while calls runs/);
  });
});

describe('events (outbox and consumed_events)', () => {
  it('writes an event to the module outbox in the same transaction, and only its own types', async () => {
    const id = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'calls', (db) =>
        emit(tx, {
          type: 'calls.call.ended.v1',
          aggregateType: 'call',
          aggregateId: callA,
          aggregateVersion: 2,
          payload: { call_id: callA },
        }).then(async (eventId) => {
          const row = await db
            .selectFrom('calls.outbox')
            .select(['org_id', 'type'])
            .where('id', '=', eventId)
            .executeTakeFirst();
          expect(row).toEqual({ org_id: A, type: 'calls.call.ended.v1' });
          return eventId;
        }),
      ),
    );
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      withOrg(database.db, A, (tx) =>
        inModule(tx, 'calls', () =>
          emit(tx, { type: 'chat.x.y.v1', aggregateType: 'x', aggregateId: 'x', aggregateVersion: 1, payload: {} }),
        ),
      ),
    ).rejects.toThrow(/publishes only calls/);
    await expect(
      withOrg(database.db, A, (tx) =>
        emit(tx, { type: 'calls.x.y.v1', aggregateType: 'x', aggregateId: 'x', aggregateVersion: 1, payload: {} }),
      ),
    ).rejects.toThrow(/inside inModule/);
  });

  it('applies an event once per consumer', async () => {
    const event: VoiceEvent = {
      id: '019b0000-0000-7000-8000-000000000001',
      module: 'calls',
      orgId: A,
      type: 'calls.call.ended.v1',
      aggregateType: 'call',
      aggregateId: callA,
      aggregateVersion: 2,
      occurredAt: new Date().toISOString(),
      payload: { call_id: callA },
    };
    let runs = 0;
    const apply = () =>
      consumeEvent(database.db, 'inbox', 'test', event, (tx) =>
        inModule(tx, 'inbox', async () => {
          runs += 1;
        }),
      );
    expect(await apply()).toBe(true);
    expect(await apply()).toBe(false);
    expect(runs).toBe(1);
  });
});

describe('withOrg (contracts OrgTransaction, Q24)', () => {
  it('hands work a handle naming the organization, which works only while open', async () => {
    let kept: OrgTransaction | undefined;
    const orgId = await withOrg(database.db, A, async (tx) => {
      kept = tx;
      expect(isOpenTransaction(tx)).toBe(true);
      return tx.orgId;
    });
    expect(orgId).toBe(A);
    expect(isOpenTransaction(kept)).toBe(false);
    expect(() => orgDb(kept as OrgTransaction)).toThrow(/ended/);
  });

  it('refuses a handle it did not open', () => {
    expect(() => orgDb({ orgId: A } as OrgTransaction)).toThrow(/not a handle/);
  });

  it('refuses an ID that is not an organization ID', async () => {
    await expect(withOrg(database.db, '', async () => 1)).rejects.toThrow(TypeError);
  });

  it('commits when the work resolves and rolls back when it throws', async () => {
    const id = newId('contact');
    await expect(
      withOrg(database.db, A, (tx) =>
        inModule(tx, 'core', async (db) => {
          await db.insertInto('core.contacts').values({ id, org_id: A }).execute();
          throw new Error('stop');
        }),
      ),
    ).rejects.toThrow('stop');
    const found = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'core', (db) => db.selectFrom('core.contacts').select('id').where('id', '=', id).execute()),
    );
    expect(found).toEqual([]);
  });

  it('leaves no role or organization on the pooled connection afterwards', async () => {
    await withOrg(database.db, A, (tx) => inModule(tx, 'calls', async () => undefined));
    const after = await sql<{
      role: string;
      org: string | null;
    }>`select current_user as role, nullif(current_setting('voice.org_id', true), '') as org`.execute(database.db);
    expect(after.rows[0]).toEqual({ role: 'voice_none', org: null });
  });

  it('runs calls made at the same time in transactions of their own (TransactionDriver)', async () => {
    await expectConcurrentTransactions(database.driver, A);
  });
});
