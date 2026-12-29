// The voicemail import, the count of calls the safety net took, the check for a lost recording, and
// the nightly purge (briefs Q26, Q27; QUESTIONS.md Q10, Q11), against the fake Twilio cloud, the
// contracts' fakes and the test database. One account's list holds two organizations' voicemails, and
// each lands only in its own organization's rows, messages and storage keys.

import { METRICS, RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import { recordMetrics } from '@devresponse/voice-core/testing';
import { inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { deployAccount } from '../src/accounts.ts';
import { SYNC_NAMES } from '../src/function.ts';
import { ALERTS, importPass, RECONCILE_AFTER_MS } from '../src/import.ts';
import { purgeVoicemailRecordings } from '../src/purge.ts';
import type { FakeTwilioAccountState } from './fake-twilio-api.ts';
import {
  clearAll,
  ownAccount,
  seedNumber,
  seedTrunk,
  setCallsSettings,
  setSafetyNet,
  type World,
  world,
} from './helpers.ts';

const database = useTestDatabase();
const A = 'org_import_a';
const B = 'org_import_b';
const NUM_A = '+15145550111';
const NUM_B = '+15145550112';
const UNKNOWN = '+15145550119';
const CALLER = '+15145550191';
const AUDIO = new TextEncoder().encode('ID3 fake mp3 audio');

let w: World;
let account: FakeTwilioAccountState;

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(A);
  await database.seedOrg(B);
  for (const org of [A, B]) {
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (trx) =>
        trx
          .insertInto('core.agents')
          .values({ id: `agt_${org}`, org_id: org, name: 'Front desk' })
          .onConflict((oc) => oc.column('id').doNothing())
          .execute(),
      ),
    );
  }
});

beforeEach(async () => {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.callback_requests').execute();
      await trx.deleteFrom('calls.voicemails').execute();
      await trx.deleteFrom('calls.calls').execute();
      await trx.deleteFrom('calls.outbox').execute();
    }),
  );
  // Also empties calls.org_settings, so no organization keeps a recording retention.
  await clearAll(database);
  w = world(database);
  await setSafetyNet(database, A, { mode: 'voicemail' });
  await setSafetyNet(database, B, { mode: 'voicemail' });
  await seedTrunk(database, w, { id: 'trk_platform', orgId: null, credential: w.platform, name: 'voice-platform' });
  await seedNumber(database, {
    id: 'num_a',
    orgId: A,
    e164: NUM_A,
    credentialId: 'env:twilio',
    trunkId: 'trk_platform',
  });
  await seedNumber(database, {
    id: 'num_b',
    orgId: B,
    e164: NUM_B,
    credentialId: 'env:twilio',
    trunkId: 'trk_platform',
  });
  await deployAccount(w.deps, 'env:twilio');
  account = w.cloud.account(w.platform);
});

let seq = 0;
/** What the deployed Function writes for a voicemail: a call item, a recording at Twilio and its item. */
function voicemail(to: string, opts: { from?: string | null; seconds?: number; at?: Date; item?: boolean } = {}) {
  seq++;
  const callSid = `CA${seq.toString().padStart(32, '0')}`;
  const recordingSid = `RE${seq.toString().padStart(32, '0')}`;
  const at = (opts.at ?? w.clock.now()).toISOString();
  const from = opts.from === undefined ? CALLER : opts.from;
  account.recordings.set(recordingSid, { sid: recordingSid, contentType: 'audio/mpeg', body: AUDIO, callSid, at });
  account.sync.addListItem(SYNC_NAMES.list, {
    kind: 'call',
    callSid,
    to,
    from,
    at,
    mode: 'voicemail',
    outcome: 'voicemail',
    reason: 'mapped',
  });
  if (opts.item !== false) {
    account.sync.addListItem(SYNC_NAMES.list, {
      kind: 'recording',
      callSid,
      to,
      from,
      recordingSid,
      durationSeconds: opts.seconds ?? 42,
      at,
    });
  }
  return { callSid, recordingSid };
}

