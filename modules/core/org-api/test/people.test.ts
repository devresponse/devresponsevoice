// The people lookup (6.4 "People details"; contracts Q243) against peopleDirectoryContract, over an
// HTTP-level fake of the kit, then the platform client's own rules: the token exchange, its renewal,
// a revoked token, timeouts and malformed answers.

import { KIT_SYNC, PeopleLookupError } from '@devresponse/voice-contracts';
import type { PeopleDirectoryDriver } from '@devresponse/voice-contracts/suites';
import { peopleDirectoryContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createKitPlatformClient } from '../src/kit-client.ts';
import { KitLookupError } from '../src/kit-http.ts';
import { createPeopleDirectory } from '../src/people.ts';
import { CLIENT_ID, CLIENT_SECRET, FakeKit, KIT_URL, ManualClock } from './helpers.ts';

function setUp(options: { clientId?: string | undefined; timeoutMs?: number } = {}) {
  const clock = new ManualClock();
  const kit = new FakeKit();
  const client = createKitPlatformClient({
    kitUrl: `${KIT_URL}/`,
    clientId: 'clientId' in options ? options.clientId : CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    fetch: kit.fetch,
    now: clock.now,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const directory = createPeopleDirectory({ kit: client, now: clock.now });
  return { clock, kit, client, directory };
}

peopleDirectoryContract('KitPeopleDirectory over HTTP', {
  create: () => {
    const { clock, kit, directory } = setUp();
    const driver: PeopleDirectoryDriver = {
      setOrganization: (orgId, answer) => {
        kit.organizations.set(orgId, answer);
      },
      setUser: (userId, answer) => {
        kit.users.set(userId, answer);
      },
      setKitDown: (down) => {
        kit.down = down;
      },
      advanceClock: (ms) => clock.advance(ms),
      kitRequests: () => kit.requests,
    };
    return { subject: directory, driver };
  },
});

describe('the kit platform client', () => {
  it('exchanges the client ID and secret with client_credentials and no resource, once, then reuses the token', async () => {
    const { kit, client } = setUp();
    kit.users.set('usr_1', { email: 'ana@example.test', name: 'Ana' });
    expect(await client.user('usr_1')).toEqual({
      found: true,
      value: { id: 'usr_1', email: 'ana@example.test', name: 'Ana' },
    });
    expect(await client.user('usr_2')).toEqual({ found: false });
    expect(kit.tokenRequests).toBe(1);
  });

  it('renews the token before expires_in runs out', async () => {
    const { kit, client, clock } = setUp();
    kit.users.set('usr_1', { email: 'ana@example.test', name: null });
    await client.user('usr_1');
    clock.advance(kit.expiresIn * 1000 - 61_000);
    await client.user('usr_1');
    expect(kit.tokenRequests).toBe(1);
    clock.advance(2_000);
    await client.user('usr_1');
    expect(kit.tokenRequests).toBe(2);
  });

  it('exchanges again once when the kit refuses a token before its time', async () => {
    const { kit, client } = setUp();
    kit.users.set('usr_1', { email: 'ana@example.test', name: null });
    await client.user('usr_1');
    kit.revokeTokens();
    expect((await client.user('usr_1')).found).toBe(true);
    expect(kit.tokenRequests).toBe(2);
  });

  it('fails as not_configured without the client settings, and the people lookup throws PeopleLookupError', async () => {
    const { client, directory } = setUp({ clientId: undefined });
    const error = await client.organization('org_1').catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(KitLookupError);
    expect((error as KitLookupError).reason).toBe('not_configured');
    const lookup = await directory.list('org_1', 'owners').catch((thrown: unknown) => thrown);
    expect(lookup).toBeInstanceOf(PeopleLookupError);
  });

  it('fails as token_refused when the kit refuses the client, naming the status and never the secret', async () => {
    const { kit, client } = setUp();
    kit.organizations.set('org_1', { status: 'active', owners: [], billing_managers: [], call_readers: [] });
    const clock = new ManualClock();
    const wrong = createKitPlatformClient({
      kitUrl: KIT_URL,
      clientId: CLIENT_ID,
      clientSecret: 'x'.repeat(20),
      fetch: kit.fetch,
      now: clock.now,
    });
    const error = (await wrong.organization('org_1').catch((thrown: unknown) => thrown)) as KitLookupError;
    expect(error.reason).toBe('token_refused');
    expect(error.status).toBe(401);
    expect(error.message.includes(CLIENT_SECRET)).toBe(false);
    expect((await client.organization('org_1')).found).toBe(true);
  });

  it('fails as timeout when the kit hangs, and as malformed for an answer the contracts refuse', async () => {
    const { kit, client } = setUp({ timeoutMs: 50 });
    kit.organizations.set('org_slow', 'hang');
    kit.organizations.set('org_bad', 'malformed');
    kit.organizations.set('org_err', { fail: 500 });
    const reason = async (id: string) =>
      ((await client.organization(id).catch((thrown: unknown) => thrown)) as KitLookupError).reason;
    expect(await reason('org_slow')).toBe('timeout');
    expect(await reason('org_bad')).toBe('malformed');
    expect(await reason('org_err')).toBe('status');
    expect(await client.organization('org_unknown')).toEqual({ found: false });
  });

  it("gives a deleted organization's lists as empty, whatever the kit lists (contracts Q208)", async () => {
    const { kit, directory } = setUp();
    kit.users.set('usr_1', { email: 'ana@example.test', name: null });
    kit.organizations.set('org_gone', {
      status: 'deleted',
      owners: ['usr_1'],
      billing_managers: [],
      call_readers: ['usr_1'],
    });
    expect(await directory.list('org_gone', 'owners')).toEqual([]);
    expect(await directory.list('org_gone', 'call_readers')).toEqual([]);
  });

  it('reads people of one list at once, and keeps each answer for less than the cache lifetime', async () => {
    const { kit, directory, clock } = setUp();
    kit.users.set('usr_1', { email: 'a@example.test', name: null });
    kit.users.set('usr_2', { email: 'b@example.test', name: null });
    kit.organizations.set('org_1', {
      status: 'active',
      owners: ['usr_1', 'usr_2'],
      billing_managers: ['usr_2'],
      call_readers: [],
    });
    await directory.list('org_1', 'owners');
    const after = kit.requests;
    await directory.list('org_1', 'billing_managers');
    expect(kit.requests).toBe(after);
    clock.advance(KIT_SYNC.PEOPLE_CACHE_TTL_MS);
    await directory.list('org_1', 'billing_managers');
    expect(kit.requests).toBe(after + 2);
  });
});
