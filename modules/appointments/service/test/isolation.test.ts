// Tenant isolation of every table this package owns (AGENTS.md "Tenant isolation"; design 12): one
// organization never reads, changes or writes another's rows. The services' own isolation is in the
// contract suites. Every statement runs as the appointments module, as the package's own code does;
// the staff are the core module's (`core.staff`), written through core-staff.ts.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { addAvailabilityRule, addStaff } from '../src/availability.ts';
import { scoped } from '../src/db.ts';
import { clearAppointments, ensureOrg, harness, seedContact, seedService, startCall } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_appointments_iso_a';
const ORG_B = 'org_appointments_iso_b';
const TABLES = [
  'appointments.services',
  'appointments.availability_rules',
  'appointments.appointments',
  'appointments.change_requests',
  'appointments.tool_changes',
] as const;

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
  const service = await seedService(database, harness(), ORG_A, { name: 'Haircut', booking: 'book' });
  await withOrg(database.db, ORG_A, (tx) =>
    scoped(tx, async (db) => {
      const staff = await addStaff(tx, { name: 'Alex Martin' });
      await addAvailabilityRule(tx, { staffId: staff.id, weekday: 2, start: '09:00', end: '10:00' });
      await db
        .insertInto('appointments.appointments')
        .values({
          id: 'appt_iso_a',
          org_id: ORG_A,
          contact_id: contact,
          service_id: service,
          staff_id: staff.id,
          name: 'Jane Doe',
          starts_at: new Date('2026-12-08T14:00:00Z'),
          ends_at: new Date('2026-12-08T14:30:00Z'),
          status: 'booked',
          source_module: 'calls',
          source_id: 'call_iso_tables_a',
        })
        .execute();
      await db
        .insertInto('appointments.change_requests')
        .values({
          id: 'acr_iso_a',
          org_id: ORG_A,
          appointment_id: 'appt_iso_a',
          action: 'cancel',
          source_module: 'calls',
          source_id: 'call_iso_tables_a',
        })
        .execute();
      await db
        .insertInto('appointments.tool_changes')
        .values({
          org_id: ORG_A,
          source_module: 'calls',
          source_id: 'call_iso_tables_a',
          appointment_id: 'appt_iso_a',
          input_key: '["cancel",null,"request"]',
          version: '0',
          result: 'requested',
        })
        .execute();
    }),
  );
});

async function count(tx: OrgTransaction, table: (typeof TABLES)[number]): Promise<number> {
  const row = await scoped(tx, (db) =>
    sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(db),
  );
  return row.rows[0]?.n ?? -1;
}

describe('tenant isolation of the appointments tables (12)', () => {
  for (const table of TABLES) {
    it(`${table}: the owner sees its row, another organization sees none and changes none`, async () => {
      expect(await withOrg(database.db, ORG_A, (tx) => count(tx, table))).toBe(1);
      expect(await withOrg(database.db, ORG_B, (tx) => count(tx, table))).toBe(0);
      const updated = await withOrg(database.db, ORG_B, (tx) =>
        scoped(tx, (db) => sql`update ${sql.table(table)} set org_id = org_id`.execute(db)),
      );
      expect(Number(updated.numAffectedRows ?? 0n)).toBe(0);
    });
  }

  it("refuses a row written under another organization's ID", async () => {
    const attempt = withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, (db) =>
        db
          .insertInto('appointments.services')
          .values({ id: 'svc_iso_forged', org_id: ORG_A, name: 'Forged' })
          .execute(),
      ),
    );
    await expect(attempt).rejects.toThrow();
  });

  it("can't point a rule at another organization's staff member", async () => {
    const alex = await withOrg(database.db, ORG_A, (tx) =>
      scoped(tx, (db) => db.selectFrom('core.staff').select('id').executeTakeFirstOrThrow()),
    );
    const attempt = withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, () => addAvailabilityRule(tx, { staffId: alex.id, weekday: 2, start: '09:00', end: '10:00' })),
    );
    await expect(attempt).rejects.toThrow();
  });

  it('the appointments role writes no table of another module', async () => {
    const attempt = withOrg(database.db, ORG_A, (tx) =>
      scoped(tx, (db) =>
        db.insertInto('core.staff').values({ id: 'stf_iso_direct', org_id: ORG_A, name: 'Direct' }).execute(),
      ),
    );
    await expect(attempt).rejects.toThrow();
  });
});
