// `/v1/org` (design 10.4 "Organization"): the organization's Voice settings, read and changed in its
// own transaction. Only the settings columns are written (`voice_app`'s column grants, packages/db
// SCHEMA.md `orgs`). The outbound settings may only narrow the design's defaults (contracts Q119,
// Q120): a wider one is refused, never stored. Retention is days for recordings and years for
// transcripts in the API, days in both columns; null keeps the default (12; RETENTION_DEFAULTS).

import {
  CALLING_WINDOWS,
  DomainError,
  type OrgTransaction,
  OUTBOUND_CAPS,
  RETENTION_DEFAULTS,
} from '@devresponse/voice-contracts';
import { type OrgsTable, orgDb } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';

export type OrgRow = Selectable<OrgsTable>;

/** Days in a year of retention, as stored (docs/briefs/W1-API.md "/v1/org"). */
export const DAYS_PER_RETENTION_YEAR = 365;
/** The default outbound share, in percent (OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO). */
const DEFAULT_MINUTES_PERCENT = OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO * 100;

interface Hours {
  start: string;
  end: string;
}
type StoredWindow = { weekdays: Hours | null; weekends: Hours | null };

const L3_WEEKDAYS: Hours = { start: CALLING_WINDOWS.WEEKDAY_START, end: CALLING_WINDOWS.WEEKDAY_END };
const L3_WEEKENDS: Hours = { start: CALLING_WINDOWS.WEEKEND_START, end: CALLING_WINDOWS.WEEKEND_END };

/**
 * One half of the window as the API shows it. A half the column holds as null ("no calls", which the
 * API can't set) is shown as an empty window, start equal to end (QUESTIONS.md Q6).
 */
function shownHours(stored: StoredWindow | null, half: 'weekdays' | 'weekends'): Hours {
  const fallback = half === 'weekdays' ? L3_WEEKDAYS : L3_WEEKENDS;
  if (stored === null) return fallback;
  const hours = stored[half];
  return hours ?? { start: fallback.start, end: fallback.start };
}

export interface OrgJsonExtras {
  /** Outbound is on: the terms are accepted and the operator allows it. */
  outboundEnabled: boolean;
}

