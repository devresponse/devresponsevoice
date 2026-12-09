// The credentials package's jobs (design 7.5 "Validation" and "On failure"; AGENTS.md rule 4).
// - `credentials.recheck_all`: daily, sends one `credentials.recheck` per current credential.
// - `credentials.recheck`: checks one credential with its vendor; also sent at once after a failure.
// - `credentials.notify_owners`: emails the organization's owners; retried while the people lookup
//   or the email vendor can't answer (contracts Q243).
// Job data carries IDs and a notice name only.

import { defineJob, type JobSender } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { notifyOwners, OWNER_NOTICES, type QueueOwnerNotice } from './alerts.ts';
import { credentialsRuntime } from './wiring.ts';

export const recheckCredential = defineJob({
  name: 'credentials.recheck',
  data: z.strictObject({ orgId: z.string().min(1), credentialId: z.string().min(1) }),
  policy: 'singleton',
  retry: { limit: 3, delaySeconds: 300, backoff: true },
  timeoutSeconds: 120,
  async run(job) {
    const status = await credentialsRuntime().service.recheck(job.data.credentialId);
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
    const current = await credentialsRuntime().service.currentIds();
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
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const runtime = credentialsRuntime();
    const outcome = await notifyOwners(
      {
        db: runtime.db,
        people: runtime.people,
        mailer: () => runtime.lookup.adapterFor('email'),
        logger: job.logger,
        now: runtime.now ?? (() => new Date()),
      },
      { ...job.data, idempotencyKey: `credentials.notify_owners:${job.id}` },
    );
    job.logger.info('credential notice for owners', { notice: job.data.notice, outcome });
  },
});

export const jobs = [recheckCredential, recheckAllCredentials, notifyOwnersJob];

/**
 * The service's `queueOwnerNotice`, over the jobs' sender (`Jobs.send`), with a re-check at once after
 * a refusal or a quota failure (7.5 "Re-checked daily, and at once after a failure").
 */
export function queueOwnerNoticeWith(send: JobSender): QueueOwnerNotice {
  return async (notice) => {
    await send(notifyOwnersJob, notice);
    if (notice.notice === 'invalid' || notice.notice === 'quota') {
      await send(
        recheckCredential,
        { orgId: notice.orgId, credentialId: notice.credentialId },
        {
          singletonKey: notice.credentialId,
        },
      );
    }
  };
}
