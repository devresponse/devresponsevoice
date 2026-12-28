// `/v1/calls`, `/v1/usage` and `/v1/audit` (design 10.4 "Calls", "Usage", "Audit"; briefs
// QUESTIONS.md Q10). The API kit's `authorize` asks for `voice.calls.manage` to archive a call and for
// both `voice.calls.read` and `voice.agents.manage` to delete one (contracts `ROUTE_SCOPES`).

import {
  answerSignedUrl,
  calls,
  type createRouter,
  decodeCursor,
  encodeCursor,
  type Services,
  services,
  signedUrlExpiry,
} from '@devresponse/voice-api-kit';
import { UPLOAD_LIMITS } from '@devresponse/voice-contracts';
import { orgDb, withOrg } from '@devresponse/voice-db';
import {
  archiveCall,
  type CallPosition,
  callDetail,
  callJson,
  deleteCall,
  pageCalls,
  type QueueRecordingDeletion,
  recordingUrl,
} from './calls.ts';
import { deleteRecordingJob } from './jobs.ts';
import { auditJson, monthAt, orgTimeZone, pageAudit, usageLines } from './usage-audit.ts';

function callPosition(cursor: string | undefined): CallPosition | undefined {
  if (cursor === undefined) return undefined;
  const { at, id } = decodeCursor(cursor);
  return typeof at === 'string' && typeof id === 'string' ? { at, id } : undefined;
}

function flag(value: 'true' | 'false' | undefined): boolean | undefined {
  return value === undefined ? undefined : value === 'true';
}

/** Sends `calls.delete_recording` in the transaction that deletes the call. */
export function recordingDeletionQueue(s: Services): QueueRecordingDeletion {
  return async (tx, data) => {
    await s.jobs.send(deleteRecordingJob, data, { tx });
  };
}

export function registerCallRoutes(routes: ReturnType<typeof createRouter>): void {
  routes.openapi(calls.listCalls, async (c) => {
    const query = c.req.valid('query');
    const { db } = services(c);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      pageCalls(
        orgDb(tx),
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

  routes.openapi(calls.getCall, async (c) => {
    const { id } = c.req.valid('param');
    const { db } = services(c);
    return c.json(await withOrg(db, c.get('orgId'), (tx) => callDetail(tx, id)), 200);
  });

  routes.openapi(calls.getCallRecording, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const expiresAt = signedUrlExpiry(s.now(), UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
    return answerSignedUrl(c, await recordingUrl(s, c.get('orgId'), id), expiresAt);
  });

  routes.openapi(calls.archiveCall, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    const row = await withOrg(s.db, c.get('orgId'), (tx) => archiveCall(s, tx, id));
    return c.json(callJson(row), 200);
  });

  routes.openapi(calls.deleteCall, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    await deleteCall(s, c.get('orgId'), id, recordingDeletionQueue(s));
    return c.body(null, 204);
  });

  routes.openapi(calls.getUsage, async (c) => {
    const query = c.req.valid('query');
    const s = services(c);
    const body = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const timeZone = await orgTimeZone(tx);
      const period = query.period ?? monthAt(s.now(), timeZone);
      return { period, lines: await usageLines(orgDb(tx), { period, timeZone }) };
    });
    return c.json(body, 200);
  });

  routes.openapi(calls.listAudit, async (c) => {
    const query = c.req.valid('query');
    const before = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db } = services(c);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      pageAudit(
        orgDb(tx),
        { operator: flag(query.operator) },
        { limit: query.limit, before: typeof before === 'string' ? before : undefined },
      ),
    );
    return c.json(
      { items: page.items.map(auditJson), next_cursor: page.next === null ? null : encodeCursor({ id: page.next }) },
      200,
    );
  });
}
