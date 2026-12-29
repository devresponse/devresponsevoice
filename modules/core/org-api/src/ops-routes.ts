// The operator's usage, jobs, audit and health (design 10.4 "Operator endpoints"; 13.4; briefs
// QUESTIONS.md Q10 and Q11). Every one reads across organizations with `withPlatform`. The operator's
// calls (`/v1/ops/calls` and the hang-up) moved with the call history to modules/calls/history. Usage is
// the billing module's and the call leases the calls module's, each read in a nested `inModule`
// (`opsUsage`, `callLeases`; README.md "Other modules' tables").

import { type createRouter, decodeCursor, encodeCursor, opsPlatform, services } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { type AnyTransaction, inModule, withPlatform } from '@devresponse/voice-db';
import {
  type DeadLetter,
  discardDeadLetter,
  getDeadLetter,
  type JobRecord,
  listDeadLetters,
  replayDeadLetterJob,
} from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { core } from './db.ts';
import { seenCopies } from './heartbeat.ts';
import { API_KINDS, API_USAGE_KIND, auditJson, monthAt, pageAudit, type UsageKind } from './usage-audit.ts';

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
  return withPlatform(s.db, async (tx) => {
    // Each organization's time zone is core's; the sums are billing's, over those zones.
    const zones = await core(tx, (db) => {
      let query = db.selectFrom('core.orgs').select(['id', 'timezone']);
      if (filter.orgId !== undefined) query = query.where('id', '=', filter.orgId);
      return query.execute();
    });
    const rows = await opsUsage(tx, filter, zones);
    return rows.map((row) => ({
      org_id: row.org_id,
      vendor: row.vendor,
      kind: row.kind as UsageKind,
      paid_by: row.paid_by as 'deployment' | 'org',
      quantity: Number(row.quantity),
    }));
  });
}

/**
 * Usage per organization, vendor, kind and payer in `filter.period`, each organization's month in the
 * time zone `zones` gives it, read as the billing module (`billing.usage`). An organization not in
 * `zones` is left out, as the join on `orgs` left it out before the split.
 */
async function opsUsage(
  tx: AnyTransaction,
  filter: { period: string; vendor?: string | undefined; paidBy?: 'deployment' | 'org' | undefined },
  zones: Array<{ id: string; timezone: string }>,
) {
  const first = `${filter.period}-01`;
  const ids = zones.map((zone) => zone.id);
  const timeZones = zones.map((zone) => zone.timezone);
  return inModule(tx, 'billing', (db) => {
    let query = db
      .selectFrom('billing.usage as usage')
      .innerJoin(
        sql<{
          org_id: string;
          timezone: string;
        }>`(select * from unnest(${ids}::text[], ${timeZones}::text[]) as zone (org_id, timezone))`.as('orgs'),
        (join) => join.onRef('orgs.org_id', '=', 'usage.org_id'),
      )
      .select(['usage.org_id', 'usage.vendor'])
      .select(API_USAGE_KIND.as('kind'))
      .select('usage.paid_by')
      .select((eb) => eb.fn.sum<string>('usage.quantity').as('quantity'))
      .where('usage.kind', 'in', API_KINDS)
      .where(sql<boolean>`usage.at >= (${first}::timestamp at time zone orgs.timezone)`)
      .where(sql<boolean>`usage.at < ((${first}::timestamp + interval '1 month') at time zone orgs.timezone)`)
      .groupBy(['usage.org_id', 'usage.vendor', API_USAGE_KIND, 'usage.paid_by'])
      .orderBy('usage.org_id')
      .orderBy('usage.vendor')
      .orderBy(API_USAGE_KIND)
      .orderBy('usage.paid_by');
    if (filter.vendor !== undefined) query = query.where('usage.vendor', '=', filter.vendor);
    if (filter.paidBy !== undefined) query = query.where('usage.paid_by', '=', filter.paidBy);
    return query.execute();
  });
}

/**
 * Live leases on calls (`calls.state`, read as the calls module): held while `lease_until` is ahead,
 * lapsed once it has passed.
 */
