// The operator's side of promo codes: campaigns, their codes, and who used them
// (docs/design/billing-design.md, section 4). What a campaign gives never changes; its end, its number of
// uses and whether it runs do.

import {
  BILLING_CREDITS,
  BILLING_PROMOS,
  type BillingPeriod,
  DomainError,
  MILLI_PER_CREDIT,
  type Money,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { Catalog } from '../catalog/catalog.ts';
import { DEFAULT_CURRENCY } from '../months.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import { countsAt, isCode, newCode, normalCode } from './codes.ts';
import {
  type CampaignRow,
  type CodeRow,
  covers,
  lessDiscount,
  type PromoKind,
  type PromoTerms,
  type RedemptionRow,
  saleDiscount,
} from './terms.ts';
import { termsView } from './views.ts';

interface Place {
  at: string;
  id: string;
}
interface PageOptions {
  limit: number;
  after?: Place | undefined;
}

export interface CampaignInput {
  name: string;
  kind: PromoKind;
  percentOff?: number | undefined;
  amountOff?: Money | undefined;
  payments?: number | undefined;
  plans?: string[] | undefined;
  periods?: BillingPeriod[] | undefined;
  credits?: number | undefined;
  days?: number | undefined;
  plan?: string | undefined;
  months?: number | undefined;
  newOnly: boolean;
  maxUses?: number | undefined;
  usesPerOrg: number;
  startsAt?: Date | undefined;
  endsAt?: Date | undefined;
  by: string;
}

const invalid = (detail: string): DomainError => new DomainError('invalid_input', detail);

/** The fields that belong to each kind, by the name the API gives them. */
const FIELDS: Readonly<Record<PromoKind, { needs: Array<keyof CampaignInput>; may: Array<keyof CampaignInput> }>> = {
  discount: { needs: [], may: ['percentOff', 'amountOff', 'payments', 'plans', 'periods'] },
  credits: { needs: ['credits', 'days'], may: [] },
  trial: { needs: ['days'], may: [] },
  plan: { needs: ['plan', 'months'], may: [] },
};
const NAMES = {
  percentOff: 'percent_off',
  amountOff: 'amount_off',
  payments: 'payments',
  plans: 'plans',
  periods: 'periods',
  credits: 'credits',
  days: 'days',
  plan: 'plan',
  months: 'months',
} as const;

function checkedTerms(catalog: Catalog, input: CampaignInput): PromoTerms {
  const { needs, may } = FIELDS[input.kind];
  for (const field of Object.keys(NAMES) as Array<keyof typeof NAMES>) {
    const given = input[field] !== undefined;
    if (needs.includes(field) && !given) throw invalid(`A code of the kind ${input.kind} needs ${NAMES[field]}.`);
    if (given && !needs.includes(field) && !may.includes(field)) {
      throw invalid(`A code of the kind ${input.kind} has no ${NAMES[field]}.`);
    }
  }
  for (const key of [...(input.plans ?? []), ...(input.plan === undefined ? [] : [input.plan])]) {
    const plan = catalog.onSale(key);
    if (plan === undefined || plan.agreed || plan.key === catalog.free.key) {
      throw invalid(`${key} is no plan that is on sale.`);
    }
  }
  if ((input.credits ?? 0) * input.usesPerOrg > BILLING_CREDITS.GIFT_ALONE_CREDITS) {
    // More is a gift, which a second operator approves.
    throw invalid(
      `A campaign gives one organization at most ${BILLING_CREDITS.GIFT_ALONE_CREDITS} credits, all its uses together.`,
    );
  }
  if (input.kind === 'trial') {
    const usual = catalog.file.trial.days;
    const most = BILLING_PROMOS.MOST_TRIAL_DAYS;
    const days = input.days ?? 0;
    if (days <= usual || days > most) {
      throw invalid(`A trial has ${usual} days without a code: give it more, and ${most} at most.`);
    }
  }
  const terms: PromoTerms = {
    name: input.name,
    kind: input.kind,
    percent_off: input.percentOff ?? null,
    amount_off_minor: input.amountOff === undefined ? null : String(input.amountOff.amountMinor),
    currency: input.amountOff?.currency ?? null,
    payments: input.payments ?? null,
    plan_keys: input.plans ?? null,
    periods: input.periods ?? null,
    credits_milli: input.credits === undefined ? null : String(input.credits * MILLI_PER_CREDIT),
    days: input.days ?? null,
    plan_key: input.plan ?? null,
    months: input.months ?? null,
  };
  if (input.kind === 'discount') checkDiscount(catalog, terms);
  return terms;
}

/** A discount leaves something to pay, or nothing at all for a number of months. */
function checkDiscount(catalog: Catalog, terms: PromoTerms): void {
  if ((terms.percent_off === null) === (terms.amount_off_minor === null)) {
    throw invalid('A discount has either percent_off or amount_off.');
  }
  if (terms.percent_off === 100 && terms.payments === null) {
    throw invalid('All of the price can only be off for a number of payments. For a free plan, use the kind plan.');
  }
  const currency = terms.currency ?? DEFAULT_CURRENCY;
  const prices = catalog.prices.filter((one) => one.onSale && one.currency === currency && covers(terms, one));
  if (prices.length === 0) {
    throw invalid(
      'This discount goes with no price on sale. One for a number of payments goes with monthly prices only.',
    );
  }
  const discount = saleDiscount(terms, 'new', terms.payments);
  for (const { id, amountMinor } of prices) {
    const left = lessDiscount({ amountMinor, currency }, discount).amountMinor;
    if (left < BILLING_PROMOS.LEAST_PAYMENT_MINOR && terms.percent_off !== 100) {
      throw invalid(`This discount leaves too little of ${id} to pay.`);
    }
  }
}

export interface Uses {
  used: number;
  held: number;
}

const usesColumns = (now: Date) =>
  [
    sql<string>`count(*) filter (where r.status = 'used')`.as('used'),
    sql<string>`count(*) filter (where r.status = 'reserved' and ${countsAt(now)})`.as('held'),
  ] as const;

function campaignView(row: CampaignRow, uses: Uses, codes: number) {
  return {
    id: row.id,
    ...termsView(row),
    new_subscribers_only: row.new_only,
    max_uses: row.max_uses,
    uses_per_org: row.uses_per_org,
    uses,
    codes,
    starts_at: row.starts_at.toISOString(),
    ends_at: row.ends_at?.toISOString() ?? null,
    stopped_at: row.stopped_at?.toISOString() ?? null,
    created_by: row.created_by,
    created_at: row.created_at.toISOString(),
  };
}

async function usesOf(db: BillingTransaction, campaignId: string, now: Date): Promise<Uses> {
  const row = await db
    .selectFrom('billing.promo_redemptions as r')
    .select([...usesColumns(now)])
    .where('r.campaign_id', '=', campaignId)
    .executeTakeFirstOrThrow();
  return { used: Number(row.used), held: Number(row.held) };
}

async function withUses(db: BillingTransaction, row: CampaignRow, now: Date) {
  const codes = await db
    .selectFrom('billing.promo_codes')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('campaign_id', '=', row.id)
    .executeTakeFirstOrThrow();
  return campaignView(row, await usesOf(db, row.id, now), Number(codes.n));
}

export async function createCampaign(
  { db, catalog, now }: { db: Kysely<VoiceDatabase>; catalog: Catalog; now: Date },
  input: CampaignInput,
) {
  const terms = checkedTerms(catalog, input);
  const startsAt = input.startsAt ?? now;
  if (input.endsAt !== undefined && (input.endsAt <= startsAt || input.endsAt <= now)) {
    throw invalid('ends_at must be after starts_at, and not over yet.');
  }
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const row = await trx
        .insertInto('billing.promo_campaigns')
        .values({
          id: newPrefixedId('campaign', now.getTime()),
          ...terms,
          new_only: input.newOnly,
          max_uses: input.maxUses ?? null,
          uses_per_org: input.usesPerOrg,
          starts_at: startsAt,
          ends_at: input.endsAt ?? null,
          created_by: input.by,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return campaignView(row, { used: 0, held: 0 }, 0);
    }),
  );
}

