// Tenant isolation of every table this package writes (AGENTS.md "Tenant isolation"; design 12): one
// organization never reads, changes or writes another's rows. Every statement runs as the calls
// module, as the package's own code does. The chat module's hand-offs are the chat package's to test.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { scoped } from '../src/db.ts';
import { clearMessages, ensureOrg, seedContact, startCall } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_messages_iso_a';
const ORG_B = 'org_messages_iso_b';
const CALL = 'call_messages_iso_a';
const TABLES = [
  'calls.callback_requests',
  'calls.voicemails',
  'calls.contact_pins',
  'calls.verifications',
  'calls.verified_contacts',
  'calls.verification_codes',
  'calls.staff_notices',
  'calls.code_messages',
] as const;

beforeAll(async () => {
  await database.ready();
  await clearMessages(database);
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  const contact = await seedContact(database, ORG_A, { phone: '+15145550141', name: 'Jane Doe' });
  await startCall(database, {
    orgId: ORG_A,
    agentId: `agt_${ORG_A}`,
    callId: CALL,
    direction: 'inbound',
    taskId: null,
    phone: '+15145550141',
    keypad: true,
  });
  await withOrg(database.db, ORG_A, (tx) =>
    scoped(tx, async (db) => {
      await db
        .insertInto('calls.callback_requests')
        .values({ id: 'msg_iso_a', org_id: ORG_A, call_id: CALL, body: 'Words.' })
        .execute();
      await db
        .insertInto('calls.voicemails')
        .values({ id: 'msg_iso_vm_a', org_id: ORG_A, source: 'safety_net', received_at: new Date() })
        .execute();
      await db
        .insertInto('calls.contact_pins')
        .values({ org_id: ORG_A, contact_id: contact, pin_hash: 'scrypt$x', set_by: 'usr_a' })
        .execute();
      await db
        .insertInto('calls.code_messages')
        .values({
          id: 'cdm_iso_a',
          org_id: ORG_A,
          reference: 'iso',
          channel: 'text',
          to_e164: '+15145550141',
          language: 'en',
          expires_at: new Date(),
        })
        .execute();
      await db.insertInto('calls.verifications').values({ org_id: ORG_A, call_id: CALL, attempts_left: 3 }).execute();
      await db
        .insertInto('calls.verified_contacts')
        .values({ org_id: ORG_A, call_id: CALL, contact_id: contact, method: 'pin', verified_at: new Date() })
        .execute();
      await db
        .insertInto('calls.verification_codes')
        .values({ org_id: ORG_A, contact_id: contact, call_id: CALL })
        .execute();
      await db.insertInto('calls.staff_notices').values({ org_id: ORG_A, call_id: CALL, outcome: 'waiting' }).execute();
    }),
  );
});

async function count(tx: OrgTransaction, table: (typeof TABLES)[number]): Promise<number> {
  const row = await scoped(tx, (db) =>
    sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(db),
  );
  return row.rows[0]?.n ?? -1;
}

describe('tenant isolation of the calls messages tables (12)', () => {
  for (const table of TABLES) {
    it(`${table}: the owner sees its row, another organization sees none and changes none`, async () => {
      expect(await withOrg(database.db, ORG_A, (tx) => count(tx, table))).toBe(1);
      expect(await withOrg(database.db, ORG_B, (tx) => count(tx, table))).toBe(0);
      const deleted = await withOrg(database.db, ORG_B, (tx) =>
        scoped(tx, (db) => sql`delete from ${sql.table(table)}`.execute(db)),
      );
      expect(Number(deleted.numAffectedRows ?? 0n)).toBe(0);
      expect(await withOrg(database.db, ORG_A, (tx) => count(tx, table))).toBe(1);
    });
  }

  it("refuses a row written under another organization's ID", async () => {
    const attempt = withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, (db) =>
        db
          .insertInto('calls.voicemails')
          .values({ id: 'msg_iso_forged', org_id: ORG_A, source: 'safety_net', received_at: new Date() })
          .execute(),
      ),
    );
    await expect(attempt).rejects.toThrow();
  });

  it('the calls role writes no table of another module', async () => {
    const attempt = withOrg(database.db, ORG_A, (tx) =>
      scoped(tx, (db) =>
        db
          // @ts-expect-error: a module's transaction is typed with its own tables and core's (ModuleTables)
          .insertInto('appointments.services')
          .values({ id: 'svc_iso_direct', org_id: ORG_A, name: 'Direct' })
          .execute(),
      ),
    );
    await expect(attempt).rejects.toThrow();
  });
});
