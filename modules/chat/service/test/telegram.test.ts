import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { chatChannelContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createTelegramChannel } from '../src/channels/telegram.ts';
import { FakeTelegram } from './fake-telegram.ts';

function setUp() {
  const telegram = new FakeTelegram();
  return { telegram, channel: createTelegramChannel({ fetch: telegram.fetch }) };
}

chatChannelContract('Telegram', {
  conversations: ['7000000001', '7000000002'],
  create: () => {
    const { telegram, channel } = setUp();
    return {
      subject: channel,
      driver: {
        key: telegram.token,
        accountId: String(telegram.bot.id),
        webhook: () => telegram.webhook && { url: telegram.webhook.url, secret: telegram.webhook.secret_token },
        written: ({ conversation, text, name, language }) =>
          telegram.update(conversation, { text }, { first_name: name, language_code: language }),
        opened: (conversation) => telegram.update(conversation, { text: '/start' }),
        photo: (conversation) => telegram.update(conversation, { photo: [{ file_id: 'f1' }] }),
        delivered: (conversation) => telegram.delivered(conversation),
        block: (conversation) => telegram.block(conversation),
        failNext: (kind) => telegram.failNext(kind),
      },
    };
  },
});

describe('Telegram', () => {
  const CHAT = '7000000001';

  function receive(update: { headers: Record<string, string>; body: string }) {
    return createTelegramChannel().receive({
      headers: update.headers,
      body: new TextEncoder().encode(update.body),
      isSecret: () => true,
    });
  }

  it('asks only for messages, and names the bot by its address', async () => {
    const { telegram, channel } = setUp();
    expect(await channel.account(telegram.token)).toEqual({
      id: '1000000001',
      name: '@maple_dental_bot',
      url: 'https://t.me/maple_dental_bot',
    });
    await channel.listen(telegram.token, { url: 'https://voice.example.test/hooks/chat/x', secret: 's' });
    expect(telegram.webhook?.allowed_updates).toEqual(['message']);
  });

  it('reads commands as words, and a caption as the text', () => {
    const telegram = new FakeTelegram();
    const textOf = (message: Record<string, unknown>) => receive(telegram.update(CHAT, message))?.[0];
    expect(textOf({ text: '/start from_site' })).toMatchObject({ opened: true, text: null });
    expect(textOf({ text: '/START@maple_dental_bot' })).toMatchObject({ opened: true });
    expect(textOf({ text: '/team' })).toMatchObject({ opened: false, text: 'team' });
    expect(textOf({ text: '/team@maple_dental_bot please call' })?.text).toBe('team please call');
    expect(textOf({ text: '/ what is this' })?.text).toBe('/ what is this');
    expect(textOf({ text: 'Open 24/7?' })?.text).toBe('Open 24/7?');
    expect(textOf({ photo: [{}], caption: 'Do you fix this?' })?.text).toBe('Do you fix this?');
  });

  it("passes over groups, other bots, other events and what it can't read", () => {
    const telegram = new FakeTelegram();
    expect(receive(telegram.update('-100200', { text: 'Hello all' }, {}, 'supergroup'))).toEqual([]);
    expect(receive(telegram.update(CHAT, { text: 'Hello' }, { is_bot: true }))).toEqual([]);
    expect(receive({ headers: {}, body: '{"update_id":1,"edited_message":{}}' })).toEqual([]);
    expect(receive({ headers: {}, body: 'not json' })).toEqual([]);
    expect(receive({ headers: {}, body: 'null' })).toEqual([]);
  });

  it('keeps the wait Telegram asks for, and never the token', async () => {
    const { telegram, channel } = setUp();
    telegram.failNext('rate_limited');
    await expect(channel.send(telegram.token, { conversation: CHAT, text: 'Hi' })).rejects.toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 7_000,
    });
    const broken = createTelegramChannel({
      fetch: async (request) => {
        throw new Error(`could not reach ${request.url}`);
      },
    });
    const error = await broken.account(telegram.token).catch((thrown: unknown) => thrown as Error);
    expect(error).toMatchObject({ kind: 'unavailable' });
    expect(`${error}${(error as Error).stack}${String((error as Error).cause)}`).not.toContain(telegram.token);
  });

  it('gives up on an answer that takes too long', async () => {
    const slow = createTelegramChannel({
      timeoutMs: 20,
      fetch: (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason));
        }),
    });
    await expect(slow.account(new FakeTelegram().token)).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('gives up even when memory is collected while it waits', async () => {
    // Node's own collector, without starting it with --expose-gc; Bun has one of its own.
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('typeof gc === "function" ? gc : () => {}') as () => void;
    const collecting = setInterval(() => collect(), 5);
    try {
      const slow = createTelegramChannel({
        timeoutMs: 100,
        fetch: (request) =>
          new Promise((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason));
          }),
      });
      const waited = new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3_000));
      const outcome = slow.account(new FakeTelegram().token).catch((thrown: unknown) => thrown);
      expect(await Promise.race([outcome, waited])).toMatchObject({ kind: 'timeout' });
    } finally {
      clearInterval(collecting);
    }
  });

  it('refuses a key that is no token without asking Telegram', async () => {
    const { telegram, channel } = setUp();
    await expect(channel.account('../getMe')).rejects.toMatchObject({ kind: 'auth' });
    expect(telegram.calls).toEqual([]);
  });
});
