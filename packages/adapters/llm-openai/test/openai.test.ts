// The OpenAI text model against an HTTP-level fake of OpenAI (test/fake-openai.ts), with the
// contracts' FakeCredentialResolver standing in for W1-CRED's: textModelContract with every feature,
// the automatic switch to the fallback through the contracts' FakeFailover, and what the suite doesn't
// cover. Keys are made-up test values, built at run time.

import {
  BINDING_LOOKUP,
  BREAKER_RULE,
  type CredentialBinding,
  type OpenAiCredential,
  type TextRequest,
  type VendorError,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCredentialResolver,
  FakeFailover,
  FakeTextModel,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { type TextModelDriver, textModelContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  createOpenAiTextModel,
  OPENAI_JSON_INSTRUCTION,
  openAiTextModelFactory,
  openAiTextSettingsFromEnv,
} from '../src/index.ts';
import { FakeOpenAi } from './fake-openai.ts';

const ORG = 'org_llm_test';
const BASE_URL = 'https://api.openai.test/v1';
const madeUp = (...parts: string[]): string => ['test', ...parts].join('-');

const PING: TextRequest = {
  purpose: 'call.summary',
  system: 'You summarize phone calls.',
  prompt: 'Caller asked for opening hours.',
  maxOutputTokens: 64,
  temperature: 0,
  timeoutMs: 1000,
};

function setup(options: { model?: string } = {}) {
  const vendor = new FakeOpenAi(options.model);
  const resolver = new FakeCredentialResolver();
  let version = 0;
  const saveKey = async (): Promise<OpenAiCredential> => {
    version += 1;
    resolver.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_test_org',
      apiKey: madeUp('openai', 'org', `v${version}`),
      webhookSecret: madeUp('openai', 'org', 'hook'),
    });
    const saved = await resolver.credentialFor(ORG, 'openai');
    vendor.accept(saved);
    return saved;
  };
  const defaultCredential = resolver.defaultCredential('openai');
  vendor.accept(defaultCredential);
  const factory = openAiTextModelFactory({
    credentials: resolver,
    ...(options.model === undefined ? {} : { model: options.model }),
    baseUrl: BASE_URL,
    fetch: vendor.fetch,
    checkTimeoutMs: 200,
  });
  return { vendor, resolver, saveKey, defaultCredential, factory };
}

textModelContract('openai (HTTP fake)', {
  create: async () => {
    const { vendor, saveKey, defaultCredential, factory } = setup();
    const org = await saveKey();
    const driver: TextModelDriver = {
      credentials: () => ({ default: defaultCredential, org }),
      bound: (binding?: CredentialBinding) => factory(binding),
      saveNewKey: () => saveKey(),
      scriptReply: (text) => vendor.reply(text),
      requests: () => vendor.requests.map(({ method, credential, received }) => ({ method, credential, received })),
      failNext: (kind) => vendor.failNext(kind),
    };
    return { subject: factory(undefined), driver };
  },
});

