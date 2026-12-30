// `GET /v1/usage` and `GET /v1/audit` (design 10.4 "Usage", "Audit"; 12). Usage is summed per kind,
// vendor and payer over one calendar month in the organization's time zone. The audit log shows the
// organization's own requests and the operator's on it: staff acting as the organization
// (`DR-Act-As`) and `/v1/ops` requests that named it (audit-log.ts). Usage is the billing module's
// `billing.usage`, read in a nested `inModule(tx, 'billing', …)` (`usageLines`; README.md "Other
// modules' tables"); the audit log is core's.

import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { type AnyTransaction, type CoreAuditLogTable, inModule } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { core } from './db.ts';

/** The kinds of usage the API shows (api-kit UsageKindSchema). */
export type UsageKind =
  | 'voice_in_seconds'
  | 'voice_out_seconds'
  | 'transfers'
  | 'sms'
  | 'sms_in'
  | 'ai_chat_replies'
  | 'ai_email_replies'
  | 'ai_text_replies'
  | 'instant_answers'
  | 'emails'
  | 'emails_received'
  | 'amd'
  | 'product_work';

/**
 * `billing.usage.kind` as the API names it: `sms_segments` is the API's `sms`, as the usage table
 * called it before the split, and `sms_in_segments` its `sms_in`. `mms`, which nothing counts, has no
 * name in the API and is left out of `/v1/usage` and `/v1/ops/usage` (README.md).
 */
export const API_USAGE_KIND = sql<UsageKind>`case kind when 'sms_segments' then 'sms' when 'sms_in_segments' then 'sms_in' else kind end`;
export const API_KINDS = [
  'voice_in_seconds',
  'voice_out_seconds',
  'transfers',
  'sms_segments',
  'sms_in_segments',
  'ai_chat_replies',
  'ai_email_replies',
  'ai_text_replies',
  'instant_answers',
  'emails',
  'emails_received',
  'amd',
  'product_work',
];

/**
 * A kind's sum: never below 0, which a correction made in the month after the text it corrects could
 * otherwise leave.
 */
export const USED = sql<string>`greatest(sum(quantity), 0)`;

/** The month `now` falls in, in `timeZone`, as YYYY-MM. */
export function monthAt(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  return `${year}-${month}`;
}

export interface UsageLine {
  kind: UsageKind;
  vendor: string;
  paid_by: 'deployment' | 'org';
  quantity: number;
}

/**
 * Usage per kind, vendor and payer in `period`, a month in `timeZone`: in an organization's transaction
 * its own, in a platform one every organization's or `orgId`'s. Read as the billing module.
 */
export async function usageLines(
  tx: AnyTransaction,
  options: { period: string; timeZone: string; orgId?: string | undefined },
): Promise<UsageLine[]> {
  const month = Number(options.period.slice(5, 7));
  if (month < 1 || month > 12) throw new DomainError('invalid_input', 'The period is a month, YYYY-MM.');
  const start = sql<Date>`(${`${options.period}-01`}::timestamp at time zone ${options.timeZone})`;
  const end = sql<Date>`((${`${options.period}-01`}::timestamp + interval '1 month') at time zone ${options.timeZone})`;
  const rows = await inModule(tx, 'billing', (db) => {
    let query = db
      .selectFrom('billing.usage')
      .select(API_USAGE_KIND.as('kind'))
      .select(['vendor', 'paid_by'])
      .select(USED.as('quantity'))
      .where('kind', 'in', API_KINDS)
      .where('at', '>=', start)
      .where('at', '<', end)
      .groupBy([API_USAGE_KIND, 'vendor', 'paid_by'])
      .orderBy(API_USAGE_KIND)
      .orderBy('vendor')
      .orderBy('paid_by');
    if (options.orgId !== undefined) query = query.where('org_id', '=', options.orgId);
    return query.execute();
  });
  return rows.map((row) => ({
    kind: row.kind as UsageKind,
    vendor: row.vendor,
    paid_by: row.paid_by as UsageLine['paid_by'],
    quantity: Number(row.quantity),
  }));
}

export async function orgTimeZone(tx: OrgTransaction): Promise<string> {
  const row = await core(tx, (db) =>
    db.selectFrom('core.orgs').select('timezone').where('id', '=', tx.orgId).executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for this organization.');
  return row.timezone;
}

export type AuditLogRow = Selectable<CoreAuditLogTable>;

/** The operator's requests: acting as the organization, or through `/v1/ops`. */
function byOperator(row: Pick<AuditLogRow, 'act_as' | 'route'>): boolean {
  return row.act_as || row.route.startsWith('/v1/ops');
}

/** An audit row as the API shows it (AuditEntrySchema; QUESTIONS.md Q26). */
export function auditJson(row: AuditLogRow) {
  return {
    id: String(row.id),
    at: row.at.toISOString(),
    user_id: row.actor,
    source: row.actor_source,
    operator: byOperator(row),
    action: `${row.method} ${row.route}`,
    method: row.method,
    path: row.route,
    target_id: row.target_id,
  };
}

/** A page of audit rows, newest first: an organization's own, or the operator's across organizations. */
export async function pageAudit(
  tx: AnyTransaction,
  filter: { operator?: boolean | undefined; orgId?: string | undefined; actor?: string | undefined },
  options: { limit: number; before?: string | undefined },
): Promise<{ items: AuditLogRow[]; next: string | null }> {
  const rows = await core(tx, (db) => {
    let query = db
      .selectFrom('core.audit_log')
      .selectAll()
      .orderBy('id', 'desc')
      .limit(options.limit + 1);
    if (filter.orgId !== undefined) query = query.where('org_id', '=', filter.orgId);
    if (filter.actor !== undefined) query = query.where('actor', '=', filter.actor);
    if (filter.operator !== undefined) {
      const operator = sql<boolean>`(act_as or route like '/v1/ops%')`;
      query = query.where(filter.operator ? operator : sql<boolean>`not ${operator}`);
    }
    if (options.before !== undefined) query = query.where('id', '<', options.before);
    return query.execute();
  });
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return { items, next: rows.length > options.limit && last !== undefined ? String(last.id) : null };
}
