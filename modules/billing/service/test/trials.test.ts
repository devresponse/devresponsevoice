// The free trial and the enrolment behind it (docs/design/billing-design.md, sections 1 and 7; contracts
// Q285; QUESTIONS.md Q23): who may start one and when, what it gives, one per business whichever
// organization holds it, the operator's extra one, the reminders, and the way back to Free.

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import type { EnrolmentInput, KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeFailover, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition } from '@devresponse/voice-jobs';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EnrolmentService } from '../src/enrolments.ts';
import { emailNoticeJob, emailNoticesJob, trialJob, trialsJob } from '../src/jobs.ts';
import { pendingNotices } from '../src/notices.ts';
import { routes } from '../src/routes.ts';
import { LIMITS_CHANGED_EVENT } from '../src/service.ts';
import { scoped } from '../src/tables.ts';
import { trialsToLookAt } from '../src/trials.ts';
import {
  accountSeed,
  clearLimits,
  ensureOrg,
  type Harness,
  harness,
  managedFor,
  memoryLogger,
  outboxEvents,
  seedAccount,
  servicesFor,
  silentLogger,
  suspendOrg,
} from './helpers.ts';

type Json = Record<string, unknown>;

const database = useTestDatabase();
const ORG = 'org_trial_a';
const OTHER = 'org_trial_b';
const PRODUCT = 'org_directory';
const OPERATOR = 'org_devresponse';
const NOW = '2026-12-09T15:00:00.000Z';
const DAY_MS = 86_400_000;
const at = (days: number): string => new Date(Date.parse(NOW) + days * DAY_MS).toISOString();

