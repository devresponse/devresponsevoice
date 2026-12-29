// The runner's jobs (AGENTS.md rule 4; 9.1 step 8; IN-8), sent in the finish's transaction
// (finish.ts) with IDs only:
// - `calls.recording`: fetches the recording from the call's own engine and credential (7.5 "Per
//   call"), checks its first bytes against the type it declares (10.9), stores it under the
//   organization's prefix in the active store, and sets `calls.recording_key` (or deletes the object
//   again when the call was deleted meanwhile). While the engine still
//   prepares it, the job sends itself again later, until RECORDING_GIVE_UP_MS after the call ended
//   (contracts Q12: 24 hours unless Yuri sets another).
// - `calls.summary`: summarizes the turns with the `llm.jobs` model through failover, into
//   `calls.summary`.
// - `calls.orphan_sweep`: every 2 minutes, hands live calls no runner follows to the runners
//   (orphans.ts; review item 16).

import { domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import type { CredentialBinding, OrgTransaction, VoiceEngine } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { checkAudioHead, extensionFor, withHead } from './audio.ts';
import { handOverOrphans } from './orphans.ts';
import { type Direction, scoped } from './tables.ts';
import { errorName } from './util.ts';

/** contracts QUESTIONS.md Q12: the recording job gives up 24 hours after the call ended. */
export const RECORDING_GIVE_UP_MS = 86_400_000;
/** The wait before asking again when the engine gives no hint: 1 minute, doubling, at most 1 hour. */
export const RECORDING_RETRY_MIN_MS = 60_000;
export const RECORDING_RETRY_MAX_MS = 3_600_000;
/** The transcript a summary reads, at most, from its start (QUESTIONS.md Q13). */
export const SUMMARY_MAX_TRANSCRIPT_CHARS = 60_000;

const CallJobData = z.strictObject({ orgId: z.string().min(1), callId: z.string().min(1) });

export const recordingJob = defineJob({
  name: 'calls.recording',
  data: CallJobData.extend({ round: z.number().int().nonnegative() }),
  timeoutSeconds: 1_800,
  async run(job) {
    await storeRecording(jobServices(job), job.data, (data, startAfter) =>
      job.send(recordingJob, data, { startAfter }).then(() => undefined),
    );
  },
});

export const summaryJob = defineJob({
  name: 'calls.summary',
  data: CallJobData,
  timeoutSeconds: 300,
  async run(job) {
    await summarizeCall(jobServices(job), job.data);
  },
});

/** Review item 16: hands live calls no runner follows to the runners (orphans.ts), every 2 minutes. */
export const orphanSweepJob = defineJob({
  name: 'calls.orphan_sweep',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 120,
  schedules: [{ cron: '*/2 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const handed = await handOverOrphans(jobServices(job));
    if (handed.length > 0) job.logger.warn('orphan sweep handed calls over', { calls: handed.length });
  },
});

export const jobs = [recordingJob, summaryJob, orphanSweepJob];

/** What `calls.recording` does in one run; `again` sends the next round. Exported for tests. */
export async function storeRecording(
  services: Services,
  data: { orgId: string; callId: string; round: number },
  again: (data: { orgId: string; callId: string; round: number }, startAfter: Date) => Promise<void>,
): Promise<'stored' | 'none' | 'pending' | 'gave_up' | 'skipped' | 'refused' | 'discarded'> {
  const log = services.logger.child({ org_id: data.orgId, call_id: data.callId });
  const call = await withOrg(services.db, data.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .selectFrom('calls.calls')
        .select([
          'direction',
          'engine',
          'engine_call_id',
          'credential_id',
          'credential_version',
          'ended_at',
          'recording_key',
        ])
        .where('id', '=', data.callId)
        .executeTakeFirst(),
    ),
  );
  if (call === undefined || call.ended_at === null || call.engine_call_id === null || call.recording_key !== null) {
    return 'skipped';
  }
  const engine = await engineOf(services, { ...call, direction: call.direction as Direction });
  if (engine === null) {
    log.error("the recording can't be fetched: the call's engine or credential is gone");
    return 'skipped';
  }
  const state = await engine.recording(call.engine_call_id);
  if (state.status === 'none') {
    log.info('the engine kept no recording of the call');
    return 'none';
  }
  if (state.status === 'pending') {
    const now = services.now().getTime();
    if (now - call.ended_at.getTime() >= RECORDING_GIVE_UP_MS) {
      log.warn('the recording was still not ready a day after the call; none is kept');
      return 'gave_up';
    }
    const wait =
      state.retryAfterMs ?? Math.min(RECORDING_RETRY_MAX_MS, RECORDING_RETRY_MIN_MS * 2 ** Math.min(data.round, 16));
    await again({ ...data, round: data.round + 1 }, new Date(now + wait));
    return 'pending';
  }
  const { head, body } = await withHead(state.recording.body, 12);
  if (!checkAudioHead(head, state.recording.contentType)) {
    await body.cancel().catch(() => undefined);
    log.error('the recording does not start as its declared type; it was not stored', {
      content_type: state.recording.contentType,
    });
    return 'refused';
  }
  const key = `orgs/${encodeURIComponent(data.orgId)}/calls/${encodeURIComponent(data.callId)}/recording.${extensionFor(state.recording.contentType)}`;
  const store = services.adapters.adapterFor('storage');
  await store.put(key, body, { contentType: state.recording.contentType });
  const kept = await withOrg(services.db, data.orgId, (tx) =>
    scoped(tx, async (db) => {
      const updated = await db
        .updateTable('calls.calls')
        .set({ recording_key: key })
        .where('id', '=', data.callId)
        .where('recording_key', 'is', null)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) > 0) return true;
      // Review item 14: nothing was updated. Another run that stored this same key keeps it; a call
      // deleted while the recording was stored (whose delete queued no object deletion, as it had no
      // key yet), or one that holds another key, leaves the object to nobody.
      const now = await db
        .selectFrom('calls.calls')
        .select('recording_key')
        .where('id', '=', data.callId)
        .executeTakeFirst();
      return now?.recording_key === key;
    }),
  );
  if (!kept) {
    // pg-boss retries the job if this throws, and the next run finds the call gone and skips: the
    // object would stay, so a failed delete is logged for the operator rather than retried here.
    await store
      .delete(key)
      .catch((error: unknown) =>
        log.error('a recording no call names could not be deleted', { error: errorName(error), key }),
      );
    log.info('the call was deleted while its recording was stored; the recording was removed');
    return 'discarded';
  }
  log.info('recording stored');
  return 'stored';
}

