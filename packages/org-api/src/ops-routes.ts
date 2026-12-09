// The operator's usage, jobs, calls, audit and health (design 10.4 "Operator endpoints"; 13.4; briefs
// QUESTIONS.md Q10 to Q12). Every one reads across organizations with `withPlatform`; a hang-up runs
// in the call's own organization transaction, through W1-RUN's CallCommands, as the agent's endCall
// does, so the runner settles the call as it settles any other.

import {
  type createRouter,
  decodeCursor,
  domain,
  encodeCursor,
  opsPlatform,
  services,
} from '@devresponse/voice-api-kit';
import { type CallContext, DomainError } from '@devresponse/voice-contracts';
import { platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import type { JobRecord } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { type CallPosition, type CallRow, callJson, pageCalls } from './calls.ts';
import { seenCopies } from './heartbeat.ts';
import { auditJson, monthAt, pageAudit } from './usage-audit.ts';

type Router = ReturnType<typeof createRouter>;
type ServicesOf = ReturnType<typeof services>;

/** A job as the API shows it (JobSchema). */
export function jobJson(job: JobRecord) {
  return {
    id: job.id,
    name: job.name,
    org_id: job.orgId,
    status: job.status,
    attempts: job.attempts,
    last_error: job.lastError,
    created_at: job.createdAt.toISOString(),
    updated_at: job.updatedAt.toISOString(),
  };
}

/**
 * Usage per organization, vendor, kind and payer in `period`, each organization's month in its own time
 * zone, as `/v1/usage` counts it (QUESTIONS.md Q27).
 */
export async function opsUsageLines(
  s: ServicesOf,
  filter: {
    period: string;
    orgId?: string | undefined;
    vendor?: string | undefined;
    paidBy?: 'deployment' | 'org' | undefined;
  },
) {
  const month = Number(filter.period.slice(5, 7));
  if (month < 1 || month > 12) throw new DomainError('invalid_input', 'The period is a month, YYYY-MM.');
  const first = `${filter.period}-01`;
  return withPlatform(s.db, async (tx) => {
    let query = platformDb(tx)
      .selectFrom('usage')
      .innerJoin('orgs', 'orgs.id', 'usage.org_id')
      .select(['usage.org_id', 'usage.vendor', 'usage.kind', 'usage.paid_by'])
      .select((eb) => eb.fn.sum<string>('usage.quantity').as('quantity'))
      .where(sql<boolean>`usage.at >= (${first}::timestamp at time zone orgs.timezone)`)
      .where(sql<boolean>`usage.at < ((${first}::timestamp + interval '1 month') at time zone orgs.timezone)`)
      .groupBy(['usage.org_id', 'usage.vendor', 'usage.kind', 'usage.paid_by'])
      .orderBy('usage.org_id')
      .orderBy('usage.vendor')
      .orderBy('usage.kind')
      .orderBy('usage.paid_by');
    if (filter.orgId !== undefined) query = query.where('usage.org_id', '=', filter.orgId);
    if (filter.vendor !== undefined) query = query.where('usage.vendor', '=', filter.vendor);
    if (filter.paidBy !== undefined) query = query.where('usage.paid_by', '=', filter.paidBy);
    const rows = await query.execute();
    return rows.map((row) => ({
      org_id: row.org_id,
      vendor: row.vendor,
      kind: row.kind,
      paid_by: row.paid_by,
      quantity: Number(row.quantity),
    }));
  });
}

/** The CallContext of a live call, built from its row (briefs Q12). */
function callContext(s: ServicesOf, row: CallRow): CallContext {
  const base = { orgId: row.org_id, agentId: row.agent_id, callId: row.id };
  if (row.direction === 'outbound') {
    if (row.task_id === null)
      throw new DomainError('conflict', 'This outbound call has no task, so it cannot be ended here.');
    return { ...base, direction: 'outbound', taskId: row.task_id, phone: row.to_number as never };
  }
  const engine = s.adapters.adapter('voice.inbound', row.engine);
  return {
    ...base,
    direction: 'inbound',
    taskId: null,
    phone: row.from_number as never,
    keypad: engine?.can.keypadEvents ?? false,
  };
}

/** Queues an `end` for a live call, as the operator (briefs Q12). */
export async function hangUp(s: ServicesOf, id: string, reason: string): Promise<void> {
  const row = await withPlatform(s.db, (tx) =>
    platformDb(tx).selectFrom('calls').selectAll().where('id', '=', id).executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'No call with that ID.');
  if (row.ended_at !== null) throw new DomainError('conflict', 'This call has already ended.');
  const commands = domain(s, 'calls');
  const ctx = callContext(s, row);
  await withOrg(s.db, row.org_id, (tx) =>
    commands.endCall(tx, ctx, { reason: `Ended by DevResponse staff: ${reason}`.slice(0, 200) }),
  );
  s.logger.info('call ended by the operator', { call: row.id, org: row.org_id });
}

/** Live leases on calls (`call_state`): held while `lease_until` is ahead, lapsed once it has passed. */
async function leases(s: ServicesOf): Promise<{ held: number; lapsed: number }> {
  const now = s.now();
  const row = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('call_state')
      .select((eb) => [
        eb.fn.countAll<string>().filterWhere('lease_until', '>', now).as('held'),
        eb.fn.countAll<string>().filterWhere('lease_until', '<=', now).as('lapsed'),
      ])
      .where('holder', 'is not', null)
      .executeTakeFirstOrThrow(),
  );
  return { held: Number(row.held), lapsed: Number(row.lapsed) };
}

