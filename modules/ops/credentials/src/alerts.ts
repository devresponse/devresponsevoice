// Telling people about an organization's credentials (design 7.5 "On failure" and "Access", 12;
// contracts Q74, Q209, Q243).
//
// - The operator: every alert is an error log line, `credential refused by its vendor`, which the
//   paging rules watch (13.4), and a refused key is also `credential.invalid` on the operator stream
//   (QUESTIONS.md Q5).
// - The organization's owners, `PeopleDirectory.list(orgId, 'owners')`, by email through the `email`
//   dependency. The email goes out from a job (`credentials.notify_owners`), so a kit that can't
//   answer (PeopleLookupError) is retried, never read as "nobody to tell". An empty list alerts the
//   operator instead. The emails about trouble (`invalid`, `quota`, `carrier_waiting`) go at most
//   once per ORG_CREDENTIALS.RECHECK_INTERVAL_MS per credential, and at most one of each is queued at
//   a time; every failure is still logged for the operator (QUESTIONS.md Q2, Q6, Q12).

import {
  CARRIER_VENDORS,
  type CredentialId,
  type Mail,
  ORG_CREDENTIALS,
  type OrgId,
  type PeopleDirectory,
  type Vendor,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { VENDOR_NAMES } from './codec.ts';
import { scoped } from './tables.ts';

/** An alert raised when a vendor refused an organization credential (7.5 "On failure"). */
export interface CredentialAlert {
  credentialId: CredentialId;
  orgId: OrgId;
  vendor: Vendor;
  /** `auth`: refused, now `invalid`. `quota`: its quota or credit ran out; it stays `valid`. */
  kind: 'auth' | 'quota';
  /** What the vendor said, cut to REASON_MAX characters. */
  reason: string;
  at: Date;
}

/** What the owners are emailed about. */
export const OWNER_NOTICES = ['invalid', 'quota', 'carrier_waiting', 'saved', 'removed'] as const;
export type OwnerNotice = (typeof OWNER_NOTICES)[number];

/** The notices about trouble, each throttled by its own column (QUESTIONS.md Q2, Q12). */
export const THROTTLED_NOTICES = {
  invalid: 'invalid_told_at',
  quota: 'quota_told_at',
  carrier_waiting: 'carrier_told_at',
} as const satisfies Partial<Record<OwnerNotice, string>>;

export function isThrottled(notice: OwnerNotice): notice is keyof typeof THROTTLED_NOTICES {
  return notice in THROTTLED_NOTICES;
}

/** Queues the owners' email for one notice; resolves once queued (the job sends it). */
export type QueueOwnerNotice = (notice: {
  orgId: OrgId;
  credentialId: CredentialId;
  notice: OwnerNotice;
}) => Promise<void>;

export const REASON_MAX = 300;

/** Raises an alert: the operator's log line at once, the owners' email queued. Never throws. */
export async function raiseAlert(
  alert: CredentialAlert,
  options: { logger: Logger; queue: QueueOwnerNotice; record?: (alert: CredentialAlert) => void },
): Promise<void> {
  options.record?.(alert);
  options.logger.error('credential refused by its vendor', {
    alert: 'credential',
    credential_id: alert.credentialId,
    org_id: alert.orgId,
    vendor: alert.vendor,
    kind: alert.kind,
    reason: alert.reason.slice(0, REASON_MAX),
  });
  await queueSafely(options, {
    orgId: alert.orgId,
    credentialId: alert.credentialId,
    notice: alert.kind === 'auth' ? 'invalid' : 'quota',
  });
}

/** Queues an owner notice, logging for the operator when it can't be queued. Never throws. */
export async function queueSafely(
  options: { logger: Logger; queue: QueueOwnerNotice },
  notice: { orgId: OrgId; credentialId: CredentialId; notice: OwnerNotice },
): Promise<void> {
  try {
    await options.queue(notice);
  } catch (error) {
    options.logger.error('could not queue the owners email about a credential', {
      alert: 'credential',
      credential_id: notice.credentialId,
      org_id: notice.orgId,
      notice: notice.notice,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The email for a notice (no secret, no caller data; 12 "Staff emails"). */
export function ownerMail(vendor: Vendor, notice: OwnerNotice): Pick<Mail, 'subject' | 'text' | 'tag'> {
  const name = VENDOR_NAMES[vendor];
  const carrier = CARRIER_VENDORS.includes(vendor);
  const waiting = carrier
    ? `Your organization's texts and outbound calls wait until your own ${name} account works again: nothing is sent through DevResponse's account, because it holds none of your numbers. Calls to your numbers are still answered while your ${name} account is active.`
    : `Until then, calls use DevResponse's own ${name} key, and usage on it is billed as DevResponse's.`;
  switch (notice) {
    case 'invalid':
      return {
        subject: `${name} refused your organization's key`,
        text: [
          `${name} refused the key your organization saved in DevResponse Voice, so it is marked invalid.`,
          waiting,
          `Check the key with ${name}, then save it again under Credentials in DevResponse Voice. Your organization goes back to its own key as soon as a check passes.`,
        ].join('\n\n'),
        tag: 'credential.invalid',
      };
    case 'quota':
      return {
        subject: `Your organization's ${name} account is out of quota or credit`,
        text: [
          `${name} reports that the quota or credit of your organization's own account is used up.`,
          waiting,
          `Add credit or raise the limit with ${name}. Your organization goes back to its own account once ${name} accepts requests again.`,
        ].join('\n\n'),
        tag: 'credential.quota',
      };
    case 'carrier_waiting':
      return {
        subject: `Your organization's ${name} account isn't answering`,
        text: [
          `DevResponse Voice can't reach ${name} through your organization's own account right now: its requests keep failing or timing out.`,
          waiting,
          `Check your account's status with ${name}. Your organization goes back to its own account as soon as ${name} answers again; nothing else needs doing in DevResponse Voice.`,
        ].join('\n\n'),
        tag: 'credential.carrier_waiting',
      };
    case 'saved':
      return {
        subject: `A ${name} key was saved for your organization`,
        text: [
          `Someone with permission to manage credentials saved a ${name} key for your organization in DevResponse Voice. It is used from the next call once ${name} accepts it.`,
          `If you didn't expect this, review your organization's credentials and its audit log in DevResponse Voice.`,
        ].join('\n\n'),
        tag: 'credential.saved',
      };
    case 'removed':
      return {
        subject: `Your organization's ${name} key was removed`,
        text: [
          carrier
            ? `Someone with permission to manage credentials removed your organization's own ${name} account from DevResponse Voice.`
            : `Someone with permission to manage credentials removed your organization's own ${name} key from DevResponse Voice. New calls use DevResponse's own key.`,
          `If you didn't expect this, review your organization's credentials and its audit log in DevResponse Voice.`,
        ].join('\n\n'),
        tag: 'credential.removed',
      };
  }
}

export interface NotifyOwnersDeps {
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  people: PeopleDirectory;
  /**
   * Sends one email on the email dependency's active adapter, through failover (`withFailover('email',
   * ...)`), so each send records a health sample and the fallback switches on its own (7.3).
   */
  sendMail: (mail: Mail) => Promise<unknown>;
  logger: Logger;
  now: () => Date;
}

/**
 * Emails the organization's owners about one notice (the `credentials.notify_owners` job's run).
 * Throws to be retried: a PeopleLookupError, or the email vendor's failure. `idempotencyKey` keeps a
 * retried job from emailing twice where the email adapter supports it.
 */
export async function notifyOwners(
  deps: NotifyOwnersDeps,
  input: { orgId: OrgId; credentialId: CredentialId; notice: OwnerNotice; idempotencyKey: string },
): Promise<'sent' | 'no_owners' | 'throttled' | 'gone'> {
  const row = await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('ops.credentials')
        .select(['vendor', 'quota_told_at', 'invalid_told_at', 'carrier_told_at', 'removed_at'])
        .where('id', '=', input.credentialId)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ),
  );
  if (row === undefined) return 'gone';
  const vendor = row.vendor as Vendor;
  const notice = input.notice;
  if (isThrottled(notice)) {
    const told = row[THROTTLED_NOTICES[notice]]?.getTime();
    if (told !== undefined && deps.now().getTime() - told < ORG_CREDENTIALS.RECHECK_INTERVAL_MS) return 'throttled';
  }
  // A PeopleLookupError propagates: the job retries later (contracts Q243).
  const owners = await deps.people.list(input.orgId, 'owners');
  if (owners.length === 0) {
    deps.logger.error('no owners to tell about a credential', {
      alert: 'credential',
      credential_id: input.credentialId,
      org_id: input.orgId,
      vendor,
      notice: input.notice,
    });
    return 'no_owners';
  }
  await deps.sendMail({
    to: owners.map((owner) => owner.email),
    ...ownerMail(vendor, input.notice),
    idempotencyKey: input.idempotencyKey,
  });
  if (isThrottled(notice)) {
    await withOrg(deps.db, input.orgId, (tx) =>
      scoped(tx, (db) =>
        db
          .updateTable('ops.credentials')
          .set({ [THROTTLED_NOTICES[notice]]: deps.now() })
          .where('id', '=', input.credentialId)
          .where('superseded_at', 'is', null)
          .where('removed_at', 'is', null)
          .execute(),
      ),
    );
  }
  return 'sent';
}