/** Changes how long a campaign runs and how often its codes can be used, or stops it and starts it again. */
export async function changeCampaign(
  { db, now }: { db: Kysely<VoiceDatabase>; now: Date },
  id: string,
  change: { endsAt?: Date | null | undefined; maxUses?: number | null | undefined; stopped?: boolean | undefined },
) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const before = await campaignById(trx, id, true);
      const { endsAt, maxUses, stopped } = change;
      if (endsAt != null && endsAt <= before.starts_at) throw invalid('ends_at must be after starts_at.');
      const row = await trx
        .updateTable('billing.promo_campaigns')
        .set({
          ends_at: endsAt === undefined ? before.ends_at : endsAt,
          max_uses: maxUses === undefined ? before.max_uses : maxUses,
          stopped_at: stopped === undefined ? before.stopped_at : stopped ? (before.stopped_at ?? now) : null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return withUses(trx, row, now);
    }),
  );
}

async function campaignById(db: BillingTransaction, id: string, lock: boolean): Promise<CampaignRow> {
  const query = db.selectFrom('billing.promo_campaigns').selectAll().where('id', '=', id);
  const row = await (lock ? query.forUpdate() : query).executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', `There is no promo campaign ${id}.`);
  return row;
}

/** Rows newest first, one more than the page holds, as a page and where the next one starts. */
function pageOf<T extends { id: string; placed_at: string }, V>(rows: T[], limit: number, view: (row: T) => V) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(view),
    next: rows.length > limit && last !== undefined ? { at: last.placed_at, id: last.id } : null,
  };
}

