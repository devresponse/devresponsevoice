import { QR_LIMITS } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { scoped } from '../src/scope.ts';
import { clearCodes, type Harness, harness, ORG_A, ORG_B, ORIGIN } from './helpers.ts';

const database = useTestDatabase();
let h: Harness;

beforeEach(async () => {
  await clearCodes(database);
  h = harness(database);
});

describe('/v1/qr/codes', () => {
  it('creates one with defaults, reads, changes and deletes it', async () => {
    const made = await h.code();
    expect(made).toMatchObject({
      name: 'Front door',
      target: 'url',
      target_url: 'https://www.example.com/menu',
      opens_url: 'https://www.example.com/menu',
      enabled: true,
      sign: { template: 'signal', size: 'a4', mark: 'name', message: null, language: 'en' },
      scans: { total: 0, last_30_days: 0, last_at: null },
    });
    expect(made.scan_url).toMatch(/^https:\/\/voice\.example\.test\/q\/[2-9a-hjkmnp-z]{10}$/);
    const path = `/v1/qr/codes/${made.id}`;
    const got = await h.as(ORG_A, 'GET', path);
    expect(got.body).toEqual(made);

    const change = { name: 'Counter', sign: { template: 'night', message: 'Ask us\nanything' } };
    const changed = await h.as(ORG_A, 'PATCH', path, change, { 'if-match': got.etag });
    expect(changed.body).toMatchObject({
      name: 'Counter',
      scan_url: made.scan_url,
      target_url: 'https://www.example.com/menu',
      sign: { template: 'night', size: 'a4', message: 'Ask us\nanything' },
    });
    expect((await h.as(ORG_A, 'PATCH', path, { name: 'Late' }, { 'if-match': got.etag })).status).toBe(412);
    expect((await h.as(ORG_A, 'PATCH', path, {})).body).toEqual(changed.body);

    expect((await h.as(ORG_A, 'DELETE', path, undefined, { 'if-match': got.etag })).status).toBe(412);
    const { etag } = await h.as(ORG_A, 'GET', path);
    expect((await h.as(ORG_A, 'DELETE', path, undefined, { 'if-match': etag })).status).toBe(204);
    for (const method of ['GET', 'DELETE']) expect((await h.as(ORG_A, method, path)).status).toBe(404);
    expect((await h.as(ORG_A, 'PATCH', path, { name: 'Gone' })).status).toBe(404);
    expect((await h.as(ORG_A, 'GET', '/v1/qr/codes')).body.items).toEqual([]);
  });

  it('lists the newest first, a page at a time', async () => {
    for (const name of ['One', 'Two', 'Three']) {
      await h.code(ORG_A, { name });
      // IDs sort by the millisecond.
      await new Promise((done) => setTimeout(done, 3));
    }
    const first = await h.as(ORG_A, 'GET', '/v1/qr/codes?limit=2');
    const rest = await h.as(ORG_A, 'GET', `/v1/qr/codes?limit=2&cursor=${first.body.next_cursor}`);
    expect([first, rest].map((page) => page.body.items.map((one: { name: string }) => one.name))).toEqual([
      ['Three', 'Two'],
      ['One'],
    ]);
    expect(rest.body.next_cursor).toBeNull();
  });

  it('takes any web page, and nothing else', async () => {
    const answer = (target_url: unknown) =>
      h.as(ORG_A, 'POST', '/v1/qr/codes', { name: 'Door', target: 'url', target_url });
    for (const [typed, kept] of [
      ['https://example.com', 'https://example.com/'],
      ['http://example.com:8080/a?b=c#d', 'http://example.com:8080/a?b=c#d'],
      ['  HTTPS://Example.com/Menu ', 'https://example.com/Menu'],
      ['https://例え.jp/メニュー', 'https://xn--r8jz45g.jp/%E3%83%A1%E3%83%8B%E3%83%A5%E3%83%BC'],
    ]) {
      const made = await answer(typed);
      expect([typed, made.status, made.body.target_url]).toEqual([typed, 201, kept]);
    }
    for (const typed of [
      'www.example.com',
      'https:example.com',
      'javascript:alert(1)',
      'data:text/html,hi',
      'ftp://example.com/a',
      'tel:+15145550100',
      'https://user:pass@example.com',
      'https://',
      '',
      `https://example.com/${'a'.repeat(QR_LIMITS.URL_MAX_CHARS)}`,
      // Another code, or itself, could go round in circles.
      `${ORIGIN}/q/abcdefghjk`,
      null,
    ]) {
      expect([typed, (await answer(typed)).status]).toEqual([typed, 422]);
    }
  });

  it('refuses a message too long for a sign, or of spaces alone', async () => {
    const status = async (message: string) =>
      (await h.as(ORG_A, 'POST', '/v1/qr/codes', { name: 'A', target: 'profile', sign: { message } })).status;
    expect(await status('a'.repeat(QR_LIMITS.MESSAGE_MAX_CHARS))).toBe(201);
    expect(await status('a'.repeat(QR_LIMITS.MESSAGE_MAX_CHARS + 1))).toBe(422);
    expect(await status(' \n ')).toBe(422);
  });

  it('keeps an address while the code opens the public page, and needs one to go back', async () => {
    const { id } = await h.code();
    const patch = (change: unknown) => h.as(ORG_A, 'PATCH', `/v1/qr/codes/${id}`, change);
    expect((await patch({ target_url: null })).status).toBe(422);
    const profile = await patch({ target: 'profile' });
    expect(profile.body).toMatchObject({ target_url: 'https://www.example.com/menu', opens_url: null });
    expect((await patch({ target: 'url' })).body.opens_url).toBe('https://www.example.com/menu');
    expect((await patch({ target: 'profile', target_url: null })).body.target_url).toBeNull();
    expect((await patch({ target: 'url' })).status).toBe(422);
  });

  it(`takes ${QR_LIMITS.CODES_MAX} codes at most, deleted ones apart`, async () => {
    const { id } = await h.code();
    await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) =>
        sql`
          INSERT INTO qr.codes (id, org_id, slug, name, target)
          SELECT 'qrc_' || n, ${ORG_A}, translate(lpad(n::text, 10, '0'), '01', 'xz'), 'Code', 'profile'
            FROM generate_series(1, ${QR_LIMITS.CODES_MAX - 1}::int) AS n`.execute(trx),
      ),
    );
    await expect(h.code()).rejects.toThrow('at most');
    await h.code(ORG_B);
    await h.as(ORG_A, 'DELETE', `/v1/qr/codes/${id}`);
    await h.code();
  });

  it('answers 503 on a server that knows no public address', async () => {
    const lost = harness(database, { origin: undefined });
    const answer = await lost.as(ORG_A, 'POST', '/v1/qr/codes', { name: 'A', target: 'profile' });
    expect(answer.status).toBe(503);
    expect(answer.body.detail).toContain('QR_PUBLIC_ORIGIN');
  });
});

