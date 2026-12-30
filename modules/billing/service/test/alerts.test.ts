// The allowance and cap alerts (14.5; contracts Q35, Q209, Q243): each event once per cycle, in the
// transaction of the count that caused it; the billing managers' email from a job, retried while the
// people lookup can't answer, and the operator alerted when nobody manages billing.

import type { CountableCallUsage, Mail, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeFailover, fakeBinding } from '@devresponse/voice-contracts/fakes';
import type { BillingLimitsAccountSeed, BillingLimitsPlanSeed } from '@devresponse/voice-contracts/suites';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { emailAlert, pendingAlerts } from '../src/alerts.ts';
import { emailAlertJob, emailAlertsJob, jobs } from '../src/jobs.ts';
import { ALERT_RAISED_EVENT } from '../src/service.ts';
import {
  clearLimits,
  type Harness,
  harness,
  memoryLogger,
  outboxEvents,
  seedAccount,
  servicesFor,
  silentLogger,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_alerts_a';

/** 10 minutes, 5 text segments, 5 transfers; no overage. */
const PLAN: BillingLimitsPlanSeed = { voiceMinutes: 10, textSegments: 5, transfers: 5, outbound: 'all', overage: null };

function seed(changes: Partial<BillingLimitsAccountSeed> = {}): BillingLimitsAccountSeed {
  return {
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
    ...changes,
  };
}

let n = 0;
function call(changes: Partial<CountableCallUsage> = {}): CountableCallUsage {
  n += 1;
  return {
    callId: `call_alert_${n}`,
    direction: 'inbound',
    paidBy: 'deployment',
    answered: true,
    rejected: false,
    billedSeconds: 60,
    transfersConnected: 0,
    ...changes,
  };
}

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
});

function run<T>(work: (tx: OrgTransaction) => Promise<T>, orgId: OrgId = ORG): Promise<T> {
  return database.driver.inTransaction(orgId, work);
}

