// The nightly purge of messages and proof words (QUESTIONS.md Q14): they go when the organization's
// transcripts do, by its own `transcript_retention_days`, or after 1 calendar year by default.

import type { CallContext } from '@devresponse/voice-contracts';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { jobs } from '../src/jobs.ts';
import { purgeExpiredContent } from '../src/retention.ts';
import type { AppointmentTables } from '../src/tables.ts';
import { clearAppointments, ensureOrg, silentLogger, startCall } from './helpers.ts';

type Db = AppointmentTables & VoiceDatabase;

const database = useTestDatabase();
const DEFAULT_ORG = 'org_retention_default';
const SHORT_ORG = 'org_retention_short';
const NOW = new Date('2027-12-20T12:00:00Z');

async function message(orgId: string, id: string, createdAt: string): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    orgDb<Db>(tx)
      .insertInto('messages')
      .values({ id, org_id: orgId, body: 'Words.', callback: 'not_requested', created_at: new Date(createdAt) })
      .execute(),
  );
}

async function proof(orgId: string, callId: string, createdAt: string): Promise<void> {
  const ctx: CallContext = {
    orgId,
    agentId: `agt_${orgId}`,
    callId,
    direction: 'outbound',
    taskId: 'task_x',
    phone: '+15145550192',
  };
  await startCall(database, ctx);
  await withOrg(database.db, orgId, (tx) =>
    orgDb<Db>(tx)
      .insertInto('call_verifications')
      .values({
        org_id: orgId,
        call_id: callId,
        attempts_left: 3,
        proof: 'Yes, that is me.',
        created_at: new Date(createdAt),
      })
      .execute(),
  );
}

async function left(orgId: string) {
  return withOrg(database.db, orgId, async (tx) => ({
    messages: (await orgDb<Db>(tx).selectFrom('messages').select('id').orderBy('id').execute()).map((r) => r.id),
    proofs: (
      await orgDb<Db>(tx).selectFrom('call_verifications').select(['call_id', 'proof']).orderBy('call_id').execute()
    ).map((r) => [r.call_id, r.proof]),
  }));
}

beforeEach(async () => {
  await database.ready();
  await clearAppointments(database);
  await ensureOrg(database, DEFAULT_ORG);
  await ensureOrg(database, SHORT_ORG);
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ transcript_retention_days: 30 }).where('id', '=', SHORT_ORG).execute(),
  );
});

describe('appointments retention purge', () => {
  it('deletes messages and clears proof words older than the transcripts, by organization', async () => {
    // Default: 1 calendar year before 2027-12-20 12:00 is 2026-12-20 12:00.
    await message(DEFAULT_ORG, 'msg_old', '2026-12-20T11:59:00Z');
    await message(DEFAULT_ORG, 'msg_new', '2026-12-20T12:01:00Z');
    await proof(DEFAULT_ORG, 'call_ret_old', '2026-12-01T00:00:00Z');
    await proof(DEFAULT_ORG, 'call_ret_new', '2027-06-01T00:00:00Z');
    // 30 days: before 2027-11-20 12:00.
    await message(SHORT_ORG, 'msg_short_old', '2027-11-19T00:00:00Z');
    await message(SHORT_ORG, 'msg_short_new', '2027-11-21T00:00:00Z');

    const counts = await purgeExpiredContent(database.db as Kysely<VoiceDatabase>, NOW, silentLogger);
    expect(counts).toEqual({ messages: 2, proofs: 1 });
    expect(await left(DEFAULT_ORG)).toEqual({
      messages: ['msg_new'],
      proofs: [
        ['call_ret_new', 'Yes, that is me.'],
        ['call_ret_old', null],
      ],
    });
    expect((await left(SHORT_ORG)).messages).toEqual(['msg_short_new']);
    // Again: nothing left to do.
    expect(await purgeExpiredContent(database.db as Kysely<VoiceDatabase>, NOW, silentLogger)).toEqual({
      messages: 0,
      proofs: 0,
    });
  });

  it('is registered nightly, with the staff email jobs', () => {
    expect(jobs.map((job) => job.name)).toEqual([
      'appointments.staff_email',
      'appointments.voicemail_email',
      'appointments.retention',
    ]);
  });
});
