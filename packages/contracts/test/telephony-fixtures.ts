// Shared fixtures for the telephony tests (voice-engine, carrier and outbound-route .test.ts): the
// credentials around the fakes, a small store kept here with every vendor's default and one
// organization credential, with versions (7.5), the suite instances, and the controls' helpers.

import type { E164, OrgId } from '../src/common.ts';
import { FakeCarrier } from '../src/fakes/carrier.ts';
import type { FakeOutboundRouteOptions } from '../src/fakes/outbound-route.ts';
import { FakeOutboundRoute } from '../src/fakes/outbound-route.ts';
import type { FakeVoiceEngineOptions, TelephonyFakeCredentialLookup } from '../src/fakes/voice-engine.ts';
import { FakeVoiceEngine } from '../src/fakes/voice-engine.ts';
import type { CarrierDriver } from '../src/suites/carrier.ts';
import type { SuiteInstance } from '../src/suites/instance.ts';
import type { OutboundRouteDriver } from '../src/suites/outbound-route.ts';
import type { VoiceEngineDriver } from '../src/suites/voice-engine.ts';
import { contractSessionPlan } from '../src/suites/voice-engine.ts';
import type { Carrier, CarrierId } from '../src/vendors/carrier.ts';
import type { Credential, CredentialOf, Vendor } from '../src/vendors/credentials.ts';
import { CREDENTIAL_VENDORS, Secret } from '../src/vendors/credentials.ts';
import { VendorError } from '../src/vendors/errors.ts';
import type { OutboundRoute } from '../src/vendors/outbound-route.ts';
import type { EngineCapabilities, EngineId, IncomingCall, VoiceEngine } from '../src/vendors/voice-engine.ts';

// Fixtures: fictional numbers (555-0100 to 555-0199) and test-only secrets ---------------------------

export const ORG_ID: OrgId = 'org_test';
export const ORG_NUMBER: E164 = '+15145550100';
export const CALLER: E164 = '+15145550142';
export const CALLEE: E164 = '+15145550143';
export const TRANSFER_TO = 'tel:+15145550199';
export const EDGE = 'https://edge.example.test';
export const ENGINE_VENDOR: Readonly<Record<EngineId, Vendor>> = {
  'gpt-live': 'openai',
  ultravox: 'ultravox',
  elevenlabs: 'elevenlabs',
};
export const decoder = new TextDecoder();

export type Source = 'default' | 'org';

/** Version `version` of a vendor's default (`env:<vendor>`) or organization (`cred-<vendor>-org`) credential. */
export function testCredential(vendor: Vendor, source: Source, version: number): Credential {
  const meta = {
    id: source === 'default' ? `env:${vendor}` : `cred-${vendor}-org`,
    source,
    orgId: source === 'default' ? null : ORG_ID,
    routeToken: `rt-${vendor}-${source}`,
    version,
  };
  // Each version has its own key; the webhook secret stays, as a new key leaves the webhook alone.
  const key = new Secret(`test-${vendor}-${source}-key-v${version}`);
  const webhookSecret = new Secret(`test-${vendor}-${source}-webhook-secret`);
  switch (vendor) {
    case 'openai':
      return { ...meta, vendor, projectId: `proj-test-${source}`, apiKey: key, webhookSecret };
    case 'twilio':
      return {
        ...meta,
        vendor,
        accountSid: `AC-test-${source}`,
        apiKeySid: `SK-test-${source}-v${version}`,
        apiKeySecret: key,
        authToken: webhookSecret,
      };
    default:
      return { ...meta, vendor, apiKey: key, webhookSecret };
  }
}

/** The vendors whose credential can have no webhook secret: every one but Twilio, whose auth token signs (7.5). */
export const NO_WEBHOOK_SECRET_VENDORS = ['openai', 'ultravox', 'elevenlabs', 'telnyx'] as const;
export type NoWebhookSecretVendor = (typeof NO_WEBHOOK_SECRET_VENDORS)[number];

/**
 * The vendor's credential with no webhook secret (`cred-<vendor>-no-secret`, route token
 * `rt-<vendor>-no-secret`), in another organization: an OpenAI one before its owner pastes the
 * secret (7.5 "Webhooks"), or an API-key credential saved without its optional one.
 */