describe('Allowance and cap events (14.5; contracts Q35)', () => {
  const cases: Array<{ name: string; seconds: number[]; events: string[] }> = [
    { name: 'below 80%: none', seconds: [470], events: [] },
    { name: 'at 80%: allowance_80', seconds: [480], events: ['billing.allowance_80'] },
    {
      name: 'at 100%: both, 80% first',
      seconds: [600],
      events: ['billing.allowance_80', 'billing.allowance_exhausted'],
    },
    {
      name: 'each once per cycle, however many counts cross it',
      seconds: [480, 60, 60, 60],
      events: ['billing.allowance_80', 'billing.allowance_exhausted'],
    },
  ];
  for (const { name, seconds, events } of cases) {
    it(`voice ${name}`, async () => {
      await seedAccount(database, ORG, seed());
      for (const billedSeconds of seconds) await run((tx) => h.limits.countCall(tx, call({ billedSeconds })));
      expect(h.events.forOrg(ORG).map((e) => e.type)).toEqual(events);
    });
  }

  it('carries the cycle, the allowance, and used and included in its unit (voice in seconds)', async () => {
    await seedAccount(database, ORG, seed());
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 490 })));
    expect(h.events.last?.data).toEqual({ cycle: '2026-11-15', allowance: 'voice', used: 490, included: 600 });
  });

  it('warns on text segments and transfers too', async () => {
    await seedAccount(database, ORG, seed());
    await run((tx) =>
      h.limits.countTextSegments(tx, { carrierMessageId: 'SM_alert_1', segments: 4, paidBy: 'deployment' }),
    );
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 5, transfersConnected: 5 })));
    expect(h.events.forOrg(ORG).map((e) => [e.type, (e.data as { allowance: string }).allowance])).toEqual([
      ['billing.allowance_80', 'text_segments'],
      ['billing.allowance_80', 'transfers'],
      ['billing.allowance_exhausted', 'transfers'],
    ]);
  });

  it('publishes the internal event (billing.alert.raised.v1) with the allowance kind, once per cycle and kind', async () => {
    await seedAccount(database, ORG, seed());
    await run((tx) =>
      h.limits.countTextSegments(tx, { carrierMessageId: 'SM_alert_event', segments: 4, paidBy: 'deployment' }),
    );
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 600 })));
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 60 })));
    const events = await outboxEvents(database, ALERT_RAISED_EVENT);
    expect(events.map((e) => [e.org_id, e.aggregate_type, e.payload.kind, e.payload.allowance])).toEqual([
      [ORG, 'billing_alert', 'text_segments_80', 'text_segments'],
      [ORG, 'billing_alert', 'voice_80', 'voice'],
      [ORG, 'billing_alert', 'voice_100', 'voice'],
    ]);
    const first = events[0];
    expect(first?.aggregate_id).toBe(first?.payload.alert_id as string);
    expect(first?.payload).toMatchObject({
      cycle_start: '2026-11-15T17:00:00.000Z',
      data: { cycle: '2026-11-15', allowance: 'text_segments', used: 4, included: 5 },
    });
  });

  it('own-key usage raises none (BL-7)', async () => {
    await seedAccount(database, ORG, seed());
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 900, paidBy: 'org' })));
    await run((tx) => h.limits.countTextSegments(tx, { carrierMessageId: 'SM_alert_2', segments: 9, paidBy: 'org' }));
    expect(h.events.forOrg(ORG)).toEqual([]);
  });

  it('an allowance of 0 raises none', async () => {
    await seedAccount(database, ORG, seed({ plan: { ...PLAN, textSegments: 0 } }));
    await run((tx) =>
      h.limits.countTextSegments(tx, { carrierMessageId: 'SM_alert_3', segments: 1, paidBy: 'deployment' }),
    );
    expect(h.events.forOrg(ORG)).toEqual([]);
  });

  it('a new cycle warns again', async () => {
    await seedAccount(database, ORG, seed());
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 500 })));
    h.clock.set('2026-12-15T17:00:00Z');
    await run((tx) => h.limits.rollCycle(tx));
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 500 })));
    expect(h.events.ofType('billing.allowance_80').map((e) => e.data.cycle)).toEqual(['2026-11-15', '2026-12-15']);
  });

  it('a count that rolls back leaves no alert behind', async () => {
    await seedAccount(database, ORG, seed());
    let failed = false;
    try {
      await run(async (tx) => {
        await h.limits.countCall(tx, call({ billedSeconds: 600 }));
        throw new Error('the caller fails after counting');
      });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect(await pendingAlerts(database.db)).toEqual([]);
  });
});

