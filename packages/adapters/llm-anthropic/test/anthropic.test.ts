// The Anthropic text model against an HTTP-level fake of Anthropic (test/fake-anthropic.ts):
// textModelContract with every feature, the automatic switch through the contracts' FakeFailover,
// and what the suite doesn't cover. Keys are made-up test values, built at run time.

import { BINDING_LOOKUP, BREAKER_RULE, Secret, type TextRequest, type VendorError } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeCredentialResolver,
  FakeFailover,
  FakeTextModel,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { type TextModelDriver, textModelContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { ANTHROPIC_JSON_INSTRUCTION, anthropicSettingsFromEnv, createAnthropicTextModel } from '../src/index.ts';
import { FakeAnthropic } from './fake-anthropic.ts';

const KEY = ['test', 'anthropic', 'platform', 'key'].join('-');
const ORG = 'org_llm_test';

const PING: TextRequest = {
  purpose: 'call.summary',
  system: 'You summarize phone calls.',
  prompt: 'Caller asked for opening hours.',
  maxOutputTokens: 64,
  temperature: 0,
  timeoutMs: 1000,
};

function setup() {
  const vendor = new FakeAnthropic({ key: KEY, jsonInstruction: ANTHROPIC_JSON_INSTRUCTION });
  const make = () =>
    createAnthropicTextModel({
      apiKey: new Secret(KEY),
      baseUrl: 'https://api.anthropic.test/',
      fetch: vendor.fetch,
      checkTimeoutMs: 200,
    });
  return { vendor, make };
}

textModelContract('anthropic (HTTP fake)', {
  create: async () => {
    const { vendor, make } = setup();
    // Credentials of a vendor Anthropic doesn't hold: the suite binds with them and expects them ignored.
    const resolver = new FakeCredentialResolver();
    let version = 0;
    const save = async () => {
      version += 1;
      resolver.save({
        orgId: ORG,
        vendor: 'openai',
        projectId: 'proj_test',
        apiKey: ['test', 'org', 'key', `v${version}`].join('-'),
        webhookSecret: ['test', 'hook'].join('-'),
      });
      return resolver.credentialFor(ORG, 'openai');
    };
    const org = await save();
    const model = make();
    const driver: TextModelDriver = {
      credentials: () => ({ default: resolver.defaultCredential('openai'), org }),
      bound: () => model,
      saveNewKey: () => save(),
      scriptReply: (text) => vendor.reply(text),
      requests: () => vendor.requests.map(({ method, received }) => ({ method, credential: null, received })),
      failNext: (kind) => vendor.failNext(kind),
    };
    return { subject: model, driver };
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

describe('anthropic text model: automatic failover with the live model (7.1, 7.3)', () => {
  function pair(order: readonly string[]) {
    const { vendor, make } = setup();
    const model = make();
    const partner = new FakeTextModel({ id: 'openai', vendor: 'openai', credentials: new FakeCredentialResolver() });
    const clock = new ManualClock();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('llm.jobs', order)],
      adapters: { 'llm.jobs': { anthropic: () => model, openai: (bind) => partner.bound(bind) } },
      now: clock.now,
    });
    const failover = new FakeFailover({ lookup, credentials: new FakeCredentialResolver(), now: clock.now });
    const run = () => failover.withFailover('llm.jobs', (adapter) => adapter.complete(PING));
    return { vendor, partner, clock, lookup, run };
  }

  async function failUntilOpen(fail: () => void, run: () => Promise<string>): Promise<void> {
    for (let i = 0; i < BREAKER_RULE.MIN_ATTEMPTS; i += 1) {
      fail();
      await run().catch(() => undefined);
    }
  }

  it('takes new jobs when the live model keeps failing (the usual case: Anthropic is the fallback)', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['openai', 'anthropic']);
    partner.failAlways('unavailable');
    await failUntilOpen(() => undefined, run);
    expect(lookup.binding('llm.jobs')).toMatchObject({ active: 'anthropic', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    expect(await run()).toBe('pong');
    expect(vendor.requests.filter((request) => request.method === 'complete')).toHaveLength(1);
  });

  it('moves new jobs on when it is live and its credit runs out: quota counts toward the breaker (Q6, Q194)', async () => {
    const { vendor, partner, clock, lookup, run } = pair(['anthropic', 'openai']);
    await failUntilOpen(() => vendor.failNext('quota'), run);
    expect(lookup.binding('llm.jobs')).toMatchObject({ active: 'openai', switchedBy: 'auto' });
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS);
    expect(await run()).toBe('fake reply to call.summary');
    expect(partner.requests).toHaveLength(1);
  });
});

