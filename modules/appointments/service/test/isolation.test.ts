// Tenant isolation of every table this package adds (AGENTS.md "Tenant isolation"; design 12): one
// organization never reads, changes or writes another's rows. The services' own isolation is in the
// contract suites.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { orgDb, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import type { AppointmentTables } from '../src/tables.ts';
import { setContactPin } from '../src/verification.ts';
import { clearAppointments, ensureOrg, seedContact, startCall } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_appointments_iso_a';
const ORG_B = 'org_appointments_iso_b';
const TABLES = [
  'staff',
  'availability_rules',
  'appointments',
  'appointment_change_requests',
  'appointment_tool_changes',
  'messages',
  'contact_pins',
  'contact_text_codes',
  'call_verifications',
  'call_verified_contacts',
  'call_staff_emails',
] as const;
const APPEND_ONLY = new Set<string>(['appointment_change_requests', 'contact_text_codes']);

type Db = AppointmentTables & VoiceDatabase;

beforeAll(async () => {
  await database.ready();
  await clearAppointments(database);
  await ensureOrg(database, ORG_A);
  await ensureOrg(database, ORG_B);
  const contact = await seedContact(database, ORG_A, { phone: '+15145550141', name: 'Jane Doe' });
  await startCall(database, {
    orgId: ORG_A,
    agentId: `agt_${ORG_A}`,
    callId: 'call_iso_tables_a',
    direction: 'inbound',
    taskId: null,
    phone: '+15145550141',
    keypad: true,
  });
  await withOrg(database.db, ORG_A, async (tx) => {
    const staff = await addStaff(tx, { name: 'Alex Martin' });
    await addAvailabilityRule(tx, { staffId: staff.id, weekday: 2, start: '09:00', end: '10:00' });
    const db = orgDb<Db>(tx);
    await db
      .insertInto('appointments')
      .values({
        id: 'appt_iso_a',
        org_id: ORG_A,
        contact_id: contact,
        service_id: 'svc_iso',
        staff_id: staff.id,
        name: 'Jane Doe',
        starts_at: new Date('2026-12-08T14:00:00Z'),
        ends_at: new Date('2026-12-08T14:30:00Z'),
        status: 'booked',
        call_id: 'call_iso_tables_a',
      })
      .execute();
    await db
      .insertInto('appointment_change_requests')
      .values({
        id: 'acr_iso_a',
        org_id: ORG_A,
        appointment_id: 'appt_iso_a',
        action: 'cancel',
        call_id: 'call_iso_tables_a',
      })
      .execute();
    await db
      .insertInto('appointment_tool_changes')
      .values({
        org_id: ORG_A,
        call_id: 'call_iso_tables_a',
        appointment_id: 'appt_iso_a',
        input_key: '["cancel",null,"request"]',
        version: 0,
        result: 'requested',
      })
      .execute();
    await db
      .insertInto('messages')
      .values({
        id: 'msg_iso_a',
        org_id: ORG_A,
        call_id: 'call_iso_tables_a',
        from_number: '+15145550141',
        callback_number: '+15145550141',
        body: 'Please call me.',
        callback: 'not_requested',
      })
      .execute();
    await setContactPin(tx, { contactId: contact, pin: ['9', '7', '5', '3'].join(''), setBy: 'usr_staff', log2N: 10 });
    await db
      .insertInto('contact_text_codes')
      .values({ org_id: ORG_A, contact_id: contact, call_id: 'call_iso_tables_a' })
      .execute();
    await db
      .insertInto('call_verifications')
      .values({ org_id: ORG_A, call_id: 'call_iso_tables_a', attempts_left: 3 })
      .execute();
    await db
      .insertInto('call_verified_contacts')
      .values({
        org_id: ORG_A,
        call_id: 'call_iso_tables_a',
        contact_id: contact,
        method: 'pin',
        verified_at: new Date('2026-12-07T14:00:00Z'),
      })
      .execute();
    await db
      .insertInto('call_staff_emails')
      .values({ org_id: ORG_A, call_id: 'call_iso_tables_a', messages: 1, outcome: 'sent', sent_at: new Date() })
      .execute();
  });
});

async function count(tx: OrgTransaction, table: (typeof TABLES)[number]): Promise<number> {
  const row = await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(orgDb(tx));
  return row.rows[0]?.n ?? -1;
}

describe('tenant isolation of W1-APPT tables (12)', () => {
  for (const table of TABLES) {
    it(`${table}: the owner sees its row, another organization sees none and changes none`, async () => {
      expect(await withOrg(database.db, ORG_A, (tx) => count(tx, table))).toBe(1);
      expect(await withOrg(database.db, ORG_B, (tx) => count(tx, table))).toBe(0);
      if (!APPEND_ONLY.has(table)) {
        const updated = await withOrg(database.db, ORG_B, (tx) =>
          sql`update ${sql.table(table)} set org_id = org_id`.execute(orgDb(tx)),
        );
        expect(Number(updated.numAffectedRows ?? 0n)).toBe(0);
      }
    });
  }

  it("refuses a row written under another organization's ID", async () => {
    const attempt = withOrg(database.db, ORG_B, (tx) =>
      orgDb<Db>(tx).insertInto('staff').values({ id: 'stf_iso_forged', org_id: ORG_A, name: 'Forged' }).execute(),
    );
    await expect(attempt).rejects.toThrow();
  });

  it("can't point a rule at another organization's staff member", async () => {
    const alex = await withOrg(database.db, ORG_A, async (tx) =>
      orgDb<Db>(tx).selectFrom('staff').select('id').executeTakeFirstOrThrow(),
    );
    const attempt = withOrg(database.db, ORG_B, (tx) =>
      addAvailabilityRule(tx, { staffId: alex.id, weekday: 2, start: '09:00', end: '10:00' }),
    );
    await expect(attempt).rejects.toThrow();
  });
});
