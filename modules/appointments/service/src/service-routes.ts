// `/v1/services` (design 10.4 "Facts"; IN-2), implemented with the catalog's own route objects
// (packages/api-kit README, "Implementing a route"). A change sent with `If-Match` goes ahead only on
// the version it names. Moved here from the knowledge package with the service catalogue: the routes,
// their JSON, their cursors and their checks are unchanged.

import {
  ApiProblem,
  assertIfMatch,
  type createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  fieldError,
  org,
  services,
} from '@devresponse/voice-api-kit';
import { type MoneyJson, moneyFromJson, type OfferedService } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { scoped } from './db.ts';
import { type ServiceFields, type ServicePosition, ServiceRefused, ServiceStore } from './services.ts';

type Router = ReturnType<typeof createRouter>;

interface ServiceBody {
  name: string;
  description?: string | null | undefined;
  duration_minutes: number;
  price?: MoneyJson | null | undefined;
  price_note?: string | null | undefined;
  booking: OfferedService['booking'];
}

const API_FIELDS: Record<string, string> = { durationMinutes: 'duration_minutes', priceNote: 'price_note' };

/** A ServiceRefused as the 422 it is, pointing into the request body with the API's field names. */
async function refusedAs422<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ServiceRefused) {
      const path = error.path.map((key) => (typeof key === 'string' ? (API_FIELDS[key] ?? key) : key));
      throw new ApiProblem('invalid_input', {
        detail: error.message,
        errors: [fieldError('body', path, error.message)],
      });
    }
    throw error;
  }
}

const POSITION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

function pageAfter(cursor: string | undefined): ServicePosition | undefined {
  if (cursor === undefined) return undefined;
  const decoded = decodeCursor(cursor);
  const at = decoded.at;
  if (typeof at !== 'string' || !POSITION.test(at) || typeof decoded.id !== 'string') {
    throw new ApiProblem('invalid_input', {
      detail: 'The cursor is not one this list gave.',
      errors: [fieldError('query', ['cursor'], 'not a cursor of this list')],
    });
  }
  return { position: at, id: decoded.id };
}

function created(body: ServiceBody): ServiceFields {
  return {
    name: body.name,
    description: body.description ?? null,
    durationMinutes: body.duration_minutes,
    price: body.price ? moneyFromJson(body.price) : null,
    priceNote: body.price_note ?? null,
    booking: body.booking,
  };
}

function patched(current: ServiceFields, body: Partial<ServiceBody>): ServiceFields {
  return {
    ...current,
    ...(body.name === undefined ? {} : { name: body.name }),
    ...(body.description === undefined ? {} : { description: body.description }),
    ...(body.duration_minutes === undefined ? {} : { durationMinutes: body.duration_minutes }),
    ...(body.price === undefined ? {} : { price: body.price === null ? null : moneyFromJson(body.price) }),
    ...(body.price_note === undefined ? {} : { priceNote: body.price_note }),
    ...(body.booking === undefined ? {} : { booking: body.booking }),
  };
}

export function registerServiceRoutes(routes: Router): void {
  routes.openapi(org.services.list, async (c) => {
    const query = c.req.valid('query') as { cursor?: string; limit: number };
    const { db, now } = services(c);
    const store = new ServiceStore({ now });
    const after = pageAfter(query.cursor);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      scoped(tx, () => store.page(tx, { limit: query.limit, ...(after === undefined ? {} : { after }) })),
    );
    const next = page.next === null ? null : encodeCursor({ at: page.next.position, id: page.next.id });
    return c.json({ items: page.items, next_cursor: next } as never, 200);
  });

  routes.openapi(org.services.create, async (c) => {
    const body = c.req.valid('json') as unknown as ServiceBody;
    const { db, now } = services(c);
    const store = new ServiceStore({ now });
    const service = await withOrg(db, c.get('orgId'), (tx) =>
      scoped(tx, () => refusedAs422(() => store.create(tx, created(body)))),
    );
    return c.json(service as never, 201);
  });

  routes.openapi(org.services.get, async (c) => {
    const { id } = c.req.valid('param') as { id: string };
    const { db, now } = services(c);
    const store = new ServiceStore({ now });
    const service = await withOrg(db, c.get('orgId'), (tx) => scoped(tx, () => store.require(tx, id)));
    return c.json(service as never, 200);
  });

  routes.openapi(org.services.patch, async (c) => {
    const { id } = c.req.valid('param') as { id: string };
    const body = c.req.valid('json') as unknown as Partial<ServiceBody>;
    const { db, now } = services(c);
    const store = new ServiceStore({ now });
    const service = await withOrg(db, c.get('orgId'), (tx) =>
      scoped(tx, async () => {
        const current = await store.require(tx, id, true);
        assertIfMatch(c, etagOf(current));
        const fields = (await store.get(tx, id)) as OfferedService;
        return refusedAs422(() => store.update(tx, id, patched(fields, body)));
      }),
    );
    return c.json(service as never, 200);
  });

  routes.openapi(org.services.delete, async (c) => {
    const { id } = c.req.valid('param') as { id: string };
    const { db, now } = services(c);
    const store = new ServiceStore({ now });
    await withOrg(db, c.get('orgId'), (tx) =>
      scoped(tx, async () => {
        assertIfMatch(c, etagOf(await store.require(tx, id, true)));
        await store.delete(tx, id);
      }),
    );
    return c.body(null, 204);
  });
}