/** The organization's safety-net voicemails, each with the ID of the message (callback request) naming it. */
async function rows(orgId: string) {
  return withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.voicemails as v')
        .selectAll('v')
        .select((eb) =>
          eb
            .selectFrom('calls.callback_requests as m')
            .select('m.id')
            .whereRef('m.voicemail_id', '=', 'v.id')
            .limit(1)
            .as('message_id'),
        )
        .where('v.source', '=', 'safety_net')
        .orderBy('v.received_at')
        .execute(),
    ),
  );
}

/** The organization's `calls.voicemail.received.v1` events in the calls outbox, oldest first. */
async function voicemailEvents(orgId: string) {
  return withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.outbox')
        .select(['aggregate_type', 'aggregate_id', 'aggregate_version', 'payload'])
        .where('type', '=', 'calls.voicemail.received.v1')
        .orderBy('id')
        .execute(),
    ),
  );
}

function listKinds(): string[] {
  return account.sync.list(SYNC_NAMES.list).map((i) => String(i.data.kind));
}

describe('the import', () => {
  it('files each voicemail under its own organization: rows, messages and storage keys', async () => {
    const a = voicemail(NUM_A, { seconds: 42 });
    const b = voicemail(NUM_B, { seconds: 7 });
    const pass = await importPass(w.deps);
    expect(pass).toMatchObject({ accounts: 1, imported: 2, failedAccounts: [] });

    const [rowA] = await rows(A);
    const [rowB] = await rows(B);
    expect((await rows(A)).length).toBe(1);
    expect((await rows(B)).length).toBe(1);
    expect(rowA).toMatchObject({ org_id: A, phone_number_id: 'num_a', from_number: CALLER, carrier: 'twilio' });
    expect(rowA?.carrier_call_id).toBe(a.callSid);
    expect(rowB?.carrier_call_id).toBe(b.callSid);
    expect(rowA?.recording_key).toBe(`orgs/${A}/voicemails/${rowA?.id}/recording.mp3`);
    expect(rowB?.recording_key).toBe(`orgs/${B}/voicemails/${rowB?.id}/recording.mp3`);
    expect(w.stores.r2.bytesOf(rowA?.recording_key as string)).toEqual(AUDIO);

    const [messageA] = w.messages.messagesOf(A);
    expect(w.messages.messagesOf(A).length).toBe(1);
    expect(w.messages.messagesOf(B).length).toBe(1);
    expect(messageA).toMatchObject({ id: rowA?.message_id, source: 'voicemail', from: CALLER, callId: null });
    expect(messageA?.body).toContain('42 seconds');
    expect(w.messages.messagesOf(B)[0]?.id).toBe(rowB?.message_id);

    // A can't see B's row, under its own organization's transaction.
    const seen = await withOrg(database.db, A, (tx) =>
      inModule(tx, 'calls', (trx) => trx.selectFrom('calls.voicemails').select('org_id').execute()),
    );
    expect(seen.map((r) => r.org_id)).toEqual([A]);

    // Deleted at Twilio once imported; the call items wait for the lost-recording check.
    expect(account.deletedRecordings.sort()).toEqual([a.recordingSid, b.recordingSid].sort());
    expect(listKinds()).toEqual(['call', 'call']);
  });

  it('emits calls.voicemail.received.v1 once per voicemail, naming its message (calls baseline header)', async () => {
    voicemail(NUM_A, { seconds: 42 });
    await importPass(w.deps);
    await importPass(w.deps);
    const [row] = await rows(A);
    const events = await voicemailEvents(A);
    expect(events.length).toBe(1);
    expect(events[0]).toMatchObject({
      aggregate_type: 'voicemail',
      aggregate_id: row?.id,
      aggregate_version: String(row?.version),
    });
    expect(events[0]?.payload).toEqual({
      voicemail_id: row?.id,
      source: 'safety_net',
      callback_request_id: row?.message_id,
      phone_number_id: 'num_a',
      contact_id: null,
      from_number: CALLER,
      received_at: row?.received_at.toISOString(),
      duration_seconds: 42,
      has_recording: true,
    });
    expect(await voicemailEvents(B)).toEqual([]);
  });

  it('imports a voicemail once, even when the import runs again or stopped half way', async () => {
    voicemail(NUM_A);
    // The recording can't be deleted at Twilio: the message is made, the item stays.
    w.cloud.failNext(/DELETE https:\/\/api\.twilio\.com\/.*\/Recordings\//);
    await importPass(w.deps);
    expect(w.messages.messagesOf(A).length).toBe(1);
    expect(listKinds()).toContain('recording');
    await importPass(w.deps);
    await importPass(w.deps);
    expect(w.messages.messagesOf(A).length).toBe(1);
    expect((await rows(A)).length).toBe(1);
    expect(listKinds()).not.toContain('recording');
  });

  it('tries again next minute when the store refuses the recording, with no message made meanwhile', async () => {
    voicemail(NUM_A);
    w.stores.r2.failNext('unavailable', { method: 'put' });
    await importPass(w.deps);
    expect(w.messages.messagesOf(A)).toEqual([]);
    expect((await rows(A))[0]?.message_id).toBeNull();
    expect(w.log.lines.some((l) => l.level === 'error' && /import failed/.test(String(l.msg ?? l.message)))).toBe(true);
    await importPass(w.deps);
    expect(w.messages.messagesOf(A).length).toBe(1);
    expect((await rows(A))[0]?.recording_key).not.toBeNull();
  });

  it("keeps a withheld caller's number out, and makes a message even if Twilio lost the audio", async () => {
    const { recordingSid } = voicemail(NUM_A, { from: null });
    account.recordings.delete(recordingSid);
    await importPass(w.deps);
    const [row] = await rows(A);
    expect(row).toMatchObject({ from_number: null, recording_key: null });
    expect(w.messages.messagesOf(A)[0]).toMatchObject({ from: null, source: 'voicemail' });
    expect(w.log.lines.some((l) => l.msg === ALERTS.noRecording || l.message === ALERTS.noRecording)).toBe(true);
  });

  it("leaves a voicemail for a number Voice doesn't hold at Twilio, for the operator", async () => {
    const { recordingSid } = voicemail(UNKNOWN);
    await importPass(w.deps);
    expect(account.recordings.has(recordingSid)).toBe(true);
    expect(listKinds()).toContain('recording');
    expect(w.messages.messagesOf(A)).toEqual([]);
  });

  it('reports a voicemail left at Twilio once as an error, then as a warning', async () => {
    voicemail(UNKNOWN);
    await importPass(w.deps);
    await importPass(w.deps);
    await importPass(w.deps);
    const lines = w.log.lines.filter((l) => (l.msg ?? l.message) === ALERTS.unknownVoicemail);
    expect(lines.map((l) => l.level)).toEqual(['error', 'warn', 'warn']);
  });

  it("never files an item naming a number another account holds: an organization's own account can't write into another's messages", async () => {
    const own = ownAccount(w, A, 7);
    await seedTrunk(database, w, { id: 'trk_a', orgId: A, credential: own, name: 'voice-org-a' });
    await seedNumber(database, {
      id: 'num_a_own',
      orgId: A,
      e164: '+15145550113',
      credentialId: own.id,
      trunkId: 'trk_a',
    });
    await deployAccount(w.deps, own.id);
    const ownState = w.cloud.account(own);
    // A writes into its own account's list an item naming B's number, held by the platform account.
    ownState.recordings.set('RE_forged', {
      sid: 'RE_forged',
      contentType: 'audio/mpeg',
      body: AUDIO,
      callSid: 'CA_forged',
      at: w.clock.now().toISOString(),
    });
    ownState.sync.addListItem(SYNC_NAMES.list, {
      kind: 'call',
      callSid: 'CA_forged',
      to: NUM_B,
      from: CALLER,
      at: w.clock.now().toISOString(),
      mode: 'voicemail',
      outcome: 'voicemail',
      reason: 'mapped',
    });
    ownState.sync.addListItem(SYNC_NAMES.list, {
      kind: 'recording',
      callSid: 'CA_forged',
      to: NUM_B,
      from: CALLER,
      recordingSid: 'RE_forged',
      durationSeconds: 5,
      at: w.clock.now().toISOString(),
    });
    await importPass(w.deps);
    w.clock.advance(RECONCILE_AFTER_MS + 1);
    await importPass(w.deps);
    expect(await rows(B)).toEqual([]);
    expect(w.messages.messagesOf(B)).toEqual([]);
    expect([...w.stores.r2.keys(), ...w.stores.s3.keys()].filter((k) => k.startsWith(`orgs/${B}/`))).toEqual([]);
    expect(ownState.recordings.has('RE_forged')).toBe(true);
    expect(w.log.lines.some((l) => (l.msg ?? l.message) === ALERTS.tookCalls && l.org_id === B)).toBe(false);
  });

  it("never writes a caller's number in its log lines", async () => {
    voicemail(NUM_A);
    voicemail(UNKNOWN);
    await importPass(w.deps);
    w.clock.advance(RECONCILE_AFTER_MS + 1);
    await importPass(w.deps);
    expect(JSON.stringify(w.log.lines)).not.toContain(CALLER);
  });
});

describe('the calls the safety net took', () => {
  function message(line: Record<string, unknown>): unknown {
    return line.msg ?? line.message;
  }

  it('logs one error line per organization with the count, once', async () => {
    voicemail(NUM_A);
    voicemail(NUM_A);
    voicemail(NUM_B);
    voicemail(UNKNOWN);
    await importPass(w.deps);
    const took = w.log.lines.filter((l) => message(l) === ALERTS.tookCalls);
    expect(took.map((l) => [l.level, l.org_id, l.calls]).sort()).toEqual([
      ['error', A, 2],
      ['error', B, 1],
    ]);
    expect(w.log.lines.find((l) => message(l) === ALERTS.tookUnknownCalls)).toMatchObject({ calls: 1 });
    const before = w.log.lines.length;
    await importPass(w.deps);
    expect(w.log.lines.slice(before).filter((l) => message(l) === ALERTS.tookCalls)).toEqual([]);
  });

  it('counts the calls in voice.inbound.calls once, by who answered them', async () => {
    const recorder = recordMetrics();
    try {
      voicemail(NUM_A);
      voicemail(NUM_B);
      voicemail(UNKNOWN);
      await importPass(w.deps);
      await importPass(w.deps);
      expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([{ value: 2, attributes: { answered_by: 'safety_net' } }]);
    } finally {
      recorder.stop();
    }
  });

  it('counts a call the limits passed on in a warning line instead', async () => {
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx
          .insertInto('calls.calls')
          .values({
            id: 'call_refused',
            org_id: A,
            agent_id: `agt_${A}`,
            direction: 'inbound',
            from_number: CALLER,
            to_number: NUM_A,
            engine: 'gpt-live',
            status: 'ended',
            outcome: 'out_of_minutes',
            started_at: new Date(w.clock.now().getTime() - 20_000),
            ended_at: new Date(w.clock.now().getTime() - 20_000),
          })
          .execute(),
      ),
    );
    voicemail(NUM_A);
    voicemail(NUM_A, { from: '+15145550192' });
    const recorder = recordMetrics();
    try {
      await importPass(w.deps);
      expect(recorder.points(METRICS.INBOUND_CALLS)).toEqual([
        { value: 1, attributes: { answered_by: 'safety_net' } },
        { value: 1, attributes: { answered_by: 'safety_net_limits' } },
      ]);
    } finally {
      recorder.stop();
    }
    const lines = w.log.lines.filter((l) => message(l) === ALERTS.tookCalls || message(l) === ALERTS.tookLimitedCalls);
    expect(lines.map((l) => [l.level, message(l), l.calls])).toEqual([
      ['error', ALERTS.tookCalls, 1],
      ['warn', ALERTS.tookLimitedCalls, 1],
    ]);
  });
});

