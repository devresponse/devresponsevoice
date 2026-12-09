// The credentials package's jobs (design 7.5 "Validation" and "On failure"; AGENTS.md rule 4).
// - `credentials.recheck_all`: daily, sends one `credentials.recheck` per current credential.
// - `credentials.recheck`: checks one credential with its vendor; also sent at once after a failure,
//   and after a save whose check got no answer. A check with no answer throws, so the job is retried.
// - `credentials.notify_owners`: emails the organization's owners; retried while the people lookup
//   or the email vendor can't answer (contracts Q243). At most one of each trouble notice per
//   credential waits or runs at a time (policy `exclusive`, keyed by credential and notice).
// - `credentials.rotate_termination_all` (daily) and `credentials.rotate_termination` (one trunk):
//   the monthly rotation of trunk termination passwords (rotation.ts).
// Job data carries IDs and a notice name only.

import { domain, jobServices } from '@devresponse/voice-api-kit';
import { TOLL_FRAUD_CONTROLS } from '@devresponse/voice-contracts';
import { defineJob, type JobSender } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { isThrottled, notifyOwners, OWNER_NOTICES, type QueueOwnerNotice } from './alerts.ts';
import { orgCredentials } from './context.ts';
import { ENSURE_TRUNK_RETRY_DELAYS_MS, rotateTermination } from './rotation.ts';

export const recheckCredential = defineJob({
  name: 'credentials.recheck',
  data: z.strictObject({ orgId: z.string().min(1), credentialId: z.string().min(1) }),
  policy: 'singleton',
  retry: { limit: 3, delaySeconds: 300, backoff: true },
  timeoutSeconds: 120,
  async run(job) {
    // Throws CredentialCheckUnansweredError when the vendor gave no answer: the job's retries apply.
    const status = await orgCredentials(jobServices(job)).recheck(job.data.credentialId, { requireAnswer: true });
    job.logger.info('credential re-checked', { credential_id: job.data.credentialId, status });
  },
});

export const recheckAllCredentials = defineJob({
  name: 'credentials.recheck_all',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 900,
  // Daily (ORG_CREDENTIALS.RECHECK_INTERVAL_MS), at a quiet hour in Canada.
  schedules: [{ cron: '17 8 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const current = await orgCredentials(jobServices(job)).currentIds();
    for (const { id, orgId } of current) {
      await job.send(recheckCredential, { orgId, credentialId: id }, { singletonKey: id });
    }
    job.logger.info('credentials sent for their daily check', { count: current.length });
  },
});

export const notifyOwnersJob = defineJob({
  name: 'credentials.notify_owners',
  data: z.strictObject({
    orgId: z.string().min(1),
    credentialId: z.string().min(1),
    notice: z.enum(OWNER_NOTICES),
  }),
  policy: 'exclusive',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await notifyOwners(
      {
        db: services.db,
        people: domain(services, 'people'),
        // Through failover, so the send records a health sample and the email fallback switches on its
        // own (7.3; contracts Failover, "withFailover records new work").
        sendMail: (mail) => domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail)),
        logger: job.logger,
        now: services.now,
      },
      { ...job.data, idempotencyKey: `credentials.notify_owners:${job.id}` },
    );
    job.logger.info('credential notice for owners', { notice: job.data.notice, outcome });
  },
});

/**
 * How often a trunk the carrier keeps failing is sent again within the day, each once the waiting
 * version's lease has run out, before it is left to the daily run (QUESTIONS.md Q20).
 */
export const ROTATION_RESENDS = 3;

/** The waits between `ensureTrunk` attempts within a rotation run. Tests shorten them. */
export const rotationTiming: { retryDelaysMs: readonly number[] } = { retryDelaysMs: ENSURE_TRUNK_RETRY_DELAYS_MS };

export const rotateTerminationJob = defineJob({
  name: 'credentials.rotate_termination',
  data: z.strictObject({
    trunkId: z.string().min(1),
    resend: z.number().int().min(0).max(ROTATION_RESENDS).optional(),
  }),
  // One waiting and one running per trunk (keyed by trunk), so a run can send its own retry.
  policy: 'stately',
  timeoutSeconds: 300,
  async run(job) {
    const services = jobServices(job);
    const credentials = orgCredentials(services);
    const outcome = await rotateTermination(
      {
        db: services.db,
        adapters: services.adapters,
        secrets: domain(services, 'terminationSecrets'),
        account: (id) => credentials.account(id),
        logger: job.logger,
        retryDelaysMs: rotationTiming.retryDelaysMs,
      },
      job.data.trunkId,
    );
    job.logger.info('termination rotation', { trunk_id: job.data.trunkId, outcome });
    const resend = job.data.resend ?? 0;
    if (outcome === 'carrier_failed' && resend < ROTATION_RESENDS) {
      // The carrier may hold the new password while the old one is active: try again, with a new
      // version, as soon as the lease lets `issue` replace the waiting one (Q16, Q20).
      const startAfter = new Date(
        services.now().getTime() + TOLL_FRAUD_CONTROLS.TERMINATION_ROTATION_LEASE_MS + 60_000,
      );
      await job.send(
        rotateTerminationJob,
        { trunkId: job.data.trunkId, resend: resend + 1 },
        { singletonKey: job.data.trunkId, startAfter },
      );
    }
  },
});

export const rotateAllTerminationsJob = defineJob({
  name: 'credentials.rotate_termination_all',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 600,
  // Daily; a trunk is due at TERMINATION_CREDENTIAL_ROTATION_DAYS (12 "rotated monthly").
  schedules: [{ cron: '41 7 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const services = jobServices(job);
    const due = await domain(services, 'terminationSecrets').dueForRotation(services.now());
    for (const trunkId of due) {
      await job.send(rotateTerminationJob, { trunkId }, { singletonKey: trunkId });
    }
    job.logger.info('trunks sent for termination rotation', { count: due.length });
  },
});

export const jobs = [
  recheckCredential,
  recheckAllCredentials,
  notifyOwnersJob,
  rotateTerminationJob,
  rotateAllTerminationsJob,
];

/** The service's `queueRecheck`: one re-check of the credential, at most one waiting or running. */
export function queueRecheckWith(send: JobSender): (orgId: string, credentialId: string) => Promise<void> {
  return async (orgId, credentialId) => {
    await send(recheckCredential, { orgId, credentialId }, { singletonKey: credentialId });
  };
}

/**
 * The service's `queueOwnerNotice`, over the jobs' sender (`Jobs.send`), with a re-check at once after
 * a refusal or a quota failure (7.5 "Re-checked daily, and at once after a failure"). A trouble notice
 * is keyed by credential and notice, so a burst of failures queues one email; `saved` and `removed`
 * get a key of their own each, so none is turned away.
 */
export function queueOwnerNoticeWith(send: JobSender): QueueOwnerNotice {
  const recheck = queueRecheckWith(send);
  return async (notice) => {
    const singletonKey = isThrottled(notice.notice)
      ? `${notice.credentialId}:${notice.notice}`
      : `${notice.credentialId}:${notice.notice}:${crypto.randomUUID()}`;
    await send(notifyOwnersJob, notice, { singletonKey });
    if (notice.notice === 'invalid' || notice.notice === 'quota') await recheck(notice.orgId, notice.credentialId);
  };
}
