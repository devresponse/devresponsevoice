// Telling AUTH which tier each organization is on (contracts Q284; docs/design/billing-design.md,
// sections 3 and 13): what is sent, when, and what happens when AUTH doesn't take it.

import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { Catalog, catalog } from '../src/catalog/catalog.ts';
import { jobs, sendPlanJob, sendPlansJob } from '../src/jobs.ts';
import { PLAN_RESEND_MS, PLAN_RETRY_MS, PLAN_UNKNOWN_RETRY_MS, plansToSend, sendPlan } from '../src/plan-roles.ts';
import { scoped } from '../src/tables.ts';
import {
  accountSeed,
  clearLimits,
  ensureOrg,
  type Harness,
  harness,
  managedFor,
  memoryLogger,
  seedAccount,
  servicesFor,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_plan_roles';
const OTHER = 'org_plan_roles_other';
const NOW = '2026-12-01T12:00:00Z';
const MINUTE = 60_000;

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
  h.clock.set(NOW);
});

const deps = () => ({ db: database.db, planRoles: h.planRoles, catalog, now: h.clock.now });
const send = () => sendPlan(deps(), ORG);
const due = (known: Catalog = catalog) => plansToSend(database.db, known, h.clock.now());
const later = (ms: number): void => h.clock.advance(ms);

async function pushRow() {
  return withOrg(database.db, ORG, (tx) =>
    scoped(tx, (db) =>
      db.selectFrom('billing.plan_pushes').selectAll().where('org_id', '=', ORG).executeTakeFirstOrThrow(),
    ),
  );
}

describe('what AUTH is sent', () => {
  it("holds the account's tier and its features", async () => {
    await seedAccount(database, ORG, accountSeed({ plan: 'starter' }));
    expect(await send()).toMatchObject({ outcome: 'taken', plan: 'starter@1' });
    const starter = catalog.onSale('starter');
    expect(h.planRoles.held(ORG)).toEqual({
      version: Date.parse(NOW),
      plan: { key: 'starter', version: 1, name: 'Starter', features: [...(starter?.features ?? [])] },
      endsAt: null,
    });
  });

  it('ends with a trial, a grace period and a canceled plan, and not with an ordinary renewal', async () => {
    const trialEndsAt = new Date('2026-12-08T09:00:00Z');
    await seedAccount(database, ORG, accountSeed({ state: 'trial', trialEndsAt }));
    await send();
    expect(h.planRoles.held(ORG)).toMatchObject({ plan: { key: 'pro' }, endsAt: trialEndsAt });

    await seedAccount(database, ORG, accountSeed());
    await send();
    expect(h.planRoles.held(ORG)).toMatchObject({ plan: { key: 'pro' }, endsAt: null });

    await seedAccount(
      database,
      ORG,
      accountSeed({ state: 'past_due', pastDueSince: new Date('2026-11-28T00:00:00Z') }),
    );
    await send();
    expect(h.planRoles.held(ORG)?.endsAt).toEqual(new Date('2026-12-05T00:00:00Z'));

    const paidUntil = new Date('2026-12-15T17:00:00Z');
    await seedAccount(database, ORG, accountSeed({ state: 'canceled', paidUntil }));
    await send();
    expect(h.planRoles.held(ORG)?.endsAt).toEqual(paidUntil);
  });

  it('is Free once the tier has run out, and for an account that never had one', async () => {
    await seedAccount(database, ORG, accountSeed({ state: 'trial', trialEndsAt: new Date('2026-11-30T00:00:00Z') }));
    await send();
    expect(h.planRoles.held(ORG)).toMatchObject({ plan: { key: 'free', features: [] }, endsAt: null });
    await seedAccount(database, OTHER, accountSeed({ state: 'free' }));
    await sendPlan(deps(), OTHER);
    expect(h.planRoles.held(OTHER)).toMatchObject({ plan: { key: 'free', features: [] }, endsAt: null });
  });

  it('is a tier of its own for a managed account without outbound, which shares no role with the others', async () => {
    const managed = managedFor(100);
    await seedAccount(database, ORG, accountSeed({ state: 'managed', managed, paidUntil: null }));
    await send();
    expect(h.planRoles.held(ORG)?.plan).toMatchObject({ key: 'enterprise', features: [...catalog.agreed.features] });

    await seedAccount(
      database,
      ORG,
      accountSeed({ state: 'managed', managed: { ...managed, outboundAllowed: false }, paidUntil: null }),
    );
    await send();
    const plan = h.planRoles.held(ORG)?.plan;
    expect(plan?.key).toBe('enterprise-no-outbound');
    expect(plan?.features).toContain('texts');
    expect(plan?.features).not.toContain('outbound');
    expect(plan?.features).not.toContain('campaigns');
  });
});

