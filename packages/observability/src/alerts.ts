// Alert states (`observability_alerts`) and the pages they owe (design 13.4 "Paging and response";
// docs/briefs QUESTIONS.md Q31). An alert fires when its condition turns true and resolves once the
// condition has been false for RESOLVE_AFTER_MS in a row. A page goes out when it fires and when it
// resolves, under a subject that stays the same for one alert, so a paging tool can group them. A page
// that couldn't be sent is owed until it is.

import type { Mail } from '@devresponse/voice-contracts';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { type AlertCondition, type AlertRule, RESOLVE_AFTER_MS } from './rules.ts';
import type { ObservabilityTables } from './tables.ts';

type Db = Kysely<VoiceDatabase>;

/** A page owed: an alert that fired or resolved, whose page hasn't gone out. */
export interface OwedPage {
  key: string;
  kind: 'fired' | 'resolved';
  rule: string;
  summary: string;
  runbook: string;
  firedAt: Date;
  resolvedAt: Date | null;
}

/** An alert as `observability_alerts` holds it. */
export interface AlertState {
  key: string;
  rule: string;
  firing: boolean;
  firedAt: Date;
  falseSince: Date | null;
  resolvedAt: Date | null;
  summary: string;
  runbook: string;
}

/**
 * Applies one rule's conditions at `now`, in one platform transaction: an alert whose condition is
 * true fires (again, if it had resolved); a firing alert whose condition is false, or which the rule
 * no longer names, resolves once false for RESOLVE_AFTER_MS. Returns the keys firing after this run.
 */
export async function applyConditions(
  db: Db,
  rule: AlertRule,
  conditions: readonly AlertCondition[],
  now: Date,
): Promise<string[]> {
  return withPlatform(db, async (tx) => {
    const q = platformDb<ObservabilityTables>(tx);
    const rows = await q.selectFrom('observability_alerts').selectAll().where('rule', '=', rule.name).execute();
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const seen = new Set<string>();
    const firing: string[] = [];
    for (const condition of conditions) {
      seen.add(condition.key);
      const row = byKey.get(condition.key);
      const runbook = condition.runbook ?? rule.runbook;
      if (condition.firing) {
        firing.push(condition.key);
        if (row === undefined) {
          await q
            .insertInto('observability_alerts')
            .values({
              key: condition.key,
              rule: rule.name,
              firing: true,
              fired_at: now,
              summary: condition.summary,
              runbook,
            })
            .execute();
        } else if (!row.firing) {
          await q
            .updateTable('observability_alerts')
            .set({
              firing: true,
              fired_at: now,
              false_since: null,
              resolved_at: null,
              fired_page_sent_at: null,
              resolved_page_sent_at: null,
              summary: condition.summary,
              runbook,
            })
            .where('key', '=', condition.key)
            .execute();
        } else {
          // Still firing: keep when it fired; the summary says how it stands now.
          await q
            .updateTable('observability_alerts')
            .set({ false_since: null, summary: condition.summary, runbook })
            .where('key', '=', condition.key)
            .execute();
        }
      } else if (row?.firing === true) {
        await settle(q, row.key, row.false_since, now);
      }
    }
    for (const row of rows) {
      if (row.firing && !seen.has(row.key)) await settle(q, row.key, row.false_since, now);
    }
    return firing.sort();
  });
}

/** A firing alert whose condition is false: starts or continues the quiet period, and resolves it after. */
async function settle(
  q: ReturnType<typeof platformDb<ObservabilityTables>>,
  key: string,
  falseSince: Date | null,
  now: Date,
): Promise<void> {
  if (falseSince === null) {
    await q.updateTable('observability_alerts').set({ false_since: now }).where('key', '=', key).execute();
    return;
  }
  if (now.getTime() - falseSince.getTime() >= RESOLVE_AFTER_MS) {
    await q
      .updateTable('observability_alerts')
      .set({ firing: false, resolved_at: now })
      .where('key', '=', key)
      .execute();
  }
}

/** The pages owed, oldest first: each fired page before its resolved page. */
export async function owedPages(db: Db): Promise<OwedPage[]> {
  const rows = await withPlatform(db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .selectFrom('observability_alerts')
      .selectAll()
      .where((eb) =>
        eb.or([
          eb('fired_page_sent_at', 'is', null),
          eb.and([eb('resolved_at', 'is not', null), eb('resolved_page_sent_at', 'is', null)]),
        ]),
      )
      .orderBy('fired_at')
      .orderBy('key')
      .execute(),
  );
  const pages: OwedPage[] = [];
  for (const row of rows) {
    const base = {
      key: row.key,
      rule: row.rule,
      summary: row.summary,
      runbook: row.runbook,
      firedAt: row.fired_at,
      resolvedAt: row.resolved_at,
    };
    if (row.fired_page_sent_at === null) pages.push({ ...base, kind: 'fired' });
    if (row.resolved_at !== null && row.resolved_page_sent_at === null) pages.push({ ...base, kind: 'resolved' });
  }
  return pages;
}

/** Records that a page went out. */
export async function markPageSent(db: Db, page: OwedPage, at: Date): Promise<void> {
  await withPlatform(db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .updateTable('observability_alerts')
      .set(page.kind === 'fired' ? { fired_page_sent_at: at } : { resolved_page_sent_at: at })
      .where('key', '=', page.key)
      .where('fired_at', '=', page.firedAt)
      .execute(),
  );
}

/** Every alert's state, firing first (the digest and tests). */
export async function readAlerts(db: Db): Promise<AlertState[]> {
  const rows = await withPlatform(db, (tx) =>
    platformDb<ObservabilityTables>(tx)
      .selectFrom('observability_alerts')
      .selectAll()
      .orderBy('firing', 'desc')
      .orderBy('key')
      .execute(),
  );
  return rows.map((row) => ({
    key: row.key,
    rule: row.rule,
    firing: row.firing,
    firedAt: row.fired_at,
    falseSince: row.false_since,
    resolvedAt: row.resolved_at,
    summary: row.summary,
    runbook: row.runbook,
  }));
}

/** The subject of every page of one alert: the same when it fires and when it resolves. */
export function pageSubject(key: string): string {
  return `[DevResponse Voice] ${key}`;
}

/** A page as an email (docs/briefs QUESTIONS.md Q31): what fired, since when, which runbook. */
export function pageMail(page: OwedPage, to: readonly string[]): Mail {
  const lines =
    page.kind === 'fired'
      ? [
          `FIRING since ${page.firedAt.toISOString()}`,
          '',
          page.summary,
          '',
          `Runbook: ${page.runbook}`,
          `Rule: ${page.rule}`,
        ]
      : [
          `RESOLVED at ${page.resolvedAt?.toISOString() ?? ''} (fired ${page.firedAt.toISOString()})`,
          '',
          `Last state: ${page.summary}`,
          '',
          `Runbook: ${page.runbook}`,
          `Rule: ${page.rule}`,
        ];
  return {
    to: [...to],
    subject: pageSubject(page.key),
    text: `${lines.join('\n')}\n`,
    tag: 'ops.page',
    idempotencyKey: `ops.page:${page.key}:${page.firedAt.getTime()}:${page.kind}`,
  };
}