describe('anthropic text model', () => {
  it('builds without ANTHROPIC_API_KEY, so a role starts, and fails every call as auth naming it (QUESTIONS.md Q2)', async () => {
    const model = createAnthropicTextModel(anthropicSettingsFromEnv({}));
    expect({ id: model.id, vendor: model.vendor }).toEqual({ id: 'anthropic', vendor: null });
    for (const call of [() => model.check(), () => model.complete(PING)]) {
      const failure = (await call().catch((error: unknown) => error)) as VendorError;
      expect(failure.kind).toBe('auth');
      expect(failure.message).toContain('ANTHROPIC_API_KEY');
    }
  });

  it('reads its key and model from the environment, with claude-haiku-5-5 by default (QUESTIONS.md Q3)', () => {
    expect(anthropicSettingsFromEnv({}).model).toBe('claude-haiku-5-5');
    const settings = anthropicSettingsFromEnv({ ANTHROPIC_API_KEY: KEY, ANTHROPIC_TEXT_MODEL: 'claude-sonnet-5-5' });
    expect(settings.model).toBe('claude-sonnet-5-5');
    expect(settings.apiKey?.reveal()).toBe(KEY);
  });

  it('sends the key, the API version, the model, the system prompt as text blocks and the user message', async () => {
    const { vendor, make } = setup();
    await make().complete(PING);
    expect(vendor.requests.at(-1)?.body).toEqual({
      model: 'claude-haiku-5-5',
      max_tokens: 64,
      system: [{ type: 'text', text: PING.system }],
      messages: [{ role: 'user', content: PING.prompt }],
      temperature: 0,
    });
  });

  it('asks for JSON with a system block of its own, and unwraps a fenced JSON reply (QUESTIONS.md Q4)', async () => {
    const { vendor, make } = setup();
    vendor.reply('```json\n{"ok":true}\n```');
    const reply = await make().complete({ ...PING, system: undefined, format: 'json' });
    expect(JSON.parse(reply)).toEqual({ ok: true });
    expect(vendor.requests.at(-1)?.body?.system).toEqual([{ type: 'text', text: ANTHROPIC_JSON_INSTRUCTION }]);
    vendor.reply('```\nnot json\n```');
    expect(await make().complete(PING)).toBe('```\nnot json\n```');
  });

  it('sends without temperature once the model refuses it, from then on (QUESTIONS.md Q6)', async () => {
    const { vendor, make } = setup();
    vendor.refuseTemperature();
    const model = make();
    expect(await model.complete(PING)).toBe('pong');
    expect(await model.complete(PING)).toBe('pong');
    const completions = vendor.requests.filter((request) => request.method === 'complete');
    expect(completions.map((request) => request.body?.temperature)).toEqual([undefined, undefined]);
  });

  it('reads a spent credit balance as quota whatever the status, and a plain 429 as rate_limited (Q6, Q194)', async () => {
    for (const [status, type, message, kind] of [
      [400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.', 'quota'],
      [402, 'billing_error', 'Payment required.', 'quota'],
      [429, 'rate_limit_error', 'Number of request tokens has exceeded your per-minute rate limit.', 'rate_limited'],
      [529, 'overloaded_error', 'Overloaded', 'unavailable'],
      [403, 'permission_error', 'Your API key does not have permission.', 'auth'],
      [400, 'invalid_request_error', 'max_tokens: too large', 'invalid_request'],
    ] as const) {
      const model = createAnthropicTextModel({
        apiKey: new Secret(KEY),
        fetch: async () => new Response(JSON.stringify({ type: 'error', error: { type, message } }), { status }),
      });
      expect(await model.complete(PING).catch((error: unknown) => (error as VendorError).kind)).toBe(kind);
    }
  });

  it('never puts the key or the vendor message in an error message', async () => {
    const model = createAnthropicTextModel({
      apiKey: new Secret(KEY),
      fetch: async () =>
        new Response(
          JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'quoted prompt' } }),
          {
            status: 400,
          },
        ),
    });
    const failure = (await model.complete(PING).catch((error: unknown) => error)) as VendorError;
    expect(failure.message).not.toContain(KEY);
    expect(failure.message).not.toContain('quoted prompt');
  });

  it('logs the purpose, model and token counts, never the prompt or the reply', async () => {
    const lines: unknown[] = [];
    const logger = {
      debug: () => undefined,
      info: (message: string, fields?: Record<string, unknown>) => lines.push({ message, fields }),
      warn: () => undefined,
      error: () => undefined,
      child: () => logger,
    };
    const vendor = new FakeAnthropic({ key: KEY, jsonInstruction: ANTHROPIC_JSON_INSTRUCTION });
    await createAnthropicTextModel({ apiKey: new Secret(KEY), fetch: vendor.fetch, logger }).complete(PING);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      message: 'llm completion',
      fields: { purpose: 'call.summary', model: 'claude-haiku-5-5' },
    });
    expect(JSON.stringify(lines)).not.toContain(PING.prompt);
    expect(JSON.stringify(lines)).not.toContain('pong');
  });
});
