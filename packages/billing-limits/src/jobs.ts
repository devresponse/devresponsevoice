// W1-LIM's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `limits.email_alerts`: every minute, sends one `limits.email_alert` per alert not yet emailed.
// - `limits.email_alert`: emails the organization's billing managers about one alert (alerts.ts);
//   retried while the people lookup or the email vendor can't answer (contracts Q243). At most one
//   waits or runs per alert (policy `exclusive`, keyed by the alert).

import { domain, jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { emailAlert, pendingAlerts } from './alerts.ts';

export const emailAlertJob = defineJob({
  name: 'limits.email_alert',
  data: z.strictObject({ orgId: z.string().min(1), alertId: z.string().min(1) }),
  policy: 'exclusive',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await emailAlert(
      {
        db: services.db,
        people: domain(services, 'people'),
        // Through failover, so each send records its outcome and the email fallback can switch on its own (7.3).
        sendMail: (mail) => domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail)),
        logger: job.logger,
        now: services.now,
      },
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

export const jobs = [emailAlertJob, emailAlertsJob];
