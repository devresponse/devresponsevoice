// This package's routes (AGENTS.md rule 4), implemented with the catalog's own route objects:
// `GET /v1/events/stream` and `GET /v1/ops/events/stream` (design 10.9), and the seven `/v1/webhooks`
// routes (10.4 "Webhooks"; docs/briefs QUESTIONS.md Q6). Scopes and DR-Act-As are the API kit's
// middleware's: under DR-Act-As the webhook routes are read-only (contracts Q242).

import {
  ApiProblem,
  assertIfMatch,
  calls,
  createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  files,
  opsPlatform,
  requestContext,
} from '@devresponse/voice-api-kit';
import { DomainError, type EventType, isRequestAllowed, streamEventRouteGroup } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import type { StreamScope } from './hub.ts';
import { type EventsRuntime, eventsRuntime } from './runtime.ts';
import { eventStreamResponse } from './stream.ts';
import { createWebhookService, type WebhookJson } from './webhooks.ts';

/** Reads a list's cursor: a position `{ id }` this package wrote. */
function pageCursor(cursor: string | undefined): { id: string } | undefined {
  if (cursor === undefined) return undefined;
  const position = decodeCursor(cursor);
  if (typeof position.id !== 'string') {
    throw new ApiProblem('invalid_input', { detail: 'Pass back the next_cursor of the page before, unchanged.' });
  }
  return { id: position.id };
}

function nextCursor(next: { id: string } | null): string | null {
  return next === null ? null : encodeCursor(next);
}

/** The routes, reading their dependencies from `resolve` on each request. */
export function createEventRoutes(resolve: () => EventsRuntime = eventsRuntime) {
  const router = createRouter();

  const hubOf = (runtime: EventsRuntime) => {
    if (runtime.hub === undefined) {
      throw new DomainError('unavailable', 'The events stream is not served by this server. Try again shortly.');
    }
    return runtime.hub;
  };
  const service = (runtime: EventsRuntime) =>
    createWebhookService({
      keyWrapper: runtime.keyWrapper,
      ...(runtime.lookup === undefined ? {} : { lookup: runtime.lookup }),
    });

  // Live events (10.9) ----------------------------------------------------------------------------

  router.openapi(files.streamEvents, async (c) => {
    const runtime = resolve();
    const { caller, orgId, actAs } = requestContext(c);
    const scope: StreamScope = {
      kind: 'org',
      orgId,
      // Each event only when the token may read its object (12 "Events stream"; contracts Q45).
      accepts: (type: EventType) => {
        const group = streamEventRouteGroup(type);
        return group !== null && isRequestAllowed(caller.permissions, 'GET', group, { actAs });
      },
    };
    const lastEventId = c.req.valid('header')['last-event-id'];
    return (await eventStreamResponse({
      hub: hubOf(runtime),
      scope,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      expiresAt: caller.expiresAt,
      ...(runtime.now === undefined ? {} : { now: runtime.now }),
    })) as never;
  });

  router.openapi(opsPlatform.streamOpsEvents, async (c) => {
    const runtime = resolve();
    const { caller } = requestContext(c);
    const lastEventId = c.req.valid('header')['last-event-id'];
    return (await eventStreamResponse({
      hub: hubOf(runtime),
      scope: { kind: 'operator' },
      ...(lastEventId === undefined ? {} : { lastEventId }),
      expiresAt: caller.expiresAt,
      ...(runtime.now === undefined ? {} : { now: runtime.now }),
    })) as never;
  });

  // Webhooks (10.4, 10.5) -----------------------------------------------------------------------------

  router.openapi(calls.listWebhooks, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const query = c.req.valid('query');
    const page = await withOrg(runtime.db, orgId, (tx) =>
      service(runtime).list(tx, { cursor: pageCursor(query.cursor), limit: query.limit }),
    );
    return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
  });

  router.openapi(calls.createWebhook, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const body = c.req.valid('json');
    const created = await withOrg(runtime.db, orgId, (tx) =>
      service(runtime).create(tx, {
        url: body.url,
        ...(body.events === undefined ? {} : { events: body.events }),
        ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
      }),
    );
    c.header('location', `/v1/webhooks/${created.endpoint.id}`);
    return c.json({ ...created.endpoint, secret: created.secret }, 201);
  });

  router.openapi(calls.getWebhook, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const { id } = c.req.valid('param');
    return c.json(await withOrg(runtime.db, orgId, (tx) => service(runtime).get(tx, id)), 200);
  });

  router.openapi(calls.patchWebhook, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const updated = await withOrg(runtime.db, orgId, (tx) =>
      service(runtime).update(
        tx,
        id,
        {
          ...(body.url === undefined ? {} : { url: body.url }),
          ...(body.events === undefined ? {} : { events: body.events }),
          ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
        },
        (current: WebhookJson) => assertIfMatch(c, etagOf(current)),
      ),
    );
    return c.json(updated, 200);
  });

  router.openapi(calls.deleteWebhook, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const { id } = c.req.valid('param');
    await withOrg(runtime.db, orgId, (tx) =>
      service(runtime).remove(tx, id, (current: WebhookJson) => assertIfMatch(c, etagOf(current))),
    );
    return c.body(null, 204);
  });

  router.openapi(calls.listWebhookDeliveries, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const { id } = c.req.valid('param');
    const query = c.req.valid('query');
    const page = await withOrg(runtime.db, orgId, (tx) =>
      service(runtime).deliveries(tx, id, { cursor: pageCursor(query.cursor), limit: query.limit }),
    );
    return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
  });

  router.openapi(calls.replayWebhookDelivery, async (c) => {
    const runtime = resolve();
    const { orgId } = requestContext(c);
    const { id, delivery_id: deliveryId } = c.req.valid('param');
    const delivery = await withOrg(runtime.db, orgId, (tx) => service(runtime).replay(tx, id, deliveryId));
    return c.json(delivery, 202);
  });

  return router;
}

/** Discovered by the server (AGENTS.md rule 4); its dependencies come from `configureEvents`. */
export const routes = createEventRoutes();