describe('/v1/qr/settings', () => {
  it('sets the page that every profile code opens', async () => {
    const { id } = await h.code(ORG_A, { target: 'profile', target_url: null });
    const before = await h.as(ORG_A, 'GET', '/v1/qr/settings');
    expect(before.body).toEqual({ profile_url: null });
    const change = { profile_url: 'https://www.example.com/p/maple' };
    const set = await h.as(ORG_A, 'PATCH', '/v1/qr/settings', change, { 'if-match': before.etag });
    expect(set.body).toEqual(change);
    expect((await h.as(ORG_A, 'GET', `/v1/qr/codes/${id}`)).body.opens_url).toBe(change.profile_url);
    expect((await h.as(ORG_A, 'PATCH', '/v1/qr/settings', {}, { 'if-match': before.etag })).status).toBe(412);
    expect((await h.as(ORG_A, 'PATCH', '/v1/qr/settings', {})).body).toEqual(change);
    expect((await h.as(ORG_A, 'PATCH', '/v1/qr/settings', { profile_url: 'maple' })).status).toBe(422);
    expect((await h.as(ORG_A, 'PATCH', '/v1/qr/settings', { profile_url: null })).body.profile_url).toBeNull();
    expect((await h.as(ORG_B, 'GET', '/v1/qr/settings')).body.profile_url).toBeNull();
  });
});

describe('who may', () => {
  it('needs voice.agents.manage', async () => {
    h.permissions = ['voice.calls.read'];
    for (const path of ['/v1/qr/codes', '/v1/qr/settings']) expect((await h.as(ORG_A, 'GET', path)).status).toBe(403);
  });

  it("never shows one organization another's rows, nor lets it change them", async () => {
    const code = await h.code();
    await h.scan(code.scan_url);
    await h.as(ORG_A, 'PATCH', '/v1/qr/settings', { profile_url: 'https://www.example.com' });
    const path = `/v1/qr/codes/${code.id}`;
    expect((await h.as(ORG_B, 'GET', path)).status).toBe(404);
    expect((await h.as(ORG_B, 'PATCH', path, { target_url: 'https://evil.example' })).status).toBe(404);
    expect((await h.as(ORG_B, 'DELETE', path)).status).toBe(404);
    expect((await h.as(ORG_B, 'GET', '/v1/qr/codes')).body.items).toEqual([]);
    const count = (orgId: string) =>
      withOrg(database.db, orgId, (tx) =>
        scoped(tx, async (trx) => {
          const tables = ['qr.codes', 'qr.scan_days', 'qr.org_settings'] as const;
          return Promise.all(tables.map(async (t) => (await trx.selectFrom(t).select('org_id').execute()).length));
        }),
      );
    expect([await count(ORG_A), await count(ORG_B)]).toEqual([
      [1, 1, 1],
      [0, 0, 0],
    ]);
  });
});