export function testCredentialWithoutWebhookSecret(vendor: NoWebhookSecretVendor): Credential {
  const meta = {
    id: `cred-${vendor}-no-secret`,
    source: 'org' as const,
    orgId: 'org_other',
    routeToken: `rt-${vendor}-no-secret`,
    version: 1,
  };
  const apiKey = new Secret(`test-${vendor}-no-secret-key`);
  if (vendor === 'openai') return { ...meta, vendor, projectId: 'proj-test-no-secret', apiKey, webhookSecret: null };
  return { ...meta, vendor, apiKey, webhookSecret: null };
}

/** One test's credentials (7.5): every vendor's default and one organization credential, with their versions. */
export class TestCredentials implements TelephonyFakeCredentialLookup {
  readonly #versions = new Map<string, Credential[]>();

  constructor() {
    for (const vendor of CREDENTIAL_VENDORS) {
      this.#keep(testCredential(vendor, 'default', 1));
      this.#keep(testCredential(vendor, 'org', 1));
    }
    // For each vendor whose credential can lack one, a credential with no webhook secret, in another organization.
    for (const vendor of NO_WEBHOOK_SECRET_VENDORS) this.#keep(testCredentialWithoutWebhookSecret(vendor));
  }

  async credentialFor<V extends Vendor>(orgId: OrgId, vendor: V): Promise<CredentialOf<V>> {
    const found = this.current(vendor, orgId === ORG_ID ? 'org' : 'default');
    if (!isCredentialOf(found, vendor)) throw new Error(`no ${vendor} credential`);
    return found;
  }

  async byRouteToken(vendor: Vendor, routeToken: string): Promise<Credential | null> {
    for (const versions of this.#versions.values()) {
      const latest = versions.at(-1);
      if (latest !== undefined && latest.vendor === vendor && latest.routeToken === routeToken) return latest;
    }
    return null;
  }

  async byId(id: string, version?: number): Promise<Credential | null> {
    const versions = this.#versions.get(id) ?? [];
    return (version === undefined ? versions.at(-1) : versions.find((found) => found.version === version)) ?? null;
  }

  /** The current version of the vendor's default or organization credential. */
  current(vendor: Vendor, source: Source): Credential {
    const latest = this.#versions.get(source === 'default' ? `env:${vendor}` : `cred-${vendor}-org`)?.at(-1);
    if (latest === undefined) throw new Error(`no ${source} ${vendor} credential`);
    return latest;
  }

  /** The vendor's credential with no webhook secret (testCredentialWithoutWebhookSecret). Twilio has none. */
  withoutWebhookSecret(vendor: Vendor): Credential {
    const kept = this.#versions.get(`cred-${vendor}-no-secret`)?.at(-1);
    if (kept === undefined) throw new Error(`no ${vendor} credential without a webhook secret`);
    return kept;
  }

  /** The organization saves a new key for the vendor: its credential's next version (7.5). */
  saveNewKey(vendor: Vendor): Credential {
    const saved = testCredential(vendor, 'org', this.current(vendor, 'org').version + 1);
    this.#keep(saved);
    return saved;
  }

  #keep(credential: Credential): void {
    const versions = this.#versions.get(credential.id) ?? [];
    versions.push(credential);
    this.#versions.set(credential.id, versions);
  }
}

export function isCredentialOf<V extends Vendor>(credential: Credential, vendor: V): credential is CredentialOf<V> {
  return credential.vendor === vendor;
}

// The suites against the fakes ----------------------------------------------------------------------

/** Where engineInstance's clock starts: the time contractSessionPlan's instructions give, in UTC. */
const ENGINE_START = '2026-12-04T19:00:00Z';

/** A stopped clock the voice engine suite sets (VoiceEngineDriver.setNow). */
function settableClock(start: string): { now: () => Date; set: (at: Date) => void } {
  let at = Date.parse(start);
  return {
    now: () => new Date(at),
    set: (next) => {
      at = next.getTime();
    },
  };
}

