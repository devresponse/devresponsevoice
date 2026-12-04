import { describe, expect, it } from '@devresponse/voice-testing';
import { currentRuntime, isRole, parseRole, ROLES } from '../src/role.ts';
import { startServer } from '../src/server.ts';

describe('roles', () => {
  it('accepts the three roles and nothing else', () => {
    expect([...ROLES]).toEqual(['edge', 'runner', 'parser']);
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
