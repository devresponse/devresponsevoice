// W2-QR's routes: what a printed code opens (design 22.2), and the organization's endpoints (22.3), each
// implemented with the catalog's own route object.

import {
  assertIfMatch,
  createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  openQrCode,
  qr,
  services,
} from '@devresponse/voice-api-kit';
import { DomainError, QR_SLUG } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import type { Context } from 'hono';
import {
  codeEtag,
  codeJson,
  createCode,
  deleteCode,
  getCode,
  getSettings,
  listCodes,
  setProfileUrl,
  updateCode,
} from './codes.ts';
import { PAGE_HEADERS, qrPage } from './page.ts';
import { qrRuntime, requireOrigin } from './runtime.ts';
import { countScan, findScanned } from './scans.ts';

export const routes = createRouter();

/** Scans per address, which a whole shop or office may share, counted in this copy's memory. */
export const SCAN_LIMIT = { limit: 600, windowMs: 10 * 60_000 } as const;

/** What every answer to a scan carries: a code may lead elsewhere a minute later, and no search engine lists it. */
const SCAN_HEADERS = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } as const;

const page = (c: Context, kind: 'gone' | 'busy', headers: Record<string, string> = {}): Response =>
  new Response(qrPage(kind, c.req.header('accept-language')), {
    status: kind === 'gone' ? 404 : 429,
    headers: { ...SCAN_HEADERS, ...PAGE_HEADERS, ...headers },
  });

routes.openapi(openQrCode, async (c) => {
  const s = services(c);
  const runtime = qrRuntime(s);
  const now = s.now();
  const address = c.req.header(runtime.addressHeader)?.trim().slice(0, 64) || 'unknown';
  const hit = await runtime.counters.hit(`qr.scan:${address}`, SCAN_LIMIT.windowMs, now.getTime());
  if (hit.count > SCAN_LIMIT.limit) {
    const seconds = Math.max(1, Math.ceil((hit.resetAt - now.getTime()) / 1000));
    return page(c, 'busy', { 'retry-after': String(seconds) }) as never;
  }
  // Somebody who types the address from the paper may use capitals.
  const slug = c.req.valid('param').slug.toLowerCase();
  const scanned = QR_SLUG.test(slug) ? await findScanned(s.db, slug) : null;
  if (scanned === null) return page(c, 'gone') as never;
  // HEAD only looks: apps that preview a link send it.
  if (c.req.method === 'GET') {
    try {
      await countScan(s.db, scanned, now);
    } catch (error) {
      // The count is worth less than the visit.
      s.logger.warn('qr: a scan was not counted', { code_id: scanned.codeId, error: String(error) });
    }
  }
  return new Response(null, { status: 302, headers: { ...SCAN_HEADERS, location: scanned.opens } }) as never;
});

routes.openapi(qr.listQrCodes, async (c) => {
  const s = services(c);
  const origin = requireOrigin(s);
  const query = c.req.valid('query');
  const before = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
  if (before !== undefined && typeof before !== 'string') {
    throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
  }
  const { items, next } = await withOrg(s.db, c.get('orgId'), (tx) =>
    listCodes(tx, { now: s.now(), limit: query.limit, ...(before === undefined ? {} : { before }) }),
  );
  return c.json(
    {
      items: items.map((row) => codeJson(row, origin)),
      next_cursor: next === null ? null : encodeCursor({ id: next }),
    },
    200,
  );
});

routes.openapi(qr.createQrCode, async (c) => {
  const s = services(c);
  const origin = requireOrigin(s);
  const orgId = c.get('orgId');
  const body = c.req.valid('json');
  const row = await withOrg(s.db, orgId, (tx) => createCode(tx, orgId, body, origin, s.now()));
  return c.json(codeJson(row, origin), 201);
});

routes.openapi(qr.getQrCode, async (c) => {
  const s = services(c);
  const origin = requireOrigin(s);
  const row = await withOrg(s.db, c.get('orgId'), (tx) => getCode(tx, c.req.valid('param').id, s.now()));
  const json = codeJson(row, origin);
  c.header('etag', codeEtag(json));
  return c.json(json, 200);
});

routes.openapi(qr.patchQrCode, async (c) => {
  const s = services(c);
  const origin = requireOrigin(s);
  const change = c.req.valid('json');
  const row = await withOrg(s.db, c.get('orgId'), async (tx) => {
    const current = await getCode(tx, c.req.valid('param').id, s.now(), true);
    assertIfMatch(c, codeEtag(codeJson(current, origin)));
    return updateCode(tx, current, change, origin, s.now());
  });
  return c.json(codeJson(row, origin), 200);
});

routes.openapi(qr.deleteQrCode, async (c) => {
  const s = services(c);
  const origin = requireOrigin(s);
  await withOrg(s.db, c.get('orgId'), async (tx) => {
    const current = await getCode(tx, c.req.valid('param').id, s.now(), true);
    assertIfMatch(c, codeEtag(codeJson(current, origin)));
    await deleteCode(tx, current.id, s.now());
  });
  return c.body(null, 204);
});

routes.openapi(qr.getQrSettings, async (c) => {
  return c.json(await withOrg(services(c).db, c.get('orgId'), (tx) => getSettings(tx)), 200);
});

routes.openapi(qr.patchQrSettings, async (c) => {
  const s = services(c);
  const orgId = c.get('orgId');
  const { profile_url } = c.req.valid('json');
  const settings = await withOrg(s.db, orgId, async (tx) => {
    const current = await getSettings(tx, true);
    assertIfMatch(c, etagOf(current));
    return profile_url === undefined ? current : setProfileUrl(tx, orgId, profile_url, requireOrigin(s));
  });
  return c.json(settings, 200);
});