export function engineInstance(
  engine: EngineId,
  can?: Partial<EngineCapabilities>,
): SuiteInstance<VoiceEngine, VoiceEngineDriver> {
  const store = new TestCredentials();
  const clock = settableClock(ENGINE_START);
  const subject = new FakeVoiceEngine({ engine, can, credentials: store, now: clock.now });
  const { vendor } = subject;
  const driver = Object.assign(subject.bound(), {
    credentials: () => ({
      default: store.current(vendor, 'default'),
      org: store.current(vendor, 'org'),
      withoutWebhookSecret: store.withoutWebhookSecret(vendor),
    }),
    saveNewKey: () => store.saveNewKey(vendor),
    setNow: (at: Date) => clock.set(at),
  });
  return { subject, driver };
}

export function carrierInstance(carrier: CarrierId): SuiteInstance<Carrier, CarrierDriver> {
  const store = new TestCredentials();
  const subject = new FakeCarrier({ carrier, credentials: store });
  const { vendor } = subject;
  const driver = Object.assign(subject.bound(), {
    credentials: () => ({
      default: store.current(vendor, 'default'),
      org: store.current(vendor, 'org'),
      // Twilio's auth token always signs, so it has no credential without a webhook secret (7.5).
      withoutWebhookSecret: vendor === 'twilio' ? null : store.withoutWebhookSecret(vendor),
    }),
    saveNewKey: () => store.saveNewKey(vendor),
  });
  return { subject, driver };
}

export function routeInstance(options: FakeOutboundRouteOptions): SuiteInstance<OutboundRoute, OutboundRouteDriver> {
  const store = new TestCredentials();
  const route = new FakeOutboundRoute(options);
  const engineVendor = ENGINE_VENDOR[route.engine];
  const carrierVendor: Vendor = route.carrier;
  const driver: OutboundRouteDriver = {
    taskCredentials: () => ({
      engine: store.current(engineVendor, 'org'),
      carrier: store.current(carrierVendor, 'org'),
    }),
    saveNewKeys: () => {
      store.saveNewKey(engineVendor);
      store.saveNewKey(carrierVendor);
    },
    failNextPlacement: (failureClass, kind, credential) => route.failNextPlacement(failureClass, kind, credential),
    dialled: () => route.dialled(),
    legsUp: () => route.legsUp(),
  };
  return { subject: route, driver };
}

// Helpers for the controls' tests ----------------------------------------------------------------------

export function steppingClock(start: string): { now: () => Date; advance: (ms: number) => void } {
  let at = Date.parse(start);
  return {
    now: () => new Date(at),
    advance: (ms) => {
      at += ms;
    },
  };
}

export async function failureOf(run: () => Promise<unknown>): Promise<VendorError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof VendorError) return error;
    throw error;
  }
  throw new Error('expected a VendorError, but the call succeeded');
}

export function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what}, got ${String(value)}`);
  return value;
}

export async function readBytes(stream: ReadableStream<Uint8Array>): Promise<number[]> {
  const bytes: number[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes;
    bytes.push(...value);
  }
}

export function fakeEngine(options: Omit<FakeVoiceEngineOptions, 'credentials'> = {}): {
  engine: FakeVoiceEngine;
  store: TestCredentials;
} {
  const store = new TestCredentials();
  return { engine: new FakeVoiceEngine({ ...options, credentials: store }), store };
}

export async function incoming(
  engine: FakeVoiceEngine,
  source: Source = 'default',
  taskId?: string,
): Promise<IncomingCall> {
  const routeToken = `rt-${engine.vendor}-${source}`;
  // An Out-B bridge (with a task) reaches the engine's SIP address, not a number (9.2 step 2).
  const to = taskId === undefined ? ORG_NUMBER : null;
  const { request } = await engine.signedIncomingCall({ routeToken, from: CALLER, to, taskId });
  const hook = present(await engine.verifyWebhook(request, routeToken), 'a verified webhook');
  return present(engine.parseIncoming(hook), 'an incoming call');
}

export async function answered(engine: FakeVoiceEngine, source: Source = 'default'): Promise<IncomingCall> {
  const call = await incoming(engine, source);
  const result = await engine.bound({ credential: call.credential }).answer(call, contractSessionPlan());
  if (!result.ok) throw new Error(`answer failed: ${result.detail}`);
  return call;
}
