// Test helpers: callers with chosen permissions, a verifier that maps token strings to them, and an
// app with fixed clocks and in-memory stores.

import type { KitCaller, VoicePermission } from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { type ApiAppOptions, createApiApp } from '../src/app.ts';
import { KitTokenError, type KitTokenVerifier } from '../src/kit-token.ts';

/** A logger that writes nothing. */
export const silentLogger: Logger = createLogger({ write: () => {} });

/** A logger that keeps each line it writes, parsed. */
export function memoryLogger(): { logger: Logger; lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = [];
  return { logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }), lines };
}

export const ORG = 'org_customer';
export const OPERATOR_ORG = 'org_devresponse';
export const NOW = new Date('2026-12-08T12:00:00Z');

export function caller(permissions: VoicePermission[], options: { org?: string; source?: string } = {}): KitCaller {
  return {
    userId: 'user_1',
    orgId: options.org ?? ORG,
    permissions,
    source: { kind: 'api_key', id: options.source ?? 'key_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

/** Accepts exactly the tokens in `callers`. */
export function mapVerifier(callers: Record<string, KitCaller>): KitTokenVerifier {
  return {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new KitTokenError('bad_signature', 'unknown test token');
      return found;
    },
  };
}

export function testApp(callers: Record<string, KitCaller>, options: Partial<ApiAppOptions> = {}) {
  return createApiApp({ verifier: mapVerifier(callers), logger: silentLogger, now: () => NOW, ...options });
}

export function request(
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
): Request {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://voice.test${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}
