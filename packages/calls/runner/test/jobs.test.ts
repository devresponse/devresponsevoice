// The finish's jobs (9.1 step 8; IN-8): the recording, fetched from the call's engine and checked
// before it is stored, retried while the engine prepares it until the give-up bound (contracts Q12),
// and the summary through `llm.jobs`.

import { orgDb, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { checkAudioHead, withHead } from '../src/audio.ts';
import { RECORDING_GIVE_UP_MS, storeRecording, summarizeCall } from '../src/jobs.ts';
import { type Harness, harness } from './harness.ts';
import { clearCalls } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_jobs_a';
let h: Harness;

beforeEach(async () => {
  await clearCalls(database);
  h = harness(database);
});

/** A call that ended at the engine and in its record. */
async function ended(): Promise<{ callId: string; engineCallId: string }> {
  const placed = await h.inbound(ORG);
  h.engine.endCall(placed.engineCallId);
  await withOrg(database.db, ORG, (tx) =>
    orgDb(tx)
      .updateTable('calls')
      .set({ ended_at: h.now(), status: 'ended' })
      .where('id', '=', placed.callId)
      .execute(),
  );
  return placed;
}

describe('calls.recording', () => {
  it("stores the recording under the organization's prefix and sets the key", async () => {
    const { callId } = await ended();
    const again: unknown[] = [];
    expect(await storeRecording(h.services, { orgId: ORG, callId, round: 0 }, async (d) => void again.push(d))).toBe(
      'stored',
    );
    const row = await withOrg(database.db, ORG, (tx) =>
      orgDb(tx).selectFrom('calls').select('recording_key').where('id', '=', callId).executeTakeFirstOrThrow(),
    );
    expect(row.recording_key).toBe(`orgs/${ORG}/calls/${callId}/recording.wav`);
    expect(await h.store.head(row.recording_key ?? '')).toMatchObject({ contentType: 'audio/wav' });
    // Run again: nothing more to do.
    expect(await storeRecording(h.services, { orgId: ORG, callId, round: 0 }, async () => {})).toBe('skipped');
  });

  it('tries again later while the engine prepares it, and gives up a day after the call', async () => {
    const { callId, engineCallId } = await ended();
    h.engine.holdRecording(engineCallId, 30_000);
    const again: Array<{ round: number; startAfter: Date }> = [];
    const send = async (data: { round: number }, startAfter: Date) =>
      void again.push({ round: data.round, startAfter });
    expect(await storeRecording(h.services, { orgId: ORG, callId, round: 0 }, send)).toBe('pending');
    expect(again).toEqual([{ round: 1, startAfter: new Date(h.now().getTime() + 30_000) }]);
    h.clock?.advance(RECORDING_GIVE_UP_MS);
    expect(await storeRecording(h.services, { orgId: ORG, callId, round: 5 }, send)).toBe('gave_up');
  });

  it('refuses a recording whose first bytes are not its declared type', async () => {
    const { callId, engineCallId } = await (async () => {
      const placed = await h.inbound(ORG);
      h.engine.endCall(placed.engineCallId, {
        recording: { bytes: new TextEncoder().encode('not audio at all'), contentType: 'audio/wav' },
      });
      await withOrg(database.db, ORG, (tx) =>
        orgDb(tx)
          .updateTable('calls')
          .set({ ended_at: h.now(), status: 'ended' })
          .where('id', '=', placed.callId)
          .execute(),
      );
      return placed;
    })();
    expect(engineCallId).toBeDefined();
    expect(await storeRecording(h.services, { orgId: ORG, callId, round: 0 }, async () => {})).toBe('refused');
  });

  it('reads the head of a stream without losing it', async () => {
    const parts = [new Uint8Array([82, 73]), new Uint8Array([70, 70, 0, 0, 0, 0, 87, 65, 86, 69, 1, 2])];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(part);
        controller.close();
      },
    });
    const { head, body } = await withHead(stream, 12);
    expect(checkAudioHead(head, 'audio/wav')).toBe(true);
    const all = new Uint8Array(await new Response(body).arrayBuffer());
    expect([...all]).toEqual([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69, 1, 2]);
  });
});

describe('calls.summary', () => {
  it('summarizes the turns with the llm.jobs model, once', async () => {
    const { callId } = await ended();
    await withOrg(database.db, ORG, (tx) =>
      orgDb(tx)
        .insertInto('call_turns')
        .values([
          { org_id: ORG, call_id: callId, seq: 0, speaker: 'agent', text: 'How can I help?', at_ms: 0 },
          { org_id: ORG, call_id: callId, seq: 1, speaker: 'caller', text: 'I want to book a cleaning.', at_ms: 2_000 },
        ])
        .execute(),
    );
    h.model.reply('The caller asked to book a cleaning.');
    expect(await summarizeCall(h.services, { orgId: ORG, callId })).toBe('written');
    expect(await summarizeCall(h.services, { orgId: ORG, callId })).toBe('skipped');
    const row = await withOrg(database.db, ORG, (tx) =>
      orgDb(tx).selectFrom('calls').select('summary').where('id', '=', callId).executeTakeFirstOrThrow(),
    );
    expect(row.summary).toBe('The caller asked to book a cleaning.');
    expect(h.model.requests.at(0)?.prompt).toContain('Caller: I want to book a cleaning.');
  });
});
