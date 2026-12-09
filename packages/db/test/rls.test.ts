// The definition of done of F2 (design 20.5): one organization can't read another's rows (AGENTS.md,
// "Tenant isolation"), plus what withOrg and withPlatform promise (contracts Q24).

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { expectConcurrentTransactions } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { isOpenTransaction, orgDb, platformDb, withOrg, withPlatform } from '../src/transactions.ts';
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
  for (const [org, agent, contact, e164] of [
    [A, ids.agentA, ids.contactA, '+15145550100'],
    [B, ids.agentB, ids.contactB, '+15145550101'],
  ] as const) {
    await withOrg(database.db, org, async (tx) => {
      const db = orgDb(tx);
      await db.insertInto('agents').values({ id: agent, org_id: org, name: 'Front desk' }).execute();
      await db.insertInto('contacts').values({ id: contact, org_id: org, e164, name: 'Sam' }).execute();
    });
  }
  await withOrg(database.db, A, async (tx) => {
    const db = orgDb(tx);
    await db
      .insertInto('calls')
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
      .insertInto('call_turns')
      .values({ org_id: A, call_id: callA, seq: 0, speaker: 'caller', text: 'Hello', at_ms: 10 })
      .execute();
    await db
      .insertInto('events')
      .values({ org_id: A, type: 'call.started', payload: JSON.stringify({ call_id: callA }) })
      .execute();
  });
});

