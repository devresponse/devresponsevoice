// The facts endpoints (design 10.4 "Facts"; IN-2): `/v1/hours`, `/v1/closures`, `/v1/services` and
// `/v1/faqs`, each implemented with the catalog's own route object (packages/api-kit README,
// "Implementing a route"). A change sent with `If-Match` goes ahead only on the version it names.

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
import {
  type Money,
  type MoneyJson,
  moneyFromJson,
  moneyToJson,
  type OfferedService,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import type { JobSender } from '@devresponse/voice-jobs';
import { writeFactChunk } from './fact-chunks.ts';
import {
  type ClosurePayload,
  checkedClosure,
  checkedService,
  type Fact,
  FactRefused,
  FactStore,
  type FaqPayload,
  type ListedFactKind,
  type ServicePayload,
} from './facts.ts';
import { queueFactEmbedding } from './jobs.ts';
import { queueRemoval } from './outbox.ts';

type Router = ReturnType<typeof createRouter>;
// One handler serves the route objects of three kinds, whose request types differ: it reads them
// as the catalog declares them and casts each to its kind's shape.
// biome-ignore lint/suspicious/noExplicitAny: Hono's context is typed per route, and these handlers serve three
type HandlerContext = any;

// JSON ---------------------------------------------------------------------------------------------

function stamps(fact: Fact<ListedFactKind>) {
  return { created_at: fact.createdAt.toISOString(), updated_at: fact.updatedAt.toISOString() };
}

export function closureJson(fact: Fact<'closure'>) {
  return {
    id: fact.id,
    starts_on: fact.payload.startDate,
    ends_on: fact.payload.endDate,
    reason: fact.payload.note,
    ...stamps(fact),
  };
}

export function serviceJson(fact: Fact<'service'>) {
  return {
    id: fact.id,
    name: fact.payload.name,
    description: fact.payload.description,
    duration_minutes: fact.payload.durationMinutes,
    price: fact.payload.price === null ? null : moneyToJson(fact.payload.price as Money),
    price_note: fact.payload.priceNote,
    booking: fact.payload.booking,
    ...stamps(fact),
  };
}

export function faqJson(fact: Fact<'faq'>) {
  return { id: fact.id, question: fact.payload.question, answer: fact.payload.answer, ...stamps(fact) };
}

/** A FactRefused as the 422 it is, pointing into the request body. */
async function refusedAs422<T>(prefix: ReadonlyArray<string | number>, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FactRefused) {
      throw new ApiProblem('invalid_input', {
        detail: error.message,
        errors: [fieldError('body', [...prefix, ...error.path], error.message)],
      });
    }
    throw error;
  }
}

