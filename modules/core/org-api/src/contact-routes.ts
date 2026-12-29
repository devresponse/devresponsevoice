// `/v1/contacts` (design 10.4 "Contacts"). Under `DR-Act-As`, staff may add, correct and block a
// contact, never unblock or delete one: the API kit's `authorize` refuses those from the path
// (contracts `ACT_AS_WRITES`, Q242), so these handlers need not check it again. A change sent with
// `If-Match` reads the contact FOR UPDATE before comparing, so no other change slips in between the
// comparison and the write (review item 32).

import {
  assertIfMatch,
  type createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  outbound,
  services,
} from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { PgContactService, type StoredContact } from './contacts.ts';

/** A contact in the API's JSON (ContactSchema). */
export function contactJson(contact: StoredContact) {
  return {
    id: contact.id,
    phone: contact.phone,
    name: contact.name,
    email: contact.email,
    timezone: contact.timeZone,
    locale: contact.locale,
    blocked_at: contact.blockedAt?.toISOString() ?? null,
    created_at: contact.createdAt.toISOString(),
    updated_at: contact.updatedAt.toISOString(),
  };
}

export function registerContactRoutes(routes: ReturnType<typeof createRouter>): void {
  routes.openapi(outbound.listContacts, async (c) => {
    const query = c.req.valid('query');
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      service.list(tx, {
        limit: query.limit,
        ...(typeof after === 'string' ? { after } : {}),
        ...(query.blocked === undefined ? {} : { blocked: query.blocked === 'true' }),
      }),
    );
    return c.json(
      {
        items: page.items.map(contactJson),
        next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
      },
      200,
    );
  });

  routes.openapi(outbound.createContact, async (c) => {
    const body = c.req.valid('json');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const contact = await withOrg(db, c.get('orgId'), (tx) => service.create(tx, body));
    return c.json(contactJson(contact), 201);
  });

  routes.openapi(outbound.getContact, async (c) => {
    const { id } = c.req.valid('param');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const contact = await withOrg(db, c.get('orgId'), (tx) => service.require(tx, id));
    return c.json(contactJson(contact), 200);
  });

  routes.openapi(outbound.patchContact, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const contact = await withOrg(db, c.get('orgId'), async (tx) => {
      assertIfMatch(c, etagOf(contactJson(await service.require(tx, id, { lock: true }))));
      return service.update(tx, id, body);
    });
    return c.json(contactJson(contact), 200);
  });

  routes.openapi(outbound.deleteContact, async (c) => {
    const { id } = c.req.valid('param');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    await withOrg(db, c.get('orgId'), async (tx) => {
      assertIfMatch(c, etagOf(contactJson(await service.require(tx, id, { lock: true }))));
      await service.delete(tx, id);
    });
    return c.body(null, 204);
  });

  routes.openapi(outbound.blockContact, async (c) => {
    const { id } = c.req.valid('param');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const contact = await withOrg(db, c.get('orgId'), (tx) => service.setBlocked(tx, id, true));
    return c.json(contactJson(contact), 200);
  });

  routes.openapi(outbound.unblockContact, async (c) => {
    const { id } = c.req.valid('param');
    const { db, now } = services(c);
    const service = new PgContactService({ now });
    const contact = await withOrg(db, c.get('orgId'), (tx) => service.setBlocked(tx, id, false));
    return c.json(contactJson(contact), 200);
  });
}
