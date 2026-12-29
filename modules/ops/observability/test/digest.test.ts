// The daily digest: every section from its source (the metric store, ops.probes,
// ops.vendor_health, jobs.metrics(), knowledge.docs across organizations), what is off, the mail through the
// email failover, and the job off while no digest address is set.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEAD_MANS_SWITCH_NAMES, METRICS } from '@devresponse/voice-contracts';
import { findRepoRoot } from '@devresponse/voice-core';
import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  collectDigest,
  DIGEST_LOG_LINES,
  digestSubject,
  KNOWLEDGE_DELETION_OVERDUE,
  OBSERVABILITY_METRICS,
  PAGED_LOG_LINES,
  sendDigest,
} from '../src/index.ts';
import { platform } from '../src/tables.ts';
import { fakeWorld, PAGE_TO, settings, testClock } from './helpers.ts';

const database = useTestDatabase();
const MINUTE_MS = 60_000;
const ORGS = ['org_digest_a', 'org_digest_b'];
const DIGEST_TO = ['ops-digest@example.test'];

beforeAll(async () => {
  await database.ready();
  for (const org of ORGS) await database.seedOrg(org);
});

afterEach(async () => {
  await platform(database.db, async (q) => {
    await q.deleteFrom('ops.metric_points').execute();
    await q.deleteFrom('ops.probes').execute();
    await sql`delete from ops.vendor_health`.execute(q);
  });
  for (const org of ORGS) {
    await withOrg(database.db, org, (tx) =>
      inModule(tx, 'knowledge', (q) => sql`delete from knowledge.docs`.execute(q)),
    );
  }
});

type Clock = ReturnType<typeof testClock>;

async function point(
  clock: Clock,
  minutesAgo: number,
  metric: string,
  attributes: Record<string, string>,
  value: number,
) {
  const minute = Math.floor(clock.now().getTime() / MINUTE_MS) * MINUTE_MS - minutesAgo * MINUTE_MS;
  await platform(database.db, (q) =>
    q
      .insertInto('ops.metric_points')
      .values({
        period_start: new Date(minute),
        span_seconds: 60,
        metric,
        attributes: JSON.stringify(attributes) as never,
        value,
        sum: null,
        buckets: null,
      })
      .execute(),
  );
}

async function line(clock: Clock, minutesAgo: number, level: string, message: string, count: number) {
  await point(clock, minutesAgo, OBSERVABILITY_METRICS.LOG_LINES.name, { level, message }, count);
}

async function health(
  clock: Clock,
  rows: Array<{ dependency: string; adapter: string; failure: string | null; probe: boolean; org?: string }>,
) {
  await platform(database.db, async (q) => {
    for (const row of rows) {
      await sql`
        insert into ops.vendor_health (dependency, adapter, account_kind, org_id, credential_id, ok, failure_kind, latency_ms, probe, at)
        values (${row.dependency}, ${row.adapter}, ${row.org === undefined ? 'default' : 'org'}, ${row.org ?? null},
                ${row.org === undefined ? null : 'cred_test'}, ${row.failure === null}, ${row.failure}, 10, ${row.probe},
                ${new Date(clock.now().getTime() - 10 * MINUTE_MS)})`.execute(q);
    }
  });
}

async function probe(clock: Clock, minutesAgo: number, failure: string | null) {
  await platform(database.db, (q) =>
    q
      .insertInto('ops.probes')
      .values({
        id: `prb_test_${minutesAgo}`,
        placed_at: new Date(clock.now().getTime() - minutesAgo * MINUTE_MS),
        engine: 'gpt-live',
        carrier: 'twilio',
        ok: failure === null,
        failure,
        latency_ms: failure === null ? 900 : null,
        call_id: null,
      })
      .execute(),
  );
}

async function failedDoc(org: string, id: string, code: string) {
  await withOrg(database.db, org, async (tx) => {
    // A document names its upload (core.uploads), written as core.
    await inModule(tx, 'core', (q) =>
      sql`
        insert into core.uploads (id, org_id, kind, file_name, declared_type, declared_size_bytes, checked_type,
                                  size_bytes, staging_key, final_key, storage_id, status, expires_at)
        values (${`upl_${id}`}, ${org}, 'knowledge_document', 'doc.pdf', 'application/pdf', 1, 'pdf', 1,
                ${`staging/${id}`}, ${`orgs/${org}/files/upl_${id}/original`}, 'storage_test', 'attached',
                now() + interval '1 day')`.execute(q),
    );
    await inModule(tx, 'knowledge', (q) =>
      sql`
        insert into knowledge.docs (id, org_id, upload_id, type, status, error)
        values (${id}, ${org}, ${`upl_${id}`}, 'pdf', 'failed',
                ${JSON.stringify({ code, message: 'It failed.', retryable: false })}::jsonb)`.execute(q),
    );
  });
}

