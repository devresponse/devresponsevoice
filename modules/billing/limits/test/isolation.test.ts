// Tenant isolation (AGENTS.md; design 12): one organization's counting, reservations, readings and
// alerts never touch another's, and its rows can't be read or written as another organization.

import type { BillingLimitsPlanSeed } from '@devresponse/voice-contracts/suites';
import { orgDb } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { LimitsTables } from '../src/tables.ts';
import { clearLimits, type Harness, harness, seedAccount } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_isolation_a';
const ORG_B = 'org_isolation_b';

const PLAN: BillingLimitsPlanSeed = { voiceMinutes: 10, textSegments: 5, transfers: 2, outbound: 'all', overage: null };

const TABLES = [
  'billing_accounts',
  'billing_periods',
  'billing_live_calls',
  'billing_counted_calls',
  'billing_text_counts',
  'billing_alerts',
] as const;

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
  for (const org of [ORG_A, ORG_B]) {
    await seedAccount(database, org, {
      state: 'managed',
      plan: PLAN,
      cycleStart: new Date('2026-11-15T17:00:00Z'),
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
      cap: null,
      pastDueSince: null,
      paidUntil: null,
      overageAllowed: false,
      suspended: false,
      used: {
        allowanceSeconds: 0,
        overageSeconds: 0,
        ownKeySeconds: 0,
        outboundSeconds: 0,
        textSegments: 0,
        ownKeyTextSegments: 0,
        transfers: 0,
      },
    });
  }
});

describe('BillingLimitsService: tenant isolation (AGENTS.md; 12)', () => {
  it("moves only its own organization's counters, calls and alerts, and can't see another's rows", async () => {
    const a = (work: Parameters<typeof database.driver.inTransaction>[1]) => database.driver.inTransaction(ORG_A, work);
    await a((tx) =>
      h.limits.reserveOutbound(tx, {
        callId: 'call_iso_1',
        taskId: 'task_iso_1',
        purpose: 'callback',
        paidBy: 'deployment',
      }),
    );
    await a((tx) =>
      h.limits.clock(tx, { callId: 'call_iso_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 30 }),
    );
    await a((tx) =>
      h.limits.countCall(tx, {
        callId: 'call_iso_3',
        direction: 'inbound',
        paidBy: 'deployment',
        answered: true,
        rejected: false,
        billedSeconds: 600,
        transfersConnected: 1,
      }),
    );
    await a((tx) =>
      h.limits.countTextSegments(tx, { carrierMessageId: 'SM_iso_1', segments: 5, paidBy: 'deployment' }),
    );

    // A used its whole allowance and raised its alerts; B is untouched.
    const counters = await database.driver.inTransaction(ORG_B, (tx) => h.limits.counters(tx));
    expect(counters).toMatchObject({ allowanceSeconds: 0, textSegments: 0, transfers: 0, heldOutboundSeconds: 0 });
    expect(h.events.forOrg(ORG_A).length).toBeGreaterThan(0);
    expect(h.events.forOrg(ORG_B)).toEqual([]);
    expect(
      await database.driver.inTransaction(ORG_B, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' })),
    ).toEqual({
      allowed: true,
      secondsLeft: 600,
    });

    // As B, none of A's rows are visible, in any of W1-LIM's tables.
    for (const table of TABLES) {
      const seen = await database.driver.inTransaction(ORG_B, (tx) =>
        orgDb<LimitsTables>(tx).selectFrom(table).select('org_id').where('org_id', '=', ORG_A).execute(),
      );
      expect({ table, rows: seen.length }).toEqual({ table, rows: 0 });
    }

    // Nor can B write a row as A, or change A's.
    let refused = false;
    try {
      await database.driver.inTransaction(ORG_B, (tx) =>
        orgDb<LimitsTables>(tx)
          .insertInto('billing_live_calls')
          .values({ org_id: ORG_A, call_id: 'call_iso_forged', direction: 'inbound', paid_by: 'deployment' })
          .execute(),
      );
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    const changed = await database.driver.inTransaction(ORG_B, (tx) =>
      orgDb<LimitsTables>(tx)
        .updateTable('billing_periods')
        .set({ used_seconds: 0 })
        .where('org_id', '=', ORG_A)
        .executeTakeFirst(),
    );
    expect(Number(changed.numUpdatedRows)).toBe(0);
    const stillA = await database.driver.inTransaction(ORG_A, (tx) => h.limits.counters(tx));
    expect(stillA.allowanceSeconds).toBe(600);
  });
});
