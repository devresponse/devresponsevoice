// Shared test setup: the test database, the fake Twilio cloud, the contracts' fakes for credentials,
// the carrier, the stores and messages, and the safety net's deps over them. One stand-in is not a
// plain fake of the contracts: `DbMessageService` is the contracts' FakeMessageService that also marks
// the import's `calls.voicemails` row imported (`imported_at`), as the calls module's message service
// does when it turns that row into the message.

import type {
  Credential,
  MessageRecord,
  OrgTransaction,
  TwilioCredential,
  VoicemailMessageInput,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBlobStore,
  FakeCarrier,
  FakeCredentialResolver,
  FakeMessageService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { inModule, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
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

/** FakeMessageService that marks the voicemail row it turns into a message imported (module comment). */
export class DbMessageService extends FakeMessageService {
  override async recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord> {
    const message = await super.recordVoicemail(tx, input);
    if (input.voicemailId !== undefined) {
      const voicemailId = input.voicemailId;
      await inModule(tx, 'calls', async (trx) => {
        const marked = await trx
          .updateTable('calls.voicemails')
          .set({ imported_at: new Date() })
          .where('id', '=', voicemailId)
          .where('imported_at', 'is', null)
          .executeTakeFirst();
        if (Number(marked.numUpdatedRows) !== 1) throw new Error(`voicemail ${voicemailId} is already a message`);
      });
    }
    return message;
  }
}

export interface World {
  cloud: FakeTwilioCloud;
  credentials: FakeCredentialResolver;
  carrier: FakeCarrier;
  stores: { r2: FakeBlobStore; s3: FakeBlobStore };
  messages: DbMessageService;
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
  const messages = new DbMessageService({ tasks: {} as never, now: clock.now });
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
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.trunks')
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
    ),
  );
}

export async function seedNumber(
  database: TestDatabaseHandle,
  n: { id: string; orgId: string; e164: string; credentialId: string; trunkId: string | null; carrier?: string },
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.phone_numbers')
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
    ),
  );
}

export async function setSafetyNet(
  database: TestDatabaseHandle,
  orgId: string,
  s: { mode: 'forward' | 'voicemail' | 'message'; backup?: string | null; locale?: string },
): Promise<void> {
  await setCallsSettings(database, orgId, { safety_net_mode: s.mode, backup_number: s.backup ?? null });
  if (s.locale !== undefined) {
    const locale = s.locale;
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (trx) => trx.updateTable('core.orgs').set({ locale }).where('id', '=', orgId).execute()),
    );
  }
}

/** Sets the organization's calls settings (`calls.org_settings`), making its row if needed. */
export async function setCallsSettings(
  database: TestDatabaseHandle,
  orgId: string,
  settings: { safety_net_mode?: string; backup_number?: string | null; recording_retention_days?: number | null },
): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .insertInto('calls.org_settings')
        .values({ org_id: orgId, ...settings })
        .onConflict((oc) => oc.column('org_id').doUpdateSet(settings))
        .execute(),
    ),
  );
}

/** Empties every table this package's tests write, for a fresh test. */
export async function clearAll(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.safety_net_accounts').execute();
      await trx.deleteFrom('calls.org_settings').execute();
    });
    await inModule(tx, 'core', async (trx) => {
      await trx.deleteFrom('core.phone_numbers').execute();
      await trx.deleteFrom('core.trunks').execute();
    });
  });
}