const POSITION = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export function pageAfter(cursor: string | undefined): { position: string; id: string } | undefined {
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

/** One page of a kind, with the cursor of the next. */
async function page<K extends ListedFactKind>(
  store: FactStore,
  tx: OrgTransaction,
  kind: K,
  query: { cursor?: string | undefined; limit: number },
): Promise<{ items: Fact<K>[]; next: string | null }> {
  const after = pageAfter(query.cursor);
  const result = await store.page(tx, kind, { limit: query.limit, ...(after === undefined ? {} : { after }) });
  const next = result.next === null ? null : encodeCursor({ at: result.next.position, id: result.next.id });
  return { items: result.items, next };
}

// Hours ----------------------------------------------------------------------------------------------

function registerHours(routes: Router): void {
  routes.openapi(org.getHours, async (c) => {
    const { db, now } = services(c);
    const store = new FactStore({ now });
    const json = await withOrg(db, c.get('orgId'), (tx) => hoursJson(store, tx));
    return c.json(json, 200);
  });

  routes.openapi(org.putHours, async (c) => {
    const body = c.req.valid('json');
    const { db, now } = services(c);
    const store = new FactStore({ now });
    const json = await withOrg(db, c.get('orgId'), async (tx) => {
      assertIfMatch(c, etagOf(await hoursJson(store, tx)));
      await refusedAs422(['periods'], () =>
        store.putHours(
          tx,
          body.periods.map((period) => ({ ...period, closes: storedCloses(period.closes) })),
        ),
      );
      return hoursJson(store, tx);
    });
    return c.json(json, 200);
  });
}

/** The API writes midnight at the end of the day as 00:00; the stored hours, like the tools, as 24:00. */
function storedCloses(closes: string): string {
  return closes === '00:00' ? '24:00' : closes;
}

function apiCloses(closes: string): string {
  return closes === '24:00' ? '00:00' : closes;
}

/**
 * The weekly hours as `/v1/hours` shows them. An organization that never set them has none, last
 * changed when Voice was enabled for it (QUESTIONS.md Q4).
 */
async function hoursJson(store: FactStore, tx: OrgTransaction) {
  const hours = await store.hours(tx);
  if (hours === null) {
    const { orgCreatedAt } = await store.timeZone(tx);
    return { periods: [], updated_at: orgCreatedAt.toISOString() };
  }
  return {
    periods: hours.payload.weekly.map((interval) => ({
      day: interval.day,
      opens: interval.opens,
      closes: apiCloses(interval.closes),
    })),
    updated_at: hours.updatedAt.toISOString(),
  };
}

// Closures, services and FAQs --------------------------------------------------------------------------

/** How one kind maps between the API's JSON and its stored payload. */
interface FactApi<K extends ListedFactKind, Create, Json> {
  kind: K;
  routes: (typeof org)['closures' | 'services' | 'faqs'];
  json: (fact: Fact<K>) => Json;
  /** The payload of a new fact. Throws FactRefused. */
  create: (body: Create) => PayloadOfKind<K>;
  /** The payload after a PATCH. Throws FactRefused. */
  patch: (current: PayloadOfKind<K>, body: Partial<Create>) => PayloadOfKind<K>;
}

type PayloadOfKind<K extends ListedFactKind> = K extends 'closure'
  ? ClosurePayload
  : K extends 'service'
    ? ServicePayload
    : FaqPayload;

interface ClosureBody {
  starts_on: string;
  ends_on: string;
  reason?: string | null | undefined;
}

const CLOSURES: FactApi<'closure', ClosureBody, ReturnType<typeof closureJson>> = {
  kind: 'closure',
  routes: org.closures,
  json: closureJson,
  create: (body) => closurePayload(body.starts_on, body.ends_on, body.reason ?? null),
  patch: (current, body) =>
    closurePayload(
      body.starts_on ?? current.startDate,
      body.ends_on ?? current.endDate,
      body.reason === undefined ? current.note : body.reason,
    ),
};

function closurePayload(startDate: string, endDate: string, note: string | null): ClosurePayload {
  try {
    return checkedClosure({ startDate, endDate, note });
  } catch (error) {
    if (!(error instanceof FactRefused)) throw error;
    const field: Record<string, string> = { startDate: 'starts_on', endDate: 'ends_on', note: 'reason' };
    throw new FactRefused(
      error.path.map((key) => (typeof key === 'string' ? (field[key] ?? key) : key)),
      error.message,
    );
  }
}

interface ServiceBody {
  name: string;
  description?: string | null | undefined;
  duration_minutes: number;
  price?: MoneyJson | null | undefined;
  price_note?: string | null | undefined;
  booking: OfferedService['booking'];
}

const SERVICES: FactApi<'service', ServiceBody, ReturnType<typeof serviceJson>> = {
  kind: 'service',
  routes: org.services,
  json: serviceJson,
  create: (body) =>
    servicePayload({
      name: body.name,
      description: body.description ?? null,
      durationMinutes: body.duration_minutes,
      price: body.price ? moneyFromJson(body.price) : null,
      priceNote: body.price_note ?? null,
      booking: body.booking,
    }),
  patch: (current, body) =>
    servicePayload({
      ...current,
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.description === undefined ? {} : { description: body.description }),
      ...(body.duration_minutes === undefined ? {} : { durationMinutes: body.duration_minutes }),
      ...(body.price === undefined ? {} : { price: body.price === null ? null : moneyFromJson(body.price) }),
      ...(body.price_note === undefined ? {} : { priceNote: body.price_note }),
      ...(body.booking === undefined ? {} : { booking: body.booking }),
    }),
};

function servicePayload(service: ServicePayload): ServicePayload {
  try {
    return checkedService(service);
  } catch (error) {
    if (!(error instanceof FactRefused)) throw error;
    const field: Record<string, string> = { durationMinutes: 'duration_minutes', priceNote: 'price_note' };
    throw new FactRefused(
      error.path.map((key) => (typeof key === 'string' ? (field[key] ?? key) : key)),
      error.message,
    );
  }
}

interface FaqBody {
  question: string;
  answer: string;
}