describe('tenant isolation (design 12; AGENTS.md)', () => {
  it("one organization can't read another's rows", async () => {
    const seen = await withOrg(database.db, B, async (tx) => {
      const db = orgDb(tx);
      return {
        contacts: await db.selectFrom('contacts').select('id').execute(),
        agents: await db.selectFrom('agents').select('id').execute(),
        calls: await db.selectFrom('calls').select('id').execute(),
        turns: await db.selectFrom('call_turns').select('seq').execute(),
        events: await db.selectFrom('events').select('id').execute(),
        orgs: await db.selectFrom('orgs').select('id').execute(),
      };
    });
    expect(seen).toEqual({
      contacts: [{ id: ids.contactB }],
      agents: [{ id: ids.agentB }],
      calls: [],
      turns: [],
      events: [],
      orgs: [{ id: B }],
    });
  });

  it("can't read another's row by its ID either", async () => {
    const row = await withOrg(database.db, B, (tx) =>
      orgDb(tx).selectFrom('contacts').selectAll().where('id', '=', ids.contactA).executeTakeFirst(),
    );
    expect(row).toBeUndefined();
  });

  it("can't change or delete another's rows: they don't exist for it", async () => {
    const result = await withOrg(database.db, B, async (tx) => {
      const db = orgDb(tx);
      const updated = await db
        .updateTable('contacts')
        .set({ name: 'Taken' })
        .where('id', '=', ids.contactA)
        .executeTakeFirst();
      const deleted = await db.deleteFrom('contacts').where('id', '=', ids.contactA).executeTakeFirst();
      return { updated: updated.numUpdatedRows, deleted: deleted.numDeletedRows };
    });
    expect(result).toEqual({ updated: 0n, deleted: 0n });
    const name = await withOrg(database.db, A, (tx) =>
      orgDb(tx).selectFrom('contacts').select('name').where('id', '=', ids.contactA).executeTakeFirstOrThrow(),
    );
    expect(name.name).toBe('Sam');
  });

  it("can't write a row for another organization", async () => {
    await expect(
      withOrg(database.db, B, (tx) =>
        orgDb(tx)
          .insertInto('contacts')
          .values({ id: newId('contact'), org_id: A, name: 'Planted' })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withOrg(database.db, B, (tx) =>
        orgDb(tx).updateTable('contacts').set({ org_id: A }).where('id', '=', ids.contactB).execute(),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("can't point a row at another organization's row", async () => {
    await expect(
      withOrg(database.db, B, (tx) =>
        orgDb(tx)
          .insertInto('calls')
          .values({
            id: newId('call'),
            org_id: B,
            agent_id: ids.agentA,
            direction: 'inbound',
            to_number: '+15145550199',
            engine: 'gpt-live',
            status: 'ringing',
          })
          .execute(),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('never creates or removes an organization, and never reaches platform tables', async () => {
    await expect(
      withOrg(database.db, B, (tx) =>
        orgDb(tx).insertInto('orgs').values({ id: 'org_c', name: 'C', timezone: 'UTC', locale: 'en' }).execute(),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(withOrg(database.db, B, (tx) => orgDb(tx).deleteFrom('orgs').execute())).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      withOrg(database.db, B, (tx) => orgDb(tx).selectFrom('vendor_bindings').selectAll().execute()),
    ).rejects.toThrow(/permission denied/);
  });

  it('keeps append-only tables append-only', async () => {
    await expect(
      withOrg(database.db, A, (tx) => orgDb(tx).updateTable('call_turns').set({ text: 'Changed' }).execute()),
    ).rejects.toThrow(/permission denied/);
    await expect(withOrg(database.db, A, (tx) => orgDb(tx).deleteFrom('events').execute())).rejects.toThrow(
      /permission denied/,
    );
  });

  it('refuses a query outside withOrg and withPlatform, even when the pool logs in as a superuser', async () => {
    await expect(database.db.selectFrom('contacts').select('id').execute()).rejects.toThrow(/permission denied/);
    await expect(database.db.deleteFrom('calls').execute()).rejects.toThrow(/permission denied/);
    const who = await sql<{ role: string }>`select current_user as role`.execute(database.db);
    expect(who.rows[0]?.role).toBe('voice_none');
  });

  it('shows voice_app nothing when no organization is set', async () => {
    const rows = await database.db.transaction().execute(async (trx) => {
      await sql`select set_config('role', 'voice_app', true)`.execute(trx);
      return trx.selectFrom('contacts').select('id').execute();
    });
    expect(rows).toEqual([]);
  });

  it('lets the platform see every organization', async () => {
    const orgs = await withPlatform(database.db, (tx) =>
      platformDb(tx).selectFrom('contacts').select('org_id').orderBy('org_id').execute(),
    );
    expect(orgs.map((r) => r.org_id)).toEqual([A, B]);
  });
});

describe('what an organization may change', () => {
  it('deletes a call for good, with its legs, turns, state and commands, keeping its usage', async () => {
    const call = newId('call');
    const number = newId('phoneNumber');
    await withOrg(database.db, A, async (tx) => {
      const db = orgDb(tx);
      await db
        .insertInto('phone_numbers')
        .values({
          id: number,
          org_id: A,
          e164: '+15145550150',
          carrier: 'twilio',
          carrier_number_id: 'PN1',
          credential_id: 'env:twilio',
        })
        .execute();
      await db
        .insertInto('calls')
        .values({
          id: call,
          org_id: A,
          agent_id: ids.agentA,
          direction: 'inbound',
          to_number: '+15145550150',
          phone_number_id: number,
          engine: 'gpt-live',
          status: 'ended',
        })
        .execute();
      await db
        .insertInto('call_attempt_legs')
        .values({ id: newId('callLeg'), org_id: A, call_id: call, seq: 1, route: 'A-oa-tw' })
        .execute();
      await db
        .insertInto('call_turns')
        .values({ org_id: A, call_id: call, seq: 0, speaker: 'agent', text: 'Hi', at_ms: 0 })
        .execute();
      await db.insertInto('call_state').values({ call_id: call, org_id: A }).execute();
      await db
        .insertInto('call_commands')
        .values({ id: newId('callCommand'), org_id: A, call_id: call, kind: 'end' })
        .execute();
      await db
        .insertInto('usage')
        .values({
          org_id: A,
          kind: 'voice_in_seconds',
          quantity: 30,
          call_id: call,
          vendor: 'gpt-live',
          paid_by: 'deployment',
        })
        .execute();
    });
    const left = await withOrg(database.db, A, async (tx) => {
      const db = orgDb(tx);
      await db.deleteFrom('phone_numbers').where('id', '=', number).execute();
      const kept = await db
        .selectFrom('calls')
        .select('phone_number_id')
        .where('id', '=', call)
        .executeTakeFirstOrThrow();
      const deleted = await db.deleteFrom('calls').where('id', '=', call).executeTakeFirst();
      const count = async (table: 'call_attempt_legs' | 'call_turns' | 'call_state' | 'call_commands') =>
        (await db.selectFrom(table).select('call_id').where('call_id', '=', call).execute()).length;
      return {
        numberCleared: kept.phone_number_id,
        deleted: deleted.numDeletedRows,
        legs: await count('call_attempt_legs'),
        turns: await count('call_turns'),
        state: await count('call_state'),
        commands: await count('call_commands'),
        usage: await db.selectFrom('usage').select(['call_id', 'quantity']).where('quantity', '=', '30').execute(),
      };
    });
    expect(left).toEqual({
      numberCleared: null,
      deleted: 1n,
      legs: 0,
      turns: 0,
      state: 0,
      commands: 0,
      usage: [{ call_id: null, quantity: '30' }],
    });
  });

  it('changes only its own settings on orgs', async () => {
    await withOrg(database.db, B, (tx) =>
      orgDb(tx)
        .updateTable('orgs')
        .set({ safety_net_mode: 'message', auto_callback: false })
        .where('id', '=', B)
        .execute(),
    );
    // Its outbound settings too (contracts Q252).
    await withOrg(database.db, B, (tx) =>
      orgDb(tx)
        .updateTable('orgs')
        .set({
          outbound_window: JSON.stringify({ weekdays: { start: '10:00', end: '17:00' }, weekends: null }),
          outbound_calls_at_once: 1,
          outbound_calls_per_day: 20,
          outbound_minutes_percent: 25,
          outbound_leave_voicemail: false,
        })
        .where('id', '=', B)
        .execute(),
    );
    for (const set of [
      { operator_suspended_at: null },
      { kit_status: 'active' as const },
      { kit_status_at: new Date() },
      { kit_synced_at: new Date() },
      { name: 'Renamed' },
    ]) {
      await expect(
        withOrg(database.db, B, (tx) => orgDb(tx).updateTable('orgs').set(set).where('id', '=', B).execute()),
      ).rejects.toThrow(/permission denied/);
    }
  });

  it('may record a deletion and update it, never delete it', async () => {
    const id = newId('deletion');
    await withOrg(database.db, A, async (tx) => {
      const db = orgDb(tx);
      await db
        .insertInto('deletions')
        .values({ id, org_id: A, subject: 'knowledge_document', subject_id: 'doc_1', actor: 'usr_1' })
        .execute();
      await db.updateTable('deletions').set({ status: 'failed' }).where('id', '=', id).execute();
    });
    await expect(
      withOrg(database.db, A, (tx) => orgDb(tx).deleteFrom('deletions').where('id', '=', id).execute()),
    ).rejects.toThrow(/permission denied/);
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
      withOrg(database.db, A, async (tx) => {
        await orgDb(tx).insertInto('contacts').values({ id, org_id: A }).execute();
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    const found = await withOrg(database.db, A, (tx) =>
      orgDb(tx).selectFrom('contacts').select('id').where('id', '=', id).execute(),
    );
    expect(found).toEqual([]);
  });

  it('leaves no role or organization on the pooled connection afterwards', async () => {
    await withOrg(database.db, A, async () => undefined);
    const after = await sql<{
      role: string;
      org: string | null;
    }>`select current_user as role, voice_current_org() as org`.execute(database.db);
    expect(after.rows[0]).toEqual({ role: 'voice_none', org: null });
  });

  it('runs calls made at the same time in transactions of their own (TransactionDriver)', async () => {
    await expectConcurrentTransactions(database.driver, A);
  });

  it('gives the driver the same isolation', async () => {
    const seen = await database.driver.inTransaction(B, (tx) =>
      orgDb(tx).selectFrom('contacts').select('id').execute(),
    );
    expect(seen).toEqual([{ id: ids.contactB }]);
  });
});
