import type { Logger } from '@devresponse/voice-core';
import { describe, expect, it } from '@devresponse/voice-testing';
import { createKitTokenVerifier, jwksUrl, KitTokenError } from '../src/kit-token.ts';
import { memoryLogger, NOW, OPERATOR_ORG, silentLogger } from './helpers.ts';

const ISSUER = 'https://kit.example.test';

type CryptoKeyLike = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface Key {
  kid: string;
  privateKey: CryptoKeyLike;
  jwk: Record<string, unknown>;
}

async function makeKey(kid: string): Promise<Key> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as unknown as {
    privateKey: CryptoKeyLike;
    publicKey: CryptoKeyLike;
  };
  const exported = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { x: string };
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kty: 'OKP', crv: 'Ed25519', x: exported.x, kid, alg: 'EdDSA', use: 'sig' },
  };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const nowSeconds = Math.floor(NOW.getTime() / 1000);

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: 'user_1',
    aud: 'devresponse-voice',
    iat: nowSeconds - 60,
    exp: nowSeconds + 600,
    jti: 'tok_1',
    org: 'org_customer',
    scope: 'voice.calls.read voice.agents.manage other.scope',
    cid: 'session:sess_1',
    ...overrides,
  };
}

async function sign(key: Key, body: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const head = b64({ alg: 'EdDSA', typ: 'JWT', kid: key.kid, ...header });
  const payload = b64(body);
  const signature = await crypto.subtle.sign(
    { name: 'Ed25519' },
    key.privateKey,
    new TextEncoder().encode(`${head}.${payload}`),
  );
  return `${head}.${payload}.${Buffer.from(signature).toString('base64url')}`;
}

function verifierWith(
  jwks: () => unknown,
  options: { operatorOrgId?: string | null; now?: () => Date; logger?: Logger } = {},
) {
  let fetches = 0;
  const verifier = createKitTokenVerifier({
    issuer: ISSUER,
    operatorOrgId: options.operatorOrgId ?? null,
    now: options.now ?? (() => NOW),
    fetchJwks: async () => {
      fetches += 1;
      return jwks();
    },
    logger: options.logger ?? silentLogger,
  });
  return { verifier, fetches: () => fetches };
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof KitTokenError) return error.reason;
    throw error;
  }
  throw new Error('expected a KitTokenError');
}