/** A clock the test moves. */
class ManualClock {
  #ms = Date.UTC(2026, 0, 1);
  readonly now = (): Date => new Date(this.#ms);
  advance(ms: number): void {
    this.#ms += ms;
  }
}

describe('openai text model: automatic failover with the fallback (7.1, 7.3)', () => {
  function pair(order: readonly string[]) {
    const { vendor, factory, resolver } = setup();
    const partner = new FakeTextModel({ id: 'anthropic', vendor: null });
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('llm.jobs', order)],
      adapters: { 'llm.jobs': { openai: factory, anthropic: (bind) => partner.bound(bind) } },
      now: clock.now,
    });
    const failover = new FakeFailover({ lookup, credentials: resolver, now: clock.now });
    const run = () => failover.withFailover('llm.jobs', (model) => model.complete(PING));
    return { vendor, partner, clock, lookup, failover, run };
  }

  async function failUntilOpen(fail: () => void, run: () => Promise<string>): Promise<void> {
    for (let i = 0; i < BREAKER_RULE.MIN_ATTEMPTS; i += 1) {
      fail();
      await run().catch(() => undefined);
    }
  }

  it('moves new jobs to the fallback when OpenAI keeps failing, and runs them there', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['openai', 'anthropic']);
    expect(await run()).toBe('pong');
    await failUntilOpen(() => vendor.failNext('unavailable'), run);
    expect(lookup.binding('llm.jobs')).toMatchObject({ active: 'anthropic', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    const before = vendor.requests.length;
    expect(await run()).toBe('fake reply to call.summary');
    expect(partner.requests).toHaveLength(1);
    expect(vendor.requests).toHaveLength(before);
  });

  it('takes new jobs when it is the fallback and the live model keeps failing', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['anthropic', 'openai']);
    partner.failAlways('unavailable');
    await failUntilOpen(() => undefined, run);
    expect(lookup.binding('llm.jobs')).toMatchObject({ active: 'openai', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    expect(await run()).toBe('pong');
    expect(vendor.requests.filter((request) => request.method === 'complete')).toHaveLength(1);
  });

  it("doesn't switch on rate limits: a 429 is capacity, not an outage (7.3)", async () => {
    const { vendor, lookup, run } = pair(['openai', 'anthropic']);
    await failUntilOpen(() => vendor.failNext('rate_limited'), run);
    expect(lookup.binding('llm.jobs').active).toBe('openai');
  });
});

