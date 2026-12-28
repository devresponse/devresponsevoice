// The evaluator (design 13.4 "Paging and response"; docs/briefs QUESTIONS.md Q31, Q36): every minute,
// in one runner copy at a time, it reports the job_queue and wal_archive switches, reads the switches
// and everything else the rules read, applies the page rules, keeps each alert's state, sends the
// pages owed, and then requests the heartbeat URL if every page went out.
//
// It runs on a timer, not as a pg-boss job: pg-boss's queue age is one of the switches it watches,
// and a page must not wait in the queue it reports on. One copy at a time holds the lease row
// (`observability_evaluator`) and renews it each run; when it stops or dies, another copy takes over
// once the lease lapses. Pages go out directly, through the `email` dependency with failover, so the
// fallback mailer carries them when the first is down.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { DeadMansSwitchName } from '@devresponse/voice-contracts';
import {
  platformDb,
  readDeadMansSwitches,
  readVolumeReports,
  type VoiceDatabase,
  withPlatform,
} from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { applyConditions, markPageSent, owedPages, pageMail } from './alerts.ts';
import { env, type ObservabilityEnvValues } from './env.ts';
import { readProbes } from './probes.ts';
import { type AlertRule, type EvaluationContext, PAGE_RULES } from './rules.ts';
import { readSeries, type StoredSeries } from './store.ts';
import { type OwnSwitchReports, reportOwnSwitches } from './switches.ts';
import type { ObservabilityTables } from './tables.ts';

export const EVALUATOR = {
  /** How often it runs (13.4: the switches report every minute). */
  INTERVAL_MS: 60_000,
  /** The lease lapses this long after the holder's last run, and another copy takes over. */
  LEASE_MS: 150_000,
  /** How long the heartbeat request may take. */
  HEARTBEAT_TIMEOUT_MS: 10_000,
} as const;

export interface EvaluatorOptions {
  /** The runner's services: the database, the jobs (metrics), the clock, the logger and `failover`. */
  services: Services;
  /** Names this copy in the lease. Default: a random ID. */
  copyId?: string;
  /** Default EVALUATOR.INTERVAL_MS. */
  intervalMs?: number;
  /** Default `env.read()`. */
  settings?: ObservabilityEnvValues;
  /** Default the global fetch: the heartbeat request. */
  fetch?: typeof fetch;
  /** Default PAGE_RULES. */
  rules?: readonly AlertRule[];
}

/** What one run did. */
export interface EvaluationRun {
  /** Whether this copy held the lease and evaluated. */
  held: boolean;
  /** The alert keys firing after this run. */
  firing: string[];
  /** Rules that failed to evaluate (logged as `observability.rule_failed`). */
  failedRules: string[];
  ownSwitches: OwnSwitchReports | null;
  pagesSent: number;
  /** Pages owed that didn't go out: no addresses set, or the mailers failed. */
  pagesOwed: number;
  heartbeat: 'sent' | 'failed' | 'skipped' | 'off';
}

export interface Evaluator {
  /** One run now (the timer's work). Never throws. */
  runOnce(): Promise<EvaluationRun>;
  /** Stops the timer, waits for a run in progress and gives the lease up. Idempotent. */
  stop(): Promise<void>;
}

/**
 * Starts the evaluator in this runner copy: a first run now, then one every interval. Every copy
 * runs one; the lease keeps the work to one copy at a time.
 */
export function startEvaluator(options: EvaluatorOptions): Evaluator {
  const evaluator = createEvaluator(options);
  const interval = options.intervalMs ?? EVALUATOR.INTERVAL_MS;
  let running: Promise<EvaluationRun> | null = null;
  const tick = () => {
    if (running !== null) return;
    running = evaluator.runOnce().finally(() => {
      running = null;
    });
  };
  const timer = setInterval(tick, interval);
  timer.unref?.();
  tick();
  let stopped: Promise<void> | null = null;
  return {
    runOnce: evaluator.runOnce,
    stop() {
      stopped ??= (async () => {
        clearInterval(timer);
        if (running !== null) await running;
        await evaluator.stop();
      })();
      return stopped;
    },
  };
}

/**
 * The store's series over the last `windowMs`, to the current minute included (data points are stored
 * by the minute their export closed in), each window and metric list read once.
 */
export function seriesReader(db: Kysely<VoiceDatabase>, now: Date): EvaluationContext['series'] {
  const read = new Map<string, Promise<StoredSeries[]>>();
  // A window of N minutes holds the current minute and the N - 1 before it.
  const to = Math.floor(now.getTime() / 60_000) * 60_000 + 60_000;
  return (windowMs, metrics) => {
    const key = `${windowMs}|${[...metrics].sort().join(',')}`;
    let found = read.get(key);
    if (found === undefined) {
      found = readSeries(db, { from: new Date(to - windowMs), to: new Date(to), metrics });
      read.set(key, found);
    }
    return found;
  };
}

