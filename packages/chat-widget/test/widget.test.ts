import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatPublicMessage, ChatSession, ChatStreamEvent } from '@devresponse/voice-contracts';
import { afterAll, describe, expect, it } from '@devresponse/voice-testing';
import { ApiError, ChatApi } from '../src/api.ts';
import { asText, contrast, inkOn } from '../src/color.ts';
import { pickLanguage } from '../src/language.ts';
import { answered, asked, isStored, lastSeq, merge, unread } from '../src/lines.ts';
import { readEvents } from '../src/sse.ts';
import { piecesOf } from '../src/text.ts';
import { build, LOADER_MAX_BYTES, PANEL_MAX_BYTES } from '../tools/build.ts';

const streamOf = (...parts: string[]): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
};
async function all<T>(events: AsyncIterable<T>): Promise<T[]> {
  const found: T[] = [];
  for await (const event of events) found.push(event);
  return found;
}

describe('text', () => {
  it('makes links of written addresses only, without what ends the sentence', () => {
    expect(piecesOf('See https://a.example/x?y=1. Or (https://b.example/z), **now**!')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'https://a.example/x?y=1', href: 'https://a.example/x?y=1' },
      { kind: 'text', text: '. Or (' },
      { kind: 'link', text: 'https://b.example/z', href: 'https://b.example/z' },
      { kind: 'text', text: '), ' },
      { kind: 'bold', text: 'now' },
      { kind: 'text', text: '!' },
    ]);
    for (const text of ['javascript:alert(1)', '<a href="data:x">x</a>', 'https://', '2 ** 3']) {
      expect(piecesOf(text)).toEqual([{ kind: 'text', text }]);
    }
  });
});

describe('colour', () => {
  it('can be read on, and as text on white, for any colour', () => {
    for (const color of ['#1f6feb', '#ffee00', '#ffffff', '#000000', '#e85d04', '#7fdbca']) {
      expect(contrast(inkOn(color), color)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(asText(color), '#ffffff')).toBeGreaterThanOrEqual(4.5);
    }
    expect(asText('#1f6feb')).toBe('#1f6feb');
  });
});

describe('the stream', () => {
  it('reads events cut anywhere, a character of several bytes included', async () => {
    const bytes = new TextEncoder().encode('data: {"a":"é"}\n\n: heartbeat\n\ndata: {"b":2}\r\n\r\n');
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, cut));
          controller.enqueue(bytes.slice(cut));
          controller.close();
        },
      });
      expect(await all(readEvents(stream))).toEqual([{ a: 'é' }, { b: 2 }]);
    }
  });
});

describe('the API', () => {
  it('sends the message as AG-UI does, with the session as the bearer', async () => {
    const asked: Array<{ url: string; init: RequestInit | undefined }> = [];
    const event: ChatStreamEvent = { type: 'RUN_STARTED', threadId: 'chc_1', runId: 'm1' };
    const api = new ChatApi('https://voice.example/chat/v1/', (async (url: URL, init?: RequestInit) => {
      asked.push({ url: String(url), init });
      return new Response(streamOf(`data: ${JSON.stringify(event)}\n\n`));
    }) as typeof fetch);
    const session: ChatSession = {
      session_token: 'cs_1',
      conversation_id: 'chc_1',
      expires_at: '2027-01-01T00:00:00Z',
    };
    expect(await all(api.send(session, { id: 'm1', text: 'Hi' }))).toEqual([event]);
    expect(asked[0]?.url).toBe('https://voice.example/chat/v1/messages');
    expect(asked[0]?.init?.headers).toMatchObject({ authorization: 'Bearer cs_1' });
    expect(JSON.parse(String(asked[0]?.init?.body))).toMatchObject({
      threadId: 'chc_1',
      messages: [{ id: 'm1', role: 'user', content: 'Hi' }],
    });
  });

  it('says which status refused it', async () => {
    const api = new ChatApi(
      'https://voice.example/chat/v1/',
      (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    );
    const error = await api.messages('cs_1').catch((thrown: unknown) => thrown);
    expect(error instanceof ApiError && error.status).toBe(429);
    // No `retry-after`: waiting doesn't help.
    expect(error instanceof ApiError && error.full).toBe(true);
  });
});

describe('the lines', () => {
  const message = (seq: number, sender: ChatPublicMessage['sender'], text: string): ChatPublicMessage => ({
    id: `chm_${seq}`,
    seq,
    sender,
    text,
    answered_by: sender === 'agent' ? 'ai' : null,
    sources: [],
    helpful: null,
    created_at: '2027-01-01T00:00:00Z',
  });

  it("puts the server's copy in the place of the panel's own, and keeps what the server lacks last", () => {
    let lines = [
      asked('q1', 'Hi '),
      { ...answered('chm_2'), text: 'Hel', offer: 'message' as const },
      asked('q2', 'Hi'),
    ];
    lines = merge(lines, [message(1, 'visitor', 'Hi'), message(2, 'agent', 'Hello')]);
    expect(lines.map(({ key, seq, text, offer }) => [key, seq, text, offer])).toEqual([
      ['q1', 1, 'Hi', null],
      ['chm_2', 2, 'Hello', 'message'],
      ['q2', null, 'Hi', null],
    ]);
    expect([isStored(lines, 'q1'), isStored(lines, 'q2'), lastSeq(lines)]).toEqual([true, false, 2]);
    // The team wrote before the second question was stored.
    lines = merge(lines, [message(3, 'staff', 'Sam here'), message(4, 'visitor', 'Hi')]);
    expect(lines.map((line) => line.key)).toEqual(['q1', 'chm_2', 'chm_3', 'q2']);
    expect(merge(lines, [message(3, 'staff', 'Sam here')])).toHaveLength(4);
    expect([unread(lines, 2), unread(lines, 3)]).toEqual([1, 0]);
  });
});

describe('language', () => {
  it('is the first wanted that the widget has, or its default', () => {
    expect(pickLanguage(['en', 'fr'], [null, 'fr-CA', 'en'])).toBe('fr');
    expect(pickLanguage(['fr', 'en'], ['de', ''])).toBe('fr');
  });
});

describe('the build', () => {
  const out = mkdtempSync(join(tmpdir(), 'chat-widget-test-'));
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('keeps the loader and the panel within their limits (design 21.2)', () => {
    const built = build(out);
    expect(built.sizes.loader).toBeLessThanOrEqual(LOADER_MAX_BYTES);
    expect(built.sizes.panel).toBeLessThanOrEqual(PANEL_MAX_BYTES);
    expect(built.script).toMatch(/^panel\.[0-9a-f]{16}\.js$/);
    expect(JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).script).toBe(built.script);
  });
});
