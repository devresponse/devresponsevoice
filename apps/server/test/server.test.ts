import { describe, expect, it } from '@devresponse/voice-testing';
import { limitToServed } from '../src/app.ts';
import { currentRuntime, isRole, parseRole, ROLES } from '../src/role.ts';
import { startServer } from '../src/server.ts';
import { assertPinnedTz, readTz, TZ_CANARY, TZ_VERSION, tzProblem } from '../src/tz.ts';

describe('roles', () => {
  it('accepts the four roles and nothing else', () => {
    expect([...ROLES]).toEqual(['edge', 'runner', 'parser', 'chat']);
    for (const role of ROLES) expect(parseRole(role)).toBe(role);
    expect(() => parseRole(undefined)).toThrow('ROLE must be one of');
    expect(() => parseRole('web')).toThrow('"web"');
    expect(isRole('EDGE')).toBe(false);
  });
});

describe('the empty service', () => {
  for (const role of ROLES) {
    it(`starts as ${role} and answers /healthz`, async () => {
      const server = await startServer({ role, port: 0, host: '127.0.0.1' });
      try {
        const res = await fetch(`http://127.0.0.1:${server.port}/healthz`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ status: 'ok', role, runtime: currentRuntime() });
        const missing = await fetch(`http://127.0.0.1:${server.port}/v1/anything`);
        expect(missing.status).toBe(404);
        expect(missing.headers.get('content-type')).toBe('application/problem+json');
        await missing.body?.cancel();
      } finally {
        await server.close();
      }
    });
  }
});

describe('the public text chat (21.2)', () => {
  const statuses = async (chat: 'with' | 'only' | 'without') => {
    const fetch = limitToServed(() => new Response('served'), chat);
    const paths = [
      '/healthz',
      '/chat/v1/loader.js',
      '/v1/calls',
      '/hooks/openai/x',
      '/mcp',
      '/q/abc',
      '/chat/v1/../../v1/calls',
    ];
    return Promise.all(paths.map(async (path) => (await fetch(new Request(`http://voice.test${path}`))).status));
  };

  it('is all the chat role serves, and nothing the edge serves once CHAT_ON_EDGE is off', async () => {
    expect(await statuses('with')).toEqual([200, 200, 200, 200, 200, 200, 200]);
    expect(await statuses('only')).toEqual([200, 200, 404, 404, 404, 404, 404]);
    expect(await statuses('without')).toEqual([200, 404, 200, 200, 200, 200, 200]);
  });
});

describe('the time zone check at start', () => {
  it('accepts the pinned release, which this test run reads', () => {
    expect(tzProblem(readTz())).toBeNull();
    expect(() => assertPinnedTz()).not.toThrow();
    expect(tzProblem({ loaded: undefined, canaryOffset: TZ_CANARY.offset })).toBeNull();
    expect(tzProblem({ loaded: TZ_VERSION, canaryOffset: TZ_CANARY.offset })).toBeNull();
  });

  it('refuses data that puts the canary zone at another offset, as Bun 1.4.4 does on its own data', () => {
    const builtIn = { loaded: undefined, canaryOffset: 'GMT-08:00' };
    expect(tzProblem(builtIn)).toMatch(/America\/Vancouver.*GMT-08:00.*ICU_TIMEZONE_FILES_DIR/);
    expect(() => assertPinnedTz(builtIn)).toThrow('Wrong time zone data');
  });

  it('refuses another release even when the canary zone agrees', () => {
    const other = { loaded: '2027a', canaryOffset: TZ_CANARY.offset };
    expect(tzProblem(other)).toMatch(/2027a.*2026e.*ICU_TIMEZONE_FILES_DIR/);
    expect(() => assertPinnedTz(other)).toThrow('Wrong time zone data');
  });
});
