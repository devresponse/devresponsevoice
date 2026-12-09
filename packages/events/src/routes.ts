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
  type Services,
  services,
} from '@devresponse/voice-api-kit';
import { type EventType, isRequestAllowed, streamEventRouteGroup } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { eventHubFor, eventsOverrides, keyWrapperOf } from './context.ts';
import type { StreamScope } from './hub.ts';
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

/** Discovered by the server (AGENTS.md rule 4); handlers read their dependencies with `services(c)`. */
export const routes = createRouter();

function webhookService(s: Services) {
  const { lookup } = eventsOverrides(s);
  return createWebhookService({ keyWrapper: keyWrapperOf(s), ...(lookup === undefined ? {} : { lookup }) });
}

// Live events (10.9) ----------------------------------------------------------------------------

routes.openapi(files.streamEvents, async (c) => {
  const s = services(c);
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
    hub: eventHubFor(s),
    scope,
    ...(lastEventId === undefined ? {} : { lastEventId }),
    expiresAt: caller.expiresAt,
    now: s.now,
  })) as never;
});

routes.openapi(opsPlatform.streamOpsEvents, async (c) => {
  const s = services(c);
  const { caller } = requestContext(c);
  const lastEventId = c.req.valid('header')['last-event-id'];
  return (await eventStreamResponse({
    hub: eventHubFor(s),
    scope: { kind: 'operator' },
    ...(lastEventId === undefined ? {} : { lastEventId }),
    expiresAt: caller.expiresAt,
    now: s.now,
  })) as never;
});

// Webhooks (10.4, 10.5) -----------------------------------------------------------------------------

routes.openapi(calls.listWebhooks, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const query = c.req.valid('query');
  const page = await withOrg(s.db, orgId, (tx) =>
    webhookService(s).list(tx, { cursor: pageCursor(query.cursor), limit: query.limit }),
  );
  return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
});

routes.openapi(calls.createWebhook, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const body = c.req.valid('json');
  const created = await withOrg(s.db, orgId, (tx) =>
    webhookService(s).create(tx, {
      url: body.url,
      ...(body.events === undefined ? {} : { events: body.events }),
      ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
    }),
  );
  c.header('location', `/v1/webhooks/${created.endpoint.id}`);
  return c.json({ ...created.endpoint, secret: created.secret }, 201);
});

routes.openapi(calls.getWebhook, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const { id } = c.req.valid('param');
  return c.json(await withOrg(s.db, orgId, (tx) => webhookService(s).get(tx, id)), 200);
});

routes.openapi(calls.patchWebhook, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const { id } = c.req.valid('param');
  const body = c.req.valid('json');
  const updated = await withOrg(s.db, orgId, (tx) =>
    webhookService(s).update(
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

routes.openapi(calls.deleteWebhook, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const { id } = c.req.valid('param');
  await withOrg(s.db, orgId, (tx) =>
    webhookService(s).remove(tx, id, (current: WebhookJson) => assertIfMatch(c, etagOf(current))),
  );
  return c.body(null, 204);
});

routes.openapi(calls.listWebhookDeliveries, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const { id } = c.req.valid('param');
  const query = c.req.valid('query');
  const page = await withOrg(s.db, orgId, (tx) =>
    webhookService(s).deliveries(tx, id, { cursor: pageCursor(query.cursor), limit: query.limit }),
  );
  return c.json({ items: page.items, next_cursor: nextCursor(page.next) }, 200);
});

routes.openapi(calls.replayWebhookDelivery, async (c) => {
  const s = services(c);
  const { orgId } = requestContext(c);
  const { id, delivery_id: deliveryId } = c.req.valid('param');
  const delivery = await withOrg(s.db, orgId, (tx) => webhookService(s).replay(tx, id, deliveryId));
  return c.json(delivery, 202);
});
