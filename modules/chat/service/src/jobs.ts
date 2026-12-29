// W2-CHAT's jobs (AGENTS.md rule 4): `chat.staff_email` (team.ts), `chat.app` (app-chats.ts), and `chat.retention`, nightly at
// 04:07 UTC (design 21.6 "Retention"). It deletes conversations 90 days after their last message, those nobody wrote in after a day, and
// deleted widgets once none of their conversations is left. As the platform, in batches; each deleted
// conversation is emitted as `chat.conversation.deleted.v1`, so the inbox lets it go too.

import { jobServices } from '@devresponse/voice-api-kit';
import { CHAT_LIMITS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { appChatJob } from './app-chats.ts';
import { DELETED_COLUMNS, emitDeleted } from './events.ts';
import { scoped } from './scope.ts';
import { staffEmailJob } from './team.ts';

export const RETENTION_BATCH = 500;
const DAY_MS = 86_400_000;

export async function purgeChats(
  db: Kysely<VoiceDatabase>,
  options: { now: Date; logger: Logger; signal?: AbortSignal; batch?: number },
): Promise<{ conversations: number; widgets: number }> {
  const batch = options.batch ?? RETENTION_BATCH;
  const old = new Date(options.now.getTime() - CHAT_LIMITS.RETENTION_DAYS * DAY_MS);
  const empty = new Date(options.now.getTime() - DAY_MS);
  let conversations = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const gone = await withPlatform(db, (tx) =>
      scoped(tx, async (trx) => {
        const rows = await trx
          .deleteFrom('chat.conversations')
          .where('id', 'in', (eb) =>
            eb
              .selectFrom('chat.conversations')
              .select('id')
              .where((or) =>
                or.or([
                  or('last_message_at', '<', old),
                  or.and([or('message_count', '=', 0), or('last_message_at', '<', empty)]),
                ]),
              )
              .limit(batch),
          )
          .returning(DELETED_COLUMNS)
          .execute();
        await emitDeleted(tx, rows);
        return rows.length;
      }),
    );
    conversations += gone;
    if (gone < batch) break;
  }
  const widgets = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .deleteFrom('chat.widgets as w')
        .where('w.deleted_at', 'is not', null)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('chat.conversations as c')
                .select('c.id')
                .whereRef('c.org_id', '=', 'w.org_id')
                .whereRef('c.widget_id', '=', 'w.id'),
            ),
          ),
        )
        .executeTakeFirst(),
    ),
  );
  const result = { conversations, widgets: Number(widgets.numDeletedRows) };
  options.logger.info('chat retention done', result);
  return result;
}

export const retentionJob = defineJob({
  name: 'chat.retention',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '7 4 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeChats(job.db, { now: jobServices(job).now(), logger: job.logger, signal: job.signal });
  },
});

export const jobs = [retentionJob, staffEmailJob, appChatJob];
