// The staff email for a safety-net voicemail (W1-APPT; design 10.4 "Staff emails": "for each
// voicemail the safety net records", 12 "Staff emails"; contracts Q241, Q243; QUESTIONS.md Q19). A
// voicemail the safety net recorded (IN-10) has no call to wait for: recordVoicemail queues
// `calls.voicemail_email` for it in W1-SAFE's import transaction, and that job emails the call
// readers at once, one mail each, that a voicemail is waiting. It carries none of the caller's
// details or words. Recipients come from `PeopleDirectory.list(orgId, 'call_readers')`: a lookup
// error throws, so the job is retried; an empty list logs an error line. The mail goes through
// W1-FAIL's failover with an idempotency key. The emails after a call are the appointments module's
// (`appointments.staff_email`).

import { env as apiKitEnv, domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import type { Mail, MessageId, OrgId, OrgTransaction, PeopleDirectory } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import { defineJob, type JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { scoped } from './db.ts';

/**
 * The staff email for one safety-net voicemail (QUESTIONS.md Q19). At most one waiting and one
 * running per voicemail.
 */
export const voicemailEmailJob = defineJob({
  name: 'calls.voicemail_email',
  data: z.strictObject({ orgId: z.string().min(1), messageId: z.string().min(1) }),
  policy: 'stately',
  retry: { limit: 10, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 120,
  async run(job) {
    const services = jobServices(job);
    const outcome = await sendVoicemailEmail(voicemailEmailDeps(services, job.logger), job.data);
    job.logger.info('voicemail email', { message_id: job.data.messageId, outcome });
  },
});

/** Queues a voicemail's staff email in recordVoicemail's transaction (10.4 "Staff emails"; IN-10). */
export async function queueVoicemailEmail(
  jobs: { send: JobSender },
  tx: OrgTransaction,
  messageId: MessageId,
): Promise<void> {
  await jobs.send(voicemailEmailJob, { orgId: tx.orgId, messageId }, { tx, singletonKey: messageId });
}

/** What the job's run reads; tests pass their own. */
export interface VoicemailEmailDeps {
  db: Kysely<VoiceDatabase>;
  people: Pick<PeopleDirectory, 'list'>;
  /** Sends one mail through the `email` dependency under W1-FAIL's failover (7.3). */
  sendMail: (mail: Mail) => Promise<unknown>;
  logger: Logger;
  now: () => Date;
  /** VOICE_UI_ORIGIN, such as https://voice.devresponse.com; undefined leaves the links out. */
  uiOrigin: string | undefined;
}

const uiOrigins = new WeakMap<Services, string | undefined>();

/**
 * Sets the Voice UI's origin the links use, for one `Services` (tests, or a server that has read it
 * already). Without it, the API kit's VOICE_UI_ORIGIN is read when an email is sent.
 */
export function useUiOrigin(services: Services, origin: string | undefined): void {
  uiOrigins.set(services, origin);
}

function uiOrigin(services: Services): string | undefined {
  return uiOrigins.has(services) ? uiOrigins.get(services) : apiKitEnv.read().VOICE_UI_ORIGIN;
}

function voicemailEmailDeps(services: Services, logger: Logger): VoicemailEmailDeps {
  return {
    db: services.db,
    people: domain(services, 'people'),
    sendMail: (mail: Mail) => domain(services, 'failover').withFailover('email', (mailer) => mailer.send(mail)),
    logger,
    now: services.now,
    uiOrigin: uiOrigin(services),
  };
}

export type VoicemailEmailOutcome = 'sent' | 'no_recipients' | 'no_message';

/**
 * The voicemail job's run: emails each call reader that a voicemail is waiting, with a link to the
 * messages and none of the caller's details (12 "Staff emails"). A message gone since (the retention
 * purge) has nothing to tell. Nobody to email logs the same error line as a call's email, the
 * operator's alert. A lookup or a mail that fails throws, so the job is retried, and each reader's own
 * idempotency key keeps a retry from sending them twice where the adapter honors it.
 */
export async function sendVoicemailEmail(
  deps: VoicemailEmailDeps,
  input: { orgId: OrgId; messageId: MessageId },
): Promise<VoicemailEmailOutcome> {
  const message = await withOrg(deps.db, input.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('calls.voicemails')
        .select('id')
        .where('org_id', '=', input.orgId)
        .where('id', '=', input.messageId)
        .where('source', '=', 'safety_net')
        .executeTakeFirst(),
    ),
  );
  if (message === undefined) return 'no_message';

  // A lookup error throws, so the job is retried (contracts Q243).
  const readers = await deps.people.list(input.orgId, 'call_readers');
  if (readers.length === 0) {
    deps.logger.error('no call readers to tell that a call left something waiting', {
      org_id: input.orgId,
      message_id: input.messageId,
    });
    return 'no_recipients';
  }
  if (deps.uiOrigin === undefined) {
    deps.logger.warn('VOICE_UI_ORIGIN is not set, so the staff email has no links', { message_id: input.messageId });
  }
  const mail = voicemailMail(deps.uiOrigin);
  for (const person of readers) {
    await deps.sendMail({
      to: [person.email],
      ...mail,
      tag: 'staff_email',
      idempotencyKey: `calls.voicemail_email:${input.messageId}:${person.userId}`,
    });
  }
  return 'sent';
}

/**
 * The voicemail's email: that a voicemail is waiting and where, never the caller's number or anything
 * they said (12 "Staff emails"). It opens on the messages screen, W1-UI's `/messages` (QUESTIONS.md Q18).
 */
export function voicemailMail(origin: string | undefined): Pick<Mail, 'subject' | 'text'> {
  const lines = [
    'A caller left a voicemail while the agent could not take the call.',
    origin === undefined ? 'Open the messages in DevResponse Voice.' : `See it: ${origin}/messages`,
  ];
  return {
    subject: 'A caller left a voicemail',
    text: `${lines.join('\n')}\n\nThe details are in DevResponse Voice, never in this email.\n`,
  };
}
