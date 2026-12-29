// Outgoing webhook delivery (design 10.5): each `webhooks.deliveries` row is sent from its own payload
// copy, signed with Standard Webhooks headers, and retried with backoff until 72 hours have passed
// (`EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS`); then it is marked failed. The row is the schedule:
// `next_attempt_at` says when to try next, so pg-boss only carries IDs (QUESTIONS.md Q9).
//
// The dispatcher (a job every few seconds) takes the due rows, leases them by pushing
// `next_attempt_at` forward, and sends one delivery job per row; the delivery job makes one attempt
// and writes the outcome. A runner that dies mid-attempt loses only the lease: the row comes due again.

import type { KeyWrapper, OrgId } from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { type AllTables, inModule, type ModuleTransaction, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql, type Transaction } from 'kysely';
import { pinnedFetch, type WebhookFetch } from './pinned-fetch.ts';
import { openSecret } from './secrets.ts';
import { webhookHeaders } from './signing.ts';
import { defaultLookup, type HostLookup, resolveWebhookTarget } from './url-guard.ts';

/** One attempt may take this long, the response included; then it counts as failed (QUESTIONS.md Q7). */
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** How long the dispatcher holds a row it handed to a delivery job before it may hand it out again. */
export const WEBHOOK_LEASE_MS = 120_000;
/** The first retry waits this long; each later one twice as long (QUESTIONS.md Q9). */
export const WEBHOOK_BACKOFF_BASE_MS = 30_000;
/** No retry waits longer than this. */
export const WEBHOOK_BACKOFF_MAX_MS = 6 * 3_600_000;
/** Rows the dispatcher hands out per run. */
export const WEBHOOK_DISPATCH_BATCH = 200;

/** The wait before the next attempt, after `attempts` failed ones (1 or more). */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 30));
  return Math.min(WEBHOOK_BACKOFF_BASE_MS * 2 ** exponent, WEBHOOK_BACKOFF_MAX_MS);
}

export interface DueDelivery {
  deliveryId: string;
  orgId: OrgId | null;
}

/**
 * Marks as failed every pending delivery whose window has passed, then leases and returns the due
 * ones of enabled endpoints, oldest first. Runs as the platform: it spans organizations.
 */
export async function takeDueDeliveries(
  db: Kysely<VoiceDatabase>,
  limit: number = WEBHOOK_DISPATCH_BATCH,
): Promise<DueDelivery[]> {
  return withPlatform(db, (tx) =>
    inModule(tx, 'webhooks', async (trx) => {
      await trx
        .updateTable('webhooks.deliveries')
        .set({ status: 'failed', next_attempt_at: null })
        .where('status', '=', 'pending')
        .where('retry_until', '<', sql<Date>`now()`)
        .execute();
      const { rows } = await sql<{ id: string; org_id: string | null }>`
      update webhooks.deliveries d
         set next_attempt_at = now() + make_interval(secs => ${WEBHOOK_LEASE_MS / 1000})
       where d.id in (
         select d2.id
           from webhooks.deliveries d2
           join webhooks.endpoints e on e.id = d2.endpoint_id
          where d2.status = 'pending' and d2.next_attempt_at <= now() and e.enabled
          order by d2.next_attempt_at
          limit ${limit}
          for update of d2 skip locked)
      returning d.id, d.org_id`.execute(trx);
      return rows.map((row) => ({ deliveryId: row.id, orgId: row.org_id }));
    }),
  );
}

export interface DeliverOptions {
  db: Kysely<VoiceDatabase>;
  keyWrapper: KeyWrapper;
  /** Default: pinnedFetch(), which connects only to the address the URL check approved. */
  fetch?: WebhookFetch;
  lookup?: HostLookup;
  now?: () => Date;
  timeoutMs?: number;
  logger?: Logger;
}

export type AttemptOutcome =
  | { kind: 'delivered'; status: number }
  | { kind: 'retry'; status: number | null; nextAttemptAt: Date }
  | { kind: 'failed'; status: number | null }
  | { kind: 'skipped' }
  /** The key service couldn't open the secret: tried again soon, without counting an attempt. */
  | { kind: 'deferred'; nextAttemptAt: Date };

const defaultFetch = pinnedFetch();

/** How soon a delivery is tried again when the key service failed (QUESTIONS.md Q9). */
export const KEY_OUTAGE_RETRY_MS = 60_000;