describe('the daily digest', () => {
  it('gathers every section from its source', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    world.queues.push(
      { name: 'texts.send', ready: 0, deferred: 0, active: 0, failed: 2, oldestReadySeconds: 0 },
      { name: 'quiet', ready: 0, deferred: 0, active: 0, failed: 0, oldestReadySeconds: 0 },
    );
    await calls(clock);
    await line(clock, 30, 'warn', DIGEST_LOG_LINES.switchedAutomatically.message, 1);
    await line(clock, 30, 'warn', DIGEST_LOG_LINES.breakerOpened.message, 2);
    await line(clock, 90, 'error', DIGEST_LOG_LINES.credentialRefused.message, 1);
    await line(clock, 5, 'error', PAGED_LOG_LINES.breakerCouldNotMove.message, 1);
    await line(clock, 5, 'warn', 'knowledge.deletion_overdue', 4);
    await line(clock, 5, 'warn', 'knowledge.deletion_overdue', 3);
    // Outside the 24 hours.
    await line(clock, 25 * 60, 'error', 'yesterday only', 9);
    await health(clock, [
      { dependency: 'email', adapter: 'primary', failure: 'unavailable', probe: true },
      { dependency: 'email', adapter: 'primary', failure: 'unavailable', probe: true },
      { dependency: 'email', adapter: 'primary', failure: null, probe: true },
      { dependency: 'voice.inbound', adapter: 'gpt-live', failure: 'rate_limited', probe: false },
      { dependency: 'voice.inbound', adapter: 'gpt-live', failure: 'rate_limited', probe: false, org: ORGS[0] },
      // A failed call on an organization's account is no API check.
      { dependency: 'carrier', adapter: 'twilio', failure: 'auth', probe: false, org: ORGS[0] },
    ]);
    await probe(clock, 10, null);
    await probe(clock, 15, 'no_tool_answer');
    await probe(clock, 20, 'no_tool_answer');
    await probe(clock, 26 * 60, 'not_placed');
    await failedDoc(ORGS[0] as string, 'doc_a1', 'parse_limit_exceeded');
    await failedDoc(ORGS[1] as string, 'doc_b1', 'parse_limit_exceeded');
    await failedDoc(ORGS[1] as string, 'doc_b2', 'parser_killed');

    const digest = await collectDigest({
      services: world.services,
      settings: settings({ OBSERVABILITY_DIGEST_EMAILS: DIGEST_TO, OBSERVABILITY_PAGE_EMAILS: PAGE_TO }),
    });

    expect(digest.slos.find((slo) => slo.name === 'inbound_answered')).toMatchObject({ counted: 100, good: 99 });
    expect(digest.burns.find((burn) => burn.slo === 'inbound_answered')?.burning).toBe(true);
    expect(digest.burns.find((burn) => burn.slo === 'tool_answer')?.burning).toBe(false);
    expect(digest.probes).toEqual({
      placed: 3,
      failed: 2,
      byFailure: [{ labels: ['gpt-live', 'twilio', 'no_tool_answer'], count: 2 }],
    });
    expect(digest.apiChecks).toEqual([{ labels: ['email', 'primary', 'unavailable'], count: 2 }]);
    expect(digest.rateLimits).toEqual([
      { labels: ['voice.inbound', 'gpt-live', 'default'], count: 1 },
      { labels: ['voice.inbound', 'gpt-live', 'org'], count: 1 },
    ]);
    expect(digest.vendorEvents).toEqual([
      { labels: [DIGEST_LOG_LINES.breakerOpened.label], count: 2 },
      { labels: [DIGEST_LOG_LINES.switchedAutomatically.label], count: 1 },
      { labels: [DIGEST_LOG_LINES.credentialRefused.label], count: 1 },
    ]);
    expect(digest.logLines).toEqual([
      { labels: ['warn', 'knowledge.deletion_overdue'], count: 7 },
      { labels: ['error', `${PAGED_LOG_LINES.breakerCouldNotMove.message} (paged)`], count: 1 },
    ]);
    expect(digest.failedJobs).toEqual([{ labels: ['texts.send'], count: 2 }]);
    expect(digest.failedDocuments).toEqual([
      { labels: ['parse_limit_exceeded'], count: 2 },
      { labels: ['parser_killed'], count: 1 },
    ]);
    expect(digest.off).toEqual([
      'Heartbeat: OBSERVABILITY_HEARTBEAT_URL is unset',
      'Probe calls: an OBSERVABILITY_PROBE_* setting is unset',
      'OTLP export: no OTEL_EXPORTER_OTLP_* endpoint is set (metrics stay in Voice)',
    ]);
  });

  it('mails it through the email failover', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    await line(clock, 5, 'warn', 'knowledge.deletion_overdue', 1);
    const digest = await sendDigest({
      services: world.services,
      settings: settings({
        OBSERVABILITY_DIGEST_EMAILS: DIGEST_TO,
        OBSERVABILITY_SWITCHES_OFF: ['wal_archive', 'backups'],
      }),
    });
    expect(digest).not.toBeNull();
    const [mail] = world.mailers.primary.sent;
    expect(mail?.to).toEqual(DIGEST_TO);
    expect(mail?.subject).toBe(digestSubject({ to: clock.now() }));
    expect(mail?.tag).toBe('ops.digest');
    expect(mail?.idempotencyKey).toBe(`ops.digest:${clock.now().toISOString().slice(0, 10)}`);
    expect(mail?.text).toContain('1 x warn | knowledge.deletion_overdue');
    expect(mail?.text).toContain('Pages: OBSERVABILITY_PAGE_EMAILS is unset');
    expect(mail?.text).toContain("Dead man's switches left out here: backups, wal_archive");
    expect(mail?.text).toContain('Probe calls: 0 placed, 0 failed');
    expect(mail?.text).not.toContain('could not be read');
  });

  it('throws when the mail fails, so the job retries it', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    world.mailers.primary.failAlways('unavailable', { method: 'send' });
    let failed = false;
    try {
      await sendDigest({ services: world.services, settings: settings({ OBSERVABILITY_DIGEST_EMAILS: DIGEST_TO }) });
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  it('is off while no digest address is set', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    expect(await sendDigest({ services: world.services, settings: settings() })).toBeNull();
    expect(world.mails()).toEqual([]);
  });

  it('says a section it could not read, and still sends the rest', async () => {
    const clock = testClock();
    const world = fakeWorld(database.db, clock.now);
    world.services.jobs.metrics = async () => {
      throw new Error('pg-boss is down');
    };
    const digest = await collectDigest({
      services: world.services,
      settings: settings({ OBSERVABILITY_SWITCHES_OFF: [...DEAD_MANS_SWITCH_NAMES] }),
    });
    expect(digest.off).toContain("Jobs: could not be read (see the runner's log)");
    expect(digest.failedDocuments).toEqual([]);
  });

  it('names each vendor event by the message its package logs, at its level', () => {
    const root = findRepoRoot();
    const files: Record<string, string> = {
      'modules/ops/failover': 'modules/ops/failover/src/alerts.ts',
      'modules/ops/credentials': 'modules/ops/credentials/src/alerts.ts',
      'modules/calls/safety-net': 'modules/calls/safety-net/src/import.ts',
      'modules/knowledge/service': 'modules/knowledge/service/src/jobs.ts',
    };
    for (const event of [...Object.values(DIGEST_LOG_LINES), KNOWLEDGE_DELETION_OVERDUE]) {
      const source = readFileSync(join(root, files[event.owner] as string), 'utf8');
      expect(source).toContain(`'${event.message}'`);
    }
  });
});

/** 100 inbound calls 3 hours ago, one nobody answered: a slow burn of inbound_answered (10x over 3 days and 6 hours). */
async function calls(clock: Clock) {
  await point(clock, 180, METRICS.INBOUND_CALLS.name, { answered_by: 'agent' }, 99);
  await point(clock, 180, METRICS.INBOUND_CALLS.name, { answered_by: 'nobody' }, 1);
}
