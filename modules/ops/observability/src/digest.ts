// The daily digest (design 13.4 "Everything else goes to a daily digest"; docs/briefs/W1-OPS.md, "The
// rules, as code"; docs/briefs QUESTIONS.md Q31, Q37). Once a day, by email to
// OBSERVABILITY_DIGEST_EMAILS through `withFailover('email', …)`: what didn't page but someone should
// read. Over the last 24 hours, unless a section says otherwise:
//
//   - the database volume's share of its size, or why it can't page;
//   - each SLO this month, and slow burns (1x over 3 days and 6 hours);
//   - probe calls placed and failed, by failure;
//   - failed API checks, and rate limits (429s) on any account, from `ops.vendor_health`;
//   - vendor events: breakers opened, automatic switches, credentials refused (log lines);
//   - jobs that failed for good and are still kept (pg-boss), by queue;
//   - knowledge documents that failed, by error code (the parser's kills and limits included);
//   - every other warning and error line, by level and message;
//   - what is off for lack of a setting.
//
// Codes, names, counts and times only: never a caller's number, name or words (12), nor an
// organization's name or a document's title.

import { domain, type Services } from '@devresponse/voice-api-kit';
import { type DeadMansSwitchName, type Mail, SLOS } from '@devresponse/voice-contracts';
import { inModule, readVolumeReports, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { BURN_ALERTS, type BurnReading, burnSummary, readBurn } from './burn.ts';
import type { ObservabilityEnvValues } from './env.ts';
import { seriesReader } from './evaluator.ts';
import { DIGEST_LOG_LINES, PAGED_LOG_LINES } from './log-lines.ts';
import { OBSERVABILITY_METRICS } from './metrics.ts';
import { probeTarget } from './probe-settings.ts';
import { readProbes } from './probes.ts';
import { currentSlos, type SloReport } from './slos.ts';
import { platform } from './tables.ts';
import { volumeDigestLine } from './volume.ts';

const HOUR_MS = 3_600_000;

/** The digest's period, its schedule and its size limits. */
export const DIGEST = {
  PERIOD_MS: 24 * HOUR_MS,
  /** 12:00 UTC: 7 or 8 in the morning in Eastern Canada. */
  CRON: '0 12 * * *',
  /** At most this many rows per list; the rest are counted in one line. */
  MAX_ROWS: 50,
} as const;

/** One count, by its labels. */
export interface DigestCount {
  labels: string[];
  count: number;
}

export interface Digest {
  from: Date;
  to: Date;
  /** The database volume: its share of its size, or why it can't page. */
  volume: string;
  slos: SloReport[];
  /** Each SLO's burn over the digest's pair (3 days and 6 hours). */
  burns: BurnReading[];
  probes: { placed: number; failed: number; byFailure: DigestCount[] };
  /** Failed API checks (probe samples on the platform's account): dependency, adapter, failure. */
  apiChecks: DigestCount[];
  /** Rate-limited samples on any account: dependency, adapter, account kind. */
  rateLimits: DigestCount[];
  /** DIGEST_LOG_LINES by label. */
  vendorEvents: DigestCount[];
  /** Queues with jobs failed for good and still kept. */
  failedJobs: DigestCount[];
  /** Knowledge documents failed in the period, by error code. */
  failedDocuments: DigestCount[];
  /** Every other warning and error line: level, message. */
  logLines: DigestCount[];
  /** Parts off for lack of a setting, or of a vendor's support. */
  off: string[];
}

export interface DigestDeps {
  services: Services;
  settings: ObservabilityEnvValues;
}

function sorted(counts: Map<string, DigestCount>): DigestCount[] {
  return [...counts.values()].sort((a, b) => b.count - a.count || a.labels.join().localeCompare(b.labels.join()));
}

function add(counts: Map<string, DigestCount>, labels: string[], count: number) {
  const key = labels.join('\u0000');
  const found = counts.get(key);
  if (found === undefined) counts.set(key, { labels, count });
  else found.count += count;
}

async function vendorHealth(db: Kysely<VoiceDatabase>, from: Date, to: Date) {
  return platform(db, async (q) => {
    const { rows } = await sql<{
      dependency: string;
      adapter: string;
      account_kind: string;
      failure_kind: string;
      probe: boolean;
      n: string;
    }>`
      select dependency, adapter, account_kind, failure_kind, probe, count(*) as n
        from ops.vendor_health
       where at >= ${from} and at < ${to} and not ok
       group by dependency, adapter, account_kind, failure_kind, probe`.execute(q);
    return rows.map((row) => ({ ...row, n: Number(row.n) }));
  });
}

/**
 * Failed knowledge documents, by error code, across every organization: a read of the knowledge
 * module's own table, so it runs as that module's platform role (inModule 'knowledge' in a platform
 * transaction), which sees every organization's documents.
 */
async function failedDocuments(db: Kysely<VoiceDatabase>, from: Date, to: Date): Promise<Map<string, DigestCount>> {
  const counts = new Map<string, DigestCount>();
  const rows = await withPlatform(db, (tx) =>
    inModule(tx, 'knowledge', async (q) => {
      const { rows: found } = await sql<{ code: string | null; n: string }>`
        select error->>'code' as code, count(*) as n
          from knowledge.docs
         where status = 'failed' and updated_at >= ${from} and updated_at < ${to}
         group by 1`.execute(q);
      return found;
    }),
  );
  for (const row of rows) add(counts, [row.code ?? 'unknown'], Number(row.n));
  return counts;
}

/** Gathers the digest for the period ending at `services.now()`. Each section that can't be read says so in `off`. */
export async function collectDigest(deps: DigestDeps): Promise<Digest> {
  const { services, settings } = deps;
  const { db, logger } = services;
  const to = services.now();
  const from = new Date(to.getTime() - DIGEST.PERIOD_MS);
  const off: string[] = [];
  const failedSection = (section: string, error: unknown) => {
    logger.warn('observability.digest_section_failed', { section, error });
    off.push(`${section}: could not be read (see the runner's log)`);
  };

  const digest: Digest = {
    from,
    to,
    volume: '',
    slos: [],
    burns: [],
    probes: { placed: 0, failed: 0, byFailure: [] },
    apiChecks: [],
    rateLimits: [],
    vendorEvents: [],
    failedJobs: [],
    failedDocuments: [],
    logLines: [],
    off,
  };

  try {
    digest.volume = volumeDigestLine(await readVolumeReports(db));
  } catch (error) {
    failedSection('Database volume', error);
  }

  try {
    digest.slos = await currentSlos(db, to);
    const context = { series: seriesReader(db, to) };
    for (const slo of SLOS) digest.burns.push(await readBurn(context, slo, BURN_ALERTS.DIGEST, 1));
  } catch (error) {
    failedSection('SLOs', error);
  }

  try {
    const probes = await readProbes(db, from);
    const byFailure = new Map<string, DigestCount>();
    for (const probe of probes) {
      if (!probe.ok) add(byFailure, [probe.engine, probe.carrier, probe.failure ?? 'unknown'], 1);
    }
    digest.probes = {
      placed: probes.length,
      failed: probes.filter((probe) => !probe.ok).length,
      byFailure: sorted(byFailure),
    };
  } catch (error) {
    failedSection('Probe calls', error);
  }

  try {
    const apiChecks = new Map<string, DigestCount>();
    const rateLimits = new Map<string, DigestCount>();
    for (const row of await vendorHealth(db, from, to)) {
      if (row.probe && row.account_kind === 'default')
        add(apiChecks, [row.dependency, row.adapter, row.failure_kind], row.n);
      if (row.failure_kind === 'rate_limited') add(rateLimits, [row.dependency, row.adapter, row.account_kind], row.n);
    }
    digest.apiChecks = sorted(apiChecks);
    digest.rateLimits = sorted(rateLimits);
  } catch (error) {
    failedSection('Vendor health', error);
  }

  try {
    const series = await seriesReader(db, to)(DIGEST.PERIOD_MS, [OBSERVABILITY_METRICS.LOG_LINES.name]);
    const named = new Map<string, string>(
      Object.values(DIGEST_LOG_LINES).map((line) => [`${line.level}\u0000${line.message}`, line.label]),
    );
    const paged = new Set<string>(Object.values(PAGED_LOG_LINES).map((line) => `${line.level}\u0000${line.message}`));
    const vendorEvents = new Map<string, DigestCount>();
    const lines = new Map<string, DigestCount>();
    for (const one of series) {
      const level = one.attributes.level ?? 'other';
      const message = one.attributes.message ?? 'other';
      const key = `${level}\u0000${message}`;
      const label = named.get(key);
      if (label !== undefined) add(vendorEvents, [label], one.value);
      else add(lines, [level, paged.has(key) ? `${message} (paged)` : message], one.value);
    }
    digest.vendorEvents = sorted(vendorEvents);
    digest.logLines = sorted(lines);
  } catch (error) {
    failedSection('Log lines', error);
  }

  try {
    const failedJobs = new Map<string, DigestCount>();
    for (const queue of await services.jobs.metrics())
      if (queue.failed > 0) add(failedJobs, [queue.name], queue.failed);
    digest.failedJobs = sorted(failedJobs);
  } catch (error) {
    failedSection('Jobs', error);
  }

  try {
    digest.failedDocuments = sorted(await failedDocuments(db, from, to));
  } catch (error) {
    failedSection('Knowledge documents', error);
  }

  if (settings.OBSERVABILITY_PAGE_EMAILS.length === 0) off.push('Pages: OBSERVABILITY_PAGE_EMAILS is unset');
  if (settings.OBSERVABILITY_HEARTBEAT_URL === undefined) off.push('Heartbeat: OBSERVABILITY_HEARTBEAT_URL is unset');
  if (probeTarget(settings) === null) off.push('Probe calls: an OBSERVABILITY_PROBE_* setting is unset');
  else {
    try {
      const carrier = services.adapters.adapterFor('carrier');
      if (carrier.placeProbeCall === undefined) off.push(`Probe calls: carrier ${carrier.id} can't place probe calls`);
    } catch (error) {
      failedSection('Carrier', error);
    }
  }
  const switchesOff: readonly DeadMansSwitchName[] = settings.OBSERVABILITY_SWITCHES_OFF;
  if (switchesOff.length > 0) off.push(`Dead man's switches left out here: ${[...switchesOff].sort().join(', ')}`);
  const otlp =
    settings.OTEL_EXPORTER_OTLP_ENDPOINT ??
    settings.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT ??
    settings.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (otlp === undefined) off.push('OTLP export: no OTEL_EXPORTER_OTLP_* endpoint is set (metrics stay in Voice)');
  return digest;
}

function percent(value: number | null): string {
  return value === null ? 'nothing counted' : `${(value * 100).toFixed(2)}%`;
}

function list(title: string, rows: readonly DigestCount[], none: string): string[] {
  const out = [title];
  if (rows.length === 0) out.push(`  ${none}`);
  for (const row of rows.slice(0, DIGEST.MAX_ROWS)) out.push(`  ${row.count} x ${row.labels.join(' | ')}`);
  if (rows.length > DIGEST.MAX_ROWS) out.push(`  … and ${rows.length - DIGEST.MAX_ROWS} more`);
  return [...out, ''];
}

/** The digest's subject: one per day, so a mail client threads them. */
export function digestSubject(digest: Pick<Digest, 'to'>): string {
  return `[DevResponse Voice] Daily digest ${digest.to.toISOString().slice(0, 10)}`;
}

/** The digest as plain text mail. */
export function digestMail(digest: Digest, to: readonly string[]): Mail {
  const slow = digest.burns.filter((burn) => burn.burning);
  const text = [
    `From ${digest.from.toISOString()} to ${digest.to.toISOString()}.`,
    '',
    ...(digest.volume === '' ? [] : [digest.volume, '']),
    'SLOs this month',
    ...digest.slos.map(
      (slo) =>
        `  ${slo.name}: ${percent(slo.actual)} of ${slo.counted} (target ${percent(slo.target)}), budget left ${percent(slo.errorBudgetRemaining)}`,
    ),
    '',
    'Slow burns (1x over 3 days and 6 hours)',
    ...(slow.length === 0 ? ['  none'] : slow.map((burn) => `  ${burnSummary(burn)}`)),
    '',
    `Probe calls: ${digest.probes.placed} placed, ${digest.probes.failed} failed`,
    ...list('Failed probe calls (engine | carrier | failure)', digest.probes.byFailure, 'none').slice(1),
    ...list('Failed API checks (dependency | adapter | failure)', digest.apiChecks, 'none'),
    ...list('Rate limited by vendors (dependency | adapter | account)', digest.rateLimits, 'none'),
    ...list('Vendor events', digest.vendorEvents, 'none'),
    ...list('Jobs failed for good and still kept (queue)', digest.failedJobs, 'none'),
    ...list('Knowledge documents failed (error code)', digest.failedDocuments, 'none'),
    ...list('Other warnings and errors (level | message)', digest.logLines, 'none'),
    'Off',
    ...(digest.off.length === 0 ? ['  nothing'] : digest.off.map((line) => `  ${line}`)),
    '',
    'Runbooks: docs/runbooks/README.md',
  ].join('\n');
  return {
    to: [...to],
    subject: digestSubject(digest),
    text: `${text}\n`,
    tag: 'ops.digest',
    idempotencyKey: `ops.digest:${digest.to.toISOString().slice(0, 10)}`,
  };
}

/** Gathers and mails the digest; returns null when no digest address is set. Throws when both mailers fail, so the job retries. */
export async function sendDigest(deps: DigestDeps): Promise<Digest | null> {
  const to = deps.settings.OBSERVABILITY_DIGEST_EMAILS;
  if (to.length === 0) {
    deps.services.logger.info('observability.digest_off', { reason: 'OBSERVABILITY_DIGEST_EMAILS unset' });
    return null;
  }
  const digest = await collectDigest(deps);
  const mail = digestMail(digest, to);
  await domain(deps.services, 'failover').withFailover('email', (mailer) => mailer.send(mail));
  return digest;
}
