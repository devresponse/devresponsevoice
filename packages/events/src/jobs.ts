// This package's jobs (AGENTS.md rule 4; packages/jobs README): webhook dispatch and delivery
// (design 10.5) and the purges of `events` after 24 hours (8) and of finished deliveries (QUESTIONS.md Q10).

import { jobServices } from '@devresponse/voice-api-kit';
import { EVENT_DELIVERY } from '@devresponse/voice-contracts';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { eventsOverrides, keyWrapperOf } from './context.ts';
import { deliverOnce, takeDueDeliveries } from './delivery.ts';
import type { EventsDatabase } from './tables.ts';

/** Finished deliveries stay in the log this long (QUESTIONS.md Q10). */
export const DELIVERY_LOG_RETENTION_MS = 30 * 86_400_000;

/** One attempt at one delivery. Data: IDs only. */
export const deliverWebhook = defineJob({
  name: 'events.webhook_deliver',
  data: z.strictObject({ deliveryId: z.string().min(1).max(64), orgId: z.string().min(1).max(128).nullable() }),
  policy: 'short',
  // The row holds the schedule; a job that throws (the key service is down) is tried again soon,
  // and after that the dispatcher hands the row out again once its lease ends.
  retry: { limit: 2, delaySeconds: 10, backoff: true, maxDelaySeconds: 60 },
  timeoutSeconds: 60,
  concurrency: 10,
  async run(job) {
    const services = jobServices(job);
    const { fetch, lookup } = eventsOverrides(services);
    await deliverOnce(
      {
        db: job.db,
        keyWrapper: keyWrapperOf(services),
        logger: job.logger,
        now: services.now,
        ...(fetch === undefined ? {} : { fetch }),
        ...(lookup === undefined ? {} : { lookup }),
      },
      { deliveryId: job.data.deliveryId, orgId: job.data.orgId },
    );
  },
});

/** Every 5 seconds: hands each due delivery to a delivery job. */
export const dispatchWebhooks = defineJob({
  name: 'events.webhook_dispatch',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 60,
  schedules: [{ cron: '*/5 * * * * *', precision: 'second', data: {} }],
  async run(job) {
    for (const due of await takeDueDeliveries(job.db)) {
      await job.send(
        deliverWebhook,
        { deliveryId: due.deliveryId, orgId: due.orgId },
        { singletonKey: due.deliveryId },
      );
    }
  },
});

/**
 * Deletes events past their 24 hours (8 `events`) and finished deliveries past the log's retention,
 * counted back from `now`.
 */
export async function purgeExpired(
  db: Kysely<VoiceDatabase>,
  now: Date = new Date(),
): Promise<{ events: number; deliveries: number }> {
  return withPlatform(db, async (tx) => {
    const trx = platformDb<EventsDatabase>(tx);
    const events = await trx
      .deleteFrom('events')
      .where('at', '<', new Date(now.getTime() - EVENT_DELIVERY.EVENTS_RETENTION_MS))
      .executeTakeFirst();
    const deliveries = await trx
      .deleteFrom('webhook_deliveries')
      .where('status', '<>', 'pending')
      .where('updated_at', '<', new Date(now.getTime() - DELIVERY_LOG_RETENTION_MS))
      .executeTakeFirst();
    return { events: Number(events.numDeletedRows), deliveries: Number(deliveries.numDeletedRows) };
  });
}

export const purgeEvents = defineJob({
  name: 'events.purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  schedules: [{ cron: '*/10 * * * *', data: {} }],
  async run(job) {
    const purged = await purgeExpired(job.db, jobServices(job).now());
    job.logger.info('events purged', purged);
  },
});

export const jobs = [deliverWebhook, dispatchWebhooks, purgeEvents];
