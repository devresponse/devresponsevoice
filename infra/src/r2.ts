// The R2 buckets' rules (design 7.7), in the bodies Cloudflare's API and `wrangler r2 bucket
// lifecycle set --file` / `wrangler r2 bucket lock set --file` take. infra/r2/*.json are written from
// here (`bun run r2` in infra/), and a test fails while the two differ. Ages are in seconds.

import { DELETION_AND_BACKUPS } from '@devresponse/voice-contracts';

const DAY_SECONDS = 86_400;

/**
 * The files bucket's backstop on the upload staging prefix (7.7 "Orphans", 10.9): the API deletes
 * unattached uploads after 24 hours; the rule deletes whatever is left a day later, and aborts
 * multipart uploads left open for a day. The other prefixes (`orgs/…`) get no rule: a document's files
 * are deleted by the deletion workflow, and an organization's purge deletes its prefixes in a loop.
 */
export const STAGING_BACKSTOP_DAYS = 2;

export function filesLifecycle() {
  return {
    rules: [
      {
        id: 'staging-backstop',
        enabled: true,
        conditions: { prefix: 'staging/' },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: STAGING_BACKSTOP_DAYS * DAY_SECONDS } },
        abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: DAY_SECONDS } },
      },
    ],
  };
}

/**
 * The deletion log is kept as long as any backup it may have to be replayed onto, plus a week: a
 * restore may pick any minute of the last BACKUP_RETENTION_DAYS, and the base backup that minute needs
 * can be up to a day older (infra/QUESTIONS.md Q1).
 */
export const DELETION_LOG_KEPT_DAYS = DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS + 7;

export function deletionLogLifecycle() {
  return {
    rules: [
      {
        id: 'expire-after-backups',
        enabled: true,
        conditions: { prefix: '' },
        deleteObjectsTransition: { condition: { type: 'Age', maxAge: DELETION_LOG_KEPT_DAYS * DAY_SECONDS } },
        abortMultipartUploadsTransition: { condition: { type: 'Age', maxAge: DAY_SECONDS } },
      },
    ],
  };
}

/** Append-only (7.7): no entry can be overwritten or deleted while a backup could still need it. */
export function deletionLogLock() {
  return {
    rules: [
      {
        id: 'append-only',
        enabled: true,
        prefix: '',
        condition: { type: 'Age', maxAgeSeconds: DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS * DAY_SECONDS },
      },
    ],
  };
}

/**
 * The backups bucket gets no lifecycle rule: WAL-G alone deletes there (`wal-g delete before
 * FIND_FULL`, infra/postgres/voice-backup.sh), because an age rule would delete WAL segments a
 * restore inside the window still needs (7.7 "Backups": never edited). Its lock refuses every
 * overwrite and delete for BACKUP_RETENTION_DAYS, so the database server's token, which must be able
 * to delete for WAL-G's retention, can't wipe the backups if the server is compromised. WAL-G only
 * ever deletes objects older than that, so the two never meet.
 */
export function backupsLock() {
  return {
    rules: [
      {
        id: 'no-early-delete',
        enabled: true,
        prefix: '',
        condition: { type: 'Age', maxAgeSeconds: DELETION_AND_BACKUPS.BACKUP_RETENTION_DAYS * DAY_SECONDS },
      },
    ],
  };
}

export const R2_FILES = {
  'backups-lock.json': backupsLock,
  'files-lifecycle.json': filesLifecycle,
  'deletion-log-lifecycle.json': deletionLogLifecycle,
  'deletion-log-lock.json': deletionLogLock,
} as const;

export function renderR2(name: keyof typeof R2_FILES): string {
  return `${JSON.stringify(R2_FILES[name](), null, 2)}\n`;
}
