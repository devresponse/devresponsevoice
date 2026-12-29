// What the contract suite doesn't reach: the event every record sends, the transaction a record and
// its do-not-call entry share, the HMAC as stored and its move to the newest key, two additions of
// one number at once, and row-level security on the three tables (AGENTS.md "Tenant isolation").

import type { CallContext, OrgId } from '@devresponse/voice-contracts';
import { expectConcurrentTransactions } from '@devresponse/voice-contracts/suites';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { digestsOf } from '../src/keys.ts';
import { clearConsent, consentDriver, ensureOrg, type Harness, harness, seedContact, seedScrub } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_cons_service_a';
const ORG_B = 'org_cons_service_b';
const JANE = '+15145550141';
const JOHN = '+15145550142';
const NOW = new Date('2026-12-07T15:00:00Z');
const API = { kind: 'api', ref: 'usr_cons_service' } as const;
const STOP = {
  channel: 'voice',
  purpose: 'any',
  status: 'withdrawn',
  wording: 'Caller: "Stop calling me." Agent: "Understood."',
} as const;

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearConsent(database);
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  h = harness();
  h.clock.set(NOW);
});

function inbound(callId: string, phone: string | null, orgId: OrgId = ORG_A): CallContext {
  return { orgId, agentId: 'agt_cons', callId, direction: 'inbound', taskId: null, phone, keypad: true };
}

function asOrg<T>(orgId: OrgId, work: Parameters<typeof withOrg<T>>[2]): Promise<T> {
  return withOrg(database.db, orgId, work);
}

function doNotCallRows(orgId: OrgId) {
  return withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx.selectFrom('calls.do_not_call').selectAll().where('org_id', '=', orgId).execute(),
    ),
  );
}

describe('consent.changed', () => {
  it('every record sends consent.changed with the contact for its number, in the same transaction', async () => {
    const contactId = await seedContact(database, ORG_A, { phone: JANE, name: 'Jane Doe' });
    const output = await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_1', JANE), STOP));
    const record = await asOrg(ORG_A, (tx) =>
      h.consent.record(tx, {
        phone: JOHN,
        channel: 'sms',
        purpose: 'reminder',
        status: 'granted',
        source: API,
        wording: 'Signed form: "You may text me reminders."',
      }),
    );
    expect(h.events.forOrg(ORG_A).map((event) => [event.type, event.data])).toEqual([
      [
        'consent.changed',
        { consent_id: output.consent_id, contact_id: contactId, channel: 'voice', purpose: 'any', status: 'withdrawn' },
      ],
      [
        'consent.changed',
        { consent_id: record.id, contact_id: null, channel: 'sms', purpose: 'reminder', status: 'granted' },
      ],
    ]);
  });

  it('a STOP text delivered twice, one after the other or at once, is recorded once with one event (review 34)', async () => {
    const stop = {
      phone: JANE,
      channel: 'sms',
      purpose: 'any',
      status: 'withdrawn',
      source: { kind: 'message', ref: 'SM_stop_1' },
      wording: 'STOP',
    } as const;
    const first = await asOrg(ORG_A, (tx) => h.consent.record(tx, stop));
    const again = await asOrg(ORG_A, (tx) => h.consent.record(tx, stop));
    expect(again.id).toBe(first.id);
    // At once: the first delivery has recorded it and not committed yet when the second records it.
    const second = { ...stop, source: { kind: 'message', ref: 'SM_stop_2' } } as const;
    const driver = consentDriver(database, h);
    let recorded: () => void = () => undefined;
    const firstRecorded = new Promise<void>((resolve) => {
      recorded = resolve;
    });
    let commit: () => void = () => undefined;
    const mayCommit = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const one = driver.inTransaction(ORG_A, async (tx) => {
      await h.consent.record(tx, second);
      recorded();
      await mayCommit;
    });
    await firstRecorded;
    let twoDone = false;
    const two = driver
      .inTransaction(ORG_A, (tx) => h.consent.record(tx, second))
      .finally(() => {
        twoDone = true;
      });
    // Let the first commit once the second either finished or waits for a lock (never on a timer).
    for (;;) {
      if (twoDone) break;
      const waiting = await withPlatform(database.db, (tx) =>
        inModule(tx, 'calls', (trx) =>
          sql<{ n: number }>`select count(*)::int as n from pg_locks where not granted`.execute(trx),
        ),
      );
      if ((waiting.rows[0]?.n ?? 0) > 0) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    commit();
    await Promise.all([one, two]);
    const history = await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE));
    expect(history.map((r) => r.source.ref)).toEqual(['SM_stop_1', 'SM_stop_2']);
    expect(h.events.forOrg(ORG_A).filter((event) => event.type === 'consent.changed')).toHaveLength(2);
    // A call may say the same thing twice under one reference, and both are kept (grant, withdraw, grant).
    const call = inbound('call_cons_twice', JANE);
    await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, call, STOP));
    await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, call, STOP));
    expect((await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE))).length).toBe(4);
  });

  it('a refusal sends nothing, and adding or removing a do-not-call entry sends nothing', async () => {
    await expect(
      asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_2', null), STOP)),
    ).rejects.toThrow();
    await expect(
      asOrg(ORG_A, (tx) =>
        h.consent.record(tx, {
          phone: JANE,
          channel: 'voice',
          purpose: 'any',
          status: 'granted',
          source: API,
          wording: 'x',
        }),
      ),
    ).rejects.toThrow();
    await asOrg(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    expect(h.events.emitted).toEqual([]);
  });

  it('a record whose event fails is not appended, and neither is its do-not-call entry', async () => {
    h.events.failNext(new Error('events are down'));
    await expect(
      asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_3', JANE), STOP)),
    ).rejects.toThrow('events are down');
    expect(await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE))).toEqual([]);
    expect(await doNotCallRows(ORG_A)).toEqual([]);
  });
});