/** The evaluator without its timer: tests and `startEvaluator` call `runOnce`. */
export function createEvaluator(options: EvaluatorOptions): Evaluator {
  const { services } = options;
  const { db, logger } = services;
  const settings = options.settings ?? env.read();
  const copyId = options.copyId ?? `copy_${crypto.randomUUID()}`;
  const rules = (options.rules ?? PAGE_RULES).filter((rule) => rule.delivery === 'page');
  const doFetch = options.fetch ?? fetch;
  const switchesOff = new Set<DeadMansSwitchName>(settings.OBSERVABILITY_SWITCHES_OFF);
  let saidOff = false;

  const acquire = async (now: Date): Promise<Date | null> => {
    const expires = new Date(now.getTime() + EVALUATOR.LEASE_MS);
    const rows = await withPlatform(db, async (tx) => {
      const { rows: found } = await sql<{ first_run_at: Date }>`
        insert into observability_evaluator (id, holder, lease_expires_at, first_run_at, last_run_at)
        values (1, ${copyId}, ${expires}, ${now}, ${now})
        on conflict (id) do update
          set holder = excluded.holder, lease_expires_at = excluded.lease_expires_at, last_run_at = excluded.last_run_at
          where observability_evaluator.holder = excluded.holder
             or observability_evaluator.lease_expires_at <= excluded.last_run_at
        returning first_run_at`.execute(platformDb<ObservabilityTables>(tx));
      return found;
    });
    return rows[0]?.first_run_at ?? null;
  };

  const runOnce = async (): Promise<EvaluationRun> => {
    const run: EvaluationRun = {
      held: false,
      firing: [],
      failedRules: [],
      ownSwitches: null,
      pagesSent: 0,
      pagesOwed: 0,
      heartbeat: 'skipped',
    };
    try {
      const now = services.now();
      const firstRunAt = await acquire(now);
      if (firstRunAt === null) return run;
      run.held = true;
      if (!saidOff) {
        saidOff = true;
        const off: string[] = [];
        if (settings.OBSERVABILITY_PAGE_EMAILS.length === 0) off.push('pages (OBSERVABILITY_PAGE_EMAILS unset)');
        if (settings.OBSERVABILITY_HEARTBEAT_URL === undefined)
          off.push('heartbeat (OBSERVABILITY_HEARTBEAT_URL unset)');
        if (switchesOff.size > 0) off.push(`switches ${[...switchesOff].sort().join(', ')}`);
        logger.info('observability.evaluator_started', { copy: copyId, off });
      }

      run.ownSwitches = await reportOwnSwitches({ db, metrics: () => services.jobs.metrics(), off: switchesOff });
      const context: EvaluationContext = {
        now,
        firstRunAt,
        switches: await readDeadMansSwitches(db),
        switchesOff,
        probes: await readProbes(db, new Date(now.getTime() - 24 * 3_600_000)),
        series: seriesReader(db, now),
        volumes: await readVolumeReports(db),
      };
      for (const rule of rules) {
        try {
          const conditions = await rule.evaluate(context);
          run.firing.push(...(await applyConditions(db, rule, conditions, now)));
        } catch (error) {
          run.failedRules.push(rule.name);
          logger.error('observability.rule_failed', { rule: rule.name, error });
        }
      }
      run.firing.sort();

      const owed = await owedPages(db);
      const to = settings.OBSERVABILITY_PAGE_EMAILS;
      for (const page of owed) {
        if (to.length === 0) break;
        try {
          await domain(services, 'failover').withFailover('email', (mailer) => mailer.send(pageMail(page, to)));
          await markPageSent(db, page, services.now());
          run.pagesSent += 1;
        } catch (error) {
          logger.error('observability.page_failed', { alert: page.key, kind: page.kind, error });
        }
      }
      run.pagesOwed = owed.length - run.pagesSent;

      const url = settings.OBSERVABILITY_HEARTBEAT_URL;
      if (url === undefined) run.heartbeat = 'off';
      else if (run.pagesOwed === 0 && run.failedRules.length === 0) {
        try {
          const response = await doFetch(url, { signal: AbortSignal.timeout(EVALUATOR.HEARTBEAT_TIMEOUT_MS) });
          await response.body?.cancel();
          run.heartbeat = response.ok ? 'sent' : 'failed';
          // Never the URL: it can carry the paging tool's token.
          if (!response.ok) logger.warn('observability.heartbeat_failed', { status: response.status });
        } catch (error) {
          run.heartbeat = 'failed';
          logger.warn('observability.heartbeat_failed', {
            error_name: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    } catch (error) {
      logger.error('observability.evaluator_failed', { error });
    }
    return run;
  };

  return {
    runOnce,
    async stop() {
      // Give the lease up, so another copy takes over at its next run rather than after LEASE_MS.
      try {
        await withPlatform(db, (tx) =>
          platformDb<ObservabilityTables>(tx)
            .updateTable('observability_evaluator')
            .set({ lease_expires_at: services.now() })
            .where('holder', '=', copyId)
            .execute(),
        );
      } catch (error) {
        logger.warn('observability.evaluator_release_failed', { error });
      }
    },
  };
}