function caller(userId: string, permissions: VoicePermission[], orgId: OrgId): KitCaller {
  return {
    userId,
    orgId,
    permissions,
    source: { kind: 'api_key', id: `key_${userId}` },
    tokenId: `tok_${userId}`,
    issuedAt: new Date(Date.parse(NOW) - 60_000),
    expiresAt: new Date(Date.parse(NOW) + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  owner: caller('usr_owner', ['voice.billing.manage'], ORG),
  reader: caller('usr_reader', ['voice.billing.read'], ORG),
  other: caller('usr_other', ['voice.billing.manage'], OTHER),
  operator: caller('usr_operator', ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'], OPERATOR),
};
const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

let h: Harness;
let enrolments: EnrolmentService;
let keys = 0;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, PRODUCT, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  h = harness();
  h.clock.set(NOW);
  enrolments = new EnrolmentService({ db: database.db, limits: h.limits });
});

async function call(method: string, path: string, token = 'owner', body?: unknown) {
  keys += 1;
  const { app } = createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: () => new Date(NOW),
    services: servicesFor(database, h),
  });
  const response = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(method === 'POST' ? { 'idempotency-key': `trial-${keys}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Json };
}

const account = async (token = 'owner'): Promise<Json> => (await call('GET', '/v1/billing/account', token)).body;
const startTrial = (token = 'owner') => call('POST', '/v1/billing/trial', token);
const message = (answer: { body: Json }) => answer.body.detail;

const enrolment = (changes: Partial<EnrolmentInput> = {}): EnrolmentInput => ({
  productOrgId: PRODUCT,
  business: 'biz_1',
  version: 1,
  claimFinalAt: null,
  ...changes,
});

/** Runs `every`, then `one` for each piece of work it sends, as the job runner does. Answers that work. */
async function runJobs<T>(every: JobDefinition, one: JobDefinition, logger = silentLogger): Promise<T[]> {
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('email', ['fake'])],
    adapters: { email: { fake: () => h.mailer } },
    now: h.clock.now,
  });
  const services = servicesFor(database, h, { adapters: lookup });
  services.domains = { ...services.domains, failover: new FakeFailover({ lookup, now: h.clock.now }) };
  const sent: T[] = [];
  const context = (name: string, data: unknown) =>
    ({
      id: 'job_1',
      name,
      data,
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger,
      db: database.db,
      send: async (definition: { name: string }, work: T) => {
        expect(definition.name).toBe(one.name);
        sent.push(work);
        return 'sent';
      },
      services,
    }) as never;
  await every.run(context(every.name, {}));
  for (const work of sent) await one.run(context(one.name, work));
  return sent;
}

/** What the hourly run does; answers the organizations it looked at. */
const lookAtTrials = async (): Promise<string[]> =>
  (await runJobs<{ orgId: string }>(trialsJob, trialJob)).map((work) => work.orgId);

const eventsOf = (org = ORG) => h.events.forOrg(org).map((event) => [event.type, event.data]);

describe('EnrolmentService', () => {
  it('opens the account on Free and offers the trial, and answers the same when repeated', async () => {
    const first = await enrolments.enrol(ORG, enrolment());
    expect(first).toEqual({
      orgId: ORG,
      business: 'biz_1',
      version: 1,
      claimFinalAt: null,
      state: 'free',
      plan: { key: 'free', name: 'Free', version: 1 },
      limits: { agents: 1, knowledge_mb: 5, phone_numbers: 0, directory_posts: 30 },
      trial: { status: 'available', availableFrom: null, endsAt: null },
    });
    expect(await enrolments.enrol(ORG, enrolment())).toEqual(first);
    expect(await enrolments.read(ORG, PRODUCT)).toEqual(first);
    expect(await enrolments.read(ORG, 'org_somebody_else')).toBeNull();
    expect(await enrolments.read(OTHER, PRODUCT)).toBeNull();
  });

  it('holds the trial until the claim is final, and takes only a newer version', async () => {
    const claimFinalAt = new Date(at(7));
    const waiting = await enrolments.enrol(ORG, enrolment({ claimFinalAt }));
    expect(waiting).toMatchObject({
      claimFinalAt,
      trial: { status: 'waiting', availableFrom: claimFinalAt, endsAt: null },
    });
    // The same version again changes nothing.
    expect(await enrolments.enrol(ORG, enrolment())).toEqual(waiting);
    // The claim became final sooner: somebody confirmed it.
    expect(await enrolments.enrol(ORG, enrolment({ version: 3 }))).toMatchObject({
      version: 3,
      claimFinalAt: null,
      trial: { status: 'available' },
    });
    // An older message that comes late doesn't hold it again.
    expect(await enrolments.enrol(ORG, enrolment({ version: 2, claimFinalAt }))).toMatchObject({
      version: 3,
      claimFinalAt: null,
    });
    // And the time by itself is enough.
    await enrolments.enrol(ORG, enrolment({ version: 4, claimFinalAt }));
    h.clock.set(at(7));
    expect(await enrolments.read(ORG, PRODUCT)).toMatchObject({ claimFinalAt: null, trial: { status: 'available' } });
  });

  it("refuses another product's organization, and another business for the same one", async () => {
    await enrolments.enrol(ORG, enrolment());
    await expect(enrolments.enrol(ORG, enrolment({ version: 2, productOrgId: OTHER }))).rejects.toThrow(
      'Another product enrolled this organization',
    );
    await expect(enrolments.enrol(ORG, enrolment({ version: 2, business: 'biz_2' }))).rejects.toThrow(
      'enrolled for another business',
    );
    expect(await enrolments.read(ORG, PRODUCT)).toMatchObject({ version: 1, business: 'biz_1' });
  });

  it('opens an account for organizations enrolled at the same moment, each once', async () => {
    const answers = await Promise.all([
      enrolments.enrol(ORG, enrolment()),
      enrolments.enrol(OTHER, enrolment({ business: 'biz_2' })),
    ]);
    expect(answers.map((answer) => [answer.orgId, answer.business])).toEqual([
      [ORG, 'biz_1'],
      [OTHER, 'biz_2'],
    ]);
  });
});

describe('POST /v1/billing/trial', () => {
  it('gives Pro and 500 credits for 14 days beside the credits of Free', async () => {
    expect(await account()).toMatchObject({ state: 'free', trial: { status: 'available' }, held_until: null });
    const { status, body } = await startTrial();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      state: 'trial',
      plan: { key: 'pro' },
      month_credits: 800,
      trial_ends_at: at(14),
      trial: { status: 'running', available_from: null, ends_at: at(14) },
      credits: {
        left: 800,
        by_kind: [
          { kind: 'trial', left: 500 },
          { kind: 'plan', left: 300 },
        ],
      },
    });
    expect(body.features).toContain('outbound');
    expect(eventsOf()).toEqual([
      ['billing.plan_changed', { plan: 'pro', previous_plan: 'free', interval: null, state: 'trial' }],
    ]);
    const changes = await outboxEvents(database, LIMITS_CHANGED_EVENT);
    expect(changes.at(-1)?.payload).toMatchObject({ change: 'trial_started', state: 'trial', outbound: 'all' });
  });

  it('needs voice.billing.manage, and starts once', async () => {
    expect((await startTrial('reader')).status).toBe(403);
    expect((await startTrial()).status).toBe(200);
    const again = await startTrial();
    expect([again.status, message(again)]).toEqual([409, 'This organization is on its trial already.']);
    expect(await account()).toMatchObject({ credits: { left: 800 } });
  });

  it('two people pressing at once start one', async () => {
    const answers = await Promise.all([startTrial(), startTrial(), startTrial()]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409, 409]);
    expect(await account()).toMatchObject({ credits: { left: 800 } });
  });

  it("waits for the business's claim", async () => {
    await enrolments.enrol(ORG, enrolment({ claimFinalAt: new Date(at(7)) }));
    expect(await account()).toMatchObject({
      held_until: at(7),
      trial: { status: 'waiting', available_from: at(7), ends_at: null },
    });
    const refused = await startTrial();
    expect([refused.status, message(refused)]).toEqual([
      409,
      "The free trial opens when this business's claim is final.",
    ]);
    h.clock.set(at(7));
    expect((await startTrial()).status).toBe(200);
  });

  it('goes to a business once, whichever organization holds it', async () => {
    // Enrolled for the same business: the first claim was lost, somebody else won it.
    await enrolments.enrol(ORG, enrolment());
    await enrolments.enrol(OTHER, enrolment());
    expect((await startTrial()).status).toBe(200);
    expect(await account('other')).toMatchObject({ state: 'free', trial: { status: 'used' } });
    const refused = await startTrial('other');
    expect([refused.status, message(refused)]).toEqual([
      409,
      'This business had its free trial. Choose a plan to go on.',
    ]);
    // Also one enrolled later.
    await clearEnrolment(OTHER);
    expect(await enrolments.enrol(OTHER, enrolment())).toMatchObject({ trial: { status: 'used' } });
  });

  it('stays for the organization the business is in now when its claim was lost in this one', async () => {
    await enrolments.enrol(ORG, enrolment({ claimFinalAt: new Date(at(7)) }));
    await enrolments.end(ORG, PRODUCT);
    h.clock.set(at(8));
    const lost = await startTrial();
    expect([lost.status, message(lost)]).toEqual([
      409,
      'The business left this organization, so nothing new can be started for it.',
    ]);
    expect((await account()).trial).toMatchObject({ status: 'unavailable' });
    const given = await call('POST', `/v1/ops/billing/accounts/${ORG}/trial`, 'operator', { reason: 'Pilot' });
    expect(given.status).toBe(409);
    await enrolments.enrol(OTHER, enrolment());
    expect((await startTrial('other')).status).toBe(200);
  });

  it('is refused while the organization is suspended, when its days would run unused', async () => {
    await suspendOrg(database, ORG);
    expect((await startTrial()).status).toBe(403);
    await suspendOrg(database, ORG, false);
    expect((await startTrial()).status).toBe(200);
  });

  it('is refused by the record itself when the other organization was never told', async () => {
    await enrolments.enrol(ORG, enrolment());
    expect((await startTrial()).status).toBe(200);
    // As if the process had died between the trial and telling the others.
    await enrolments.enrol(OTHER, enrolment({ business: 'biz_2' }));
    await withPlatform(database.db, (tx) =>
      scoped(tx, (db) =>
        db.updateTable('billing.enrolments').set({ business_ref: 'biz_1' }).where('org_id', '=', OTHER).execute(),
      ),
    );
    expect((await startTrial('other')).status).toBe(409);
    expect(await account('other')).toMatchObject({ state: 'free', trial: { status: 'used' }, credits: { left: 300 } });
  });

  it('has nothing to offer on a paid or an agreed tier', async () => {
    await seedAccount(database, ORG, accountSeed());
    expect(await account()).toMatchObject({ trial: { status: 'unavailable' } });
    expect((await startTrial()).status).toBe(409);
    await seedAccount(database, ORG, accountSeed({ state: 'managed', managed: managedFor(100), paidUntil: null }));
    expect((await startTrial()).status).toBe(409);
  });
});

async function clearEnrolment(org: OrgId): Promise<void> {
  await withPlatform(database.db, (tx) =>
    scoped(tx, (db) => db.deleteFrom('billing.enrolments').where('org_id', '=', org).execute()),
  );
}

describe('POST /v1/ops/billing/accounts/{org}/trial', () => {
  const path = `/v1/ops/billing/accounts/${ORG}/trial`;

  it('gives one more after the business had its own, with its own days and credits', async () => {
    await startTrial();
    expect((await call('POST', path, 'operator', { reason: 'Demo went wrong' })).status).toBe(409);
    h.clock.set(at(15));
    const given = await call('POST', path, 'operator', { reason: 'Demo went wrong', days: 5, credits: 100 });
    expect(given.status).toBe(200);
    expect(given.body).toMatchObject({ state: 'trial', plan_key: 'pro', trial_ends_at: at(20) });
    const rows = await withPlatform(database.db, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('billing.trials')
          .select(['credits_milli', 'started_by', 'given_reason', 'ended_at'])
          .where('org_id', '=', ORG)
          .orderBy('started_at')
          .execute(),
      ),
    );
    expect(rows).toEqual([
      { credits_milli: '500000', started_by: 'usr_owner', given_reason: null, ended_at: new Date(at(14)) },
      { credits_milli: '100000', started_by: 'usr_operator', given_reason: 'Demo went wrong', ended_at: null },
    ]);
  });

  it("leaves the business its own trial, and waits for the claim like the business's own", async () => {
    await enrolments.enrol(ORG, enrolment({ claimFinalAt: new Date(at(7)) }));
    expect((await call('POST', path, 'operator', { reason: 'Pilot' })).status).toBe(409);
    h.clock.set(at(7));
    expect((await call('POST', path, 'operator', { reason: 'Pilot', days: 1 })).status).toBe(200);
    h.clock.set(at(9));
    await lookAtTrials();
    expect(await account()).toMatchObject({ state: 'free', trial: { status: 'available' } });
  });

  it('counts with the gifts and the codes of 30 days towards what one operator gives alone', async () => {
    const gifts = `/v1/ops/billing/accounts/${ORG}/credits`;
    expect((await call('POST', path, 'operator', { reason: 'Pilot', days: 1, credits: 3_000 })).status).toBe(200);
    h.clock.set(at(2));
    await lookAtTrials();
    const again = await call('POST', path, 'operator', { reason: 'Pilot', days: 1, credits: 2_001 });
    expect([again.status, message(again)]).toEqual([
      403,
      'With these credits the organization would get more than 5000 in 30 days from one operator. Start the trial with fewer, and give the rest as credits, which a second operator approves.',
    ]);
    expect((await call('POST', gifts, 'operator', { credits: 2_001, reason: 'Pilot' })).body.status).toBe('waiting');
    expect((await call('POST', gifts, 'operator', { credits: 1_500, reason: 'Pilot' })).body.status).toBe('given');
    // The usual trial has 500.
    expect((await call('POST', path, 'operator', { reason: 'Pilot' })).status).toBe(200);
  });

  it("is an operator's, for an organization on Free", async () => {
    expect((await call('POST', path, 'owner', { reason: 'Me' })).status).toBe(403);
    await seedAccount(database, ORG, accountSeed());
    expect((await call('POST', path, 'operator', { reason: 'Pilot' })).status).toBe(409);
  });

  it('ends when an operator puts the organization on a managed plan', async () => {
    await startTrial();
    const managed = `/v1/ops/billing/accounts/${ORG}/managed`;
    const put = await call('PUT', managed, 'operator', {
      allowances: { voice_minutes: 0, text_segments: 0, transfers: 0, phone_numbers: 1, ai_credits: 1_000 },
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ state: 'managed', plan_key: 'enterprise', trial_ends_at: null });
    // The month brings what was agreed, beside what is left of the trial.
    expect(await account()).toMatchObject({ credits: { left: 1_500 }, trial: { status: 'used' } });
    expect(await lookAtTrials()).toEqual([]);
  });
});

describe('billing.trials', () => {
  it('reminds three days before the end and on the last day, once each, then moves the account to Free', async () => {
    await startTrial();
    expect(await lookAtTrials()).toEqual([]);
    h.clock.set(new Date(Date.parse(at(11)) + 60_000));
    expect(await lookAtTrials()).toEqual([ORG]);
    await lookAtTrials();
    h.clock.set(new Date(Date.parse(at(13)) + 60_000));
    await lookAtTrials();
    await lookAtTrials();
    const ending = ['billing.trial_ending', { ends_at: at(14) }];
    expect(eventsOf().slice(1)).toEqual([ending, ending]);
    const notices = await withPlatform(database.db, (tx) =>
      scoped(tx, (db) => db.selectFrom('billing.notices').select(['kind', 'data']).orderBy('created_at').execute()),
    );
    expect(notices).toEqual([
      { kind: 'trial_ending', data: { plan: 'Pro', ends_on: '2026-12-23' } },
      { kind: 'trial_last_day', data: { plan: 'Pro', ends_on: '2026-12-23' } },
    ]);

    h.clock.set(at(14));
    // Free's terms apply at once, also before the job comes by.
    expect(await account()).toMatchObject({ plan: { key: 'free' }, trial: { status: 'used' }, credits: { left: 300 } });
    expect(await trialsToLookAt(database.db, h.clock.now())).toEqual([ORG]);
    await lookAtTrials();
    expect(await account()).toMatchObject({ state: 'free', trial_ends_at: null, trial: { status: 'used' } });
    expect(eventsOf().at(-1)).toEqual([
      'billing.plan_changed',
      { plan: 'free', previous_plan: 'pro', interval: null, state: 'free' },
    ]);
    expect(await lookAtTrials()).toEqual([]);
    // What was left of the trial is written off in the history.
    const { body } = await call('GET', '/v1/billing/ledger?type=credits');
    expect((body.items as Json[]).map((line) => [line.type, line.credits])).toEqual([
      ['end', -500],
      ['grant', 500],
      ['grant', 300],
    ]);
  });

  it('sends no first reminder for a trial that is shorter than its days', async () => {
    await call('POST', `/v1/ops/billing/accounts/${ORG}/trial`, 'operator', { reason: 'Demo', days: 2 });
    await lookAtTrials();
    expect(await pendingNotices(database.db)).toEqual([]);
    h.clock.set(at(1));
    await lookAtTrials();
    expect((await pendingNotices(database.db)).map((notice) => notice.orgId)).toEqual([ORG]);
  });

  it('brings the credits of a Free month that started during the trial once it ends', async () => {
    await run(async (tx) => h.limits.snapshot(tx));
    h.clock.set(at(25));
    await startTrial();
    // The month turns on 9 January; the trial runs until 17 January.
    h.clock.set('2027-01-10T15:00:00Z');
    await run((tx) => h.limits.rollCycle(tx));
    expect(await account()).toMatchObject({ month_credits: 0, credits: { left: 500 } });
    h.clock.set(at(39));
    await lookAtTrials();
    expect(await account()).toMatchObject({ state: 'free', month_credits: 300, credits: { left: 300 } });
  });
});

const run = <T>(work: Parameters<typeof database.driver.inTransaction<T>>[1]): Promise<T> =>
  database.driver.inTransaction(ORG, work);

describe('billing.email_notices', () => {
  const email = (logger = silentLogger) => runJobs(emailNoticesJob, emailNoticeJob, logger);

  it('emails the billing managers once', async () => {
    await startTrial();
    h.clock.set(at(12));
    await lookAtTrials();
    h.people.setPeople(ORG, 'billing_managers', [{ userId: 'usr_owner', email: 'owner@example.com', name: null }]);
    await email();
    await email();
    const mails = h.mailer.sent;
    expect(mails.length).toBe(1);
    expect(mails[0]).toMatchObject({
      to: ['owner@example.com'],
      subject: 'Your Pro trial ends in three days',
      tag: 'billing.trial_ending',
    });
    expect(mails[0]?.text).toContain('ends on 2026-12-23');
    expect(await pendingNotices(database.db)).toEqual([]);
  });

  it('alerts the operator when nobody manages billing', async () => {
    await startTrial();
    h.clock.set(at(12));
    await lookAtTrials();
    h.people.setPeople(ORG, 'billing_managers', []);
    const { logger, lines } = memoryLogger();
    await email(logger);
    expect(h.mailer.sent).toEqual([]);
    expect(lines.some((line) => line.level === 'error' && line.alert === 'billing')).toBe(true);
    expect(await pendingNotices(database.db)).toEqual([]);
  });
});