const FAQS: FactApi<'faq', FaqBody, ReturnType<typeof faqJson>> = {
  kind: 'faq',
  routes: org.faqs,
  json: faqJson,
  create: (body) => ({ question: body.question, answer: body.answer }),
  patch: (current, body) => ({ question: body.question ?? current.question, answer: body.answer ?? current.answer }),
};

function registerKind<K extends ListedFactKind, Create, Json>(routes: Router, api: FactApi<K, Create, Json>): void {
  // The catalog's routes are typed per kind; the handlers below are the same for every kind.
  const r = routes as unknown as { openapi(route: unknown, handler: (c: HandlerContext) => Promise<Response>): void };
  const kindRoutes = api.routes;

  r.openapi(kindRoutes.list, async (c: HandlerContext) => {
    const query = c.req.valid('query') as { cursor?: string; limit: number };
    const { db, now } = services(c);
    const store = new FactStore({ now });
    const result = await withOrg(db, c.get('orgId'), (tx) => page(store, tx, api.kind, query));
    return c.json({ items: result.items.map(api.json), next_cursor: result.next }, 200);
  });

  r.openapi(kindRoutes.create, async (c: HandlerContext) => {
    const body = c.req.valid('json') as Create;
    const { db, now, jobs } = services(c);
    const store = new FactStore({ now });
    const fact = await withOrg(db, c.get('orgId'), async (tx) => {
      const payload = await refusedAs422([], async () => api.create(body));
      const created = await store.create(tx, api.kind, payload as never);
      await indexFact(tx, created, now(), jobs.send);
      return created;
    });
    return c.json(api.json(fact as Fact<K>), 201);
  });

  r.openapi(kindRoutes.get, async (c: HandlerContext) => {
    const { id } = c.req.valid('param') as { id: string };
    const { db, now } = services(c);
    const store = new FactStore({ now });
    const fact = await withOrg(db, c.get('orgId'), (tx) => store.require(tx, api.kind, id));
    return c.json(api.json(fact), 200);
  });

  r.openapi(kindRoutes.patch, async (c: HandlerContext) => {
    const { id } = c.req.valid('param') as { id: string };
    const body = c.req.valid('json') as Partial<Create>;
    const { db, now, jobs } = services(c);
    const store = new FactStore({ now });
    const fact = await withOrg(db, c.get('orgId'), async (tx) => {
      const current = await store.require(tx, api.kind, id);
      assertIfMatch(c, etagOf(api.json(current)));
      const payload = await refusedAs422([], async () => api.patch(current.payload as PayloadOfKind<K>, body));
      const updated = await store.update(tx, api.kind, id, payload as never);
      await indexFact(tx, updated, now(), jobs.send);
      return updated;
    });
    return c.json(api.json(fact as Fact<K>), 200);
  });

  r.openapi(kindRoutes.delete, async (c: HandlerContext) => {
    const { id } = c.req.valid('param') as { id: string };
    const { db, now, jobs } = services(c);
    const store = new FactStore({ now });
    await withOrg(db, c.get('orgId'), async (tx) => {
      assertIfMatch(c, etagOf(api.json(await store.require(tx, api.kind, id))));
      await store.delete(tx, api.kind, id);
      // Its chunk went with it (ON DELETE CASCADE); external indexes drop it through the outbox.
      if (api.kind === 'faq' || api.kind === 'service') await queueRemoval(jobs.send, tx, id);
    });
    return c.body(null, 204);
  });
}

/**
 * A FAQ's or service's chunk follows each change to it, in the same transaction, and its vector is
 * queued there too (src/fact-chunks.ts; QUESTIONS.md Q21). Deleting the fact deletes its chunk
 * (`ON DELETE CASCADE`). Closures are getOrgHours' alone.
 */
async function indexFact(tx: OrgTransaction, fact: Fact<ListedFactKind>, now: Date, send: JobSender): Promise<void> {
  if (fact.kind !== 'faq' && fact.kind !== 'service') return;
  await writeFactChunk(tx, fact as Fact<'faq'> | Fact<'service'>, now, send);
  await queueFactEmbedding(send, tx, { orgId: tx.orgId, factId: fact.id });
}

export function registerFactRoutes(routes: Router): void {
  registerHours(routes);
  registerKind(routes, CLOSURES);
  registerKind(routes, SERVICES);
  registerKind(routes, FAQS);
}