/** Runs `work` in the delivery's scope: as its organization, or as the platform for the operator's. */
function inScope<T>(
  db: Kysely<VoiceDatabase>,
  orgId: OrgId | null,
  work: (trx: ModuleTransaction<'webhooks'>) => Promise<T>,
): Promise<T> {
  return orgId === null
    ? withPlatform(db, (tx) => inModule(tx, 'webhooks', work))
    : withOrg(db, orgId, (tx) => inModule(tx, 'webhooks', work));
}

/** Makes one attempt at one delivery and records its outcome. */
export async function deliverOnce(options: DeliverOptions, delivery: DueDelivery): Promise<AttemptOutcome> {
  const logger = options.logger ?? createLogger();
  const now = options.now ?? (() => new Date());
  const doFetch = options.fetch ?? defaultFetch;
  const { deliveryId, orgId } = delivery;

  const found = await inScope(options.db, orgId, (trx) =>
    trx
      .selectFrom('webhooks.deliveries as d')
      .innerJoin('webhooks.endpoints as e', 'e.id', 'd.endpoint_id')
      .select([
        'd.id',
        'd.payload',
        'd.status',
        'd.attempts',
        'd.retry_until',
        'e.id as endpoint_id',
        'e.url',
        'e.enabled',
        'e.secret_ciphertext',
      ])
      .where('d.id', '=', deliveryId)
      .where(orgId === null ? sql<boolean>`d.org_id is null` : sql<boolean>`d.org_id = ${orgId}`)
      .executeTakeFirst(),
  );
  if (found === undefined || found.status !== 'pending' || !found.enabled) return { kind: 'skipped' };

  // A key-service outage is ours, not the receiver's: it doesn't count as an attempt, so deliveries
  // don't climb the backoff while the keys are down. It doesn't throw either: each job.dead would queue
  // an operator delivery that fails the same way.
  let secret: string;
  try {
    secret = await openSecret(options.keyWrapper, found.endpoint_id, found.secret_ciphertext);
  } catch (error) {
    logger.warn('webhook secret unavailable; deferring', {
      delivery_id: deliveryId,
      error: error instanceof Error ? error.name : 'error',
    });
    const nextAttemptAt = new Date(now().getTime() + KEY_OUTAGE_RETRY_MS);
    await inScope(options.db, orgId, (trx) =>
      trx
        .updateTable('webhooks.deliveries')
        .set({ next_attempt_at: nextAttemptAt })
        .where('id', '=', deliveryId)
        .where('status', '=', 'pending')
        .where('attempts', '=', found.attempts)
        .execute(),
    );
    return { kind: 'deferred', nextAttemptAt };
  }

  let status: number | null = null;
  let delivered = false;
  try {
    const target = await resolveWebhookTarget(found.url, options.lookup ?? defaultLookup);
    const body = JSON.stringify(found.payload);
    const timestamp = Math.floor(now().getTime() / 1000);
    const response = await doFetch(
      found.url,
      {
        method: 'POST',
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(options.timeoutMs ?? WEBHOOK_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          'user-agent': 'DevResponse-Voice-Webhooks/1',
          ...webhookHeaders(secret, String((found.payload as { id: unknown }).id), timestamp, body),
        },
      },
      { address: target.address, family: target.family },
    );
    status = response.status;
    delivered = status >= 200 && status < 300;
    await response.body?.cancel().catch(() => {});
  } catch (error) {
    // A refused URL, a timeout or a network error: the attempt failed. The cause goes to the log
    // only, by code; the URL and payload stay out of it (design 12).
    logger.warn('webhook attempt failed', {
      delivery_id: deliveryId,
      error: error instanceof Error ? error.name : 'error',
    });
  }

  const attempts = found.attempts + 1;
  let outcome: AttemptOutcome;
  if (delivered) {
    outcome = { kind: 'delivered', status: status ?? 200 };
  } else {
    const next = new Date(now().getTime() + retryDelayMs(attempts));
    outcome =
      next.getTime() > found.retry_until.getTime()
        ? { kind: 'failed', status }
        : { kind: 'retry', status, nextAttemptAt: next };
  }

  await inScope(options.db, orgId, (trx) =>
    trx
      .updateTable('webhooks.deliveries')
      .set({
        attempts,
        last_status: status,
        status: outcome.kind === 'delivered' ? 'delivered' : outcome.kind === 'failed' ? 'failed' : 'pending',
        next_attempt_at: outcome.kind === 'retry' ? outcome.nextAttemptAt : null,
        delivered_at: outcome.kind === 'delivered' ? now() : null,
      })
      .where('id', '=', deliveryId)
      // A replay while this attempt ran reset the row: leave the replay's schedule alone.
      .where('status', '=', 'pending')
      .where('attempts', '=', found.attempts)
      .execute(),
  );
  return outcome;
}
