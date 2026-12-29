// /v1/sms (W2-SMS), implemented with the catalog's own route objects (packages/api-kit catalog
// v1/sms.ts), so the schema and the scope stay as declared: `voice.calls.read` or `voice.calls.manage`.

import { sms as catalog, createRouter, decodeCursor, encodeCursor, services } from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { type Position, pageMessages, pageThreads } from './threads-api.ts';

function position(cursor: string | undefined): Position | undefined {
  if (cursor === undefined) return undefined;
  const { at, id } = decodeCursor(cursor);
  return typeof at === 'string' && typeof id === 'string' ? { at, id } : undefined;
}

export const routes = createRouter();

routes.openapi(catalog.listSmsThreads, async (c) => {
  const query = c.req.valid('query');
  const { db } = services(c);
  const page = await withOrg(db, c.get('orgId'), (tx) =>
    pageThreads(tx, { contactId: query.contact_id }, { limit: query.limit, after: position(query.cursor) }),
  );
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});

routes.openapi(catalog.listSmsThreadMessages, async (c) => {
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const { db } = services(c);
  const page = await withOrg(db, c.get('orgId'), (tx) =>
    pageMessages(tx, id, { limit: query.limit, after: position(query.cursor) }),
  );
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});
