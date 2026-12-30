// The billing managers' emails about the month's AI credits (docs/design/billing-design.md, section 5;
// contracts Q35, Q209, Q243).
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

/** The alert's payload, as its event carried it, in whole credits. */
interface AlertData {
  /** The month's first day, YYYY-MM-DD. */
  cycle: string;
  allowance: string;
  used: number;
  included: number;
}

const count = (credits: number): string => credits.toLocaleString('en-CA');

/**
 * The email for one alert (no caller data; 12 "Staff emails"), or null for one raised before credits
 * replaced allowances: what it warned of doesn't exist any more.
 */
export function alertMail(kind: string, data: AlertData): Pick<Mail, 'subject' | 'text' | 'tag'> | null {
  if (kind === 'credits_80') {
    return {
      subject: 'Your organization has used 80% of its AI credits',
      text: [
        `Your organization has used ${count(data.used)} of the ${count(data.included)} AI credits for the month that started on ${data.cycle}.`,
        'Nothing changes yet. You can review what used them, and your plan, under Plan and billing in DevResponse Voice.',
      ].join('\n\n'),
      tag: 'billing.allowance_80',
    };
  }
  if (kind === 'credits_100') {
    return {
      subject: 'Your organization has no AI credits left',
      text: [
        `Your organization has used ${count(data.used)} AI credits in the month that started on ${data.cycle}, and none are left.`,
        'Until there are credits again, calls go to your safety net, and the AI sends no texts and answers no chats or emails. Your staff can still answer emails and chats themselves.',
        'The next credits come with your next month. For more now, change your plan or add credits under Plan and billing in DevResponse Voice.',
      ].join('\n\n'),
      tag: 'billing.allowance_exhausted',
    };
  }
  return null;
}

/** What telling an organization's billing managers something needs. */
export interface TellManagersDeps {
  people: PeopleDirectory;
  /**
   * Sends one mail through the `email` dependency, under W1-FAIL's failover, so every send records
   * its outcome and the fallback vendor can take over on its own (7.3):
   * `domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail))`.
   */
  sendMail: (mail: Mail) => Promise<unknown>;
  logger: Logger;
}

export interface EmailAlertDeps extends TellManagersDeps {
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  now: () => Date;
}

/**
 * Sends one email to everybody who may change the organization's plan. Nobody to tell alerts the operator
 * instead. A PeopleLookupError or the email vendor's failure propagates, for the job to try again
 * (contracts Q243).
 */
export async function tellManagers(
  deps: TellManagersDeps,
  input: { orgId: OrgId; about: string; mail: Pick<Mail, 'subject' | 'text' | 'tag'>; idempotencyKey: string },
): Promise<'sent' | 'no_billing_managers'> {
  const managers = await deps.people.list(input.orgId, 'billing_managers');
  if (managers.length === 0) {
    deps.logger.error('no billing managers to tell', { alert: 'billing', org_id: input.orgId, kind: input.about });
    return 'no_billing_managers';
  }
  await deps.sendMail({
    to: managers.map((person) => person.email),
    ...input.mail,
    idempotencyKey: input.idempotencyKey,
  });
  return 'sent';
}

/**
 * Emails the organization's billing managers about one alert (the `limits.email_alert` job's run).
 * Throws to be retried: a PeopleLookupError, or the email vendor's failure. `idempotencyKey` keeps a
 * retried job from emailing twice where the email adapter supports it.
 */
export async function emailAlert(
  deps: EmailAlertDeps,
  input: { orgId: OrgId; alertId: string },
): Promise<'sent' | 'no_billing_managers' | 'already_done' | 'gone' | 'outdated'> {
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
  const mail = alertMail(alert.kind, alert.data as unknown as AlertData);
  if (mail === null) {
    await markDone(deps, input, null);
    return 'outdated';
  }
  const outcome = await tellManagers(deps, {
    orgId: input.orgId,
    about: alert.kind,
    mail,
    idempotencyKey: `limits.email_alert:${input.alertId}`,
  });
  await markDone(deps, input, outcome);
  return outcome;
}

async function markDone(
  deps: EmailAlertDeps,
  input: { orgId: OrgId; alertId: string },
  outcome: 'sent' | 'no_billing_managers' | null,
): Promise<void> {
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
}
