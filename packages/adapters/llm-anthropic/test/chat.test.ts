// Anthropic's chat model against the HTTP-level fake (test/fake-anthropic.ts): chatModelContract and
// what the suite doesn't cover. Keys are made-up test values, built at run time.

import { type ChatModelEvent, type ChatModelRequest, Secret, type VendorError } from '@devresponse/voice-contracts';
import { chatModelContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { ANTHROPIC_JSON_INSTRUCTION, ANTHROPIC_THINKING_TOKENS, AnthropicChatModel } from '../src/index.ts';
import { FakeAnthropic } from './fake-anthropic.ts';

const KEY = ['test', 'anthropic', 'chat', 'key'].join('-');
const ASK: ChatModelRequest = {
  purpose: 'chat.answer',
  system: 'Answer from the facts.',
  turns: [
    { role: 'agent', text: 'Hello, how can I help?' },
    { role: 'visitor', text: 'When do you open?' },
  ],
  maxOutputTokens: 300,
  firstTextTimeoutMs: 200,
  timeoutMs: 1_000,
};

function setup() {
  const vendor = new FakeAnthropic({ key: KEY, jsonInstruction: ANTHROPIC_JSON_INSTRUCTION });
  const settings = { baseUrl: 'https://api.anthropic.test/', fetch: vendor.fetch, checkTimeoutMs: 200 };
  return { vendor, settings, model: new AnthropicChatModel({ ...settings, apiKey: new Secret(KEY) }) };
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

chatModelContract('anthropic (HTTP fake)', {
  create: () => {
    const { vendor, model } = setup();
    return {
      subject: model,
      driver: {
        answer: (text, finish = 'complete') =>
          vendor.stream({
            text,
            ends: finish === 'length' ? 'max_tokens' : finish === 'refused' ? 'refusal' : 'end_turn',
          }),
        breakAfter: (text) => vendor.stream({ text, ends: 'cut' }),
        failNext: (kind) => vendor.failNext(kind),
        lastRequest: () => {
          const body = vendor.requests.at(-1)?.body;
          const messages = body?.messages as Array<{ role: string; content: string }>;
          return {
            system: String(body?.system),
            turns: messages.map((m) => ({ role: m.role === 'user' ? 'visitor' : 'agent', text: m.content })),
            maxOutputTokens: Number(body?.max_tokens) - ANTHROPIC_THINKING_TOKENS,
          };
        },
      },
    };
  },
});

describe('anthropic chat model', () => {
  it('starts from the first visitor turn, at low effort, and sends no temperature', async () => {
    const { vendor, model } = setup();
    const answer = await model.open(ASK);
    const events = await read(answer.events);
    expect(answer).toMatchObject({ model: 'claude-haiku-5-5', paidBy: 'deployment' });
    const body = vendor.requests.at(-1)?.body ?? {};
    expect(body).toMatchObject({ messages: [{ role: 'user', content: 'When do you open?' }], stream: true });
    expect(body.output_config).toEqual({ effort: 'low' });
    expect('temperature' in body).toBe(false);
    expect(events.at(-1)).toMatchObject({ usage: { inputTokens: 50, cachedInputTokens: 8 } });
  });

  it('reads a refusal without text, and errors inside the stream', async () => {
    const { vendor, model } = setup();
    vendor.stream({ text: '', ends: 'refusal' });
    expect(await read((await model.open(ASK)).events)).toMatchObject([{ type: 'end', finish: 'refused' }]);
    vendor.stream({ text: '', ends: 'error' });
    expect(await kindOf(model.open(ASK))).toBe('unavailable');
    vendor.stream({ text: '', ends: 'error', errorType: 'rate_limit_error' });
    expect(await kindOf(model.open(ASK))).toBe('rate_limited');
    vendor.stream({ text: '', ends: 'error', errorType: 'billing_error' });
    expect(await kindOf(model.open(ASK))).toBe('quota');
  });

  it('fails as auth without a key', async () => {
    const { settings } = setup();
    expect(await kindOf(new AnthropicChatModel(settings).open(ASK))).toBe('auth');
  });
});