async function engineOf(
  services: Services,
  call: {
    direction: 'inbound' | 'outbound';
    engine: string;
    credential_id: string | null;
    credential_version: number | null;
  },
): Promise<VoiceEngine | null> {
  let binding: CredentialBinding | undefined;
  if (call.credential_id !== null) {
    const credential = await domain(services, 'credentials').byId(
      call.credential_id,
      call.credential_version ?? undefined,
    );
    if (credential === null) return null;
    binding = { credential };
  }
  return services.adapters.adapter(
    call.direction === 'inbound' ? 'voice.inbound' : 'voice.outbound',
    call.engine,
    binding,
  );
}

/** How the summary's transcript names each speaker of calls.turns (staff speak after a hand-off). */
const SPEAKER_LABELS: Readonly<Record<string, string>> = { agent: 'Agent', caller: 'Caller', staff: 'Staff' };

/** What `calls.summary` does in one run. Exported for tests. */
export async function summarizeCall(
  services: Services,
  data: { orgId: string; callId: string },
): Promise<'written' | 'skipped'> {
  const read = await withOrg(services.db, data.orgId, (tx: OrgTransaction) =>
    scoped(tx, async (db) => {
      const call = await db
        .selectFrom('calls.calls')
        .select(['summary', 'ended_at'])
        .where('id', '=', data.callId)
        .executeTakeFirst();
      const turns = await db
        .selectFrom('calls.turns')
        .select(['speaker', 'text'])
        .where('call_id', '=', data.callId)
        .orderBy('seq')
        .execute();
      return { call, turns };
    }),
  );
  if (read.call === undefined || read.call.summary !== null || read.call.ended_at === null || read.turns.length === 0) {
    return 'skipped';
  }
  let transcript = read.turns.map((turn) => `${SPEAKER_LABELS[turn.speaker] ?? 'Caller'}: ${turn.text}`).join('\n');
  if (transcript.length > SUMMARY_MAX_TRANSCRIPT_CHARS) transcript = transcript.slice(0, SUMMARY_MAX_TRANSCRIPT_CHARS);
  const summary = await domain(services, 'failover').withFailover(
    'llm.jobs',
    (model) =>
      model.complete({
        purpose: 'call.summary',
        system:
          "Summarize this phone call between an organization's AI agent and a caller, for the organization's staff, in two to four sentences: what the caller wanted, what was done, and any follow-up the staff should do. Don't repeat phone numbers, PINs or codes. Write in the language the caller spoke.",
        prompt: transcript,
        maxOutputTokens: 300,
        temperature: 0,
        format: 'text',
        timeoutMs: 30_000,
      }),
    { orgId: data.orgId },
  );
  const text = summary.trim();
  if (text === '') {
    services.logger.warn('the summary model answered nothing', { call_id: data.callId, error: errorName(null) });
    return 'skipped';
  }
  await withOrg(services.db, data.orgId, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('calls.calls')
        .set({ summary: text })
        .where('id', '=', data.callId)
        .where('summary', 'is', null)
        .execute(),
    ),
  );
  return 'written';
}
