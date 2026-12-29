// The database volume's page (design 13.4 "Detection"; docs/briefs/QUESTIONS.md Q44, decided by Yuri
// on 9 December 2026; contracts DATABASE_VOLUME). The Postgres image's backup loop reports what its
// volume holds every 10 minutes, with the volume's size (packages/db `volume_reports`). The page fires
// while the newest report of DATABASE_VOLUME.volume has a size, is no older than `staleAfterMs`, and
// holds `pageAtShare` of it or more; it resolves as every page does. With no size, no report or a
// stale one, nothing pages: a stopped Postgres can't report, and the paging tool's heartbeat check
// pages for it. The daily digest says which (`volumeDigestLine`).

import { DATABASE_VOLUME } from '@devresponse/voice-contracts';
import type { VolumeReport } from '@devresponse/voice-db';
import type { AlertCondition, AlertRule } from './rules.ts';

/** The runbook of the volume's page: W1-INFRA's, in infra/runbook.md. */
export const VOLUME_RUNBOOK = 'infra/runbook.md#the-database-is-full-134';

const MINUTE_MS = 60_000;
const GB = 1_000_000_000;

function size(bytes: number): string {
  return bytes >= GB ? `${Number((bytes / GB).toFixed(1))} GB` : `${Number((bytes / 1_000_000).toFixed(1))} MB`;
}

function percent(share: number): string {
  return `${Math.floor(share * 100)}%`;
}

function since(ms: number): string {
  return ms >= 120 * MINUTE_MS
    ? `${(ms / (60 * MINUTE_MS)).toFixed(1)} hours`
    : `${Math.round(ms / MINUTE_MS)} minutes`;
}

/** The volume's newest report, or undefined. */
function newest(reports: readonly VolumeReport[]): VolumeReport | undefined {
  return reports.find((report) => report.volume === DATABASE_VOLUME.volume);
}

/** What the volume's page reads, in one condition (key `volume:<volume>`). */
export function volumeCondition(reports: readonly VolumeReport[]): AlertCondition {
  const key = `volume:${DATABASE_VOLUME.volume}`;
  const report = newest(reports);
  const line = volumeDigestLine(reports);
  if (report === undefined || report.sizeBytes === null || report.sizeBytes <= 0) {
    return { key, firing: false, summary: line };
  }
  if (report.sinceMs > DATABASE_VOLUME.staleAfterMs) return { key, firing: false, summary: line };
  const share = report.usedBytes / report.sizeBytes;
  const firing = share >= DATABASE_VOLUME.pageAtShare;
  return {
    key,
    firing,
    summary: firing
      ? `The ${DATABASE_VOLUME.volume} volume holds ${size(report.usedBytes)} of ${size(report.sizeBytes)} (${percent(share)}), at or past the page at ${percent(DATABASE_VOLUME.pageAtShare)}; reported ${since(report.sinceMs)} ago, at ${report.reportedAt.toISOString()}.`
      : line,
  };
}

/** The digest's line about the volume: its share, or why nothing can page. */
export function volumeDigestLine(reports: readonly VolumeReport[]): string {
  const name = `Database volume (${DATABASE_VOLUME.volume})`;
  const report = newest(reports);
  if (report === undefined) return `${name}: no report yet (the Postgres backup loop reports every 10 minutes)`;
  if (report.sinceMs > DATABASE_VOLUME.staleAfterMs) {
    return `${name}: no report for ${since(report.sinceMs)}, so it can't page (the Postgres backup loop reports every 10 minutes)`;
  }
  if (report.sizeBytes === null || report.sizeBytes <= 0) {
    return `${name}: no size set (VOICE_VOLUME_BYTES), so it can't page; it holds ${size(report.usedBytes)}`;
  }
  return `${name}: at ${percent(report.usedBytes / report.sizeBytes)} of ${size(report.sizeBytes)} (pages at ${percent(DATABASE_VOLUME.pageAtShare)})`;
}

/** The database volume at 80% of its size or more. Pages. */
export const volumeRule: AlertRule = {
  name: 'database_volume',
  source: `ops.volume_reports (packages/db readVolumeReports): the newest report of ${DATABASE_VOLUME.volume}`,
  delivery: 'page',
  runbook: VOLUME_RUNBOOK,
  evaluate(context) {
    return [volumeCondition(context.volumes)];
  },
};
