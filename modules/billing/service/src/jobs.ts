// Billing's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `billing.apply_catalog`: every 5 minutes, copies this release's catalog into the database when the
//   last copy was of another one (catalog/apply.ts). A catalog that changes a sold version fails here,
//   and the job's errors alert an operator.
// - `limits.email_alerts`: every minute, sends one `limits.email_alert` per alert not yet emailed.
// - `limits.email_alert`: emails the organization's billing managers about one alert (alerts.ts);
//   retried while the people lookup or the email vendor can't answer (contracts Q243). At most one
//   waits or runs per alert (policy `exclusive`, keyed by the alert).
// - `limits.roll_cycles`: every 5 minutes, sends one `limits.roll_cycle` per organization whose
//   cycle has ended; `limits.roll_cycle` runs BillingLimits.rollCycle for it (contracts Q236). Until
//   W4-RATE's `billing.closeCycle` exists, this is what opens each organization's next cycle
//   (design 20.5, 14.8; review defect 38; QUESTIONS.md Q13).
// - `billing.send_plans`: every minute, sends one `billing.send_plan` per organization whose tier AUTH
//   may not know; `billing.send_plan` tells it (plan-roles.ts). Neither does anything on a server
//   without the client that may write plans.
// - `billing.trials`: every hour, sends one `billing.trial` per organization whose trial ended or ends
//   within three days; `billing.trial` sends the reminder or moves the account to Free (trials.ts).
// - `billing.promo_attempts`: every hour, deletes the tries of promo codes nothing counts any more
//   (promos/codes.ts).
// - `billing.payments`: every minute, sends one `billing.payment` per message, order or subscription to
//   look at; `billing.payment` reads the provider's record and settles it (payments/messages.ts).
// - `billing.plans_due`: every 10 minutes, sends one `billing.plan_due` per organization whose payment
//   is late, or whose canceled plan or plan at no charge ran out or is about to; `billing.plan_due`
//   reminds, moves the account to Free, or ends the subscription (payments/subscriptions.ts).
// - `billing.top_ups`: every minute, sends one `billing.top_up` per organization whose credits are below
//   the number its automatic top-up has; `billing.top_up` charges the card (payments/top-ups.ts).
// - `billing.payments_stuck`: every hour, pages an operator about payments that wait for them, or for a
//   provider that hasn't answered in an hour.
// - `billing.nightly_check`: every night, compares balances, uses, payments, prices and the tiers AUTH has,
//   and pages an operator while something doesn't agree (checks/run.ts).
// - `billing.email_notices`: every minute, sends one `billing.email_notice` per one-time email not sent
//   yet (notices.ts).

import { domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import type { Logger } from '@devresponse/voice-core';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { emailAlert, pendingAlerts, type TellManagersDeps } from './alerts.ts';
import { ensureCatalog } from './catalog/apply.ts';
import { catalog } from './catalog/catalog.ts';
import { topUpsPaused } from './checks/findings.ts';
import { runChecks } from './checks/run.ts';
import { limitsOf } from './context.ts';
import { forgetHolds } from './credits/ledger.ts';
import { emailNotice, pendingNotices } from './notices.ts';
import { paymentDeps } from './payments/deps.ts';
import { lookAtWork, PaymentWorkSchema, paymentsDue, paymentsStuck, workKey } from './payments/messages.ts';
import { lookAtPlan, plansDue } from './payments/subscriptions.ts';
import { topUp, topUpsDue } from './payments/top-ups.ts';
import { plansToSend, sendPlan } from './plan-roles.ts';
import { forgetAttempts } from './promos/codes.ts';
import { scoped } from './tables.ts';
import { lookAtTrial, trialsToLookAt } from './trials.ts';

/** How a job tells an organization's billing managers something. */
function tellWith(services: Services, logger: Logger): TellManagersDeps {
  return {
    people: domain(services, 'people'),
    // Through failover, so each send records its outcome and the email fallback can switch on its own (7.3).
    sendMail: (mail) => domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail)),
    logger,
  };
}

export const emailAlertJob = defineJob({
  name: 'limits.email_alert',
  data: z.strictObject({ orgId: z.string().min(1), alertId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await emailAlert(
      { db: services.db, now: services.now, ...tellWith(services, job.logger) },
      job.data,
    );
    job.logger.info('billing alert email', { alert_id: job.data.alertId, outcome });
  },
});

export const emailAlertsJob = defineJob({
  name: 'limits.email_alerts',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const pending = await pendingAlerts(job.db);
    for (const alert of pending) {
      await job.send(emailAlertJob, { orgId: alert.orgId, alertId: alert.id }, { singletonKey: alert.id });
    }
    if (pending.length > 0) job.logger.info('billing alerts sent for their email', { count: pending.length });
  },
});

// The cycle roll-over (contracts Q236) -------------------------------------------------------------

