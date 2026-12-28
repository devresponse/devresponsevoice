// Shared test setup: the test database, the fake Twilio cloud, the contracts' fakes for credentials,
// the carrier, the stores and messages, and the safety net's deps over them.

import type { Credential, TwilioCredential } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBlobStore,
  FakeCarrier,
  FakeCredentialResolver,
  FakeMessageService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';
import type { SafetyNetDeps } from '../src/deps.ts';
import { FakeTwilioCloud } from './fake-twilio-api.ts';

export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

export function movableClock(start = '2026-12-09T10:00:00.000Z') {
  let at = new Date(start).getTime();
  return {
    now: () => new Date(at),
    advance(ms: number) {
      at += ms;
    },
  };
}

/** Made-up Twilio keys, built at run time so no secret pattern sits in the source. */
export function twilioSeed(orgId: string, n: number) {
  const hex = (prefix: string) => `${prefix}${n.toString(16).padStart(32, 'a')}`;
  return {
    orgId,
    vendor: 'twilio' as const,
    accountSid: hex('A'.concat('C')),
    apiKeySid: hex('S'.concat('K')),
    apiKeySecret: ['fake', 'secret', String(n)].join('-'),
    authToken: ['fake', 'token', String(n)].join('-'),
  };
}

export interface World {
  cloud: FakeTwilioCloud;
  credentials: FakeCredentialResolver;
  carrier: FakeCarrier;
  stores: { r2: FakeBlobStore; s3: FakeBlobStore };
  messages: FakeMessageService;
  adapters: FakeAdapterLookup;
  clock: ReturnType<typeof movableClock>;
  log: ReturnType<typeof memoryLogger>;
  deps: SafetyNetDeps;
  platform: TwilioCredential;
}

export function world(database: TestDatabaseHandle): World {
  const cloud = new FakeTwilioCloud();
  const clock = movableClock();
  const credentials = new FakeCredentialResolver({ now: clock.now });
  const carrier = new FakeCarrier({ credentials, now: clock.now });
  const stores = {
    r2: new FakeBlobStore({ id: 'r2', now: clock.now }),
    s3: new FakeBlobStore({ id: 's3', now: clock.now }),
  };
  const messages = new FakeMessageService({ tasks: {} as never, now: clock.now });
  const adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('carrier', ['twilio']), fakeBinding('storage', ['r2', 's3'])],
    adapters: {
      carrier: { twilio: (bind) => carrier.bound(bind) },
      storage: { r2: () => stores.r2, s3: () => stores.s3 },
    },
    now: clock.now,
  });
  const log = memoryLogger();
  const platform = credentials.defaultCredential('twilio') as TwilioCredential;
  cloud.account(platform);
  const deps: SafetyNetDeps = {
    db: database.db,
    adapters,
    credentials,
    messages: () => messages,
    now: clock.now,
    logger: log.logger,
    fetch: cloud.fetch,
    sleep: async () => {},
  };
  return { cloud, credentials, carrier, stores, messages, adapters, clock, log, deps, platform };
}

/** An organization's own Twilio account, saved as its credential and known to the fake cloud. */
export function ownAccount(w: World, orgId: string, n: number): TwilioCredential {
  const credential = w.credentials.save(twilioSeed(orgId, n)) as Credential as TwilioCredential;
  w.cloud.account(credential);
  return credential;
}

type Db = Kysely<VoiceDatabase>;

export async function seedTrunk(
  database: TestDatabaseHandle,
  w: World,
  t: { id: string; orgId: string | null; credential: TwilioCredential; name: string; url?: string | null },
): Promise<void> {
  const ref = await w.carrier.bound({ credential: t.credential }).ensureTrunk({
    name: t.name,
    origination: [{ uri: `sip:${t.name}@sip.example.com`, priority: 0 }],
    ...(t.url === undefined ? {} : { disasterRecoveryUrl: t.url }),
  });
  await withPlatform(database.db, (tx) =>
    (platformDb(tx) as Db)
      .insertInto('trunks')
      .values({
        id: t.id,
        org_id: t.orgId,
        carrier: 'twilio',
        carrier_trunk_id: ref.carrierTrunkId,
        credential_id: t.credential.id,
        name: t.name,
        disaster_recovery_url: t.url ?? null,
      })
      .execute(),
  );
}

export async function seedNumber(
  database: TestDatabaseHandle,
  n: { id: string; orgId: string; e164: string; credentialId: string; trunkId: string | null; carrier?: string },
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    (platformDb(tx) as Db)
      .insertInto('phone_numbers')
      .values({
        id: n.id,
        org_id: n.orgId,
        e164: n.e164,
        carrier: n.carrier ?? 'twilio',
        carrier_number_id: `PN${n.id}`,
        credential_id: n.credentialId,
        trunk_id: n.trunkId,
      })
      .execute(),
  );
}

export async function setSafetyNet(
  database: TestDatabaseHandle,
  orgId: string,
  s: { mode: 'forward' | 'voicemail' | 'message'; backup?: string | null; locale?: string },
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    (platformDb(tx) as Db)
      .updateTable('orgs')
      .set({
        safety_net_mode: s.mode,
        backup_number: s.backup ?? null,
        ...(s.locale === undefined ? {} : { locale: s.locale }),
      })
      .where('id', '=', orgId)
      .execute(),
  );
}

/** Empties every table this package's tests write, for a fresh test. */
export async function clearAll(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx) as Db;
    await db.deleteFrom('safety_net_accounts' as never).execute();
    await db.deleteFrom('phone_numbers').execute();
    await db.deleteFrom('trunks').execute();
  });
}
