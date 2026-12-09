// The call token (6.3): signing and checking, rotation between two keys, and refusals. An independent
// HMAC from node:crypto checks that the tokens are standard HS256 JWTs, so a vendor's JWT library or
// the tool server's own check would read them the same way.

import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import { type CallTokenClaims, Secret } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import {
  CALL_TOKEN_CLOCK_SKEW_SECONDS,
  CallTokenError,
  type CallTokenKey,
  type CallTokenRefusal,
  createCallTokens,
  MAX_CALL_TOKEN_LENGTH,
  parseCallTokenKeys,
} from '../src/call-token.ts';

// Made at run time, so no secret-looking literal sits in the file (AGENTS.md "Secrets and data").
const OLD = 'o'.repeat(43);
const NEW = `${'n'.repeat(41)}+/=`;
const NOW = new Date('2026-12-09T12:00:00Z');
const IAT = Math.floor(NOW.getTime() / 1000);

const key = (kid: string, secret: string): CallTokenKey => ({ kid, secret: new Secret(secret) });

const inbound: CallTokenClaims = {
  iat: IAT,
  exp: IAT + 35 * 60,
  org: 'org_1',
  agent: 'agent_1',
  call: 'call_1',
  direction: 'inbound',
  tools: ['getOrgHours', 'takeMessage'],
};

function part(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** A token signed outside createCallTokens, with node:crypto's HMAC. */
function handSigned(header: unknown, claims: unknown, secret: string): string {
  const signed = `${part(header)}.${part(claims)}`;
  return `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`;
}

async function refusal(promise: Promise<unknown>): Promise<CallTokenRefusal | 'accepted' | 'other'> {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    return error instanceof CallTokenError ? error.reason : 'other';
  }
}

describe('CALL_TOKEN_KEYS', () => {
  it('lists one or two keys as kid:secret, newest first', () => {
    const [only] = parseCallTokenKeys(`k1:${OLD}`);
    expect(only?.kid).toBe('k1');
    expect(only?.secret.reveal()).toBe(OLD);
    expect(parseCallTokenKeys(` k2:${NEW} , k1:${OLD} `).map((k) => k.kid)).toEqual(['k2', 'k1']);
  });

  it('refuses a malformed list without quoting a secret', () => {
    for (const text of [
      '',
      ',',
      OLD,
      `:${OLD}`,
      `k1:`,
      `k1:${OLD.slice(1)}`,
      `k1:${OLD}!`,
      `k 1:${OLD}`,
      `${'k'.repeat(65)}:${OLD}`,
      `k1:${OLD},k1:${NEW}`,
      `k3:${OLD},k2:${NEW},k1:${OLD}`,
      `k2:${NEW},`,
      // Written the wrong way round: the secret is where the kid goes, and the message must not repeat it.
      `${OLD}:k1`,
    ]) {
      let message = '';
      expect(() => {
        try {
          parseCallTokenKeys(text);
        } catch (error) {
          message = (error as Error).message;
          throw error;
        }
      }).toThrow(RangeError);
      expect([text.length, message.includes(OLD.slice(1)) || message.includes(NEW)]).toEqual([text.length, false]);
    }
  });

  it('refuses keys that parseCallTokenKeys would refuse, given directly', () => {
    expect(() => createCallTokens({ keys: [] })).toThrow(RangeError);
    expect(() => createCallTokens({ keys: [key('k3', OLD), key('k2', NEW), key('k1', OLD)] })).toThrow(RangeError);
    expect(() => createCallTokens({ keys: [key('k1', OLD), key('k1', NEW)] })).toThrow(RangeError);
    expect(() => createCallTokens({ keys: [key('k1', 'short')] })).toThrow(RangeError);
    expect(() => createCallTokens({ keys: [key('k 1', OLD)] })).toThrow(RangeError);
  });
});

