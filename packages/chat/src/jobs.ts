// W2-CHAT's jobs (AGENTS.md rule 4): `chat.staff_email` (team.ts), `chat.app` (app-chats.ts), and `chat.retention`, nightly at
// 04:07 UTC (design 21.6 "Retention"). It deletes conversations 90 days after their last message, those nobody wrote in after a day, and
// deleted widgets once none of their conversations is left. As the platform, in batches.

import { jobServices } from '@devresponse/voice-api-kit';
import { CHAT_LIMITS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { appChatJob } from './app-chats.ts';
import type { ChatTables } from './tables.ts';
import { staffEmailJob } from './team.ts';

type Db = ChatTables & VoiceDatabase;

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
      platformDb<Db>(tx)
        .deleteFrom('chat_conversations')
        .where('id', 'in', (eb) =>
          eb
            .selectFrom('chat_conversations')
            .select('id')
            .where((or) =>
              or.or([
                or('last_message_at', '<', old),
                or.and([or('message_count', '=', 0), or('last_message_at', '<', empty)]),
              ]),
            )
            .limit(batch),
        )
        .executeTakeFirst(),
    );
    conversations += Number(gone.numDeletedRows);
    if (Number(gone.numDeletedRows) < batch) break;
  }
  const widgets = await withPlatform(db, (tx) =>
    platformDb<Db>(tx)
      .deleteFrom('chat_widgets')
      .where('deleted_at', 'is not', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('chat_conversations as c')
              .select('c.id')
              .whereRef('c.org_id', '=', 'chat_widgets.org_id')
              .whereRef('c.widget_id', '=', 'chat_widgets.id'),
          ),
        ),
      )
      .executeTakeFirst(),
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
