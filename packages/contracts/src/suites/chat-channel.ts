// The ChatChannelAdapter contract (design 21.7 step 4; QUESTIONS.md Q277). Every messaging app's adapter
// passes it over its HTTP-level fake, and so does FakeChatChannel.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { ChatChannelAdapter, ChatChannelMessage } from '../vendors/chat-channel.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';

type Awaitable<T> = T | Promise<T>;

export interface ChatChannelDriver {
  /** A key that works, and the ID of its account. */
  key: string;
  accountId: string;
  /** Where the app sends the account's messages; undefined when nowhere. */
  webhook(): Awaitable<{ url: string; secret: string } | undefined>;
  /** The webhook request for what a person wrote, with the secret of `listen`. */
  written(message: {
    conversation: string;
    text: string;
    name: string;
    language: string;
  }): Awaitable<{ headers: Record<string, string>; body: string }>;
  /** The webhook request for a person who opened the chat. */
  opened(conversation: string): Awaitable<{ headers: Record<string, string>; body: string }>;
  /** The webhook request for a photo without words. */
  photo(conversation: string): Awaitable<{ headers: Record<string, string>; body: string }>;
  /** The texts the app delivered to a conversation, oldest first. */
  delivered(conversation: string): Awaitable<string[]>;
  /** The person of this conversation blocks the account. */
  block(conversation: string): Awaitable<unknown>;
  /** The app fails its next request. */
  failNext(kind: VendorFailureKind): Awaitable<unknown>;
}

export interface ChatChannelContractOptions {
  create(): Awaitable<{ subject: ChatChannelAdapter; driver: ChatChannelDriver }>;
  /** Two conversations, as the app names them. */
  conversations: readonly [string, string];
}

const URL_ = 'https://voice.example.test/hooks/chat/rt_1';
const SECRET = 'a-secret_of-the-suite-0123456789';

async function failure(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return null;
  } catch (error) {
    return error;
  }
}

export function chatChannelContract(name: string, options: ChatChannelContractOptions): void {
  const [ONE, TWO] = options.conversations;

  describe(`${name}: ChatChannelAdapter contract`, () => {
    const receive = (
      subject: ChatChannelAdapter,
      request: { headers: Record<string, string>; body: string },
      secret = SECRET,
    ): ChatChannelMessage[] | null =>
      subject.receive({
        headers: request.headers,
        body: new TextEncoder().encode(request.body),
        isSecret: (value) => value === secret,
      });

    it('names the account of a key, and refuses another key as auth', async () => {
      const { subject, driver } = await options.create();
      const account = await subject.account(driver.key);
      expect(account.id).toBe(driver.accountId);
      expect(account.name.length).toBeGreaterThan(0);
      expect(account.url.startsWith('https://')).toBe(true);
      expect(await failure(subject.account(`${driver.key}x`))).toMatchObject({ name: 'VendorError', kind: 'auth' });
    });

    it('listens, again without harm, and stops', async () => {
      const { subject, driver } = await options.create();
      await subject.listen(driver.key, { url: `${URL_}_old`, secret: SECRET });
      await subject.listen(driver.key, { url: URL_, secret: SECRET });
      expect(await driver.webhook()).toEqual({ url: URL_, secret: SECRET });
      await subject.stop(driver.key);
      expect(await driver.webhook()).toBeUndefined();
      await subject.stop(driver.key);
    });

    it('reads what a person wrote, the same each time the app sends it', async () => {
      const { subject, driver } = await options.create();
      await subject.listen(driver.key, { url: URL_, secret: SECRET });
      const request = await driver.written({
        conversation: ONE,
        text: 'Êtes-vous ouverts ?',
        name: 'Ana',
        language: 'fr',
      });
      const [message, ...more] = receive(subject, request) ?? [];
      expect(more).toEqual([]);
      expect(message).toMatchObject({
        conversation: ONE,
        text: 'Êtes-vous ouverts ?',
        opened: false,
        name: 'Ana',
        language: 'fr',
      });
      expect(receive(subject, request)).toEqual([message]);
      const other = receive(
        subject,
        await driver.written({ conversation: ONE, text: 'Êtes-vous ouverts ?', name: 'Ana', language: 'fr' }),
      );
      expect(other?.[0]?.id).not.toBe(message?.id);
    });

    it('tells a chat that was opened, and a photo, from words', async () => {
      const { subject, driver } = await options.create();
      await subject.listen(driver.key, { url: URL_, secret: SECRET });
      expect(receive(subject, await driver.opened(ONE))).toMatchObject([
        { conversation: ONE, opened: true, text: null },
      ]);
      expect(receive(subject, await driver.photo(TWO))).toMatchObject([
        { conversation: TWO, opened: false, text: null },
      ]);
    });

    it('answers null to a request without the secret', async () => {
      const { subject, driver } = await options.create();
      await subject.listen(driver.key, { url: URL_, secret: SECRET });
      const request = await driver.opened(ONE);
      expect(receive(subject, request, 'another-secret')).toBeNull();
      expect(receive(subject, { headers: {}, body: request.body })).toBeNull();
    });

    it('delivers a text as it is, and a long one in order in several messages', async () => {
      const { subject, driver } = await options.create();
      const text = 'Hours: 9 < 17 & *closed* on _Sunday_.\n- https://example.com/a_b_c';
      await subject.send(driver.key, { conversation: ONE, text });
      expect(await driver.delivered(ONE)).toEqual([text]);
      expect(await driver.delivered(TWO)).toEqual([]);
      const long = Array.from({ length: subject.maxTextChars / 4 }, (_, at) => `word${at}`).join(' ');
      await subject.send(driver.key, { conversation: TWO, text: long });
      const parts = await driver.delivered(TWO);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((part) => part.length <= subject.maxTextChars)).toBe(true);
      expect(parts.join(' ')).toBe(long);
    });

    it('shows that an answer is being written, which delivers nothing', async () => {
      const { subject, driver } = await options.create();
      await subject.typing(driver.key, ONE);
      expect(await driver.delivered(ONE)).toEqual([]);
    });

    it('says why a text was not delivered', async () => {
      const { subject, driver } = await options.create();
      for (const kind of ['auth', 'rate_limited', 'unavailable'] as const) {
        await driver.failNext(kind);
        const error = await failure(subject.send(driver.key, { conversation: ONE, text: 'Hello' }));
        expect(error).toMatchObject({ name: 'VendorError', kind });
        expect(String(error)).not.toContain(driver.key);
      }
      await driver.block(ONE);
      expect(await failure(subject.send(driver.key, { conversation: ONE, text: 'Hello' }))).toMatchObject({
        kind: 'not_found',
      });
      await subject.send(driver.key, { conversation: TWO, text: 'Hello' });
      expect(await driver.delivered(TWO)).toEqual(['Hello']);
    });
  });
}