export async function campaignsPage(db: Kysely<VoiceDatabase>, now: Date, { limit, after }: PageOptions) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      let query = trx
        .selectFrom('billing.promo_campaigns as c')
        .leftJoinLateral(
          (eb) =>
            eb
              .selectFrom('billing.promo_redemptions as r')
              .select([...usesColumns(now)])
              .whereRef('r.campaign_id', '=', 'c.id')
              .as('u'),
          (join) => join.onTrue(),
        )
        .selectAll('c')
        .select((eb) => [
          'u.used',
          'u.held',
          eb
            .selectFrom('billing.promo_codes as k')
            .select((one) => one.fn.countAll<string>().as('n'))
            .whereRef('k.campaign_id', '=', 'c.id')
            .as('codes'),
          sql<string>`c.created_at::text`.as('placed_at'),
        ])
        .orderBy('c.created_at', 'desc')
        .orderBy('c.id', 'desc')
        .limit(limit + 1);
      if (after !== undefined) {
        query = query.where(sql<boolean>`(c.created_at, c.id) < (${after.at}::timestamptz, ${after.id})`);
      }
      return pageOf(await query.execute(), limit, ({ used, held, codes, placed_at: _, ...row }) =>
        campaignView(row, { used: Number(used ?? 0), held: Number(held ?? 0) }, Number(codes ?? 0)),
      );
    }),
  );
}

// Codes -------------------------------------------------------------------------------------------------

function codeView(row: CodeRow, uses: Uses) {
  return {
    id: row.id,
    code: row.code,
    org_id: row.org_id,
    max_uses: row.max_uses,
    uses,
    disabled_at: row.disabled_at?.toISOString() ?? null,
    created_by: row.created_by,
    created_at: row.created_at.toISOString(),
  };
}

/** Adds one code as typed, or so many new ones that nobody can guess. */
export async function addCodes(
  { db, now }: { db: Kysely<VoiceDatabase>; now: Date },
  campaignId: string,
  input: {
    code?: string | undefined;
    count: number;
    orgId?: string | undefined;
    maxUses?: number | undefined;
    by: string;
  },
) {
  const typed = input.code === undefined ? undefined : normalCode(input.code);
  if (typed !== undefined && !isCode(typed)) throw invalid('A code has 6 to 32 letters and digits.');
  if (typed !== undefined && input.count !== 1) throw invalid('Pass either code or count.');
  const codes = typed === undefined ? Array.from({ length: input.count }, newCode) : [typed];
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      await campaignById(trx, campaignId, false);
      if (input.orgId !== undefined) {
        const org = await trx.selectFrom('core.orgs').select('id').where('id', '=', input.orgId).executeTakeFirst();
        if (org === undefined) throw new DomainError('not_found', `Voice has no organization ${input.orgId}.`);
      }
      const rows = await trx
        .insertInto('billing.promo_codes')
        .values(
          codes.map((code) => ({
            id: newPrefixedId('code', now.getTime()),
            campaign_id: campaignId,
            code,
            org_id: input.orgId ?? null,
            max_uses: input.maxUses ?? null,
            created_by: input.by,
            created_at: now,
          })),
        )
        .onConflict((oc) => oc.column('code').doNothing())
        .returningAll()
        .execute();
      if (rows.length !== codes.length) throw new DomainError('conflict', 'This code exists already. Choose another.');
      return rows.map((row) => codeView(row, { used: 0, held: 0 }));
    }),
  );
}

