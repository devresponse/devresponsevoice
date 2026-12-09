// The do-not-call HMAC keys (keys.ts, env.ts; briefs QUESTIONS.md Q39; contracts Q162): the
// variable's form, errors that never print a secret, and the HMAC itself.

import { createHmac } from 'node:crypto';
import { describe, expect, it } from '@devresponse/voice-testing';
import { env } from '../src/env.ts';
import { checkDoNotCallKeys, digestsOf, parseDoNotCallKeys } from '../src/keys.ts';
import { keysText, testKey } from './helpers.ts';

const JANE = '+15145550141';

/** The message of what `work` threw, or '' when it threw nothing. */
function messageOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

describe('DO_NOT_CALL_HMAC_KEYS', () => {
  it('takes one or more kid:secret pairs, newest first, with no upper limit', () => {
    const text = keysText([
      { kid: 'k3', fill: 'c' },
      { kid: 'k2', fill: 'b' },
      { kid: 'k1', fill: 'a' },
    ]);
    const keys = parseDoNotCallKeys(text);
    expect(keys.map((key) => key.kid)).toEqual(['k3', 'k2', 'k1']);
    expect(keys[0]?.secret.reveal()).toBe('c'.repeat(43));
    expect(parseDoNotCallKeys(` ${keysText([{ kid: 'only', fill: 'z' }])} `).map((key) => key.kid)).toEqual(['only']);
  });

  it('keeps every secret in the Secret wrapper, so a log line or JSON never prints it', () => {
    const keys = parseDoNotCallKeys(keysText([{ kid: 'k1', fill: 'q' }]));
    expect(JSON.stringify(keys)).not.toContain('q'.repeat(43));
    expect(String(keys[0]?.secret)).toBe('[secret]');
  });

  it('refuses an empty list, an empty entry, a bad kid, a short secret or a kid named twice, naming the key by position only', () => {
    const secret = 'x'.repeat(43);
    const cases = [
      '',
      ',',
      `k1:${secret},`,
      `${secret}`,
      `bad kid:${secret}`,
      'k1:short',
      `k1:${secret},k1:${'y'.repeat(43)}`,
    ];
    for (const text of cases) {
      const message = messageOf(() => parseDoNotCallKeys(text));
      expect(message).not.toBe('');
      expect(message).not.toContain(secret);
      expect(message).not.toContain('short');
    }
  });

  it('is required on the edge and the runner, and refuses a malformed value', () => {
    expect(env.roles).toEqual(['edge', 'runner']);
    const schema = env.vars.DO_NOT_CALL_HMAC_KEYS;
    expect(schema.safeParse(keysText([{ kid: 'k1', fill: 'a' }])).success).toBe(true);
    expect(schema.safeParse('k1:short').success).toBe(false);
    expect(schema.safeParse(undefined).success).toBe(false);
  });

  it('checkDoNotCallKeys refuses no key, a malformed key and a kid named twice', () => {
    expect(messageOf(() => checkDoNotCallKeys([]))).not.toBe('');
    expect(
      messageOf(() => checkDoNotCallKeys([{ kid: 'k1', secret: testKey('k1', 'a').secret }, testKey('k1', 'b')])),
    ).not.toBe('');
    expect(messageOf(() => checkDoNotCallKeys([testKey('k 1', 'a')]))).not.toBe('');
  });
});

describe('digestsOf', () => {
  it('is HMAC-SHA-256 of the E.164 string under each key, newest first (8 do_not_call)', () => {
    const keys = [testKey('k2', 'b'), testKey('k1', 'a')];
    const digests = digestsOf(keys, JANE);
    expect(digests.map((digest) => digest.kid)).toEqual(['k2', 'k1']);
    expect(digests[0]?.hmac.toString('hex')).toBe(createHmac('sha256', 'b'.repeat(43)).update(JANE).digest('hex'));
    expect(digests[1]?.hmac.toString('hex')).toBe(createHmac('sha256', 'a'.repeat(43)).update(JANE).digest('hex'));
    expect(digests[0]?.hmac.length).toBe(32);
  });
});
