// `GET /v1/usage` and `GET /v1/audit` (design 10.4 "Usage", "Audit"; 12). Usage is summed per kind,
// vendor and payer over one calendar month in the organization's time zone. The audit log shows the
// organization's own requests and the operator's on it: staff acting as the organization
// (`DR-Act-As`) and `/v1/ops` requests that named it (audit-log.ts).

import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { type AuditLogTable, orgDb, type UsageTable } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';

/** The month `now` falls in, in `timeZone`, as YYYY-MM. */
export function monthAt(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value ?? '';
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  return `${year}-${month}`;
}

export interface UsageLine {
  kind: UsageTable['kind'];
  vendor: string;
  paid_by: UsageTable['paid_by'];
  quantity: number;
}

/**
 * Usage per kind, vendor and payer in `period`, a month in `timeZone`, over any query builder: an
 * organization's own, or the operator's for one organization (`/v1/ops/usage`).
 */
export async function usageLines(
  // biome-ignore lint/suspicious/noExplicitAny: orgDb and platformDb are both Kysely<VoiceDatabase> under different brands.
  db: Kysely<any>,
  options: { period: string; timeZone: string; orgId?: string | undefined },
): Promise<UsageLine[]> {
  const month = Number(options.period.slice(5, 7));
  if (month < 1 || month > 12) throw new DomainError('invalid_input', 'The period is a month, YYYY-MM.');
  const start = sql<Date>`(${`${options.period}-01`}::timestamp at time zone ${options.timeZone})`;
  const end = sql<Date>`((${`${options.period}-01`}::timestamp + interval '1 month') at time zone ${options.timeZone})`;
  let query = db
    .selectFrom('usage')
    .select(['kind', 'vendor', 'paid_by'])
    .select((eb) => eb.fn.sum<string>('quantity').as('quantity'))
    .where('at', '>=', start)
    .where('at', '<', end)
    .groupBy(['kind', 'vendor', 'paid_by'])
    .orderBy('kind')
    .orderBy('vendor')
    .orderBy('paid_by');
  if (options.orgId !== undefined) query = query.where('org_id', '=', options.orgId);
  const rows = await query.execute();
  return rows.map((row) => ({
    kind: row.kind,
    vendor: row.vendor,
    paid_by: row.paid_by,
    quantity: Number(row.quantity),
  }));
}

export async function orgTimeZone(tx: OrgTransaction): Promise<string> {
  const row = await orgDb(tx).selectFrom('orgs').select('timezone').executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for this organization.');
  return row.timezone;
}

export type AuditLogRow = Selectable<AuditLogTable>;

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

/** A page of audit rows, newest first, over any query builder. */
export async function pageAudit(
  // biome-ignore lint/suspicious/noExplicitAny: orgDb and platformDb are both Kysely<VoiceDatabase> under different brands.
  db: Kysely<any>,
  filter: { operator?: boolean | undefined; orgId?: string | undefined; actor?: string | undefined },
  options: { limit: number; before?: string | undefined },
): Promise<{ items: AuditLogRow[]; next: string | null }> {
  let query = db
    .selectFrom('audit_log')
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
  const rows = (await query.execute()) as AuditLogRow[];
  const items = rows.slice(0, options.limit);
  const last = items.at(-1);
  return { items, next: rows.length > options.limit && last !== undefined ? String(last.id) : null };
}