describe('a recording whose list item never came', () => {
  it('is found from its call once the call is old enough, imported, and the call item deleted', async () => {
    const lost = voicemail(NUM_A, { item: false });
    await importPass(w.deps);
    expect(w.messages.messagesOf(A)).toEqual([]);
    w.clock.advance(RECONCILE_AFTER_MS + 1);
    await importPass(w.deps);
    expect(w.messages.messagesOf(A).length).toBe(1);
    expect((await rows(A))[0]?.carrier_call_id).toBe(lost.callSid);
    expect(account.deletedRecordings).toContain(lost.recordingSid);
    expect(listKinds()).toEqual([]);
    expect(w.log.lines.some((l) => (l.msg ?? l.message) === ALERTS.lostItem)).toBe(true);
  });

  it('is not imported twice when its item comes late', async () => {
    const late = voicemail(NUM_A, { item: false });
    w.clock.advance(RECONCILE_AFTER_MS + 1);
    await importPass(w.deps);
    account.recordings.set(late.recordingSid, {
      sid: late.recordingSid,
      contentType: 'audio/mpeg',
      body: AUDIO,
      callSid: late.callSid,
      at: w.clock.now().toISOString(),
    });
    account.sync.addListItem(SYNC_NAMES.list, {
      kind: 'recording',
      callSid: late.callSid,
      to: NUM_A,
      from: CALLER,
      recordingSid: late.recordingSid,
      durationSeconds: 42,
      at: w.clock.now().toISOString(),
    });
    await importPass(w.deps);
    expect(w.messages.messagesOf(A).length).toBe(1);
  });
});

