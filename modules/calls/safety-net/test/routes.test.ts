// `GET /v1/messages/{id}/recording` (10.4 "Messages"; packages/contracts QUESTIONS.md Q266): a
// voicemail's message redirects to a signed URL from the store that holds the recording, or answers
// it as JSON with its expiry when asked with `Accept: application/json` (10.4 "Files"); a message
// with no voicemail, a purged recording and one in no store answer 404; another organization's
// voicemail is a 404 (12; AGENTS.md); reading messages is the scope, which staff acting for the
// organization have too.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import { type KitCaller, type OrgId, UPLOAD_LIMITS, type VoicePermission } from '@devresponse/voice-contracts';
import { FakeNotifications, inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { routes } from '../src/routes.ts';
import { type World, world } from './helpers.ts';

const database = useTestDatabase();
const A = 'org_playback_a';
const B = 'org_playback_b';
const OPERATOR = 'org_devresponse';
const AUDIO = new TextEncoder().encode('ID3 fake mp3 audio');

let w: World;
let call: (
  path: string,
  token: string,
  headers?: Record<string, string>,
) => Promise<{ status: number; location: string | null; cacheControl: string | null; body: unknown }>;

function caller(permissions: VoicePermission[], orgId: OrgId, now: Date): KitCaller {
  return {
    userId: orgId === OPERATOR ? 'usr_staff' : `usr_${orgId}`,
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  };
}

/**
 * A voicemail the import made: its `calls.voicemails` row, the message (`calls.callback_requests` row)
 * naming it and, when a store is named, the recording there.
 */
async function voicemail(
  orgId: string,
  n: number,
  opts: { key?: string | null; store?: 'r2' | 's3' | null } = {},
): Promise<{ messageId: string; key: string | null }> {
  const key = opts.key === undefined ? `orgs/${orgId}/voicemails/vm_play_${n}/recording.mp3` : opts.key;
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      await trx
        .insertInto('calls.voicemails')
        .values({
          id: `vm_play_${n}`,
          org_id: orgId,
          source: 'safety_net',
          from_number: '+15145550191',
          carrier: 'twilio',
          carrier_call_id: `CA_play_${n}`,
          recording_key: key,
          duration_seconds: 12,
          received_at: w.clock.now(),
        })
        .execute();
      await trx
        .insertInto('calls.callback_requests')
        .values({
          id: `msg_play_${n}`,
          org_id: orgId,
          voicemail_id: `vm_play_${n}`,
          from_number: '+15145550191',
          body: 'Voicemail, 12 seconds.',
        })
        .execute();
    }),
  );
  const store = opts.store === undefined ? 'r2' : opts.store;
  if (key !== null && store !== null) w.stores[store].seed(key, AUDIO, 'audio/mpeg');
  return { messageId: `msg_play_${n}`, key };
}

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(A);
  await database.seedOrg(B);
});

