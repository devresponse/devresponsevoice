// Test helpers: an OrgCredentials over the test database, the local key wrapper with a counter, the
// operator's made-up defaults, the contracts' fakes for the engines, carriers, events, people and
// email, and breakers a test opens by hand. No real key anywhere: every value is made up.

import type { Services } from '@devresponse/voice-api-kit';
import type {
  AdapterLookup,
  BreakerState,
  CredentialId,
  KeyWrapper,
  OrgId,
  WrappedKey,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeCarrier,
  type FakeEventSink,
  FakeFailover,
  FakeMailer,
  FakePeopleDirectory,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { FakeNotifications, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import {
  inModuleSend,
  ModuleEventSink,
  sendNothing,
  type TestDatabaseHandle as TestDatabase,
} from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import type { CredentialAlert, OwnerNotice } from '../src/alerts.ts';
import { defaultCredentialsFromEnv } from '../src/defaults.ts';
import { LocalKeyWrapper } from '../src/local-wrapper.ts';
import { OrgCredentials } from '../src/service.ts';
import { scoped } from '../src/tables.ts';

/** A made-up value, built at run time so no literal in this file looks like a key to the secret scan. */
function madeUp(name: string): string {
  return ['test', name, 'not', 'real'].join('-');
}

/** Made-up operator defaults, in the shapes env.ts accepts (never a real key). */
export const TEST_DEFAULT_ENV = {
  OPENAI_API_KEY: madeUp('openai-default-key'),
  OPENAI_PROJECT_ID: 'proj_testdefault0001',
  OPENAI_WEBHOOK_SECRET: 'whsec_testdefaultwebhooksecret0001',
  TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
  TWILIO_API_KEY_SID: `SK${'0'.repeat(32)}`,
  TWILIO_API_KEY_SECRET: madeUp('twilio-default-key-secret'),
  TWILIO_AUTH_TOKEN: madeUp('twilio-default-auth-token'),
  ULTRAVOX_API_KEY: madeUp('ultravox-default-key'),
  ULTRAVOX_WEBHOOK_SECRET: madeUp('ultravox-default-webhook'),
  ELEVENLABS_API_KEY: madeUp('elevenlabs-default-key'),
  ELEVENLABS_WEBHOOK_SECRET: madeUp('elevenlabs-default-webhook'),
  TELNYX_API_KEY: madeUp('telnyx-default-key'),
  TELNYX_WEBHOOK_SECRET: madeUp('telnyx-default-webhook'),
};

/** A made-up 32-byte key for the local wrapper. */
export function testKey(seed: number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => (seed * 17 + i * 13 + 5) & 0xff);
}

/** The local wrapper, counting its calls, so a test sees the data key cache keep KMS off the call path. */
export class CountingWrapper implements KeyWrapper {
  readonly id: string;
  readonly inner: LocalKeyWrapper;
  wraps = 0;
  unwraps = 0;

  constructor(
    inner: LocalKeyWrapper = new LocalKeyWrapper({ keys: { k1: testKey(1) }, current: 'k1', nodeEnv: 'test' }),
  ) {
    this.inner = inner;
    this.id = inner.id;
  }

  wrap(dataKey: Uint8Array, context: Readonly<Record<string, string>>): Promise<WrappedKey> {
    this.wraps += 1;
    return this.inner.wrap(dataKey, context);
  }

  unwrap(wrapped: WrappedKey, context: Readonly<Record<string, string>>): Promise<Uint8Array> {
    this.unwraps += 1;
    return this.inner.unwrap(wrapped, context);
  }
}

/** Breakers a test opens and closes by hand (W1-FAIL's BreakerState, 7.3). */
export class ManualBreakers implements BreakerState {
  readonly open = new Set<CredentialId>();
  /** Half-open accounts, with the probe places left (contracts Q272). */
  readonly halfOpen = new Map<CredentialId, number>();
  readonly asked: CredentialId[] = [];

  async orgAccountOpen(credentialId: CredentialId): Promise<boolean> {
    this.asked.push(credentialId);
    const places = this.halfOpen.get(credentialId);
    if (places !== undefined) {
      if (places === 0) return true;
      this.halfOpen.set(credentialId, places - 1);
      return false;
    }
    return this.open.has(credentialId);
  }

  async orgAccountClosed(credentialId: CredentialId): Promise<boolean> {
    this.asked.push(credentialId);
    return !this.open.has(credentialId) && !this.halfOpen.has(credentialId);
  }
}

/** A clock a test moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(ms: number): void {
    this.#ms += ms;
  }
}

export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line, parsed. */
export function memoryLogger(): { logger: Logger; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

/** The engines and carriers that check credentials, behind the contracts' adapter lookup (7.2, Q13). */
export function vendorFakes(now?: () => Date) {
  const clock = now === undefined ? {} : { now };
  const engines = {
    'gpt-live': new FakeVoiceEngine({ engine: 'gpt-live', ...clock }),
    ultravox: new FakeVoiceEngine({ engine: 'ultravox', ...clock }),
    elevenlabs: new FakeVoiceEngine({ engine: 'elevenlabs', ...clock }),
  };
  const carriers = {
    twilio: new FakeCarrier({ carrier: 'twilio', ...clock }),
    telnyx: new FakeCarrier({ carrier: 'telnyx', ...clock }),
  };
  const lookup = new FakeAdapterLookup({
    bindings: [
      fakeBinding('voice.inbound', ['gpt-live', 'ultravox', 'elevenlabs']),
      fakeBinding('carrier', ['twilio', 'telnyx']),
    ],
    adapters: {
      'voice.inbound': {
        'gpt-live': (bind) => engines['gpt-live'].bound(bind),
        ultravox: (bind) => engines.ultravox.bound(bind),
        elevenlabs: (bind) => engines.elevenlabs.bound(bind),
      },
      carrier: {
        twilio: (bind) => carriers.twilio.bound(bind),
        telnyx: (bind) => carriers.telnyx.bound(bind),
      },
    },
    ...clock,
  });
  return { engines, carriers, lookup };
}

export interface Harness {
  service: OrgCredentials;
  wrapper: CountingWrapper;
  breakers: ManualBreakers;
  events: FakeEventSink;
  vendors: ReturnType<typeof vendorFakes>;
  notices: Array<{ orgId: OrgId; credentialId: CredentialId; notice: OwnerNotice }>;
  /** The credentials whose re-check the service queued. */
  rechecks: string[];
  alerts: CredentialAlert[];
  people: FakePeopleDirectory;
  mailer: FakeMailer;
  clock: ManualClock;
  logger: Logger;
}

/** An OrgCredentials over the test database, with every collaborator a fake. */
export function harness(
  database: TestDatabase,
  options: {
    wrapper?: CountingWrapper;
    logger?: Logger;
    clock?: ManualClock;
    mayUseOwnKeys?: (orgId: OrgId) => Promise<boolean>;
  } = {},
): Harness {
  const clock = options.clock ?? new ManualClock();
  const wrapper = options.wrapper ?? new CountingWrapper();
  const breakers = new ManualBreakers();
  const events = new ModuleEventSink({ now: clock.now });
  const vendors = vendorFakes(clock.now);
  const notices: Harness['notices'] = [];
  const rechecks: string[] = [];
  const alerts: CredentialAlert[] = [];
  const logger = options.logger ?? silentLogger;
  const service = new OrgCredentials({
    db: database.db,
    wrapper,
    defaults: defaultCredentialsFromEnv(TEST_DEFAULT_ENV),
    breakers,
    lookup: vendors.lookup,
    events,
    queueOwnerNotice: async (notice) => {
      notices.push(notice);
    },
    queueRecheck: async (_orgId, credentialId) => {
      rechecks.push(credentialId);
    },
    logger,
    now: clock.now,
    onAlert: (alert) => alerts.push(alert),
    ...(options.mayUseOwnKeys === undefined ? {} : { mayUseOwnKeys: options.mayUseOwnKeys }),
  });
  return {
    service,
    wrapper,
    breakers,
    events,
    vendors,
    notices,
    rechecks,
    alerts,
    people: new FakePeopleDirectory({ now: clock.now }),
    mailer: new FakeMailer(),
    clock,
    logger,
  };
}

/** Deletes every credential row, so each test starts with none (as the platform: the test's own setup). */
export async function clearCredentials(database: TestDatabase): Promise<void> {
  await withPlatform(database.db, (tx) =>
    scoped(tx, async (trx) => {
      await trx.deleteFrom('ops.credentials').execute();
      await trx.deleteFrom('ops.outbox').execute();
    }),
  );
}

/**
 * The server's `Services` for a test (AGENTS.md "Services"): the test database, the harness's fakes,
 * and this package's own `keys` and `credentials`. `lookup` and `send` replace the harness's adapters
 * and a sender that keeps nothing; `failover` replaces a FakeFailover over the lookup.
 */
export function servicesFor(
  database: TestDatabase,
  h: Harness,
  options: { lookup?: AdapterLookup; send?: JobSender; failover?: FakeFailover } = {},
): Services {
  const adapters = options.lookup ?? h.vendors.lookup;
  return {
    db: database.db as Kysely<VoiceDatabase>,
    notifications: new FakeNotifications(),
    adapters,
    jobs: {
      send: inModuleSend(options.send ?? sendNothing()),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: h.clock.now,
    logger: h.logger,
    domains: {
      // On Pro: an organization's own keys are in the higher tiers only.
      limits: new FakeBillingLimits({ now: h.clock.now, unseeded: { state: 'active' } }),
      keys: h.wrapper,
      credentials: h.service,
      events: h.events,
      people: h.people,
      failover: options.failover ?? new FakeFailover({ lookup: adapters, now: h.clock.now }),
    },
  };
}