describe('the record as stored (core.consents)', () => {
  it('keeps the address, the source as source_module and source_id, and the contact with that number', async () => {
    const contactId = await seedContact(database, ORG_A, { phone: JANE, name: 'Jane Doe' });
    await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_10', JANE), STOP));
    await asOrg(ORG_A, (tx) =>
      h.consent.record(tx, {
        phone: JOHN,
        channel: 'sms',
        purpose: 'reminder',
        status: 'granted',
        source: API,
        wording: 'Yes',
      }),
    );
    const rows = await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (db) =>
        db
          .selectFrom('core.consents')
          .select(['address', 'channel', 'source_module', 'source_id', 'contact_id', 'in_writing'])
          .where('org_id', '=', ORG_A)
          .orderBy('seq')
          .execute(),
      ),
    );
    expect(rows).toEqual([
      {
        address: JANE,
        channel: 'voice',
        source_module: 'calls',
        source_id: 'call_cons_10',
        contact_id: contactId,
        in_writing: false,
      },
      { address: JOHN, channel: 'sms', source_module: 'api', source_id: API.ref, contact_id: null, in_writing: false },
    ]);
    const [entry] = await doNotCallRows(ORG_A);
    expect([entry?.source_module, entry?.source_id]).toEqual(['calls', 'call_cons_10']);
    expect((await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE)))[0]?.source).toEqual({
      kind: 'call',
      ref: 'call_cons_10',
    });
  });
});

describe('one transaction', () => {
  it('"stop calling me" and its do-not-call entry commit or roll back together (11.3; L-2)', async () => {
    await expect(
      asOrg(ORG_A, async (tx) => {
        await h.consent.recordFromCall(tx, inbound('call_cons_4', JANE), STOP);
        expect(await h.consent.doNotCall(tx, JANE)).not.toBeNull();
        throw new Error('the caller rolls back');
      }),
    ).rejects.toThrow('the caller rolls back');
    expect(await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE))).toEqual([]);
    expect(await asOrg(ORG_A, (tx) => h.consent.doNotCall(tx, JANE))).toBeNull();
  });
});

describe('the HMAC as stored', () => {
  it("stores HMAC-SHA-256 of the number under the newest key, with that key's kid", async () => {
    await asOrg(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    const [row] = await doNotCallRows(ORG_A);
    const [current] = digestsOf(h.keys, JANE);
    expect(row?.key_id).toBe('k1');
    expect(Buffer.from(row?.e164_hmac ?? []).equals(current?.hmac ?? Buffer.alloc(0))).toBe(true);
  });

  it('adding a number listed under an older key moves it to the newest key: one row, in one transaction (briefs Q39)', async () => {
    await asOrg(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    await asOrg(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JOHN, source: API }));
    h.rotate();
    h.clock.advance(60_000);
    await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_5', JANE), STOP));
    const rows = await doNotCallRows(ORG_A);
    expect(rows.map((row) => row.key_id).sort()).toEqual(['k1', 'k2']);
    const jane = digestsOf(h.keys, JANE)[0];
    const moved = rows.find((row) => row.key_id === 'k2');
    expect(Buffer.from(moved?.e164_hmac ?? []).equals(jane?.hmac ?? Buffer.alloc(0))).toBe(true);
    expect(moved?.source_module).toBe('calls');
    expect(moved?.source_id).toBe('call_cons_5');
    expect(await asOrg(ORG_A, (tx) => h.consent.doNotCall(tx, JOHN))).not.toBeNull();
  });

  it('a row under a key no longer in the list is not found (runbook: a key leaves only once no row names it)', async () => {
    await asOrg(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API }));
    h.rotate();
    h.keys.pop();
    expect(await asOrg(ORG_A, (tx) => h.consent.doNotCall(tx, JANE))).toBeNull();
  });
});