describe('when it is sent', () => {
  it('goes out for an account AUTH was never told about, then once a day', async () => {
    await ensureOrg(database, OTHER);
    await seedAccount(database, ORG, accountSeed());
    // An organization that never used Voice has no account, and nothing to say.
    expect(await due()).toEqual([ORG]);
    expect(await sendPlan(deps(), OTHER)).toEqual({ outcome: 'nothing' });
    await send();
    expect(await due()).toEqual([]);
    later(PLAN_RESEND_MS - 1);
    expect(await due()).toEqual([]);
    later(1);
    expect(await due()).toEqual([ORG]);
    // The same tier keeps its version, so AUTH changes nothing.
    await send();
    expect(h.planRoles.sent.map((sent) => sent.role.version)).toEqual([Date.parse(NOW), Date.parse(NOW)]);
    expect(await due()).toEqual([]);
  });

  it('goes out again when the account changes, with a version that grew', async () => {
    await seedAccount(database, ORG, accountSeed({ plan: 'starter' }));
    await send();
    await withPlatform(database.db, (tx) =>
      scoped(tx, (db) =>
        db.updateTable('billing.accounts').set({ plan_key: 'pro' }).where('org_id', '=', ORG).execute(),
      ),
    );
    expect(await due()).toEqual([ORG]);
    // Within the same millisecond, or with a clock set back.
    h.clock.set('2026-12-01T11:00:00Z');
    await send();
    expect(h.planRoles.held(ORG)).toMatchObject({ version: Date.parse(NOW) + 1, plan: { key: 'pro' } });
  });

  it('goes out when the tier runs out, and when a release brings another catalog', async () => {
    await seedAccount(database, ORG, accountSeed({ state: 'trial', trialEndsAt: new Date('2026-12-01T12:30:00Z') }));
    await send();
    later(29 * MINUTE);
    expect(await due()).toEqual([]);
    later(MINUTE);
    expect(await due()).toEqual([ORG]);
    await send();
    expect(h.planRoles.held(ORG)?.plan.key).toBe('free');
    expect(await due()).toEqual([]);
    const next = new Catalog({ ...catalog.file, trial: { ...catalog.file.trial, days: catalog.file.trial.days + 1 } });
    expect(await due(next)).toEqual([ORG]);
  });

  it('leaves out organizations that were deleted', async () => {
    await seedAccount(database, ORG, accountSeed());
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (db) =>
        db.updateTable('core.orgs').set({ kit_status: 'deleted' }).where('id', '=', ORG).execute(),
      ),
    );
    expect(await due()).toEqual([]);
  });
});