describe('signing and checking', () => {
  it('signs a standard HS256 JWT with the newest key, which an independent HMAC accepts', async () => {
    const tokens = createCallTokens({ keys: [key('k2', NEW), key('k1', OLD)], now: () => NOW });
    const token = await tokens.sign(inbound);
    const [header, payload, signature] = token.split('.');
    expect(JSON.parse(Buffer.from(header ?? '', 'base64url').toString('utf8'))).toEqual({
      alg: 'HS256',
      typ: 'JWT',
      kid: 'k2',
    });
    expect(JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'))).toEqual(inbound);
    expect(signature).toBe(createHmac('sha256', NEW).update(`${header}.${payload}`).digest('base64url'));
    expect(await tokens.verify(token)).toEqual(inbound);
  });

  it("accepts a token signed outside, and an outbound call's claims with their task", async () => {
    const tokens = createCallTokens({ keys: [key('k1', OLD)], now: () => NOW });
    const outbound: CallTokenClaims = { ...inbound, direction: 'outbound', task: 'task_1', tools: ['getOrgHours'] };
    expect(await tokens.verify(handSigned({ alg: 'HS256', typ: 'JWT', kid: 'k1' }, outbound, OLD))).toEqual(outbound);
  });

  it('refuses to sign claims that break the contracts', async () => {
    const tokens = createCallTokens({ keys: [key('k1', OLD)], now: () => NOW });
    await expect(tokens.sign({ ...inbound, exp: inbound.iat })).rejects.toThrow(TypeError);
    await expect(tokens.sign({ ...inbound, tools: ['getOrgHours', 'getOrgHours'] })).rejects.toThrow(TypeError);
    await expect(tokens.sign({ ...inbound, extra: true } as unknown as CallTokenClaims)).rejects.toThrow(TypeError);
  });

  it('checks a token with the key its header names, so tokens survive a rotation (runbook.md)', async () => {
    const before = createCallTokens({ keys: [key('k1', OLD)], now: () => NOW });
    const during = createCallTokens({ keys: [key('k2', NEW), key('k1', OLD)], now: () => NOW });
    const after = createCallTokens({ keys: [key('k2', NEW)], now: () => NOW });
    const old = await before.sign(inbound);
    const fresh = await during.sign(inbound);
    expect(await during.verify(old)).toEqual(inbound);
    expect(await after.verify(fresh)).toEqual(inbound);
    expect(await refusal(after.verify(old))).toBe('unknown_key');
    // A token naming a live key but signed with another secret is a forgery.
    const forged = handSigned({ alg: 'HS256', typ: 'JWT', kid: 'k2' }, inbound, OLD);
    expect(await refusal(during.verify(forged))).toBe('bad_signature');
  });

  it('allows the clock skew past exp, and no more', async () => {
    const at = (seconds: number) =>
      createCallTokens({ keys: [key('k1', OLD)], now: () => new Date((inbound.exp + seconds) * 1000) });
    const token = await at(0).sign(inbound);
    expect(await at(CALL_TOKEN_CLOCK_SKEW_SECONDS - 1).verify(token)).toEqual(inbound);
    expect(await refusal(at(CALL_TOKEN_CLOCK_SKEW_SECONDS).verify(token))).toBe('expired');
    const strict = createCallTokens({
      keys: [key('k1', OLD)],
      clockSkewSeconds: 0,
      now: () => new Date(inbound.exp * 1000),
    });
    expect(await refusal(strict.verify(token))).toBe('expired');
  });
});

describe('refusals', () => {
  const tokens = createCallTokens({ keys: [key('k1', OLD)], now: () => NOW });
  const header = { alg: 'HS256', typ: 'JWT', kid: 'k1' };

  it('refuses what is not a compact JWT', async () => {
    const good = await tokens.sign(inbound);
    for (const token of [
      '',
      'a.b',
      'a.b.c.d',
      `${good}.`,
      `${good} `,
      good.replace('.', '.='),
      `x${'.'.repeat(2)}`,
      'a'.repeat(MAX_CALL_TOKEN_LENGTH + 1),
      `${part({ ...header, alg: 'none' })}.${part(inbound)}.`,
    ]) {
      expect([token.slice(0, 20), await refusal(tokens.verify(token))]).toEqual([token.slice(0, 20), 'malformed']);
    }
    expect(await refusal(tokens.verify(42 as unknown as string))).toBe('malformed');
  });

  it("refuses another algorithm or another header, even when it's signed", async () => {
    for (const other of [
      { ...header, alg: 'HS512' },
      { ...header, alg: 'none' },
      { ...header, typ: 'at+jwt' },
      { alg: 'HS256', typ: 'JWT' },
      { ...header, jku: 'https://attacker.example.test/keys' },
    ]) {
      expect(await refusal(tokens.verify(handSigned(other, inbound, OLD)))).toBe('malformed');
    }
  });

  it('refuses a token whose payload or signature was changed', async () => {
    const good = await tokens.sign(inbound);
    const [h, p, s] = good.split('.') as [string, string, string];
    const otherOrg = part({ ...inbound, org: 'org_2' });
    expect(await refusal(tokens.verify(`${h}.${otherOrg}.${s}`))).toBe('bad_signature');
    const flipped = Buffer.from(s, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    expect(await refusal(tokens.verify(`${h}.${p}.${flipped.toString('base64url')}`))).toBe('bad_signature');
    expect(await refusal(tokens.verify(`${h}.${p}.${s.slice(0, -4)}`))).toBe('bad_signature');
  });

  it('refuses a signature in loose base64url, which would let one token be written several ways', async () => {
    const good = await tokens.sign(inbound);
    const [h, p, s] = good.split('.') as [string, string, string];
    // 32 bytes are 43 characters: the last carries 2 unused bits, which canonical encoding leaves 0.
    const last = s.at(-1) ?? 'A';
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const loose = `${s.slice(0, -1)}${alphabet[alphabet.indexOf(last) + 1] ?? 'A'}`;
    expect(Buffer.from(loose, 'base64url').equals(Buffer.from(s, 'base64url'))).toBe(true);
    expect(await refusal(tokens.verify(`${h}.${p}.${loose}`))).toBe('bad_signature');
  });

  it("refuses claims that break the contracts, even when they're signed", async () => {
    const signed = (claims: unknown) => tokens.verify(handSigned(header, claims, OLD));
    expect(await refusal(signed({ ...inbound, tools: ['notATool'] }))).toBe('invalid_claims');
    expect(await refusal(signed({ ...inbound, direction: 'outbound' }))).toBe('invalid_claims');
    expect(await refusal(signed({ ...inbound, exp: inbound.iat - 1 }))).toBe('invalid_claims');
    expect(await refusal(signed({ ...inbound, scope: 'admin' }))).toBe('invalid_claims');
    expect(await refusal(signed('not claims'))).toBe('invalid_claims');
  });
});