async function callLeases(s: ServicesOf): Promise<{ held: number; lapsed: number }> {
  const now = s.now();
  const row = await withPlatform(s.db, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .selectFrom('calls.state')
        .select((eb) => [
          eb.fn.countAll<string>().filterWhere('lease_until', '>', now).as('held'),
          eb.fn.countAll<string>().filterWhere('lease_until', '<=', now).as('lapsed'),
        ])
        .where('holder', 'is not', null)
        .executeTakeFirstOrThrow(),
    ),
  );
  return { held: Number(row.held), lapsed: Number(row.lapsed) };
}

async function jobOrMissing(s: ServicesOf, id: string): Promise<JobRecord> {
  const job = await s.jobs.get(id);
  if (job === null) throw new DomainError('not_found', 'No job with that ID.');
  return job;
}

/** A dead letter as the API shows it (DeadLetterSchema). */
export function deadLetterJson(letter: DeadLetter) {
  return {
    consumer: letter.consumer,
    event_id: letter.eventId,
    module: letter.module,
    event_type: letter.eventType,
    org_id: letter.orgId,
    attempts: letter.attempts,
    last_error: letter.lastError,
    status: letter.status,
    first_failed_at: letter.firstFailedAt.toISOString(),
    dead_at: letter.deadAt.toISOString(),
    resolved_at: letter.resolvedAt?.toISOString() ?? null,
  };
}

/** The dead letter, still dead; not_found or conflict otherwise. */
async function deadLetterOrRefuse(s: ServicesOf, consumer: string, eventId: string): Promise<DeadLetter> {
  const letter = await getDeadLetter(s.db, consumer, eventId);
  if (letter === null) throw new DomainError('not_found', 'That consumer gave up on no such event.');
  if (letter.status !== 'dead') {
    throw new DomainError('conflict', `That dead letter was already ${letter.status}.`);
  }
  return letter;
}

function jobPosition(cursor: string | undefined): { at: string; id: string } | undefined {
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
    const after = jobPosition(query.cursor);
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

  routes.openapi(opsPlatform.listDeadLetters, async (c) => {
    const query = c.req.valid('query');
    const letters = await listDeadLetters(services(c).db, {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.consumer === undefined ? {} : { consumer: query.consumer }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
    return c.json({ items: letters.map(deadLetterJson) }, 200);
  });

  routes.openapi(opsPlatform.replayDeadLetter, async (c) => {
    const { consumer, event_id: eventId } = c.req.valid('param');
    const s = services(c);
    const letter = await deadLetterOrRefuse(s, consumer, eventId);
    await s.jobs.send(replayDeadLetterJob, {
      consumer: letter.consumer,
      eventId: letter.eventId,
      ...(letter.orgId === null ? {} : { orgId: letter.orgId }),
    });
    s.logger.info('ops: queued the replay of a dead letter', {
      consumer: letter.consumer,
      event_id: letter.eventId,
      event_type: letter.eventType,
    });
    return c.json({ status: 'accepted' as const }, 202);
  });

  routes.openapi(opsPlatform.discardDeadLetter, async (c) => {
    const { consumer, event_id: eventId } = c.req.valid('param');
    const s = services(c);
    await deadLetterOrRefuse(s, consumer, eventId);
    if (!(await discardDeadLetter(s.db, consumer, eventId))) {
      throw new DomainError('conflict', 'That dead letter was replayed or discarded meanwhile.');
    }
    const letter = await getDeadLetter(s.db, consumer, eventId);
    if (letter === null) throw new DomainError('not_found', 'That consumer gave up on no such event.');
    s.logger.info('ops: discarded a dead letter', {
      consumer: letter.consumer,
      event_id: letter.eventId,
      event_type: letter.eventType,
    });
    return c.json(deadLetterJson(letter), 200);
  });

  routes.openapi(opsPlatform.listOpsAudit, async (c) => {
    const query = c.req.valid('query');
    const before = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db } = services(c);
    const page = await withPlatform(db, (tx) =>
      pageAudit(
        tx,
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
        leases: await callLeases(s),
        queue_depth: queueDepth,
      },
      200,
    );
  });
}
