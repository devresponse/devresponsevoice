// W2-CONS's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `consent.do_not_call_purge`: nightly at 03:53 UTC, deletes expired do-not-call entries and logs
//   an error line for rows no key can find (purge.ts; contracts Q161; briefs QUESTIONS.md Q39).
// - `consent.records_purge`: nightly at 03:57 UTC, deletes consent records out of use for 3 years
//   (retention.ts; briefs QUESTIONS.md Q42, decided 9 December 2026).

import { domain, jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { kidsOf } from './keys.ts';
import { purgeDoNotCall } from './purge.ts';
import { purgeConsentRecords } from './retention.ts';
import { PostgresConsentService } from './service.ts';

export const doNotCallPurgeJob = defineJob({
  name: 'consent.do_not_call_purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '53 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const services = jobServices(job);
    const consent = domain(services, 'consent');
    if (!(consent instanceof PostgresConsentService)) {
      throw new Error('domains.consent is not wired with createConsentService (packages/outbound/consent README)');
    }
    await purgeDoNotCall(job.db, {
      now: services.now(),
      kids: kidsOf(consent.keys),
      logger: job.logger,
      signal: job.signal,
    });
  },
});

export const consentRecordsPurgeJob = defineJob({
  name: 'consent.records_purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '57 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeConsentRecords(job.db, { now: jobServices(job).now(), logger: job.logger, signal: job.signal });
  },
});

export const jobs = [doNotCallPurgeJob, consentRecordsPurgeJob];