/** The organization as `/v1/org` shows it (OrgSchema). */
export function orgJson(row: OrgRow, extras: OrgJsonExtras) {
  const weekdays = shownHours(row.outbound_window, 'weekdays');
  const weekends = shownHours(row.outbound_window, 'weekends');
  return {
    id: row.id,
    name: row.name,
    timezone: row.timezone,
    locale: row.locale,
    outbound: {
      enabled: extras.outboundEnabled,
      window: {
        weekday_start: weekdays.start,
        weekday_end: weekdays.end,
        weekend_start: weekends.start,
        weekend_end: weekends.end,
      },
      caps: {
        calls_at_once: row.outbound_calls_at_once ?? OUTBOUND_CAPS.ORG_CALLS_AT_ONCE,
        calls_per_day: row.outbound_calls_per_day ?? OUTBOUND_CAPS.ORG_CALLS_PER_DAY,
        share_of_included_minutes: (row.outbound_minutes_percent ?? DEFAULT_MINUTES_PERCENT) / 100,
      },
      voicemail: { leave_message: row.outbound_leave_voicemail },
      route_order: row.outbound_route_order ?? [],
      auto_callback: row.auto_callback,
    },
    backup_number: row.backup_number,
    safety_net_mode: row.safety_net_mode,
    retention: {
      recordings_days: row.recording_retention_days ?? RETENTION_DEFAULTS.RECORDINGS_DAYS,
      transcripts_years:
        row.transcript_retention_days === null
          ? RETENTION_DEFAULTS.TRANSCRIPTS_YEARS
          : Math.max(1, Math.round(row.transcript_retention_days / DAYS_PER_RETENTION_YEAR)),
    },
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** `PATCH /v1/org`'s body (OrgPatchSchema). */
export interface OrgPatch {
  timezone?: string | undefined;
  locale?: string | undefined;
  outbound?:
    | {
        window?: Partial<Record<'weekday_start' | 'weekday_end' | 'weekend_start' | 'weekend_end', string>> | undefined;
        caps?: Partial<Record<'calls_at_once' | 'calls_per_day' | 'share_of_included_minutes', number>> | undefined;
        voicemail?: { leave_message: boolean } | undefined;
        route_order?: string[] | undefined;
        auto_callback?: boolean | undefined;
      }
    | undefined;
  backup_number?: string | null | undefined;
  safety_net_mode?: 'forward' | 'voicemail' | 'message' | undefined;
  retention?: { recordings_days?: number | undefined; transcripts_years?: number | undefined } | undefined;
}

/** The settings columns `PATCH /v1/org` may write. */
export interface OrgSettingsChanges {
  timezone?: string;
  locale?: string;
  backup_number?: string | null;
  safety_net_mode?: 'forward' | 'voicemail' | 'message';
  recording_retention_days?: number;
  transcript_retention_days?: number;
  // The outbound settings (contracts Q252, Q119, Q120).
  outbound_window?: string;
  outbound_calls_at_once?: number;
  outbound_calls_per_day?: number;
  outbound_minutes_percent?: number;
  outbound_leave_voicemail?: boolean;
  outbound_route_order?: string[];
  auto_callback?: boolean;
}

/** The columns that are outbound settings, which staff under `DR-Act-As` may not change (contracts Q242). */
export const OUTBOUND_SETTING_COLUMNS = [
  'outbound_window',
  'outbound_calls_at_once',
  'outbound_calls_per_day',
  'outbound_minutes_percent',
  'outbound_leave_voicemail',
  'outbound_route_order',
  'auto_callback',
] as const satisfies ReadonlyArray<keyof OrgSettingsChanges>;

function invalid(message: string): DomainError {
  return new DomainError('invalid_input', message);
}

function checkHours(half: string, hours: Hours, law: Hours): void {
  if (hours.start >= hours.end) throw invalid(`outbound.window: the ${half} start must be before its end.`);
  if (hours.start < law.start || hours.end > law.end) {
    throw invalid(
      `outbound.window: the ${half} window may only narrow the law's, ${law.start} to ${law.end} in the callee's time (L-3).`,
    );
  }
}

/** The columns a patch writes, checked; throws `invalid_input` for a setting the design refuses. */
export function settingsChanges(row: OrgRow, patch: OrgPatch): OrgSettingsChanges {
  const changes: OrgSettingsChanges = {};
  if (patch.timezone !== undefined) changes.timezone = patch.timezone;
  if (patch.locale !== undefined) changes.locale = patch.locale;
  if (patch.backup_number !== undefined) changes.backup_number = patch.backup_number;
  if (patch.safety_net_mode !== undefined) changes.safety_net_mode = patch.safety_net_mode;
  const mode = changes.safety_net_mode ?? row.safety_net_mode;
  const backup = changes.backup_number === undefined ? row.backup_number : changes.backup_number;
  if (mode === 'forward' && backup === null) {
    throw invalid('safety_net_mode forward needs a backup_number to forward to (9.1).');
  }

  const retention = patch.retention;
  if (retention?.recordings_days !== undefined) changes.recording_retention_days = retention.recordings_days;
  if (retention?.transcripts_years !== undefined) {
    changes.transcript_retention_days = retention.transcripts_years * DAYS_PER_RETENTION_YEAR;
  }

  const outbound = patch.outbound;
  if (outbound === undefined) return changes;
  if (outbound.window !== undefined) {
    const current = orgJson(row, { outboundEnabled: false }).outbound.window;
    const merged = { ...current, ...outbound.window };
    const weekdays = { start: merged.weekday_start, end: merged.weekday_end };
    const weekends = { start: merged.weekend_start, end: merged.weekend_end };
    checkHours('weekday', weekdays, L3_WEEKDAYS);
    checkHours('weekend', weekends, L3_WEEKENDS);
    changes.outbound_window = JSON.stringify({ weekdays, weekends });
  }
  const caps = outbound.caps;
  if (caps?.calls_at_once !== undefined) {
    if (caps.calls_at_once > OUTBOUND_CAPS.ORG_CALLS_AT_ONCE) {
      throw invalid(
        `outbound.caps.calls_at_once may only lower the default, ${OUTBOUND_CAPS.ORG_CALLS_AT_ONCE} (11.2).`,
      );
    }
    changes.outbound_calls_at_once = caps.calls_at_once;
  }
  if (caps?.calls_per_day !== undefined) {
    if (caps.calls_per_day > OUTBOUND_CAPS.ORG_CALLS_PER_DAY) {
      throw invalid(
        `outbound.caps.calls_per_day may only lower the default, ${OUTBOUND_CAPS.ORG_CALLS_PER_DAY} (11.2).`,
      );
    }
    changes.outbound_calls_per_day = caps.calls_per_day;
  }
  if (caps?.share_of_included_minutes !== undefined) {
    if (caps.share_of_included_minutes > OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO) {
      throw invalid(
        `outbound.caps.share_of_included_minutes may only lower the default, ${OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO} (11.2).`,
      );
    }
    changes.outbound_minutes_percent = caps.share_of_included_minutes * 100;
  }
  if (outbound.voicemail !== undefined) changes.outbound_leave_voicemail = outbound.voicemail.leave_message;
  if (outbound.route_order !== undefined) {
    if (new Set(outbound.route_order).size !== outbound.route_order.length) {
      throw invalid('outbound.route_order names a route twice.');
    }
    changes.outbound_route_order = outbound.route_order;
  }
  if (outbound.auto_callback !== undefined) changes.auto_callback = outbound.auto_callback;
  return changes;
}

/**
 * Whether these columns change an outbound setting as the API shows it. A value equal to the one in
 * force, the default included, changes nothing (so a form that sends its fields back unchanged is no
 * change).
 */
export function changesOutbound(row: OrgRow, changes: OrgSettingsChanges): boolean {
  const next: OrgRow = { ...row };
  for (const column of OUTBOUND_SETTING_COLUMNS) {
    if (!(column in changes)) continue;
    if (column === 'outbound_window') next.outbound_window = JSON.parse(changes.outbound_window as string);
    else Object.assign(next, { [column]: changes[column] });
  }
  const shown = (r: OrgRow) => JSON.stringify(orgJson(r, { outboundEnabled: false }).outbound);
  return shown(next) !== shown(row);
}

/** The organization's own row, in its transaction. */
export async function readOrg(tx: OrgTransaction): Promise<OrgRow> {
  const row = await orgDb(tx).selectFrom('orgs').selectAll().where('id', '=', tx.orgId).executeTakeFirst();
  // The API kit only lets a token in for an organization; a missing row means Voice isn't enabled for it.
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for this organization.');
  return row;
}

/** Writes the checked settings columns and answers the row as changed. */
export async function writeSettings(tx: OrgTransaction, changes: OrgSettingsChanges): Promise<OrgRow> {
  if (Object.keys(changes).length === 0) return readOrg(tx);
  const row = await orgDb(tx)
    .updateTable('orgs')
    .set(changes)
    .where('id', '=', tx.orgId)
    .returningAll()
    .executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for this organization.');
  return row;
}
