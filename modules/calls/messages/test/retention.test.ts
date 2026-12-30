// The nightly purge of messages and proof words (QUESTIONS.md Q14): they go when the organization's
// transcripts do, by its own `calls.org_settings.transcript_retention_days`, or after 1 calendar year
// by default. Messages are the three tables /v1/messages lists: messages taken on calls, safety-net
// voicemails (kept while their recording is) and the chat module's hand-offs.

import type { CallContext } from '@devresponse/voice-contracts';
import { inModule, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { Kysely } from 'kysely';
import { jobs } from '../src/jobs.ts';
import { purgeExpiredContent } from '../src/retention.ts';
import { clearMessages, ensureOrg, silentLogger, startCall, startConversation } from './helpers.ts';

const database = useTestDatabase();
const DEFAULT_ORG = 'org_retention_default';
const SHORT_ORG = 'org_retention_short';
const NOW = new Date('2027-12-20T12:00:00Z');

async function message(orgId: string, id: string, createdAt: string): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.callback_requests')
        .values({ id, org_id: orgId, body: 'Words.', created_at: new Date(createdAt) })
        .execute(),
    ),
  );
}

async function voicemail(orgId: string, id: string, createdAt: string, recordingKey: string | null): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.voicemails')
        .values({
          id,
          org_id: orgId,
          source: 'safety_net',
          recording_key: recordingKey,
          received_at: new Date(createdAt),
          created_at: new Date(createdAt),
        })
        .execute(),
    ),
  );
}

async function handoff(orgId: string, id: string, createdAt: string): Promise<void> {
  await startConversation(database, orgId, `chc_${orgId}`);
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'chat', (db) =>
      db
        .insertInto('chat.handoff_requests')
        .values({
          id,
          org_id: orgId,
          conversation_id: `chc_${orgId}`,
          name: 'Visitor',
          email: 'visitor@example.test',
          body: 'Words.',
          created_at: new Date(createdAt),
        })
        .execute(),
    ),
  );
}

async function proof(orgId: string, callId: string, createdAt: string): Promise<void> {
  const ctx: CallContext = {
    orgId,
    agentId: `agt_${orgId}`,
    callId,
    direction: 'inbound',
    taskId: null,
    phone: '+15145550192',
    keypad: true,
  };
  await startCall(database, ctx);
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .insertInto('calls.verifications')
        .values({
          org_id: orgId,
          call_id: callId,
          attempts_left: 3,
          proof: 'Yes, that is me.',
          created_at: new Date(createdAt),
        })
        .execute(),
    ),
  );
}

async function left(orgId: string) {
  return withOrg(database.db, orgId, async (tx) => ({
    messages: [
      ...(await inModule(tx, 'calls', (db) => db.selectFrom('calls.callback_requests').select('id').execute())),
      ...(await inModule(tx, 'calls', (db) => db.selectFrom('calls.voicemails').select('id').execute())),
      ...(await inModule(tx, 'chat', (db) => db.selectFrom('chat.handoff_requests').select('id').execute())),
    ]
      .map((r) => r.id)
      .sort(),
    proofs: (
      await inModule(tx, 'calls', (db) =>
        db.selectFrom('calls.verifications').select(['call_id', 'proof']).orderBy('call_id').execute(),
      )
    ).map((r) => [r.call_id, r.proof]),
  }));
}

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  await ensureOrg(database, DEFAULT_ORG);
  await ensureOrg(database, SHORT_ORG);
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (db) =>
      db.insertInto('calls.org_settings').values({ org_id: SHORT_ORG, transcript_retention_days: 30 }).execute(),
    ),
  );
});

describe('calls messages retention purge', () => {
  it('deletes messages and clears proof words older than the transcripts, by organization', async () => {
    // Default: 1 calendar year before 2027-12-20 12:00 is 2026-12-20 12:00.
    await message(DEFAULT_ORG, 'msg_old', '2026-12-20T11:59:00Z');
    await message(DEFAULT_ORG, 'msg_new', '2026-12-20T12:01:00Z');
    await voicemail(DEFAULT_ORG, 'msg_vm_old', '2026-12-01T00:00:00Z', null);
    await voicemail(DEFAULT_ORG, 'msg_vm_recorded', '2026-12-01T00:00:00Z', 'recordings/vm.wav');
    await handoff(DEFAULT_ORG, 'msg_chat_old', '2026-12-01T00:00:00Z');
    await handoff(DEFAULT_ORG, 'msg_chat_new', '2027-12-01T00:00:00Z');
    await proof(DEFAULT_ORG, 'call_ret_old', '2026-12-01T00:00:00Z');
    await proof(DEFAULT_ORG, 'call_ret_new', '2027-06-01T00:00:00Z');
    // 30 days: before 2027-11-20 12:00.
    await message(SHORT_ORG, 'msg_short_old', '2027-11-19T00:00:00Z');
    await message(SHORT_ORG, 'msg_short_new', '2027-11-21T00:00:00Z');

    const counts = await purgeExpiredContent(database.db as Kysely<VoiceDatabase>, NOW, silentLogger);
    expect(counts).toEqual({ messages: 4, proofs: 1 });
    expect(await left(DEFAULT_ORG)).toEqual({
      // A voicemail whose recording is still kept stays until the recording's own retention.
      messages: ['msg_chat_new', 'msg_new', 'msg_vm_recorded'],
      proofs: [
        ['call_ret_new', 'Yes, that is me.'],
        ['call_ret_old', null],
      ],
    });
    expect((await left(SHORT_ORG)).messages).toEqual(['msg_short_new']);
    // A purged hand-off says so in the chat module's outbox, so the inbox drops its item.
    const deleted = await withOrg(database.db, DEFAULT_ORG, (tx) =>
      inModule(tx, 'chat', (db) =>
        db
          .selectFrom('chat.outbox')
          .select(['aggregate_id', 'aggregate_type', 'aggregate_version', 'payload'])
          .where('type', '=', 'chat.handoff.deleted.v1')
          .execute(),
      ),
    );
    expect(deleted).toMatchObject([
      {
        aggregate_id: 'msg_chat_old',
        aggregate_type: 'chat_handoff',
        aggregate_version: '2',
        payload: { handoff_id: 'msg_chat_old', conversation_id: `chc_${DEFAULT_ORG}`, version: 2 },
      },
    ]);
    // Again: nothing left to do.
    expect(await purgeExpiredContent(database.db as Kysely<VoiceDatabase>, NOW, silentLogger)).toEqual({
      messages: 0,
      proofs: 0,
    });
  });

  it('is registered nightly, with the voicemail email job', () => {
    expect(jobs.map((job) => job.name)).toEqual([
      'calls.voicemail_email',
      'calls.messages_retention',
      'calls.code_message_send',
      'calls.code_message_email',
      'calls.code_messages_purge',
    ]);
  });
});
