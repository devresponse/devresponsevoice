// One GPT-Live engine over a fresh vendor fake, with the contracts' FakeCredentialResolver standing in
// for W1-CRED's. Keys and secrets are made-up values built at run time (AGENTS.md, "Secrets and data").

import type { CredentialBinding, OpenAiCredential } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import type { VoiceEngineDriver } from '@devresponse/voice-contracts/suites';
import { type GptLiveSettings, gptLiveFactory } from '../src/engine.ts';
import { FAKE_SIP_HOST, FakeOpenAi } from './fake-openai.ts';

export const ORG = 'org_gptlive_test';
const PENDING_ORG = 'org_gptlive_pending';

/** A made-up value from parts, so no file holds anything shaped like a key. */
export function madeUp(...parts: Array<string | number>): string {
  return ['test', 'gptlive', ...parts].join('-');
}

/** A made-up Standard Webhooks secret: `whsec_` and base64. */
export function madeUpWebhookSecret(name: string): string {
  return `whsec_${Buffer.from(madeUp('signing', name)).toString('base64')}`;
}

/** A clock that runs with the system's until a test sets it, then stands still there. */
export class TestClock {
  #fixed: Date | null = null;
  readonly now = (): Date => (this.#fixed === null ? new Date() : new Date(this.#fixed));
  set(at: Date): void {
    this.#fixed = new Date(at);
  }
}

export interface Setup {
  vendor: FakeOpenAi;
  resolver: FakeCredentialResolver;
  clock: TestClock;
  baseUrl: string;
  factory: (bind: CredentialBinding | undefined) => ReturnType<ReturnType<typeof gptLiveFactory>>;
  driver: VoiceEngineDriver;
  org(): OpenAiCredential;
  defaultCredential: OpenAiCredential;
  stop(): Promise<void>;
}

export async function setup(overrides: Partial<GptLiveSettings> = {}): Promise<Setup> {
  const resolver = new FakeCredentialResolver();
  const clock = new TestClock();
  const vendor = new FakeOpenAi({ credentials: resolver, now: clock.now });
  const baseUrl = await vendor.start();
  const defaultCredential = resolver.defaultCredential('openai');
  vendor.accept(defaultCredential);
  let version = 0;
  const saveKey = (): OpenAiCredential => {
    version += 1;
    const saved = resolver.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_gptlive_org',
      apiKey: madeUp('org-key', version),
      webhookSecret: madeUpWebhookSecret('org'),
    });
    if (saved.vendor !== 'openai') throw new Error('expected an OpenAI credential');
    vendor.accept(saved);
    return saved;
  };
  let org = saveKey();
  const pending = resolver.save({
    orgId: PENDING_ORG,
    vendor: 'openai',
    projectId: 'proj_gptlive_pending',
    apiKey: madeUp('pending-key'),
    webhookSecret: null,
  });
  vendor.accept(pending);
  const factory = gptLiveFactory({
    credentials: resolver,
    baseUrl,
    sipHost: FAKE_SIP_HOST,
    now: clock.now,
    timeoutMs: 2_000,
    sessionTimeoutMs: 2_000,
    attachTimeoutMs: 2_000,
    ackTimeoutMs: 300,
    ...overrides,
  });
  const driver: VoiceEngineDriver = {
    credentials: () => ({ default: defaultCredential, org, withoutWebhookSecret: pending }),
    bound: (binding) => factory(binding),
    saveNewKey: () => {
      org = saveKey();
      return org;
    },
    refuseCredential: (credential) => vendor.refuse(credential),
    requests: () => vendor.requests(),
    sipUriOf: (credential) => vendor.sipUriOf(credential),
    signedIncomingCall: (input) => vendor.signedIncomingCall(input),
    signedOtherHook: (input) => vendor.signedOtherHook(input),
    // GPT-Live streams its call events on the sideband (10.2).
    signedEventsHook: async () => null,
    emit: (engineCallId, event) => vendor.emit(engineCallId, event),
    endCall: (engineCallId, end) => vendor.endCall(engineCallId, end),
    loseChannel: (engineCallId) => vendor.loseChannel(engineCallId),
    receivedPlan: (engineCallId, response) => vendor.receivedPlan(engineCallId, response),
    sessionInputs: (engineCallId) => vendor.sessionInputs(engineCallId),
    rejectedWith: (engineCallId) => vendor.rejectedWith(engineCallId),
    transfersOf: (engineCallId) => vendor.transfersOf(engineCallId),
    dialledCall: (engineCallId) => vendor.dialledCall(engineCallId),
    callIsUp: (engineCallId) => vendor.callIsUp(engineCallId),
    setNow: (at) => clock.set(at),
    failNext: (point, kind) => vendor.failNext(point, kind),
    holdRecording: (engineCallId, retryAfterMs) => vendor.holdRecording(engineCallId, retryAfterMs),
    releaseRecording: (engineCallId) => vendor.releaseRecording(engineCallId),
  };
  return {
    vendor,
    resolver,
    clock,
    baseUrl,
    factory,
    driver,
    org: () => org,
    defaultCredential,
    stop: () => vendor.stop(),
  };
}