describe('the nightly purge', () => {
  it("deletes recordings past the organization's retention from every store, and keeps the message", async () => {
    await setCallsSettings(database, B, { recording_retention_days: 30 });
    voicemail(NUM_A);
    voicemail(NUM_B);
    await importPass(w.deps);
    const keyA = (await rows(A))[0]?.recording_key as string;
    const keyB = (await rows(B))[0]?.recording_key as string;
    w.stores.s3.seed(keyB, AUDIO);

    w.clock.advance(31 * 86_400_000);
    expect(await purgeVoicemailRecordings(w.deps)).toEqual({ recordings: 1, kept: 0 });
    expect((await rows(B))[0]?.recording_key).toBeNull();
    expect(w.stores.r2.bytesOf(keyB)).toBeNull();
    expect(w.stores.s3.bytesOf(keyB)).toBeNull();
    expect((await rows(A))[0]?.recording_key).toBe(keyA);
    expect(w.messages.messagesOf(B).length).toBe(1);

    w.clock.advance((RETENTION_DEFAULTS.RECORDINGS_DAYS - 30) * 86_400_000);
    w.stores.r2.failNext('unavailable', { method: 'delete' });
    expect(await purgeVoicemailRecordings(w.deps)).toEqual({ recordings: 0, kept: 1 });
    expect((await rows(A))[0]?.recording_key).toBe(keyA);
    expect(await purgeVoicemailRecordings(w.deps)).toEqual({ recordings: 1, kept: 0 });
    expect((await rows(A))[0]?.recording_key).toBeNull();
  });
});