describe('openai text model', () => {
  it('has the id openai and the vendor openai, and runs on the organization key when bound to it', async () => {
    const { factory, saveKey, vendor } = setup();
    const org = await saveKey();
    const model = factory({ orgId: ORG });
    expect({ id: model.id, vendor: model.vendor }).toEqual({ id: 'openai', vendor: 'openai' });
    await model.complete(PING);
    expect(vendor.requests.at(-1)?.credential).toEqual({ id: org.id, version: org.version });
  });

  it('sends the key, its project, the model, no stored response and reasoning effort none', async () => {
    const { factory, vendor } = setup();
    await factory(undefined).complete(PING);
    const body = vendor.requests.at(-1)?.body;
    expect(body).toMatchObject({
      model: 'gpt-6-luna',
      instructions: PING.system,
      input: [{ role: 'user', content: PING.prompt }],
      max_output_tokens: 64,
      temperature: 0,
      reasoning: { effort: 'none' },
      store: false,
    });
    expect(body?.text).toBeUndefined();
  });

  it('asks for a JSON object and names JSON in the input, as json_object mode needs (QUESTIONS.md Q4)', async () => {
    const { factory, vendor } = setup();
    vendor.reply('{"ok":true}');
    const reply = await factory(undefined).complete({
      ...PING,
      system: undefined,
      prompt: 'Summarize.',
      format: 'json',
    });
    expect(JSON.parse(reply)).toEqual({ ok: true });
    expect(vendor.requests.at(-1)?.body).toMatchObject({
      text: { format: { type: 'json_object' } },
      input: [
        { role: 'developer', content: OPENAI_JSON_INSTRUCTION },
        { role: 'user', content: 'Summarize.' },
      ],
    });
  });

  it('sends without temperature once the model refuses it, from then on (QUESTIONS.md Q3)', async () => {
    const { factory, vendor } = setup();
    vendor.refuseTemperature();
    const model = factory(undefined);
    expect(await model.complete(PING)).toBe('pong');
    expect(await factory({ orgId: ORG }).complete(PING)).toBe('pong');
    const completions = vendor.requests.filter((request) => request.method === 'complete');
    expect(completions.map((request) => request.body?.temperature)).toEqual([undefined, undefined]);
  });

  it('takes the model and reasoning effort from its settings; omit sends no reasoning setting', async () => {
    expect(openAiTextSettingsFromEnv({})).toEqual({ model: 'gpt-6-luna', reasoningEffort: 'none' });
    expect(
      openAiTextSettingsFromEnv({ OPENAI_TEXT_MODEL: 'gpt-6.2-sol', OPENAI_TEXT_REASONING_EFFORT: 'omit' }),
    ).toEqual({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'omit',
    });
    const vendor = new FakeOpenAi('gpt-6.2-sol');
    const resolver = new FakeCredentialResolver();
    vendor.accept(resolver.defaultCredential('openai'));
    const model = createOpenAiTextModel({
      credentials: resolver,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'omit',
      fetch: vendor.fetch,
    });
    await model.complete(PING);
    await model.check();
    expect(vendor.requests.at(0)?.body?.reasoning).toBeUndefined();
  });

  it('refuses a credential of another vendor before any request (Q17)', async () => {
    const { factory, resolver, vendor } = setup();
    const failure = await factory({ credential: resolver.defaultCredential('twilio') })
      .complete(PING)
      .catch((error: unknown) => error);
    expect((failure as VendorError).kind).toBe('invalid_request');
    expect(vendor.requests).toEqual([]);
  });

  it('reads quota codes as quota whatever the status, and a plain 429 as rate_limited (Q6, Q194)', async () => {
    const { resolver } = setup();
    for (const [status, code, kind] of [
      [429, 'insufficient_quota', 'quota'],
      [403, 'billing_not_active', 'quota'],
      [429, 'rate_limit_exceeded', 'rate_limited'],
      [400, 'invalid_value', 'invalid_request'],
    ] as const) {
      const model = createOpenAiTextModel({
        credentials: resolver,
        fetch: async () => new Response(JSON.stringify({ error: { code, type: code, message: '' } }), { status }),
      });
      expect(await model.complete(PING).catch((error: unknown) => (error as VendorError).kind)).toBe(kind);
    }
  });

  it('fails as timeout at the request time limit', async () => {
    const { factory, vendor } = setup();
    vendor.failNext('timeout');
    const failure = (await factory(undefined)
      .complete({ ...PING, timeoutMs: 50 })
      .catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('timeout');
  });

  it('logs the purpose, model and token counts, never the prompt or the reply', async () => {
    const lines: Array<{ message: string; fields: Record<string, unknown> | undefined }> = [];
    const logger = {
      debug: () => undefined,
      info: (message: string, fields?: Record<string, unknown>) => lines.push({ message, fields }),
      warn: () => undefined,
      error: () => undefined,
      child: () => logger,
    };
    const vendor = new FakeOpenAi();
    const resolver = new FakeCredentialResolver();
    vendor.accept(resolver.defaultCredential('openai'));
    await createOpenAiTextModel({ credentials: resolver, fetch: vendor.fetch, logger }).complete(PING);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toMatchObject({ purpose: 'call.summary', model: 'gpt-6-luna', paid_by: 'default' });
    const written = JSON.stringify(lines);
    expect(written).not.toContain(PING.prompt);
    expect(written).not.toContain('pong');
  });

  it('never puts the key in an error message', async () => {
    const { resolver } = setup();
    const model = createOpenAiTextModel({
      credentials: resolver,
      fetch: async () => new Response('{"error":{"code":"invalid_api_key"}}', { status: 401 }),
    });
    const failure = (await model.check().catch((error: unknown) => error)) as VendorError;
    expect(failure.kind).toBe('auth');
    expect(failure.message).not.toContain(resolver.defaultCredential('openai').apiKey.reveal());
  });

  it('fails as unavailable when the answer holds no message', async () => {
    const { resolver } = setup();
    const model = createOpenAiTextModel({
      credentials: resolver,
      fetch: async () => new Response(JSON.stringify({ status: 'failed', output: [] }), { status: 200 }),
    });
    expect(await model.complete(PING).catch((error: unknown) => (error as VendorError).kind)).toBe('unavailable');
  });
});
