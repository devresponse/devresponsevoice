// The billing managers' emails about allowances and the spending cap (design 14.5; contracts Q35,
// Q209, Q243).
//
// The service writes each alert as a `billing.alerts` row in the transaction of the count that
// caused it, with its event (service.ts). The emails go from jobs, never inside the organization's
// transaction (jobs.ts): `limits.email_alerts` finds the alerts not yet emailed, and
// `limits.email_alert` emails one to `PeopleDirectory.list(orgId, 'billing_managers')` through the
// `email` dependency, through W1-FAIL's `withFailover` (7.3). A PeopleLookupError or a failing email vendor throws, so the job is retried,
// never read as "nobody to tell". An empty list alerts the operator instead: an error log line the
// paging rules watch (13.4).

import type { Mail, OrgId, PeopleDirectory } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { scoped } from './tables.ts';

/** The most alerts one run of `limits.email_alerts` sends jobs for; the rest wait for the next run. */
export const ALERTS_PER_RUN = 500;

/** An alert waiting for its email. */
export interface PendingAlert {
  id: string;
  orgId: OrgId;
  kind: string;
}

/** The alerts not yet emailed, oldest first, across organizations (as the platform). */
export async function pendingAlerts(
  db: Kysely<VoiceDatabase> | Kysely<unknown>,
  limit = ALERTS_PER_RUN,
): Promise<PendingAlert[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.alerts')
        .select(['id', 'org_id', 'kind'])
        .where('emailed_at', 'is', null)
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => ({ id: row.id, orgId: row.org_id, kind: row.kind }));
}

/** The alert's payload, as its event carried it (contracts Q35). */
type AlertData =
  | { cycle: string; allowance: 'voice' | 'text_segments' | 'transfers'; used: number; included: number }
  | {
      cycle: string;
      cap: { amount_minor: number; currency: string };
      overage: { amount_minor: number; currency: string };
    };

const ALLOWANCE_NAMES = {
  voice: 'voice minutes',
  text_segments: 'text segments',
  transfers: 'call transfers',
} as const;

/** Whole minutes, rounded down, for an email: the counters keep seconds (14.7). */
function minutes(seconds: number): string {
  const whole = Math.floor(seconds / 60);
  return `${whole.toLocaleString('en-CA')} minute${whole === 1 ? '' : 's'}`;
}

function amount(money: { amount_minor: number; currency: string }): string {
  return new Intl.NumberFormat('en-CA', { style: 'currency', currency: money.currency }).format(
    money.amount_minor / 100,
  );
}

/** The email for one alert (no caller data; 12 "Staff emails"). */
export function alertMail(kind: string, data: AlertData): Pick<Mail, 'subject' | 'text' | 'tag'> {
  if ('cap' in data) {
    return {
      subject: 'Your organization reached its spending cap',
      text: [
        `Your organization's usage past its plan's allowance has reached the monthly spending cap of ${amount(data.cap)} for the cycle that started on ${data.cycle}. Overage so far: ${amount(data.overage)}.`,
        'Until the cycle ends, calls past the allowance go to your safety net, and texts and transfers past it are refused.',
        'To keep taking calls, raise or remove the cap under Billing in DevResponse Voice.',
      ].join('\n\n'),
      tag: 'billing.cap_reached',
    };
  }
  const name = ALLOWANCE_NAMES[data.allowance];
  const used = data.allowance === 'voice' ? minutes(data.used) : data.used.toLocaleString('en-CA');
  const included = data.allowance === 'voice' ? minutes(data.included) : data.included.toLocaleString('en-CA');
  const exhausted = kind.endsWith('_100');
  return {
    subject: exhausted
      ? `Your organization has used all of its ${name}`
      : `Your organization has used 80% of its ${name}`,
    text: [
      `Your organization has used ${used} of the ${included} of ${name} its plan includes in the cycle that started on ${data.cycle}.`,
      exhausted
        ? 'What happens next depends on your plan: where it allows usage past the allowance, it is billed as overage up to your spending cap; otherwise calls go to your safety net, and texts and transfers are refused, until the cycle ends.'
        : 'Nothing changes yet. You can review your usage and your plan under Billing in DevResponse Voice.',
    ].join('\n\n'),
    tag: exhausted ? 'billing.allowance_exhausted' : 'billing.allowance_80',
  };
}

export interface EmailAlertDeps {
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  people: PeopleDirectory;
  /**
   * Sends one mail through the `email` dependency, under W1-FAIL's failover, so every send records
   * its outcome and the fallback vendor can take over on its own (7.3):
   * `domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail))`.
   */
  sendMail: (mail: Mail) => Promise<unknown>;
  logger: Logger;
  now: () => Date;
}

/**
 * Emails the organization's billing managers about one alert (the `limits.email_alert` job's run).
 * Throws to be retried: a PeopleLookupError, or the email vendor's failure. `idempotencyKey` keeps a
 * retried job from emailing twice where the email adapter supports it.
 */
export async function emailAlert(
  deps: EmailAlertDeps,
  input: { orgId: OrgId; alertId: string },
): Promise<'sent' | 'no_billing_managers' | 'already_done' | 'gone'> {
  const alert = await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('billing.alerts')
        .select(['kind', 'data', 'emailed_at'])
        .where('id', '=', input.alertId)
        .executeTakeFirst(),
    ),
  );
  if (alert === undefined) return 'gone';
  if (alert.emailed_at !== null) return 'already_done';
  // A PeopleLookupError propagates: the job retries later (contracts Q243).
  const managers = await deps.people.list(input.orgId, 'billing_managers');
  let outcome: 'sent' | 'no_billing_managers';
  if (managers.length === 0) {
    deps.logger.error('no billing managers to tell about an allowance or the spending cap', {
      alert: 'billing',
      org_id: input.orgId,
      kind: alert.kind,
    });
    outcome = 'no_billing_managers';
  } else {
    await deps.sendMail({
      to: managers.map((person) => person.email),
      ...alertMail(alert.kind, alert.data as AlertData),
      idempotencyKey: `limits.email_alert:${input.alertId}`,
    });
    outcome = 'sent';
  }
  await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.alerts')
        .set({ emailed_at: deps.now(), email_outcome: outcome })
        .where('id', '=', input.alertId)
        .where('emailed_at', 'is', null)
        .execute(),
    ),
  );
  return outcome;
}
