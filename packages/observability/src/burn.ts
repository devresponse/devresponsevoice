// SLO burn rates (design 13.4 "Alerts on the burn rate of each SLO (fast burn pages, slow burn goes to
// the digest)"; docs/briefs QUESTIONS.md Q34). The multiwindow burn rates of Google's SRE workbook,
// for a month's budget: a burn rate is the share of bad events over a window divided by the share
// the SLO allows (`1 - target`), so 1 spends the budget in exactly a month.
//
//   page:   14.4 over the last hour and the last 5 minutes (2% of the budget in an hour),
//           or 6 over the last 6 hours and the last 30 minutes (5% in 6 hours);
//   digest: 1 over the last 3 days and the last 6 hours (10% in 3 days).
//
// A page also needs at least MIN_BAD_EVENTS_TO_PAGE bad events in its long window, so at the pilot's
// volume one failed call wakes nobody; an outage still pages through the probes. The numbers are
// here for Yuri to change.

import { SLOS, type SloSpec } from '@devresponse/voice-contracts';
import type { AlertCondition, AlertRule, EvaluationContext } from './rules.ts';
import { type SloEvents, sloEvents } from './slos.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** One pair of windows and the rate both must reach. */
export interface BurnWindow {
  /** Names the pair in summaries: `1h`, `6h`, `3d`. */
  name: string;
  rate: number;
  longMs: number;
  shortMs: number;
}

/** The burn-rate alerts (docs/briefs QUESTIONS.md Q34). */
export const BURN_ALERTS = {
  PAGE: [
    { name: '1h', rate: 14.4, longMs: HOUR_MS, shortMs: 5 * MINUTE_MS },
    { name: '6h', rate: 6, longMs: 6 * HOUR_MS, shortMs: 30 * MINUTE_MS },
  ] as readonly BurnWindow[],
  DIGEST: { name: '3d', rate: 1, longMs: 72 * HOUR_MS, shortMs: 6 * HOUR_MS } as BurnWindow,
  /** A page needs at least this many bad events in its long window. */
  MIN_BAD_EVENTS_TO_PAGE: 3,
} as const;

/** The runbook of a fast burn; each SLO has a section, `#<name>` with `_` as `-`. */
export const BURN_RUNBOOK = 'docs/runbooks/slo-fast-burn.md';

/** How fast `events` spend `slo`'s budget: 1 spends it in exactly its period; 0 with nothing counted. */
export function burnRate(slo: Pick<SloSpec, 'target'>, events: SloEvents): number {
  if (events.counted <= 0) return 0;
  const allowed = 1 - slo.target;
  const badShare = (events.counted - events.good) / events.counted;
  if (allowed <= 0) return badShare > 0 ? Number.POSITIVE_INFINITY : 0;
  return badShare / allowed;
}

/** One SLO's burn over one pair of windows. */
export interface BurnReading {
  slo: string;
  window: BurnWindow;
  long: SloEvents & { rate: number };
  short: SloEvents & { rate: number };
  /** Both rates reached (and, for a page, enough bad events). */
  burning: boolean;
}

/** Reads `slo` over `window`'s two windows, from the evaluator's series reader. */
export async function readBurn(
  context: Pick<EvaluationContext, 'series'>,
  slo: SloSpec,
  window: BurnWindow,
  minBad: number,
): Promise<BurnReading> {
  const [longSeries, shortSeries] = await Promise.all([
    context.series(window.longMs, [slo.metric]),
    context.series(window.shortMs, [slo.metric]),
  ]);
  const longEvents = sloEvents(slo, longSeries);
  const shortEvents = sloEvents(slo, shortSeries);
  const long = { ...longEvents, rate: burnRate(slo, longEvents) };
  const short = { ...shortEvents, rate: burnRate(slo, shortEvents) };
  const bad = long.counted - long.good;
  return {
    slo: slo.name,
    window,
    long,
    short,
    burning: long.rate >= window.rate && short.rate >= window.rate && bad >= minBad,
  };
}

function rate(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(1)}x` : 'infinite';
}

/** A burn reading in words: rates and counts only. */
export function burnSummary(reading: BurnReading): string {
  const { long, short, window } = reading;
  const longName = window.name;
  const shortName = window.shortMs >= HOUR_MS ? `${window.shortMs / HOUR_MS}h` : `${window.shortMs / MINUTE_MS} min`;
  return (
    `SLO ${reading.slo} burns its budget at ${rate(long.rate)} over the last ${longName} ` +
    `(${long.counted - long.good} bad of ${long.counted}) and ${rate(short.rate)} over the last ${shortName} ` +
    `(${short.counted - short.good} bad of ${short.counted}); the alert is at ${window.rate}x on both.`
  );
}

/** One SLO's page condition: firing when either page pair burns. */
export async function fastBurnCondition(context: EvaluationContext, slo: SloSpec): Promise<AlertCondition> {
  const readings: BurnReading[] = [];
  for (const window of BURN_ALERTS.PAGE) {
    readings.push(await readBurn(context, slo, window, BURN_ALERTS.MIN_BAD_EVENTS_TO_PAGE));
  }
  const burning = readings.filter((reading) => reading.burning);
  const shown = burning.length > 0 ? burning : readings;
  return {
    key: `burn:${slo.name}`,
    firing: burning.length > 0,
    runbook: `${BURN_RUNBOOK}#${slo.name.replaceAll('_', '-')}`,
    summary: `${shown.map(burnSummary).join(' ')} A page needs at least ${BURN_ALERTS.MIN_BAD_EVENTS_TO_PAGE} bad events in the long window.`,
  };
}

/** A fast burn of any SLO of 13.4. Pages. One alert per SLO. */
export const fastBurnRule: AlertRule = {
  name: 'slo_fast_burn',
  source: 'observability_metric_points: each SLO of the contracts over 1 h and 5 min, and 6 h and 30 min',
  delivery: 'page',
  runbook: BURN_RUNBOOK,
  async evaluate(context) {
    const conditions: AlertCondition[] = [];
    for (const slo of SLOS) conditions.push(await fastBurnCondition(context, slo));
    return conditions;
  },
};
