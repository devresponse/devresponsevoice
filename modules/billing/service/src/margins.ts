// What each organization brings in a calendar month (UTC) and what it costs us
// (docs/design/billing-design.md, section 4 "Margin check"; QUESTIONS.md Q32). An estimate for operators:
// the uses are counted exactly, and each unit costs what BILLING_UNIT_COSTS says. The month that runs is
// counted up to now, both sides alike.

import type { Services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgId } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { env, type UnitCostName, type UnitCosts } from './env.ts';
import { scoped } from './tables.ts';

/** Everything is sold in Canadian dollars, and the costs are given in them. */
const CURRENCY = 'CAD';

/**
 * What a unit of each kind of use costs: a use on the customer's own account costs us nothing, and what
 * another product paid for its own work isn't known here.
 */
const COST_OF: Readonly<Record<string, { name: UnitCostName; per: number }>> = {
  voice_in_seconds: { name: 'voice_in_minute', per: 60 },
  voice_out_seconds: { name: 'voice_out_minute', per: 60 },
  transfers: { name: 'transfer', per: 1 },
  sms_segments: { name: 'text_sent', per: 1 },
  sms_in_segments: { name: 'text_received', per: 1 },
  ai_chat_replies: { name: 'ai_reply', per: 1 },
  ai_email_replies: { name: 'ai_reply', per: 1 },
  ai_text_replies: { name: 'ai_reply', per: 1 },
  emails: { name: 'email', per: 1 },
  emails_received: { name: 'email', per: 1 },
};

const unitCosts = new WeakMap<Services, UnitCosts>();

/** Sets the costs for one `Services` (tests). Without it, BILLING_UNIT_COSTS is read. */
export function useUnitCosts(services: Services, costs: UnitCosts): void {
  unitCosts.set(services, costs);
}

export const unitCostsOf = (services: Services): UnitCosts | null =>
  unitCosts.get(services) ?? env.read().BILLING_UNIT_COSTS;

/** The month from `cycle`, its first day, or the one `now` is in. */
export function monthOf(cycle: string | undefined, now: Date): { cycle: string; start: Date; end: Date } {
  const day = cycle ?? `${now.toISOString().slice(0, 7)}-01`;
  if (!day.endsWith('-01')) throw new DomainError('invalid_input', "cycle is a month's first day, such as 2026-12-01.");
  const start = new Date(`${day}T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  return { cycle: day, start, end };
}

/** Every organization with revenue or costs in the month, the one that costs us the most first. */
export async function margins(
  db: Kysely<VoiceDatabase>,
  { cycle, costs, now }: { cycle?: string | undefined; costs: UnitCosts | null; now: Date },
) {
  if (costs === null) {
    throw new DomainError('unavailable', "BILLING_UNIT_COSTS isn't set on this server, so our costs aren't known.");
  }
  const month = monthOf(cycle, now);
  const until = new Date(Math.min(month.end.getTime(), now.getTime()));
  const { sales, uses, numbers, names } = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => ({
      // A payment for a period belongs to each day of it, any other to the day it was paid. What was paid
      // back, or lost to a dispute, never came.
      sales: await sql<{ org_id: OrgId; revenue: string; paid: string; payments: string }>`
        select i.org_id,
               sum(i.amount_minor * i.kept * case
                 when i.period_end is null then i.paid_now::int
                 else greatest(0, extract(epoch from least(i.period_end, ${until}) - greatest(i.period_start, ${month.start})))
                      / extract(epoch from i.period_end - i.period_start) end) as revenue,
               sum(case when i.paid_now then i.total else 0 end) as paid,
               count(*) filter (where i.paid_now) as payments
          from (select org_id, amount_minor, period_start, period_end, amount_minor + tax_minor as total,
                       paid_at >= ${month.start} and paid_at < ${until} as paid_now,
                       case when exists (select 1 from billing.disputes d
                                          where d.org_id = v.org_id and d.invoice_id = v.id and d.status = 'lost') then 0
                            else 1 - refunded_minor::numeric / (amount_minor + tax_minor) end as kept
                  from billing.invoices v
                 where status = 'paid' and currency = ${CURRENCY} and amount_minor + tax_minor > 0) i
         where i.paid_now or (i.period_start < ${until} and i.period_end > ${month.start})
         group by i.org_id`.execute(trx),
      uses: await sql<{ org_id: OrgId; kind: string; quantity: string }>`
        select org_id, kind, sum(quantity) as quantity from billing.usage
         where at >= ${month.start} and at < ${until} and paid_by = 'deployment'
         group by org_id, kind`.execute(trx),
      // In our own account at the phone company: a customer pays for the ones in theirs.
      numbers: await sql<{ org_id: OrgId; months: string }>`
        select org_id, sum(extract(epoch from least(coalesce(released_at, ${until}), ${until}) - greatest(created_at, ${month.start})))
                       / extract(epoch from ${month.end}::timestamptz - ${month.start}::timestamptz) as months
          from core.phone_numbers
         where credential_id like 'env:%' and created_at < ${until} and coalesce(released_at, ${until}) > ${month.start}
         group by org_id`.execute(trx),
      names: await trx.selectFrom('core.orgs').select(['id', 'name']).execute(),
    })),
  );
  const nameOf = new Map(names.map(({ id, name }) => [id as OrgId, name]));
  const orgs = new Map<OrgId, { revenue: number; cost: number }>();
  const add = (orgId: OrgId, revenue: number, cost: number) => {
    const sum = orgs.get(orgId) ?? { revenue: 0, cost: 0 };
    orgs.set(orgId, { revenue: sum.revenue + revenue, cost: sum.cost + cost });
  };
  for (const row of sales.rows) {
    const fees = (Number(row.paid) * costs.payment_percent) / 100 + Number(row.payments) * costs.payment_fixed;
    add(row.org_id, Number(row.revenue), fees);
  }
  for (const row of uses.rows) {
    const unit = COST_OF[row.kind];
    if (unit !== undefined) add(row.org_id, 0, (Number(row.quantity) / unit.per) * costs[unit.name]);
  }
  for (const row of numbers.rows) add(row.org_id, 0, Number(row.months) * costs.number_month);

  const money = (cents: number) => ({ amount_minor: cents, currency: CURRENCY });
  const rows = [...orgs].map(([orgId, { revenue, cost }]) => {
    const rounded = { revenue: Math.round(revenue), cost: Math.round(cost) };
    return { orgId, ...rounded, margin: rounded.revenue - rounded.cost };
  });
  rows.sort((a, b) => a.margin - b.margin || a.orgId.localeCompare(b.orgId));
  return {
    cycle: month.cycle,
    orgs: rows.map(({ orgId, revenue, cost, margin }) => ({
      org_id: orgId,
      org_name: nameOf.get(orgId) ?? orgId,
      revenue: money(revenue),
      cost: money(cost),
      margin: money(margin),
    })),
  };
}
