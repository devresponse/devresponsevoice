// The ChatModel contract (design 21; `llm.chat`). Every chat adapter passes it over its HTTP-level
// vendor fake, and so does FakeChatModel. Whose key a request carries is TextModel's contract, which
// the same adapters pass with the same code (QUESTIONS.md Q274).

import { describe, expect, it } from '@devresponse/voice-testing';
import type { ChatModel, ChatModelEvent, ChatModelFinish, ChatModelRequest } from '../vendors/chat-model.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';

type Awaitable<T> = T | Promise<T>;

export interface ChatModelDriver {
  /** The vendor's next answer is exactly `text`, in several pieces, ending as `finish` says. */
  answer(text: string, finish?: ChatModelFinish): Awaitable<unknown>;
  /** The vendor's next answer breaks off after `text`. */
  breakAfter(text: string): Awaitable<unknown>;
  /** The vendor fails its next request, as TextModelDriver.failNext. */
  failNext(kind: VendorFailureKind): Awaitable<unknown>;
  /** The last answer request the vendor received, in the interface's terms. */
  lastRequest(): Awaitable<Pick<ChatModelRequest, 'system' | 'turns' | 'maxOutputTokens'>>;
}

export interface ChatModelContractOptions {
  create(): Awaitable<{ subject: ChatModel; driver: ChatModelDriver }>;
}

const ASK: ChatModelRequest = {
  purpose: 'contract.test',
  system: 'Answer from the facts: open 9:00 to 17:00.',
  turns: [
    { role: 'visitor', text: 'Hello' },
    { role: 'agent', text: 'Hello, how can I help?' },
    { role: 'visitor', text: 'When do you open?' },
  ],
  maxOutputTokens: 300,
  firstTextTimeoutMs: 1_000,
  timeoutMs: 2_000,
};

async function read(
  events: AsyncIterable<ChatModelEvent>,
): Promise<{ text: string; pieces: number; ends: ChatModelEvent[] }> {
  let text = '';
  let pieces = 0;
  const ends: ChatModelEvent[] = [];
  for await (const event of events) {
    if (event.type === 'end') ends.push(event);
    else {
      expect(ends).toEqual([]);
      expect(event.text.length).toBeGreaterThan(0);
      text += event.text;
      pieces += 1;
    }
  }
  return { text, pieces, ends };
}

async function failure(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return null;
  } catch (error) {
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}

export function chatModelContract(name: string, options: ChatModelContractOptions): void {
  describe(`ChatModel contract: ${name}`, () => {
    it('streams the answer in order and ends once, with its usage and its model (21.1)', async () => {
      const { subject, driver } = await options.create();
      const text = 'We open at 9:00. Déjà ouvert? Oui, jusqu’à 17 h. 👋';
      await driver.answer(text);
      const answer = await subject.open(ASK);
      expect(answer.model.length).toBeGreaterThan(0);
      expect(['deployment', 'org']).toContain(answer.paidBy);
      const got = await read(answer.events);
      expect(got.text).toBe(text);
      expect(got.pieces).toBeGreaterThan(1);
      expect(got.ends.length).toBe(1);
      const end = got.ends[0];
      if (end?.type !== 'end' || end.usage === null) throw new Error('the answer ended without its usage');
      expect(end.finish).toBe('complete');
      expect(end.usage.inputTokens).toBeGreaterThan(0);
      expect(end.usage.outputTokens).toBeGreaterThan(0);
      expect(end.usage.cachedInputTokens <= end.usage.inputTokens).toBe(true);
    });

    it('sends the instructions, every turn in order and the token limit', async () => {
      const { subject, driver } = await options.create();
      await driver.answer('At 9:00.');
      await read((await subject.open(ASK)).events);
      const sent = await driver.lastRequest();
      expect(sent.system).toBe(ASK.system);
      expect([...sent.turns]).toEqual([...ASK.turns]);
      expect(sent.maxOutputTokens).toBe(ASK.maxOutputTokens);
    });

    it('says when the answer was cut at the token limit', async () => {
      const { subject, driver } = await options.create();
      await driver.answer('We open at nine and', 'length');
      const got = await read((await subject.open(ASK)).events);
      expect(got.text).toBe('We open at nine and');
      expect(got.ends[0]).toMatchObject({ finish: 'length' });
    });

    for (const kind of ['unavailable', 'rate_limited', 'quota', 'auth', 'timeout'] as const) {
      it(`rejects open with ${kind} when the vendor fails before the first word (7.3)`, async () => {
        const { subject, driver } = await options.create();
        await driver.failNext(kind);
        expect(await failure(subject.open({ ...ASK, firstTextTimeoutMs: 200 }))).toEqual({
          name: 'VendorError',
          kind,
          adapter: subject.id,
        });
      });
    }

    it('throws a VendorError from the stream when it breaks after the first word', async () => {
      const { subject, driver } = await options.create();
      await driver.breakAfter('We open at nine and then');
      const answer = await subject.open(ASK);
      expect(await failure(read(answer.events))).toMatchObject({ name: 'VendorError', adapter: subject.id });
    });

    it('ends as stopped when its signal stops it', async () => {
      const { subject, driver } = await options.create();
      await driver.answer('We open at 9:00 every weekday, and at 10:00 on Saturday and on Sunday.');
      const stop = new AbortController();
      const answer = await subject.open({ ...ASK, signal: stop.signal });
      const ends: ChatModelEvent[] = [];
      for await (const event of answer.events) {
        stop.abort();
        if (event.type === 'end') ends.push(event);
      }
      expect(ends).toEqual([{ type: 'end', finish: 'stopped', usage: null }]);
    });

    it("refuses a request whose last turn isn't the visitor's, without asking the vendor", async () => {
      const { subject } = await options.create();
      const turns = ASK.turns.slice(0, 2);
      expect(await failure(subject.open({ ...ASK, turns }))).toMatchObject({ kind: 'invalid_request' });
    });

    it('check resolves while the vendor answers, and reports a failure (13.4)', async () => {
      const { subject, driver } = await options.create();
      expect(await subject.check()).toBeUndefined();
      await driver.failNext('unavailable');
      expect(await failure(subject.check())).toMatchObject({ kind: 'unavailable', adapter: subject.id });
    });
  });
}