async function jobOrMissing(s: ServicesOf, id: string): Promise<JobRecord> {
  const job = await s.jobs.get(id);
  if (job === null) throw new DomainError('not_found', 'No job with that ID.');
  return job;
}

function callPosition(cursor: string | undefined): CallPosition | undefined {
  if (cursor === undefined) return undefined;
  const { at, id } = decodeCursor(cursor);
  return typeof at === 'string' && typeof id === 'string' ? { at, id } : undefined;
}

export function registerOpsRoutes(routes: Router): void {
  routes.openapi(opsPlatform.getOpsUsage, async (c) => {
    const query = c.req.valid('query');
    const s = services(c);
    const period = query.period ?? monthAt(s.now(), 'UTC');
    const lines = await opsUsageLines(s, { period, orgId: query.org, vendor: query.vendor, paidBy: query.paid_by });
    return c.json({ period, lines }, 200);
  });

  routes.openapi(opsPlatform.listJobs, async (c) => {
    const query = c.req.valid('query');
    const s = services(c);
    const after = callPosition(query.cursor);
    const page = await s.jobs.list({
      limit: query.limit,
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(after === undefined ? {} : { after }),
    });
    return c.json(
      {
        items: page.items.map(jobJson),
        next_cursor: page.next === null ? null : encodeCursor({ at: page.next.at, id: page.next.id }),
      },
      200,
    );
  });

  routes.openapi(opsPlatform.retryJob, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    await jobOrMissing(s, id);
    if (!(await s.jobs.retry(id))) throw new DomainError('conflict', 'Only a failed job can be run again.');
    return c.json(jobJson(await jobOrMissing(s, id)), 200);
  });

  routes.openapi(opsPlatform.cancelJob, async (c) => {
    const { id } = c.req.valid('param');
    const s = services(c);
    await jobOrMissing(s, id);
    if (!(await s.jobs.cancel(id)))
      throw new DomainError('conflict', 'Only a job that is waiting or running can be cancelled.');
    return c.json(jobJson(await jobOrMissing(s, id)), 200);
  });

  routes.openapi(opsPlatform.listOpsCalls, async (c) => {
    const query = c.req.valid('query');
    const { db } = services(c);
    const page = await withPlatform(db, (tx) =>
      pageCalls(
        platformDb(tx),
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

  routes.openapi(opsPlatform.listOpsAudit, async (c) => {
    const query = c.req.valid('query');
    const before = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db } = services(c);
    const page = await withPlatform(db, (tx) =>
      pageAudit(
        platformDb(tx),
        { orgId: query.org, actor: query.actor },
        { limit: query.limit, before: typeof before === 'string' ? before : undefined },
      ),
    );
    return c.json(
      {
        items: page.items.map((row) => ({ ...auditJson(row), org_id: row.org_id })),
        next_cursor: page.next === null ? null : encodeCursor({ id: page.next }),
      },
      200,
    );
  });

  routes.openapi(opsPlatform.getOpsHealth, async (c) => {
    const s = services(c);
    const copies = await seenCopies(s.db, s.now());
    const queueDepth: Record<string, number> = {};
    for (const queue of await s.jobs.metrics()) queueDepth[queue.name] = queue.ready;
    return c.json(
      {
        copies: copies.map((copy) => ({
          id: copy.id,
          role: copy.role,
          runtime: copy.runtime,
          version: copy.version,
          started_at: copy.started_at.toISOString(),
          last_seen_at: copy.last_seen_at.toISOString(),
        })),
        leases: await leases(s),
        queue_depth: queueDepth,
      },
      200,
    );
  });
}
