import { describe, expect, it } from '@devresponse/voice-testing';
import { Hono } from 'hono';
import { acceptsJson, answerSignedUrl, signedUrlExpiry } from '../src/signed-url.ts';

const URL_SIGNED = 'https://store.example.test/object?key=orgs%2Forg_a%2Frecordings%2Fcall_1.mp3&signature=abc';
const EXPIRES = new Date('2026-12-09T09:05:00.000Z');

const app = new Hono();
app.get('/file', (c) => answerSignedUrl(c, URL_SIGNED, EXPIRES));

async function get(accept?: string) {
  const res = await app.request('http://voice.test/file', accept === undefined ? {} : { headers: { accept } });
  const text = await res.text();
  return {
    status: res.status,
    location: res.headers.get('location'),
    cacheControl: res.headers.get('cache-control'),
    vary: res.headers.get('vary'),
    type: res.headers.get('content-type'),
    body: text === '' ? null : JSON.parse(text),
  };
}

describe('acceptsJson (10.4 "Files")', () => {
  it('is true when Accept names application/json with a quality above 0', () => {
    for (const accept of [
      'application/json',
      'Application/JSON',
      'application/json; charset=utf-8',
      'text/html, application/json;q=0.5',
      'audio/*;q=0.9, application/json ; q = 0.1',
    ]) {
      expect([accept, acceptsJson(accept)]).toEqual([accept, true]);
    }
  });

  it('is false without Accept, for a wildcard, for other types and for application/json;q=0', () => {
    for (const accept of [
      undefined,
      '',
      '*/*',
      'application/*',
      'audio/webm,audio/ogg,audio/wav,audio/*;q=0.9,application/ogg;q=0.7,video/*;q=0.6,*/*;q=0.5',
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'application/json;q=0',
      'application/json;q=0.000',
      'application/json;q=oops',
      'application/jsonx',
      'application/problem+json',
    ]) {
      expect([accept, acceptsJson(accept)]).toEqual([accept, false]);
    }
  });
});

describe('signedUrlExpiry', () => {
  it('counts the time to live from the signing time rounded down to the second', () => {
    expect(signedUrlExpiry(new Date('2026-12-09T09:00:00.000Z'), 300).toISOString()).toBe('2026-12-09T09:05:00.000Z');
    expect(signedUrlExpiry(new Date('2026-12-09T09:00:00.999Z'), 300).toISOString()).toBe('2026-12-09T09:05:00.000Z');
  });
});

describe('answerSignedUrl', () => {
  it('redirects to the signed URL by default, as a link or an <audio> element asks', async () => {
    for (const accept of [undefined, '*/*', 'audio/*;q=0.9, */*;q=0.5']) {
      expect(await get(accept)).toEqual({
        status: 302,
        location: URL_SIGNED,
        cacheControl: 'no-store',
        vary: 'Accept',
        type: null,
        body: null,
      });
    }
  });

  it('answers 200 { url, expires_at } when asked with Accept: application/json', async () => {
    expect(await get('application/json')).toEqual({
      status: 200,
      location: null,
      cacheControl: 'no-store',
      vary: 'Accept',
      type: 'application/json',
      body: { url: URL_SIGNED, expires_at: '2026-12-09T09:05:00.000Z' },
    });
  });

  it('adds Accept to a Vary another middleware set', async () => {
    const withOrigin = new Hono();
    withOrigin.use(async (c, next) => {
      c.header('vary', 'Origin');
      await next();
    });
    withOrigin.get('/file', (c) => answerSignedUrl(c, URL_SIGNED, EXPIRES));
    const res = await withOrigin.request('http://voice.test/file');
    expect(res.headers.get('vary')).toBe('Origin, Accept');
  });
});