export async function codesPage(
  db: Kysely<VoiceDatabase>,
  now: Date,
  campaignId: string,
  { limit, after }: PageOptions,
) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      await campaignById(trx, campaignId, false);
      let query = trx
        .selectFrom('billing.promo_codes as k')
        .leftJoinLateral(
          (eb) =>
            eb
              .selectFrom('billing.promo_redemptions as r')
              .select([...usesColumns(now)])
              .whereRef('r.campaign_id', '=', 'k.campaign_id')
              .whereRef('r.code_id', '=', 'k.id')
              .as('u'),
          (join) => join.onTrue(),
        )
        .selectAll('k')
        .select(['u.used', 'u.held', sql<string>`k.created_at::text`.as('placed_at')])
        .where('k.campaign_id', '=', campaignId)
        .orderBy('k.created_at', 'desc')
        .orderBy('k.id', 'desc')
        .limit(limit + 1);
      if (after !== undefined) {
        query = query.where(sql<boolean>`(k.created_at, k.id) < (${after.at}::timestamptz, ${after.id})`);
      }
      return pageOf(await query.execute(), limit, ({ used, held, placed_at: _, ...row }) =>
        codeView(row, { used: Number(used ?? 0), held: Number(held ?? 0) }),
      );
    }),
  );
}

/** Switches one code off for good. What it gave already stays. */
export async function disableCode(
  { db, now }: { db: Kysely<VoiceDatabase>; now: Date },
  campaignId: string,
  codeId: string,
): Promise<void> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .updateTable('billing.promo_codes')
        .set({ disabled_at: sql<Date>`coalesce(disabled_at, ${now})` })
        .where('campaign_id', '=', campaignId)
        .where('id', '=', codeId)
        .returning('id')
        .executeTakeFirst(),
    ),
  );
  if (row === undefined) throw new DomainError('not_found', 'This campaign has no such code.');
}

// Who used them -----------------------------------------------------------------------------------------

function redemptionView(row: RedemptionRow & { org_name: string; code: string }) {
  return {
    id: row.id,
    org_id: row.org_id,
    org_name: row.org_name,
    code: row.code,
    status: row.status === 'used' ? ('used' as const) : ('held' as const),
    order_id: row.order_id,
    redeemed_by: row.redeemed_by,
    used_at: row.used_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  };
}

/** The uses of a campaign's codes, with the ones held for an open checkout. */
export async function redemptionsPage(
  db: Kysely<VoiceDatabase>,
  now: Date,
  campaignId: string,
  { limit, after }: PageOptions,
) {
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      await campaignById(trx, campaignId, false);
      let query = trx
        .selectFrom('billing.promo_redemptions as r')
        .innerJoin('core.orgs as o', 'o.id', 'r.org_id')
        .innerJoin('billing.promo_codes as k', 'k.id', 'r.code_id')
        .selectAll('r')
        .select(['o.name as org_name', 'k.code', sql<string>`r.created_at::text`.as('placed_at')])
        .where('r.campaign_id', '=', campaignId)
        .where(countsAt(now))
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(limit + 1);
      if (after !== undefined) {
        query = query.where(sql<boolean>`(r.created_at, r.id) < (${after.at}::timestamptz, ${after.id})`);
      }
      return pageOf(await query.execute(), limit, redemptionView);
    }),
  );
}