describe('from the call to the message', () => {
  it('a voicemail left while Voice was down becomes a message once it is back', async () => {
    const { mapSyncPass } = await import('../src/pass.ts');
    await mapSyncPass(w.deps, async () => {});
    const row = await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx
          .selectFrom('calls.safety_net_accounts')
          .select('url')
          .where('credential_id', '=', 'env:twilio')
          .executeTakeFirstOrThrow(),
      ),
    );
    // Voice is down: only Twilio's side runs.
    const fn = w.cloud.runtime(row.url as string);
    const answer = await fn.invoke({ CallSid: 'CA_e2e', To: NUM_B, From: CALLER });
    const record = answer.verbs.find((v) => v.verb === 'Record');
    account.recordings.set('RE_e2e', {
      sid: 'RE_e2e',
      contentType: 'audio/mpeg',
      body: AUDIO,
      callSid: 'CA_e2e',
      at: w.clock.now().toISOString(),
    });
    await fn.follow(record?.attributes.recordingStatusCallback, {
      CallSid: 'CA_e2e',
      RecordingSid: 'RE_e2e',
      RecordingStatus: 'completed',
      RecordingDuration: '65',
      RecordingStartTime: w.clock.now().toUTCString(),
    });
    // Voice is back.
    await importPass(w.deps);
    const [message] = w.messages.messagesOf(B);
    expect(message).toMatchObject({ source: 'voicemail', from: CALLER });
    expect(message?.body).toContain('1 minute 5 seconds');
    expect(w.messages.messagesOf(A)).toEqual([]);
    expect((await rows(B))[0]?.message_id).toBe(message?.id);
  });
});
