// OpenAI's chat model against the HTTP-level fake (test/fake-openai.ts): chatModelContract, whose key it
// carries, and what the suite doesn't cover. Keys are made-up test values, built at run time.

import type { ChatModelEvent, ChatModelRequest, VendorError } from '@devresponse/voice-contracts';
import { FakeCredentialResolver } from '@devresponse/voice-contracts/fakes';
import { chatModelContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { env, OPENAI_REASONING_TOKENS, type OpenAiChatEffort, openAiChatModelFactory } from '../src/index.ts';
import { FakeOpenAi } from './fake-openai.ts';

const ORG = 'org_chat_test';
const ASK: ChatModelRequest = {
  purpose: 'chat.answer',
  system: 'Answer from the facts.',
  turns: [{ role: 'visitor', text: 'When do you open?' }],
  maxOutputTokens: 300,
  firstTextTimeoutMs: 200,
  timeoutMs: 1_000,
};

function setup(reasoningEffort?: OpenAiChatEffort) {
  const vendor = new FakeOpenAi('gpt-6.2-sol');
  const resolver = new FakeCredentialResolver();
  vendor.accept(resolver.defaultCredential('openai'));
  const factory = openAiChatModelFactory({
    credentials: resolver,
    baseUrl: 'https://api.openai.test/v1',
    fetch: vendor.fetch,
    checkTimeoutMs: 200,
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  });
  return { vendor, resolver, factory };
}

async function read(events: AsyncIterable<ChatModelEvent>): Promise<ChatModelEvent[]> {
  const got: ChatModelEvent[] = [];
  for await (const event of events) got.push(event);
  return got;
}

const kindOf = (work: Promise<unknown>): Promise<string> =>
  work.then(
    () => 'resolved',
    (error: VendorError) => error.kind,
  );

chatModelContract('openai (HTTP fake)', {
  create: () => {
    const { vendor, factory } = setup();
    return {
      subject: factory(undefined),
      driver: {
        answer: (text, finish = 'complete') =>
          vendor.stream({
            text,
            ends: finish === 'length' ? 'max_output_tokens' : finish === 'refused' ? 'content_filter' : 'completed',
          }),
        breakAfter: (text) => vendor.stream({ text, ends: 'cut' }),
        failNext: (kind) => vendor.failNext(kind),
        lastRequest: () => {
          const body = vendor.requests.at(-1)?.body;
          const input = body?.input as Array<{ role: string; content: string }>;
          return {
            system: String(body?.instructions),
            turns: input.map((m) => ({ role: m.role === 'user' ? 'visitor' : 'agent', text: m.content })),
            maxOutputTokens: Number(body?.max_output_tokens) - OPENAI_REASONING_TOKENS,
          };
        },
      },
    };
  },
});

describe('openai chat model', () => {
  it("runs on the organization's key when it has one, and says who paid (7.5)", async () => {
    const { vendor, resolver, factory } = setup();
    const answer = await factory({ orgId: ORG }).open(ASK);
    await read(answer.events);
    expect(answer.paidBy).toBe('deployment');
    resolver.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_test_org',
      apiKey: ['test', 'openai', 'org'].join('-'),
      webhookSecret: ['test', 'hook'].join('-'),
    });
    const own = await resolver.credentialFor(ORG, 'openai');
    vendor.accept(own);
    const second = await factory({ orgId: ORG }).open(ASK);
    await read(second.events);
    expect(second.paidBy).toBe('org');
    expect(vendor.requests.at(-1)?.credential).toMatchObject({ id: own.id });
  });

  it('asks Sol by default, at low effort, streamed and not stored', async () => {
    expect(env.read({}).OPENAI_CHAT_MODEL).toBe('gpt-6.2-sol');
    const { vendor, factory } = setup();
    await read((await factory(undefined).open(ASK)).events);
    expect(vendor.requests.at(-1)?.body).toMatchObject({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'low' },
      stream: true,
      store: false,
      max_output_tokens: 1_300,
    });
  });

  it('sends no reasoning setting, nor room for it, to a model without any', async () => {
    const { vendor, factory } = setup('omit');
    await read((await factory(undefined).open(ASK)).events);
    const body = vendor.requests.at(-1)?.body ?? {};
    expect('reasoning' in body).toBe(false);
    expect(body.max_output_tokens).toBe(300);
  });

  it('counts the cached tokens', async () => {
    const { factory } = setup();
    const events = await read((await factory(undefined).open(ASK)).events);
    expect(events.at(-1)).toMatchObject({ usage: { cachedInputTokens: 8 } });
  });

  it('opens on a refusal without any text, and says so', async () => {
    for (const ends of ['refusal', 'content_filter'] as const) {
      const { vendor, factory } = setup();
      vendor.stream({ text: '', ends });
      const events = await read((await factory(undefined).open(ASK)).events);
      expect(events).toMatchObject([{ type: 'end', finish: 'refused' }]);
    }
  });

  it('fails when the answer ends without any text, or in an error', async () => {
    const { vendor, factory } = setup();
    vendor.stream({ text: '' });
    expect(await kindOf(factory(undefined).open(ASK))).toBe('unavailable');
    vendor.stream({ text: '', ends: 'max_output_tokens' });
    expect(await kindOf(factory(undefined).open(ASK))).toBe('unavailable');
    vendor.stream({ text: '', ends: 'failed', code: 'insufficient_quota' });
    expect(await kindOf(factory(undefined).open(ASK))).toBe('quota');
    vendor.stream({ text: '', ends: 'failed', code: 'rate_limit_exceeded' });
    expect(await kindOf(factory(undefined).open(ASK))).toBe('rate_limited');
  });

  it('gives up on a stream that says nothing in time, before the first word and after it', async () => {
    const { vendor, factory } = setup();
    vendor.stream({ text: '', ends: 'hang' });
    expect(await kindOf(factory(undefined).open(ASK))).toBe('timeout');
    vendor.stream({ text: 'We open', ends: 'hang' });
    const answer = await factory(undefined).open({ ...ASK, timeoutMs: 300 });
    expect(await kindOf(read(answer.events))).toBe('timeout');
  });
});