describe('The billing managers’ email (14.5; contracts Q209, Q243)', () => {
  async function raiseExhausted(): Promise<string> {
    await seedAccount(database, ORG, seed());
    await run((tx) => h.limits.countCall(tx, call({ billedSeconds: 600 })));
    const pending = await pendingAlerts(database.db);
    expect(pending.length).toBe(2);
    const exhausted = pending.find((alert) => alert.kind === 'voice_100');
    if (exhausted === undefined) throw new Error('no alert');
    return exhausted.id;
  }

  function deps(logger = silentLogger) {
    return {
      db: database.db,
      people: h.people,
      sendMail: (mail: Mail) => h.mailer.send(mail),
      logger,
      now: h.clock.now,
    };
  }

  it('goes to every billing manager, once, and marks the alert done', async () => {
    const alertId = await raiseExhausted();
    h.people.setPeople(ORG, 'billing_managers', [
      { userId: 'usr_bm_1', email: 'billing-one@example.com', name: 'One' },
      { userId: 'usr_bm_2', email: 'billing-two@example.com', name: null },
    ]);
    expect(await emailAlert(deps(), { orgId: ORG, alertId })).toBe('sent');
    expect(await emailAlert(deps(), { orgId: ORG, alertId })).toBe('already_done');
    expect(h.mailer.sent.length).toBe(1);
    const mail = h.mailer.sent[0];
    expect(mail?.to).toEqual(['billing-one@example.com', 'billing-two@example.com']);
    expect(mail?.tag).toBe('billing.allowance_exhausted');
    expect(mail?.subject).toBe('Your organization has used all of its voice minutes');
    expect((await pendingAlerts(database.db)).map((a) => a.id)).not.toContain(alertId);
  });

  it('alerts the operator when nobody manages billing, and is done', async () => {
    const alertId = await raiseExhausted();
    h.people.setPeople(ORG, 'billing_managers', []);
    const { logger, lines } = memoryLogger();
    expect(await emailAlert(deps(logger), { orgId: ORG, alertId })).toBe('no_billing_managers');
    expect(h.mailer.sent).toEqual([]);
    expect(lines.some((line) => line.level === 'error' && line.alert === 'billing')).toBe(true);
  });

  it("throws while the people lookup can't answer, so the job retries; the alert stays pending", async () => {
    const alertId = await raiseExhausted();
    h.people.setKitDown(true);
    let failed = false;
    try {
      await emailAlert(deps(), { orgId: ORG, alertId });
    } catch (error) {
      failed = (error as Error).name === 'PeopleLookupError';
    }
    expect(failed).toBe(true);
    expect((await pendingAlerts(database.db)).map((a) => a.id)).toContain(alertId);
  });

  it('throws when the email vendor fails, so the job retries', async () => {
    const alertId = await raiseExhausted();
    h.people.setPeople(ORG, 'billing_managers', [{ userId: 'usr_bm_1', email: 'billing-one@example.com', name: null }]);
    h.mailer.failNext('unavailable');
    let failed = false;
    try {
      await emailAlert(deps(), { orgId: ORG, alertId });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    expect((await pendingAlerts(database.db)).map((a) => a.id)).toContain(alertId);
  });

  it('the relay job sends one email job per pending alert, keyed by the alert; the email job sends it', async () => {
    await raiseExhausted();
    h.people.setPeople(ORG, 'billing_managers', [{ userId: 'usr_bm_1', email: 'billing-one@example.com', name: null }]);
    const sent: Array<{ name: string; data: { orgId: string; alertId: string }; key: string | undefined }> = [];
    // The email adapter is reached only through W1-FAIL's failover, which records each send (7.3).
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['fake'])],
      adapters: { email: { fake: () => h.mailer } },
      now: h.clock.now,
    });
    const failover = new FakeFailover({ lookup, now: h.clock.now });
    const services = servicesFor(database, h, { adapters: lookup });
    services.domains = { ...services.domains, failover };
    const context = <D>(name: string, data: D) => ({
      id: 'job_1',
      name,
      data,
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger: silentLogger,
      db: database.db as never,
      send: inModuleSend(
        async (
          definition: { name: string },
          data: { orgId: string; alertId: string },
          options?: { singletonKey?: string },
        ) => {
          sent.push({ name: definition.name, data, key: options?.singletonKey });
          return 'sent';
        },
      ) as never,
      services,
    });
    expect(emailAlertsJob.schedules?.length).toBe(1);
    await emailAlertsJob.run(context(emailAlertsJob.name, {}));
    expect(sent.length).toBe(2);
    expect(sent.every((s) => s.name === 'limits.email_alert' && s.key === s.data.alertId)).toBe(true);
    for (const { data } of sent) await emailAlertJob.run(context(emailAlertJob.name, data));
    expect(h.mailer.sent.map((m) => m.tag).sort()).toEqual(['billing.allowance_80', 'billing.allowance_exhausted']);
    expect(failover.recorder.samples.filter((sample) => sample.dependency === 'email').length).toBe(2);
    expect(await pendingAlerts(database.db)).toEqual([]);
    expect(jobs.map((job) => job.name)).toContain('limits.email_alerts');
  });
});
