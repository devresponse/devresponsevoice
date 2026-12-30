// FakeBillingLimits against the BillingLimits contract suite, and the fake's own behaviour and test
// controls: its defaults, months that open by themselves unless held, and seeds that are checked.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { OrgTransaction } from '../src/common.ts';
import type { BillingCatalog } from '../src/domains/billing-catalog.ts';
import { FAKE_BILLING_CATALOG, planOnSale } from '../src/fakes/billing-catalog.ts';
import { FakeBillingLimits } from '../src/fakes/billing-limits.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type BillingLimitsDriver, billingLimitsContract } from '../src/suites/billing-limits.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-09T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
  }
}

function contractOn(catalog: BillingCatalog) {
  return {
    catalog,
    create: () => {
      const clock = new ManualClock();
      const limits = new FakeBillingLimits({ now: clock.now, catalog });
      const driver: BillingLimitsDriver = {
        inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
        setNow: (at) => clock.set(at),
        seedAccount: (orgId, seed) => {
          limits.holdCycle(orgId);
          limits.seedAccount(orgId, seed);
        },
      };
      return { subject: limits, driver };
    },
  };
}

billingLimitsContract('FakeBillingLimits', contractOn(FAKE_BILLING_CATALOG));

// The suite reads tiers and prices from the catalog, so another one passes it too.
const DEARER: BillingCatalog = structuredClone(FAKE_BILLING_CATALOG);
for (const rate of Object.values(DEARER.rates[0]?.events ?? {})) rate.milli += 700;
planOnSale(DEARER).credits = 90;
billingLimitsContract('FakeBillingLimits with other tiers and prices', contractOn(DEARER));

const ORG = 'org_a';
const TX: OrgTransaction = fakeOrgTransaction(ORG);

describe('FakeBillingLimits', () => {
  it('opens the next month by itself once the clock reaches it, unless the test holds it', async () => {
    const clock = new ManualClock();
    const limits = new FakeBillingLimits({ now: clock.now });
    limits.seedAccount(ORG, { state: 'free', remainingMilli: 0, usedMilli: 300_000 });
    limits.holdCycle(ORG);
    clock.set('2027-01-20T00:00:00Z');
    expect((await limits.counters(TX)).usedMilli).toBe(300_000);
    limits.holdCycle(ORG, false);
    expect(await limits.counters(TX)).toMatchObject({ usedMilli: 0, remainingMilli: 300_000 });
  });

  it('updateAccount changes the account and keeps the month and the calls in progress', async () => {
    const limits = new FakeBillingLimits();
    limits.seedAccount(ORG, { state: 'active' });
    await limits.clock(TX, { callId: 'call_1', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 30 });
    limits.updateAccount(ORG, { state: 'past_due' });
    expect(await limits.effect(TX)).toMatchObject({
      outbound: 'paused',
      graceEndsAt: new Date('2026-01-08T00:00:00Z'),
    });
    limits.updateAccount(ORG, { suspended: true });
    expect((await limits.effect(TX)).suspended).toBe(true);
    expect(limits.callsInProgress(ORG)).toMatchObject([{ callId: 'call_1', connectedSeconds: 30, heldMilli: 55_000 }]);
    expect(limits.heldKeys(ORG)).toEqual(['call:call_1']);
  });

  it('addCredits outlives the month, and the month’s own credits go first', async () => {
    const clock = new ManualClock();
    const limits = new FakeBillingLimits({ now: clock.now });
    limits.seedAccount(ORG, { state: 'free' });
    limits.addCredits(ORG, 50_000);
    clock.set('2027-01-20T00:00:00Z');
    expect((await limits.counters(TX)).remainingMilli).toBe(350_000);
  });

  it('checks what a test seeds', () => {
    const limits = new FakeBillingLimits();
    for (const seed of [
      () => limits.seedAccount(ORG, { state: 'gone' as never }),
      () => limits.seedAccount(ORG, { state: 'active', plan: 'platinum' }),
      () => limits.seedAccount(ORG, { state: 'free', usedMilli: -1 }),
      () => limits.seedAccount(ORG, { state: 'free', remainingMilli: 0.5 }),
      () => limits.seedAccount(ORG, { state: 'past_due', pastDueSince: new Date(Number.NaN) }),
      () =>
        limits.seedAccount(ORG, {
          state: 'free',
          cycleStart: new Date('2026-02-01'),
          cycleEnd: new Date('2026-01-01'),
        }),
    ]) {
      expect(seed).toThrow(TypeError);
    }
  });
});