beforeEach(async () => {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.callback_requests').where('id', 'like', 'msg_play_%').execute();
      await trx.deleteFrom('calls.voicemails').where('id', 'like', 'vm_play_%').execute();
    }),
  );
  w = world(database);
  const now = w.clock.now();
  const services: Services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: w.adapters,
    jobs: {
      send: async () => null,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: w.clock.now,
    logger: w.log.logger,
    domains: {},
  };
  const callers: Record<string, KitCaller> = {
    reader: caller(['voice.calls.read'], A, now),
    manager: caller(['voice.calls.manage'], A, now),
    outbound: caller(['voice.outbound.manage', 'voice.agents.manage'], A, now),
    other: caller(['voice.calls.read'], B, now),
    operator: caller(['voice.ops.read'], OPERATOR, now),
  };
  const verifier: KitTokenVerifier = {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new Error('unknown test token');
      return found;
    },
  };
  const { app } = createApiApp({ verifier, routers: [routes], logger: services.logger, now: w.clock.now, services });
  call = async (path, token, headers = {}) => {
    const res = await app.request(
      new Request(`http://voice.test${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } }),
    );
    const text = await res.text();
    return {
      status: res.status,
      location: res.headers.get('location'),
      cacheControl: res.headers.get('cache-control'),
      body: res.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : null,
    };
  };
});

describe('GET /v1/messages/{id}/recording', () => {
  it('redirects to a signed URL, valid 5 minutes, from the store that holds the recording', async () => {
    const live = await voicemail(A, 1);
    const res = await call(`/v1/messages/${live.messageId}/recording`, 'reader');
    expect([res.status, res.cacheControl]).toEqual([302, 'no-store']);
    expect(res.location).toBe(await w.stores.r2.signGet(live.key ?? '', UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS));
    const download = await w.stores.r2.downloadThroughSignedUrl(res.location ?? '');
    expect(download.status).toBe(200);
    if (download.status === 200) {
      expect([download.body, download.contentType, download.disposition]).toEqual([AUDIO, 'audio/mpeg', 'attachment']);
    }
    // A recording only the other store still holds, as after a switch of the storage binding (7.4).
    const older = await voicemail(A, 2, { store: 's3' });
    const fromS3 = await call(`/v1/messages/${older.messageId}/recording`, 'reader');
    expect([fromS3.status, fromS3.location]).toEqual([
      302,
      await w.stores.s3.signGet(older.key ?? '', UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS),
    ]);
  });

  it('answers the signed URL and its expiry as JSON when asked with Accept: application/json (10.4 "Files")', async () => {
    const live = await voicemail(A, 7);
    const json = { accept: 'application/json' };
    const res = await call(`/v1/messages/${live.messageId}/recording`, 'reader', json);
    const url = await w.stores.r2.signGet(live.key ?? '', UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
    const expiresAt = new Date(
      (Math.floor(w.clock.now().getTime() / 1000) + UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS) * 1000,
    ).toISOString();
    expect([res.status, res.location, res.cacheControl, res.body]).toEqual([
      200,
      null,
      'no-store',
      { url, expires_at: expiresAt },
    ]);
    const download = await w.stores.r2.downloadThroughSignedUrl(url);
    expect(download.status).toBe(200);
    // A message with no voicemail is still a 404, as problem+json.
    expect((await call('/v1/messages/msg_play_none/recording', 'reader', json)).status).toBe(404);
  });

  it('answers 404 for a message with no voicemail, a purged recording and one in no store, which it logs', async () => {
    expect((await call('/v1/messages/msg_play_none/recording', 'reader')).status).toBe(404);
    const purged = await voicemail(A, 3, { key: null });
    expect((await call(`/v1/messages/${purged.messageId}/recording`, 'reader')).status).toBe(404);
    const lost = await voicemail(A, 4, { store: null });
    expect((await call(`/v1/messages/${lost.messageId}/recording`, 'reader')).status).toBe(404);
    const warned = w.log.lines.filter((line) => line.msg === 'a voicemail names a recording that is in no store');
    expect(warned.map((line) => [line.level, line.voicemail])).toEqual([['warn', 'vm_play_4']]);
  });

  it("answers 404 for another organization's voicemail (12; AGENTS.md)", async () => {
    const theirs = await voicemail(B, 5);
    expect((await call(`/v1/messages/${theirs.messageId}/recording`, 'reader')).status).toBe(404);
    expect((await call(`/v1/messages/${theirs.messageId}/recording`, 'other')).status).toBe(302);
  });

  it('needs voice.calls.read or voice.calls.manage; staff acting for the organization may play it', async () => {
    const live = await voicemail(A, 6);
    const path = `/v1/messages/${live.messageId}/recording`;
    expect((await call(path, 'manager')).status).toBe(302);
    expect((await call(path, 'outbound')).status).toBe(403);
    expect((await call(path, 'operator', { 'dr-act-as': A })).status).toBe(302);
    expect((await call(path, 'operator')).status).toBe(403);
  });
});
