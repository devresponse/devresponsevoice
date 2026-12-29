// The calls module's message and caller PIN routes (design 10.4 "Messages"; IN-5), each implemented
// with the catalog's own route object, so its schema and scope stay as declared (packages/api-kit
// README, "Implementing a route"). Each handler's work runs as the calls module (`scoped`, db.ts).

import {
  assertIfMatch,
  calls,
  createRouter,
  decodeCursor,
  encodeCursor,
  etagOf,
  outbound,
  services,
} from '@devresponse/voice-api-kit';
import { type ContactId, DomainError, type KitCaller } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { scoped } from './db.ts';
import { listMessages, type MessagePosition, requireMessage, setMessageStatus } from './message-api.ts';
import { removeContactPin, requireContact, setContactPin } from './verification.ts';

export const routes = createRouter();

const POSITION_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * Whether a decoded cursor position is one the list wrote: the shape, and a date and time the
 * calendar has, so Postgres never sees one it refuses (2026-02-30, 25:00).
 */
export function isCreatedPosition(createdAt: unknown, id: unknown): boolean {
  if (typeof createdAt !== 'string' || !POSITION_PATTERN.test(createdAt) || typeof id !== 'string') return false;
  const millis = new Date(`${createdAt.slice(0, 23)}Z`);
  return !Number.isNaN(millis.getTime()) && millis.toISOString().slice(0, 23) === createdAt.slice(0, 23);
}

routes.openapi(calls.listMessages, async (c) => {
  const query = c.req.valid('query');
  let after: MessagePosition | undefined;
  if (query.cursor !== undefined) {
    const position = decodeCursor(query.cursor);
    if (!isCreatedPosition(position.c, position.id)) {
      throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
    }
    after = { createdAt: String(position.c), id: String(position.id) };
  }
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, () =>
      listMessages(tx, {
        limit: query.limit,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.urgent === undefined ? {} : { urgent: query.urgent === 'true' }),
        ...(after === undefined ? {} : { after }),
      }),
    ),
  );
  return c.json(
    {
      items: page.items,
      next_cursor: page.next === null ? null : encodeCursor({ c: page.next.createdAt, id: page.next.id }),
    },
    200,
  );
});

routes.openapi(calls.patchMessage, async (c) => {
  const { id } = c.req.valid('param');
  const { status } = c.req.valid('json');
  const s = services(c);
  const changed = await withOrg(s.db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      assertIfMatch(c, etagOf(await requireMessage(tx, id, true)));
      return setMessageStatus(tx, id, status, s.now());
    }),
  );
  // There is no GET of one message, so the answer carries the ETag the next change names (Q11).
  c.header('etag', etagOf(changed));
  return c.json(changed, 200);
});

// Caller PINs (IN-5): write-only. The PIN is never answered or logged ----------------------------------

/** Who set a PIN: the caller's person, or the API key or OAuth client the token came from. */
function setBy(caller: KitCaller): string {
  return caller.source.kind === 'session' ? caller.userId : `${caller.source.kind}:${caller.source.id}`;
}

routes.openapi(outbound.putContactPin, async (c) => {
  const { id } = c.req.valid('param');
  const { pin } = c.req.valid('json');
  await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, () => setContactPin(tx, { contactId: id as ContactId, pin, setBy: setBy(c.get('caller')) })),
  );
  return c.body(null, 204);
});

routes.openapi(outbound.deleteContactPin, async (c) => {
  const { id } = c.req.valid('param');
  await withOrg(services(c).db, c.get('orgId'), (tx) =>
    scoped(tx, async () => {
      await requireContact(tx, id as ContactId);
      await removeContactPin(tx, id as ContactId);
    }),
  );
  return c.body(null, 204);
});