/** The most organizations one run of `limits.roll_cycles` sends; the rest wait for the next run. */
export const ROLLS_PER_RUN = 1_000;

/** The organizations whose cycle has ended by `now`, oldest end first (as the platform). */
export async function endedCycles(
  db: Parameters<typeof withPlatform>[0],
  now: Date,
  limit = ROLLS_PER_RUN,
): Promise<string[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.accounts')
        .select('org_id')
        .where('cycle_end', '<=', now)
        .orderBy('cycle_end')
        .orderBy('org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

export const rollCycleJob = defineJob({
  name: 'limits.roll_cycle',
  data: z.strictObject({ orgId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  timeoutSeconds: 60,
  async run(job) {
    const services = jobServices(job);
    const counters = await withOrg(job.db, job.data.orgId, (tx) => domain(services, 'limits').rollCycle(tx));
    job.logger.info('billing cycle rolled over', { cycle_start: counters.cycleStart.toISOString() });
  },
});

export const rollCyclesJob = defineJob({
  name: 'limits.roll_cycles',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 300,
  // Every 5 minutes: an ended cycle is rolled over within minutes (BillingLimits.rollCycle).
  schedules: [{ cron: '*/5 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const due = await endedCycles(job.db, jobServices(job).now());
    for (const orgId of due) await job.send(rollCycleJob, { orgId }, { singletonKey: orgId });
    if (due.length > 0) job.logger.info('billing cycles sent to roll over', { count: due.length });
  },
});

export const applyCatalogJob = defineJob({
  name: 'billing.apply_catalog',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 60,
  schedules: [{ cron: '*/5 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const outcome = await ensureCatalog(job.db, catalog, jobServices(job).now());
    if (outcome === 'applied') job.logger.info('billing catalog applied', { file_hash: catalog.hash });
  },
});

// The tier as a role in AUTH (contracts Q284) -------------------------------------------------------

export const sendPlanJob = defineJob({
  name: 'billing.send_plan',
  data: z.strictObject({ orgId: z.string().min(1) }),
  policy: 'exclusive',
  // AUTH not answering doesn't fail the job: `billing.send_plans` sends the organization again.
  retry: { limit: 3, delaySeconds: 30, backoff: true, maxDelaySeconds: 300 },
  timeoutSeconds: 60,
  async run(job) {
    const services = jobServices(job);
    const { orgId } = job.data;
    const answer = await sendPlan(
      { db: job.db, planRoles: domain(services, 'planRoles'), catalog, now: services.now },
      orgId,
    );
    if (answer.outcome === 'nothing') return;
    const log = { outcome: answer.outcome, plan: answer.plan, version: answer.version };
    if (answer.outcome === 'failed') job.logger.warn('plan not taken by AUTH', { ...log, reason: answer.reason });
    else if (answer.unknownFeatures.length > 0) {
      job.logger.warn('plan taken by AUTH, which has no permission for some features', {
        ...log,
        features: answer.unknownFeatures,
      });
    } else job.logger.info('plan taken by AUTH', log);
  },
});

export const sendPlansJob = defineJob({
  name: 'billing.send_plans',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const services = jobServices(job);
    if (!domain(services, 'planRoles').configured) return;
    const due = await plansToSend(job.db, catalog, services.now());
    for (const orgId of due) await job.send(sendPlanJob, { orgId }, { singletonKey: orgId });
    if (due.length > 0) job.logger.info('plans sent for AUTH', { count: due.length });
  },
});

// Trials, and the emails sent once -----------------------------------------------------------------

export const trialJob = defineJob({
  name: 'billing.trial',
  data: z.strictObject({ orgId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 5, delaySeconds: 30, backoff: true, maxDelaySeconds: 600 },
  timeoutSeconds: 60,
  async run(job) {
    const services = jobServices(job);
    const deps = { limits: limitsOf(services), events: domain(services, 'events') };
    const outcome = await withOrg(job.db, job.data.orgId, (tx) => lookAtTrial(deps, tx));
    if (outcome !== 'nothing') job.logger.info('free trial', { outcome });
  },
});

export const trialsJob = defineJob({
  name: 'billing.trials',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '10 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const due = await trialsToLookAt(job.db, jobServices(job).now());
    for (const orgId of due) await job.send(trialJob, { orgId }, { singletonKey: orgId });
    if (due.length > 0) job.logger.info('free trials sent to look at', { count: due.length });
  },
});

/** Deletes what nothing counts any more: tries of promo codes, and holds on credits that ran out. */
export const promoAttemptsJob = defineJob({
  name: 'billing.promo_attempts',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 60,
  schedules: [{ cron: '40 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const now = jobServices(job).now();
    await forgetAttempts(job.db, now);
    await withPlatform(job.db, (tx) => scoped(tx, (db) => forgetHolds(db, now)));
  },
});

// Payments ------------------------------------------------------------------------------------------

export const paymentJob = defineJob({
  name: 'billing.payment',
  data: PaymentWorkSchema,
  policy: 'exclusive',
  // A provider that doesn't answer doesn't fail the job: `billing.payments` sends the work again.
  retry: { limit: 3, delaySeconds: 30, backoff: true, maxDelaySeconds: 300 },
  timeoutSeconds: 120,
  async run(job) {
    const outcome = await lookAtWork(paymentDeps(jobServices(job), job.logger), job.data);
    if (outcome !== 'waits' && outcome !== 'gone') {
      job.logger.info('payment work', { about: job.data.kind, id: job.data.id, outcome });
    }
  },
});

export const paymentsJob = defineJob({
  name: 'billing.payments',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const due = await paymentsDue(job.db, jobServices(job).now());
    for (const work of due) await job.send(paymentJob, work, { singletonKey: workKey(work) });
  },
});

export const planDueJob = defineJob({
  name: 'billing.plan_due',
  data: z.strictObject({ orgId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 60, backoff: true, maxDelaySeconds: 300 },
  timeoutSeconds: 120,
  async run(job) {
    const outcome = await lookAtPlan(paymentDeps(jobServices(job), job.logger), job.data.orgId);
    if (outcome !== 'nothing') job.logger.info('paid plan', { outcome });
  },
});

export const plansDueJob = defineJob({
  name: 'billing.plans_due',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '*/10 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const due = await plansDue(job.db, jobServices(job).now());
    for (const orgId of due) await job.send(planDueJob, { orgId }, { singletonKey: orgId });
  },
});

export const topUpJob = defineJob({
  name: 'billing.top_up',
  data: z.strictObject({ orgId: z.string().min(1) }),
  policy: 'exclusive',
  // The order it writes blocks another charge, and `billing.payments` finds out what became of it.
  retry: { limit: 0 },
  timeoutSeconds: 120,
  async run(job) {
    const outcome = await topUp(paymentDeps(jobServices(job), job.logger), job.data.orgId);
    if (outcome !== 'nothing' && outcome !== 'rests') job.logger.info('automatic top-up', { outcome });
  },
});

export const topUpsJob = defineJob({
  name: 'billing.top_ups',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const due = await topUpsDue(job.db, jobServices(job).now());
    if (due.length > 0 && (await topUpsPaused(job.db))) {
      job.logger.warn('automatic top-ups wait for an operator: the nightly check found a mismatch', {
        count: due.length,
      });
      return;
    }
    for (const orgId of due) await job.send(topUpJob, { orgId }, { singletonKey: orgId });
  },
});

export const paymentsStuckJob = defineJob({
  name: 'billing.payments_stuck',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 60,
  schedules: [{ cron: '20 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const stuck = await paymentsStuck(job.db, jobServices(job).now());
    if (Object.values(stuck).every((count) => count === 0)) return;
    job.logger.error('payments wait for an operator or for a provider', { alert: 'billing', ...stuck });
  },
});

export const nightlyCheckJob = defineJob({
  name: 'billing.nightly_check',
  data: z.strictObject({ by: z.string().min(1).nullable() }),
  policy: 'exclusive',
  // A provider that doesn't answer fails it, after what the other checks found is written down.
  retry: { limit: 2, delaySeconds: 900 },
  timeoutSeconds: 3_600,
  // 5:30 in Toronto in winter: after the backups, before anybody works.
  schedules: [{ cron: '30 10 * * *', tz: 'UTC', data: { by: null } }],
  async run(job) {
    const services = jobServices(job);
    const { db, adapters, now } = services;
    const planRoles = domain(services, 'planRoles');
    await runChecks({ db, adapters, catalog, planRoles, now, logger: job.logger }, job.data.by);
  },
});

export const emailNoticeJob = defineJob({
  name: 'billing.email_notice',
  data: z.strictObject({ orgId: z.string().min(1), noticeId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await emailNotice(
      { db: services.db, now: services.now, ...tellWith(services, job.logger) },
      job.data,
    );
    job.logger.info('billing notice email', { notice_id: job.data.noticeId, outcome });
  },
});

export const emailNoticesJob = defineJob({
  name: 'billing.email_notices',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const pending = await pendingNotices(job.db);
    for (const { id, orgId } of pending) {
      await job.send(emailNoticeJob, { orgId, noticeId: id }, { singletonKey: id });
    }
    if (pending.length > 0) job.logger.info('billing notices sent for their email', { count: pending.length });
  },
});

export const jobs = [
  applyCatalogJob,
  emailAlertJob,
  emailAlertsJob,
  emailNoticeJob,
  emailNoticesJob,
  nightlyCheckJob,
  paymentJob,
  paymentsJob,
  paymentsStuckJob,
  planDueJob,
  plansDueJob,
  promoAttemptsJob,
  topUpJob,
  topUpsJob,
  rollCycleJob,
  rollCyclesJob,
  sendPlanJob,
  sendPlansJob,
  trialJob,
  trialsJob,
];
