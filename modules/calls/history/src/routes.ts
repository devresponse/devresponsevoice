// The call history's routes (design 10.4 "Calls", "Operator endpoints"), each implemented with the
// catalog's own route object, so its schema and scope stay as declared (packages/api-kit README,
// "Implementing a route"). The API kit's `authorize` asks for `voice.calls.manage` to archive a call
// and for both `voice.calls.read` and `voice.agents.manage` to delete one (contracts `ROUTE_SCOPES`).

import {
  answerSignedUrl,
  calls as catalog,
  createRouter,
  decodeCursor,
  encodeCursor,
  opsPlatform,
  type Services,
  services,
  signedUrlExpiry,
} from '@devresponse/voice-api-kit';
import { DomainError, UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import {
  archiveCall,
  type CallPosition,
  callDetail,
  callJson,
  deleteCall,
  isCallPosition,
  pageCalls,
  type QueueRecordingDeletion,
  recordingUrl,
} from './calls.ts';
import { deleteRecordingJob } from './jobs.ts';
import { hangUp } from './ops.ts';

function callPosition(cursor: string | undefined): CallPosition | undefined {
  if (cursor === undefined) return undefined;
  const { at, id } = decodeCursor(cursor);
  if (!isCallPosition(at, id)) throw new DomainError('invalid_input', 'The cursor is not one this list wrote.');
  return { at, id: id as string };
}

function flag(value: 'true' | 'false' | undefined): boolean | undefined {
  return value === undefined ? undefined : value === 'true';
}

/** Sends `calls.delete_recording` in the transaction that deletes the call, as the calls module. */
export function recordingDeletionQueue(s: Services): QueueRecordingDeletion {
  return async (tx, data) => {
    await s.jobs.send(deleteRecordingJob, data, { tx });
  };
}

export const routes = createRouter();

routes.openapi(catalog.listCalls, async (c) => {
  const query = c.req.valid('query');
  const { db } = services(c);
  const page = await withOrg(db, c.get('orgId'), (tx) =>
    pageCalls(
      tx,
      {
        direction: query.direction,
        outcome: query.outcome,
        engine: query.engine,
        carrier: query.carrier,
        archived: flag(query.archived),
      },
      { limit: query.limit, after: callPosition(query.cursor) },
    ),
  );
  return c.json(
    {
      items: page.items.map(callJson),
      next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at, id: page.next.id }),
    },
    200,
  );
});

routes.openapi(catalog.getCall, async (c) => {
  const { id } = c.req.valid('param');
  const { db } = services(c);
  return c.json(await withOrg(db, c.get('orgId'), (tx) => callDetail(tx, id)), 200);
});

routes.openapi(catalog.getCallRecording, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const expiresAt = signedUrlExpiry(s.now(), UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
  return answerSignedUrl(c, await recordingUrl(s, c.get('orgId'), id), expiresAt);
});

routes.openapi(catalog.archiveCall, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  const row = await withOrg(s.db, c.get('orgId'), (tx) => archiveCall(s, tx, id));
  return c.json(callJson(row), 200);
});

routes.openapi(catalog.deleteCall, async (c) => {
  const { id } = c.req.valid('param');
  const s = services(c);
  await deleteCall(s, c.get('orgId'), id, recordingDeletionQueue(s));
  return c.body(null, 204);
});

routes.openapi(opsPlatform.listOpsCalls, async (c) => {
  const query = c.req.valid('query');
  const { db } = services(c);
  const page = await withPlatform(db, (tx) =>
    pageCalls(
      tx,
      { orgId: query.org, status: query.status, route: query.route, archived: 'any' },
      { limit: query.limit, after: callPosition(query.cursor) },
    ),
  );
  return c.json(
    {
      items: page.items.map((row) => ({ ...callJson(row), org_id: row.org_id })),
      next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at, id: page.next.id }),
    },
    200,
  );
});

routes.openapi(opsPlatform.hangUpOpsCall, async (c) => {
  const { id } = c.req.valid('param');
  const { reason } = c.req.valid('json');
  await hangUp(services(c), id, reason);
  return c.json({ status: 'accepted' as const }, 202);
});