describe('when AUTH does not take it', () => {
  it('sends the same version every 5 minutes until it does', async () => {
    await seedAccount(database, ORG, accountSeed());
    h.planRoles.fail('timeout');
    for (const attempts of [1, 2]) {
      expect(await send()).toMatchObject({ outcome: 'failed', reason: 'timeout' });
      expect(await pushRow()).toMatchObject({ attempts, last_error: 'timeout', accepted_at: null });
      expect(await due()).toEqual([]);
      later(PLAN_RETRY_MS);
      expect(await due()).toEqual([ORG]);
    }
    h.planRoles.fail(null);
    expect(await send()).toMatchObject({ outcome: 'taken', version: Date.parse(NOW) });
    expect(await pushRow()).toMatchObject({ attempts: 0, last_error: null, accepted_at: h.clock.now() });
  });

  it('sends a tier again with a newer version when AUTH lacked a permission, which it may have since', async () => {
    await seedAccount(database, ORG, accountSeed());
    h.planRoles.setUnknownFeatures(['campaigns']);
    expect(await send()).toMatchObject({ outcome: 'taken', unknownFeatures: ['campaigns'] });
    expect(await due()).toEqual([]);
    h.planRoles.setUnknownFeatures([]);
    later(PLAN_RESEND_MS);
    expect(await due()).toEqual([ORG]);
    expect(await send()).toMatchObject({ outcome: 'taken', unknownFeatures: [], version: h.clock.now().getTime() });
    expect(h.planRoles.held(ORG)?.plan.features).toContain('campaigns');
    expect(await pushRow()).toMatchObject({ last_error: null });
  });

  it('waits an hour for an organization AUTH does not have', async () => {
    await seedAccount(database, ORG, accountSeed());
    h.planRoles.setKnown(ORG, false);
    expect(await send()).toMatchObject({ outcome: 'failed', reason: 'unknown_organization' });
    later(PLAN_UNKNOWN_RETRY_MS - 1);
    expect(await due()).toEqual([]);
    later(1);
    expect(await due()).toEqual([ORG]);
  });

  it('sends one past the version AUTH holds when Voice is behind, as after a restore', async () => {
    await seedAccount(database, ORG, accountSeed({ plan: 'starter' }));
    const ahead = Date.parse('2026-12-20T00:00:00Z');
    h.planRoles.hold(ORG, {
      version: ahead,
      plan: { key: 'pro', version: 1, name: 'Pro', features: ['campaigns'] },
      endsAt: null,
    });
    expect(await send()).toMatchObject({ outcome: 'behind' });
    expect(await due()).toEqual([ORG]);
    expect(await send()).toMatchObject({ outcome: 'taken', version: ahead + 1 });
    expect(h.planRoles.held(ORG)?.plan.key).toBe('starter');
    expect(await due()).toEqual([]);
  });
});

describe('billing.send_plans and billing.send_plan', () => {
  const context = <D>(name: string, data: D, sent: unknown[], logger = memoryLogger().logger) => ({
    id: 'job_plan_1',
    name,
    data,
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger,
    db: database.db as never,
    send: inModuleSend(async (definition: { name: string }, sentData: unknown, options?: { singletonKey?: string }) => {
      sent.push({ name: definition.name, data: sentData, key: options?.singletonKey });
      return 'sent';
    }) as never,
    services: servicesFor(database, h),
  });

  it('look every minute and send one job for each organization', async () => {
    expect(sendPlansJob.schedules?.[0]?.cron).toBe('* * * * *');
    expect(jobs).toContain(sendPlansJob);
    expect(jobs).toContain(sendPlanJob);
    await seedAccount(database, ORG, accountSeed());
    const sent: unknown[] = [];
    await sendPlansJob.run(context(sendPlansJob.name, {}, sent));
    expect(sent).toEqual([{ name: 'billing.send_plan', data: { orgId: ORG }, key: ORG }]);
    await sendPlanJob.run(context(sendPlanJob.name, { orgId: ORG }, []));
    expect(h.planRoles.held(ORG)?.plan.key).toBe('pro');
  });

  it('log what failed, and do not fail themselves', async () => {
    await seedAccount(database, ORG, accountSeed());
    h.planRoles.fail('http_403');
    const { logger, lines } = memoryLogger();
    await sendPlanJob.run(context(sendPlanJob.name, { orgId: ORG }, [], logger));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ msg: 'plan not taken by AUTH', plan: 'pro@1', reason: 'http_403' });
  });

  it('do nothing on a server without the client that may write plans', async () => {
    await seedAccount(database, ORG, accountSeed());
    h.planRoles.configured = false;
    const sent: unknown[] = [];
    await sendPlansJob.run(context(sendPlansJob.name, {}, sent));
    await sendPlanJob.run(context(sendPlanJob.name, { orgId: ORG }, []));
    expect(sent).toEqual([]);
    expect(h.planRoles.sent).toEqual([]);
    expect(await due()).toEqual([ORG]);
  });
});