describe('the kit token verifier', () => {
  it('turns a valid token into the caller, with only voice.* permissions', async () => {
    const key = await makeKey('k1');
    const { verifier } = verifierWith(() => ({ keys: [key.jwk] }));
    const caller = await verifier.verify(await sign(key, claims()));
    expect(caller.userId).toBe('user_1');
    expect(caller.orgId).toBe('org_customer');
    expect(caller.permissions).toEqual(['voice.calls.read', 'voice.agents.manage']);
    expect(caller.source).toEqual({ kind: 'session', id: 'sess_1' });
    expect(caller.expiresAt.toISOString()).toBe(new Date((nowSeconds + 600) * 1000).toISOString());
  });

  it('finds the JWKS on the issuer', () => {
    expect(jwksUrl('https://kit.example.test')).toBe('https://kit.example.test/api/v1/jwks.json');
  });

  it('refuses a bad signature, a token signed by another key, and garbage', async () => {
    const key = await makeKey('k1');
    const other = await makeKey('k1');
    const { verifier } = verifierWith(() => ({ keys: [key.jwk] }));
    expect(await failure(verifier.verify(await sign(other, claims())))).toBe('bad_signature');
    const token = await sign(key, claims());
    const [h, , s] = token.split('.');
    expect(await failure(verifier.verify(`${h}.${b64(claims({ org: 'org_other' }))}.${s}`))).toBe('bad_signature');
    expect(await failure(verifier.verify('not-a-token'))).toBe('malformed');
    expect(await failure(verifier.verify(await sign(key, claims(), { alg: 'HS256' })))).toBe('bad_header');
  });

  it('refuses the wrong issuer, audience, expiry and lifetime', async () => {
    const key = await makeKey('k1');
    const { verifier } = verifierWith(() => ({ keys: [key.jwk] }));
    expect(await failure(verifier.verify(await sign(key, claims({ iss: 'https://evil.test' }))))).toBe('wrong_issuer');
    expect(await failure(verifier.verify(await sign(key, claims({ aud: 'devresponse-kit' }))))).toBe('bad_claims');
    expect(await failure(verifier.verify(await sign(key, claims({ aud: ['devresponse-voice'] }))))).toBe('bad_claims');
    expect(
      await failure(verifier.verify(await sign(key, claims({ iat: nowSeconds - 1000, exp: nowSeconds - 100 })))),
    ).toBe('expired');
    expect(
      await failure(verifier.verify(await sign(key, claims({ iat: nowSeconds + 120, exp: nowSeconds + 600 })))),
    ).toBe('not_yet_valid');
    expect(await failure(verifier.verify(await sign(key, claims({ iat: nowSeconds, exp: nowSeconds + 3600 }))))).toBe(
      'bad_claims',
    );
    expect(await failure(verifier.verify(await sign(key, claims({ org: undefined }))))).toBe('bad_claims');
  });

  it('refuses a token with an operator key outside the operator organization, and logs why', async () => {
    const key = await makeKey('k1');
    const { logger, lines } = memoryLogger();
    const { verifier } = verifierWith(() => ({ keys: [key.jwk] }), { operatorOrgId: OPERATOR_ORG, logger });
    const outside = await sign(key, claims({ scope: 'voice.ops.read voice.calls.read' }));
    expect(await failure(verifier.verify(outside))).toBe('refused');
    expect(lines.find((line) => line.msg === 'kit token refused')?.reason).toBe(
      'operator_permission_outside_operator_org',
    );
    const inside = await verifier.verify(await sign(key, claims({ org: OPERATOR_ORG, scope: 'voice.ops.read' })));
    expect(inside.permissions).toEqual(['voice.ops.read']);
  });

  it('refuses every operator key when no operator organization is configured', async () => {
    const key = await makeKey('k1');
    const { verifier } = verifierWith(() => ({ keys: [key.jwk] }), { operatorOrgId: null });
    expect(
      await failure(verifier.verify(await sign(key, claims({ org: OPERATOR_ORG, scope: 'voice.ops.manage' })))),
    ).toBe('refused');
  });

  it('fetches the JWKS again for a new kid, at most once per interval', async () => {
    const first = await makeKey('k1');
    const second = await makeKey('k2');
    let keys = [first.jwk];
    let now = NOW;
    const { verifier, fetches } = verifierWith(() => ({ keys }), { now: () => now });
    await verifier.verify(await sign(first, claims()));
    expect(fetches()).toBe(1);
    keys = [first.jwk, second.jwk];
    expect(await failure(verifier.verify(await sign(second, claims())))).toBe('unknown_key');
    expect(fetches()).toBe(1);
    now = new Date(NOW.getTime() + 31_000);
    const caller = await verifier.verify(await sign(second, claims()));
    expect(caller.orgId).toBe('org_customer');
    expect(fetches()).toBe(2);
  });

  it('keeps the last-known keys when a refetch fails', async () => {
    const key = await makeKey('k1');
    const stranger = await makeKey('k9');
    let fail = false;
    let now = NOW;
    const { logger, lines } = memoryLogger();
    const { verifier } = verifierWith(
      () => {
        if (fail) throw new Error('kit down');
        return { keys: [key.jwk] };
      },
      { now: () => now, logger },
    );
    await verifier.verify(await sign(key, claims()));
    fail = true;
    now = new Date(NOW.getTime() + 60_000);
    expect(await failure(verifier.verify(await sign(stranger, claims())))).toBe('unknown_key');
    expect(lines.some((line) => line.level === 'warn')).toBe(true);
    const still = await verifier.verify(await sign(key, claims({ iat: nowSeconds, exp: nowSeconds + 600 })));
    expect(still.orgId).toBe('org_customer');
  });

  it('keeps the last-known keys when the kit answers an invalid key set', async () => {
    const key = await makeKey('k1');
    let body: unknown = { keys: [key.jwk] };
    let now = NOW;
    const { verifier } = verifierWith(() => body, { now: () => now });
    await verifier.verify(await sign(key, claims()));
    body = { keys: [{ kty: 'RSA' }] };
    now = new Date(NOW.getTime() + 60_000);
    const other = await makeKey('k2');
    expect(await failure(verifier.verify(await sign(other, claims())))).toBe('unknown_key');
    expect((await verifier.verify(await sign(key, claims({ iat: nowSeconds, exp: nowSeconds + 600 })))).orgId).toBe(
      'org_customer',
    );
  });
});
