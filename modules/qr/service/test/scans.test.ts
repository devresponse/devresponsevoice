import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { pageLanguage } from '../src/page.ts';
import { SCAN_LIMIT } from '../src/routes.ts';
import { clearCodes, type Harness, harness, ORG_A, ORIGIN, setOrg } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await clearCodes(database);
  h = harness(database);
});

const scansOf = async (id: string) => (await h.as(ORG_A, 'GET', `/v1/qr/codes/${id}`)).body.scans;

describe('GET /q/{slug}', () => {
  it('redirects to where the code leads now, and is never cached', async () => {
    const { id, scan_url } = await h.code();
    const first = await h.scan(scan_url);
    expect([first.status, first.headers.get('location')]).toEqual([302, 'https://www.example.com/menu']);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('x-robots-tag')).toBe('noindex');
    expect(first.headers.get('set-cookie')).toBeNull();
    await h.as(ORG_A, 'PATCH', `/v1/qr/codes/${id}`, { target_url: 'https://other.example/' });
    expect((await h.scan(scan_url)).headers.get('location')).toBe('https://other.example/');
    // Typed from the paper, in capitals.
    const typed = scan_url.replace(/[^/]+$/, (slug: string) => slug.toUpperCase());
    expect((await h.scan(typed)).status).toBe(302);
  });

  it('opens the public business page, once there is one', async () => {
    const { scan_url } = await h.code(ORG_A, { target: 'profile', target_url: null });
    expect((await h.scan(scan_url)).status).toBe(404);
    await h.as(ORG_A, 'PATCH', '/v1/qr/settings', { profile_url: 'https://www.example.com/p/maple' });
    expect((await h.scan(scan_url)).headers.get('location')).toBe('https://www.example.com/p/maple');
  });

  it('shows the same page for every code that leads nowhere', async () => {
    const { id, scan_url } = await h.code();
    const gone = async (url = scan_url) => {
      const answer = await h.scan(url, { headers: { 'accept-language': 'fr-CA,en;q=0.5' } });
      expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8');
      return [answer.status, await answer.text()];
    };
    const missing = await gone(`${ORIGIN}/q/2222222222`);
    expect(missing[0]).toBe(404);
    expect(missing[1]).toContain('<html lang="fr">');
    expect(await gone(`${ORIGIN}/q/no-such-code`)).toEqual(missing);
    await h.as(ORG_A, 'PATCH', `/v1/qr/codes/${id}`, { enabled: false });
    expect(await gone()).toEqual(missing);
    expect((await h.as(ORG_A, 'GET', `/v1/qr/codes/${id}`)).body.opens_url).toBeNull();
    await h.as(ORG_A, 'PATCH', `/v1/qr/codes/${id}`, { enabled: true });
    expect((await h.scan(scan_url)).status).toBe(302);
    await setOrg(database, ORG_A, { operator_suspended_at: new Date() });
    expect(await gone()).toEqual(missing);
    await setOrg(database, ORG_A, { operator_suspended_at: null, kit_status: 'suspended' });
    expect(await gone()).toEqual(missing);
    await setOrg(database, ORG_A, { kit_status: 'active' });
    await h.as(ORG_A, 'DELETE', `/v1/qr/codes/${id}`);
    expect(await gone()).toEqual(missing);
  });

  it('counts scans by the day where the organization is, and not a look', async () => {
    const { id, scan_url } = await h.code();
    // 23:30 on 13 December in Toronto.
    h.now = new Date('2026-12-14T04:30:00Z');
    await h.scan(scan_url);
    h.now = new Date('2027-01-11T15:00:00Z');
    await Promise.all([h.scan(scan_url), h.scan(scan_url)]);
    await h.scan(scan_url, { method: 'HEAD' });
    // Still 11 January in Toronto: 13 December is the 30th day back.
    h.now = new Date('2027-01-12T04:00:00Z');
    expect(await scansOf(id)).toEqual({ total: 3, last_30_days: 3, last_at: '2027-01-11T15:00:00.000Z' });
    h.now = new Date('2027-01-12T06:00:00Z');
    expect((await scansOf(id)).last_30_days).toBe(2);
  });

  it("doesn't refuse a change because of a scan", async () => {
    const { id, scan_url } = await h.code();
    const path = `/v1/qr/codes/${id}`;
    const { etag } = await h.as(ORG_A, 'GET', path);
    await h.scan(scan_url);
    const now = await h.as(ORG_A, 'GET', path, undefined, { 'if-none-match': etag });
    expect([now.status, now.body.scans.total]).toEqual([200, 1]);
    expect((await h.as(ORG_A, 'PATCH', path, { name: 'Window' }, { 'if-match': etag })).status).toBe(200);
  });

  it('limits one address, with a page in its language', async () => {
    const { scan_url } = await h.code();
    const counted = harness(database, {
      counters: {
        hit: async (key) => ({
          count: key.endsWith('192.0.2.1') ? SCAN_LIMIT.limit + 1 : 1,
          resetAt: h.now.getTime() + 5_000,
        }),
      },
    });
    const busy = await counted.scan(scan_url, { headers: { 'x-real-ip': '192.0.2.1', 'accept-language': 'es' } });
    expect([busy.status, busy.headers.get('retry-after')]).toEqual([429, '5']);
    expect(await busy.text()).toContain('Demasiados escaneos');
    expect((await counted.scan(scan_url, { headers: { 'x-real-ip': '192.0.2.2' } })).status).toBe(302);
  });
});

describe('the language of the page', () => {
  it("is the first of the browser's that it has", () => {
    expect(pageLanguage('de-DE, uk;q=0.8, en;q=0.5')).toBe('uk');
    expect(pageLanguage('constructor')).toBe('en');
    expect(pageLanguage(undefined)).toBe('en');
  });
});
