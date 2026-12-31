import { Agent, get } from 'node:http';
import { describe, expect, it } from '@devresponse/voice-testing';
import { limitToServed } from '../src/app.ts';
import { currentRuntime, isRole, parseRole, ROLES } from '../src/role.ts';
import { GOODBYE_MS, startServer } from '../src/server.ts';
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

describe('a server that closes', () => {
  const slow = (ms: number) => async (): Promise<Response> => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return new Response('done');
  };
  const settled = (work: Promise<string>): Promise<string> => work.catch(() => 'cut off');

  it('lets the requests it has finish, and takes no new one', async () => {
    const server = await startServer({ role: 'edge', port: 0, host: '127.0.0.1', fetch: slow(GOODBYE_MS + 700) });
    const url = `http://127.0.0.1:${server.port}/`;
    const answered = fetch(url);
    const running = settled(answered.then((res) => res.text()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const from = Date.now();
    const closed = server.close();
    await new Promise((resolve) => setTimeout(resolve, GOODBYE_MS + 100));
    expect(await settled(fetch(url, { headers: { connection: 'close' } }).then((res) => res.text()))).toBe('cut off');
    expect(await running).toBe('done');
    expect((await answered).headers.get('connection')).toBe('close');
    await closed;
    expect(Date.now() - from).toBeLessThan(GOODBYE_MS + 3_000);
  });

  it('tells clients that keep connections open to leave, instead of closing under them', async () => {
    const server = await startServer({ role: 'edge', port: 0, host: '127.0.0.1' });
    const kept: Array<string | undefined> = [];
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const ask = () =>
      new Promise<void>((resolve, reject) => {
        const asked = get({ host: '127.0.0.1', port: server.port, path: '/healthz', agent }, (res) => {
          kept.push(res.headers.connection);
          res.resume().once('end', resolve);
        });
        asked.once('error', reject);
      });
    await ask();
    const closed = server.close();
    await ask();
    await ask();
    expect(kept[0]).not.toBe('close');
    expect(kept.slice(1)).toEqual(['close', 'close']);
    agent.destroy();
    await closed;
  });

  it('cuts off what still runs at the deadline', async () => {
    const server = await startServer({
      role: 'edge',
      port: 0,
      host: '127.0.0.1',
      fetch: slow(20_000),
      closeDeadlineMs: 300,
    });
    const running = settled(fetch(`http://127.0.0.1:${server.port}/`).then((res) => res.text()));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const from = Date.now();
    await server.close();
    expect(await running).toBe('cut off');
    expect(Date.now() - from).toBeLessThan(3_000);
  });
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
