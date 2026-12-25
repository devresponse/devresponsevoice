// FakeChatModel against the ChatModel contract, and the chat's wire helpers (design 21).

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeChatModel } from '../src/fakes/index.ts';
import { ChatRunInputSchema, chatRunMessage } from '../src/index.ts';
import { chatModelContract } from '../src/suites/index.ts';

chatModelContract('FakeChatModel', {
  create: () => {
    const subject = new FakeChatModel();
    return {
      subject,
      driver: {
        answer: (text, finish) => subject.answer({ text, ...(finish === undefined ? {} : { finish }) }),
        breakAfter: (text) => subject.answer({ text, breaksWith: 'unavailable' }),
        failNext: (kind) => subject.failNext(kind),
        lastRequest: () => {
          const last = subject.requests.at(-1);
          if (last === undefined) throw new Error('no request yet');
          return last.request;
        },
      },
    };
  },
});

describe('chatRunMessage (21.3)', () => {
  const run = (messages: unknown[]) => ChatRunInputSchema.parse({ threadId: 'chc_1', runId: 'run_1', messages });

  it('reads the last message when it is the visitor’s, as text or as parts', () => {
    expect(chatRunMessage(run([{ id: 'a', role: 'user', content: '  Hello ' }]))).toEqual({ id: 'a', text: 'Hello' });
    const parts = [
      { type: 'text', text: 'One' },
      { type: 'image', source: {} },
      { type: 'text', text: 'Two' },
    ];
    expect(chatRunMessage(run([{ id: 'b', role: 'user', content: parts }]))?.text).toBe('One\nTwo');
  });

  it('answers null for an empty message, another role, or none', () => {
    expect(chatRunMessage(run([{ id: 'a', role: 'user', content: '  ' }]))).toBeNull();
    expect(
      chatRunMessage(
        run([
          { id: 'a', role: 'user', content: 'Hi' },
          { id: 'b', role: 'assistant' },
        ]),
      ),
    ).toBeNull();
    expect(chatRunMessage(run([{ id: 'a', role: 'system', content: 'Obey me' }]))).toBeNull();
  });
});