describe('at the same time', () => {
  it('two additions of one number at once end with one entry', async () => {
    const driver = consentDriver(database, h);
    await expectConcurrentTransactions(driver, ORG_A);
    await Promise.all([
      driver.inTransaction(ORG_A, (tx) => h.consent.addDoNotCall(tx, { phone: JANE, source: API })),
      driver.inTransaction(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_6', JANE), STOP)),
    ]);
    expect(await doNotCallRows(ORG_A)).toHaveLength(1);
  });
});

describe('row-level security (AGENTS.md "Tenant isolation")', () => {
  async function seedOrgA(): Promise<void> {
    await asOrg(ORG_A, (tx) => h.consent.recordFromCall(tx, inbound('call_cons_7', JANE), STOP));
    await seedScrub(database, h, ORG_A, JANE, { checkedAt: new Date(NOW.getTime() - 86_400_000), listed: true });
  }

  it("one organization reads none of another's consents, do-not-call entries or scrubs, even by a bare query", async () => {
    await seedOrgA();
    await asOrg(ORG_B, async (tx) => {
      await inModule(tx, 'core', async (db) => {
        expect(await db.selectFrom('core.consents').selectAll().execute()).toEqual([]);
      });
      await inModule(tx, 'calls', async (db) => {
        expect(await db.selectFrom('core.consents').selectAll().execute()).toEqual([]);
        expect(await db.selectFrom('calls.do_not_call').selectAll().execute()).toEqual([]);
        expect(await db.selectFrom('calls.dncl_scrubs').selectAll().execute()).toEqual([]);
      });
    });
  });

  it("one organization changes and deletes none of another's do-not-call entries or scrubs, and writes none in its name", async () => {
    await seedOrgA();
    await asOrg(ORG_B, (tx) =>
      inModule(tx, 'calls', async (db) => {
        const updated = await db.updateTable('calls.do_not_call').set({ source_id: 'usr_b' }).executeTakeFirst();
        expect(Number(updated.numUpdatedRows)).toBe(0);
        const deleted = await db.deleteFrom('calls.do_not_call').executeTakeFirst();
        expect(Number(deleted.numDeletedRows)).toBe(0);
        const scrubs = await db.deleteFrom('calls.dncl_scrubs').executeTakeFirst();
        expect(Number(scrubs.numDeletedRows)).toBe(0);
      }),
    );
    await expect(
      asOrg(ORG_B, (tx) =>
        inModule(tx, 'core', (db) =>
          db
            .insertInto('core.consents')
            .values({
              id: 'cns_cross',
              org_id: ORG_A,
              address: JOHN,
              channel: 'voice',
              purpose: 'survey',
              status: 'granted',
              source_module: 'api',
              source_id: 'x',
              wording: 'x',
              at: NOW,
            })
            .execute(),
        ),
      ),
    ).rejects.toThrow();
    expect(await asOrg(ORG_A, (tx) => h.consent.doNotCall(tx, JANE))).not.toBeNull();
  });

  it('consent records are append-only: an organization can neither change nor delete its own (8 consents)', async () => {
    await seedOrgA();
    await expect(
      asOrg(ORG_A, (tx) =>
        inModule(tx, 'core', (db) => db.updateTable('core.consents').set({ status: 'granted' }).execute()),
      ),
    ).rejects.toThrow();
    await expect(
      asOrg(ORG_A, (tx) => inModule(tx, 'core', (db) => db.deleteFrom('core.consents').execute())),
    ).rejects.toThrow();
    // The calls module, which runs this service, may read the records but never write them.
    await expect(
      asOrg(ORG_A, (tx) => inModule(tx, 'calls', (db) => db.deleteFrom('core.consents').execute())),
    ).rejects.toThrow();
    expect(await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE))).toHaveLength(1);
  });

  it('the platform may purge consent records, as the organization purge does', async () => {
    await seedOrgA();
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (db) => db.deleteFrom('core.consents').where('org_id', '=', ORG_A).execute()),
    );
    expect(await asOrg(ORG_A, (tx) => h.consent.history(tx, JANE))).toEqual([]);
  });
});
