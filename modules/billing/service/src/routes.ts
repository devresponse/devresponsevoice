// Billing's API (design 14.6, as docs/design/billing-design.md changed it). The catalog's own route objects
// carry the schemas and the scopes; views.ts shapes the answers.
//
// /v1/billing: the tiers on offer, the account, its credits, months and history, and what the tier has.
// An operator reads them too, acting as the organization. Buying, changing and canceling a tier, the
// provider's page for cards, and invoices are payments/'s, and /hooks/billing/{provider} takes the
// provider's signed messages.
//
// /v1/ops/billing/accounts/{org}/managed (14.7; 14.3 Enterprise "Set by the operator"; contracts Q196,
// Q253):
// - PUT puts the organization on a managed plan with its allowances and call limit, or changes a
//   managed account's; the month and what it used stay, and its credits move by the difference, as with
//   changeManagedTerms. Turning a Free account managed gives it outbound `all` (14.3 Enterprise "All");
//   the operator's outbound switch is PATCH /v1/ops/orgs/{id}. A trial ends then; an organization on a
//   paid tier is refused (QUESTIONS.md Q11).
// - DELETE ends a managed plan: Free's terms and credits apply at once.
// Both take `If-Match` with the account's ETag (10.4 "Concurrency").
//
// /v1/ops/billing/accounts/{org}/credits: gifts of credits (gifts.ts).
//
// /v1/ops/billing/orders, /v1/ops/billing/invoices and /v1/ops/billing/accounts/{org}/end-plan: what an
// operator does about payments (payments/operator.ts and refunds.ts). /v1/ops/billing/catalog/* and
// /v1/ops/billing/provider: the catalog at the providers, and whether they answer (catalog/providers.ts).
//
// /v1/ops/billing/checks and /v1/ops/billing/findings: the nightly check (checks/).
// /v1/ops/billing/margins: what each organization brings and costs in a month (margins.ts).
//
// /v1/billing/trial and /v1/ops/billing/accounts/{org}/trial: the free trial (trials.ts).
//
// /v1/billing/auto-top-up: buying packs without anybody there (payments/top-ups.ts).
//
// /v1/billing/promo-codes and /v1/ops/billing/promo-campaigns: promo codes (promos/).

import {
  ApiProblem,
  assertIfMatch,
  billing,
  billingHook,
  createRouter,
  decodeCursor,
  encodeCursor,
  opsBilling,
  opsBillingChecks,
  opsPromos,
  type Services,
  services,
} from '@devresponse/voice-api-kit';
import {
  DomainError,
  type OrgTransaction,
  type ProviderMessage,
  type ProviderPage,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { checkCallLimit, checkManagedCredits, monthBrought, storedAllowances } from './account.ts';
import { accountsPage } from './accounts.ts';
import { type CatalogRun, ensureCatalog, lastCatalogRun } from './catalog/apply.ts';
import { providersNow, runCatalogEverywhere } from './catalog/providers.ts';
import { acceptFinding } from './checks/findings.ts';
import { checksView } from './checks/run.ts';
import { limitsOf } from './context.ts';
import { decideGift, giftsPage, giveCredits } from './gifts.ts';
import { type LedgerPosition, ledgerPage, monthsPage } from './history.ts';
import { nightlyCheckJob, paymentJob } from './jobs.ts';
import { margins, unitCostsOf } from './margins.ts';
import { cancelPlan, changePlan, previewChange } from './payments/changes.ts';
import { portal } from './payments/customers.ts';
import { asksRegion, isOpen, paymentDeps, paymentsOpen, returnPage, returnPagesOf } from './payments/deps.ts';
import { previewNumbers, setNumbers } from './payments/extra-numbers.ts';
import { invoicesPage } from './payments/invoices.ts';
import { storeMessages, workKey } from './payments/messages.ts';
import { leaveProvider, stayAtProvider } from './payments/moves.ts';
import { endPlanOf, opsInvoicesPage, ordersPage, type PagePosition, resolveOrder } from './payments/operator.ts';
import { checkout, orderView, selectOrder } from './payments/orders.ts';
import { refundInvoice, refundView } from './payments/refunds.ts';
import { liveSubscription } from './payments/subscriptions.ts';
import { setTopUp, topUpView } from './payments/top-ups.ts';
import { changeView, numbersView, subscriptionView } from './payments/views.ts';
import {
  addCodes,
  campaignsPage,
  changeCampaign,
  codesPage,
  createCampaign,
  disableCode,
  redemptionsPage,
} from './promos/campaigns.ts';
import { checkCode, redeemCode } from './promos/redeem.ts';
import { offerView } from './promos/views.ts';
import type { BillingLimitsService, LimitsSnapshot } from './service.ts';
import { scoped } from './tables.ts';
import { startTrial, trialState } from './trials.ts';
import {
  accountView,
  balanceView,
  credits,
  entitlementsView,
  lotView,
  opsAccountTag,
  opsAccountView,
  plansView,
  usageView,
} from './views.ts';

export const routes = createRouter();

// The organization's own ------------------------------------------------------------------------------

routes.openapi(billing.listBillingPlans, async (c) => {
  const limits = limitsOf(services(c));
  const snapshot = await withOrg(services(c).db, c.get('orgId'), (tx) => limits.snapshot(tx));
  return c.json(plansView(limits.catalog, snapshot, paymentsOpen(services(c).adapters)), 200);
});

routes.openapi(billing.getBillingAccount, async (c) => {
  return c.json(await withOrg(services(c).db, c.get('orgId'), (tx) => ownAccount(services(c), tx)), 200);
});

routes.openapi(billing.startTrial, async (c) => {
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const start = { by: c.get('caller').userId };
  return c.json(await startTrial({ db, limits }, c.get('orgId'), start, (tx) => ownAccount(services(c), tx)), 200);
});

/** The account as the organization's own routes show it. */
async function ownAccount(s: Services, tx: OrgTransaction) {
  const limits = limitsOf(s);
  const { snapshot, balance } = await limits.statement(tx);
  const state = await scoped(tx, (db) => trialState(db, tx.orgId, snapshot.account, snapshot.now));
  const autoTopUp = await topUpView(tx, limits.catalog, snapshot);
  return accountView(
    snapshot,
    balance,
    state,
    await subscriptionView(tx, limits.catalog, s.adapters),
    autoTopUp,
    asksRegion(s),
  );
}

// Buying ----------------------------------------------------------------------------------------------

const copied = (fields: ProviderPage['fields']) => (fields === null ? null : { ...fields });

routes.openapi(billing.checkout, async (c) => {
  const body = c.req.valid('json');
  const { order, url, fields } = await checkout(paymentDeps(services(c)), c.get('orgId'), {
    item: body.item,
    returnUrl: returnPage(returnPagesOf(services(c)), body.return_url),
    by: c.get('caller').userId,
    promoCode: body.promo_code,
    region: body.region,
  });
  return c.json({ order: orderView(order), url, fields: copied(fields) }, 200);
});

routes.openapi(billing.getBillingOrder, async (c) => {
  const { id } = c.req.valid('param');
  const orgId = c.get('orgId');
  const row = await withOrg(services(c).db, orgId, (tx) => scoped(tx, (db) => selectOrder(db, orgId, id)));
  if (row === undefined) throw new DomainError('not_found', 'This organization has no order with this id.');
  return c.json(orderView(row), 200);
});

routes.openapi(billing.checkPromoCode, async (c) => {
  const body = c.req.valid('json');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const ask = { code: body.code, item: body.item, by: c.get('caller').userId };
  const { campaign, firstPayment } = await checkCode({ db, limits }, c.get('orgId'), ask);
  return c.json(offerView(campaign, campaign.ends_at, firstPayment), 200);
});

routes.openapi(billing.redeemPromoCode, async (c) => {
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const use = { code: c.req.valid('json').code, by: c.get('caller').userId };
  const { redemption, answer } = await redeemCode({ db, limits }, c.get('orgId'), use, (tx) =>
    ownAccount(services(c), tx),
  );
  return c.json({ account: answer, given: offerView(redemption, null, null) }, 200);
});

routes.openapi(billing.previewPlanChange, async (c) => {
  const { db } = services(c);
  const orgId = c.get('orgId');
  const preview = await previewChange(paymentDeps(services(c)), orgId, c.req.valid('query').price);
  return c.json(await withOrg(db, orgId, (tx) => changeView(tx, limitsOf(services(c)).catalog, preview)), 200);
});

routes.openapi(billing.changePlan, async (c) => {
  const orgId = c.get('orgId');
  const change = { price: c.req.valid('json').price, by: c.get('caller').userId };
  const { order, url } = await changePlan(paymentDeps(services(c)), orgId, change);
  const account = await withOrg(services(c).db, orgId, (tx) => ownAccount(services(c), tx));
  return c.json({ account, order: order === null ? null : orderView(order), url }, 200);
});

routes.openapi(billing.previewExtraNumbers, async (c) => {
  const { quantity } = c.req.valid('query');
  return c.json(numbersView(await previewNumbers(paymentDeps(services(c)), c.get('orgId'), quantity)), 200);
});

routes.openapi(billing.putExtraNumbers, async (c) => {
  const orgId = c.get('orgId');
  const wanted = { quantity: c.req.valid('json').quantity, by: c.get('caller').userId };
  const paid = await setNumbers(paymentDeps(services(c)), orgId, wanted);
  const account = await withOrg(services(c).db, orgId, (tx) => ownAccount(services(c), tx));
  return c.json({ account, order: paid === null ? null : orderView(paid.order), url: paid?.url ?? null }, 200);
});

routes.openapi(billing.cancelPlan, async (c) => {
  const orgId = c.get('orgId');
  await cancelPlan(paymentDeps(services(c)), orgId);
  return c.json(await withOrg(services(c).db, orgId, (tx) => ownAccount(services(c), tx)), 200);
});

routes.openapi(billing.putAutoTopUp, async (c) => {
  const body = c.req.valid('json');
  const { db, now } = services(c);
  const limits = limitsOf(services(c));
  await ensureCatalog(db, limits.catalog, now());
  const account = await withOrg(db, c.get('orgId'), async (tx) => {
    await setTopUp(limits, tx, {
      enabled: body.enabled,
      pack: body.pack,
      belowCredits: body.below_credits,
      monthMaxMinor: body.month_max_minor,
      by: c.get('caller').userId,
    });
    return ownAccount(services(c), tx);
  });
  return c.json(account, 200);
});

routes.openapi(billing.openBillingPortal, async (c) => {
  const page = returnPage(returnPagesOf(services(c)), undefined);
  const { url, fields } = await portal(paymentDeps(services(c)), c.get('orgId'), {
    returnUrl: page,
    by: c.get('caller').userId,
    region: c.req.valid('json').region,
  });
  return c.json({ url, fields: copied(fields) }, 200);
});

routes.openapi(billing.listInvoices, async (c) => {
  const query = c.req.valid('query');
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    invoicesPage(tx, {
      limit: query.limit,
      after: placeOf(query.cursor),
    }),
  );
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor(page.next) }, 200);
});

// The provider's messages -------------------------------------------------------------------------------

routes.openapi(billingHook, async (c) => {
  const s = services(c);
  const provider = s.adapters.adapter('payments', c.req.valid('param').provider);
  if (provider === null || !isOpen(provider)) {
    throw new ApiProblem('not_found', { detail: 'No such payment provider is set up here.' });
  }
  let messages: ProviderMessage[];
  try {
    messages = await provider.webhook(c.req.raw);
  } catch (error) {
    s.logger.warn("a payment provider's message was refused", {
      provider: provider.id,
      message: error instanceof Error ? error.message : 'unknown',
    });
    throw new ApiProblem('unauthorized', { detail: "The message's signature doesn't match." });
  }
  const stored = await storeMessages(s.db, provider, messages, s.now());
  // The job is only sooner than the next minute's sweep, which finds every message stored.
  for (const work of stored) await s.jobs.send(paymentJob, work, { singletonKey: workKey(work) });
  return c.json({ stored: stored.length }, 200);
});

routes.openapi(billing.getBillingCredits, async (c) => {
  const limits = limitsOf(services(c));
  const { balance, lots } = await withOrg(services(c).db, c.get('orgId'), async (tx) => ({
    balance: (await limits.statement(tx)).balance,
    lots: await limits.lots(tx),
  }));
  return c.json({ balance: balanceView(balance), lots: lots.map(lotView) }, 200);
});

routes.openapi(billing.getEntitlements, async (c) => {
  const limits = limitsOf(services(c));
  const { snapshot, balance } = await withOrg(services(c).db, c.get('orgId'), (tx) => limits.statement(tx));
  return c.json(entitlementsView(snapshot, balance, limits.catalog), 200);
});

routes.openapi(billing.listBillingCycles, async (c) => {
  const query = c.req.valid('query');
  const limits = limitsOf(services(c));
  const before = query.cursor === undefined ? undefined : new Date(String(decodeCursor(query.cursor).start));
  if (before !== undefined && Number.isNaN(before.getTime())) throw badCursor();
  const page = await withOrg(services(c).db, c.get('orgId'), async (tx) => {
    // Opens the account and its month when nothing has read them before.
    await limits.snapshot(tx);
    return monthsPage(tx, { limit: query.limit, before });
  });
  const items = page.months.map(({ start, end, month }) => ({
    month_start: start.toISOString(),
    month_end: end.toISOString(),
    month_credits: credits(monthBrought(month)),
    usage: usageView(month),
  }));
  const next = page.next === null ? null : encodeCursor({ start: page.next.toISOString() });
  return c.json({ items, next_cursor: next }, 200);
});

routes.openapi(billing.listLedger, async (c) => {
  const query = c.req.valid('query');
  const page = await withOrg(services(c).db, c.get('orgId'), (tx) =>
    ledgerPage(tx, {
      limit: query.limit,
      after: query.cursor === undefined ? undefined : ledgerPosition(decodeCursor(query.cursor)),
      monthStart: query.month_start === undefined ? undefined : new Date(query.month_start),
      type: query.type,
    }),
  );
  return c.json({ items: page.lines, next_cursor: page.next === null ? null : encodeCursor({ ...page.next }) }, 200);
});

const badCursor = (): DomainError =>
  new DomainError('invalid_input', 'Pass back the next_cursor of the page before, unchanged.');

/** A time as Postgres writes one, which is what a cursor of ours holds. */
const PG_TIME = /^\d{4,6}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/;

/** Where a list goes on that is ordered by a time and an ID. */
function placeOf(cursor: string | undefined): PagePosition | undefined {
  if (cursor === undefined) return undefined;
  const { at, id } = decodeCursor(cursor);
  if (typeof at !== 'string' || !PG_TIME.test(at) || typeof id !== 'string') throw badCursor();
  return { at, id };
}

function ledgerPosition(cursor: Record<string, string | number>): LedgerPosition {
  const { at, side, id } = cursor;
  if (typeof at !== 'string' || !PG_TIME.test(at)) throw badCursor();
  if (side !== 'use' && side !== 'credits') throw badCursor();
  if (typeof id !== 'string' || !/^\d{1,18}$/.test(id)) throw badCursor();
  return { at, side, id };
}

// The operator's --------------------------------------------------------------------------------------

routes.openapi(opsBilling.getOpsCatalog, async (c) => {
  const { catalog } = limitsOf(services(c));
  const last = await lastCatalogRun(services(c).db);
  return c.json(
    { catalog: catalog.file, file_hash: catalog.hash, last_run: last === null ? null : runView(last) },
    200,
  );
});

const runView = (run: CatalogRun) => ({
  id: run.id,
  kind: run.kind,
  file_hash: run.fileHash,
  status: run.status,
  result: run.result,
  started_at: run.startedAt.toISOString(),
  ended_at: run.endedAt?.toISOString() ?? null,
});

/** A run of the catalog at our own tables and at every provider whose keys are set. */
function catalogRun(c: Parameters<typeof services>[0], kind: CatalogRun['kind'], by: string): Promise<CatalogRun> {
  const { db, adapters, now } = services(c);
  const { catalog } = limitsOf(services(c));
  return runCatalogEverywhere({ db, adapters, catalog, now: now() }, { kind, by });
}

routes.openapi(opsBilling.planCatalog, async (c) =>
  c.json(runView(await catalogRun(c, 'plan', c.get('caller').userId)), 202),
);
routes.openapi(opsBilling.applyCatalog, async (c) =>
  c.json(runView(await catalogRun(c, 'apply', c.get('caller').userId)), 202),
);
routes.openapi(opsBilling.verifyCatalog, async (c) =>
  c.json(runView(await catalogRun(c, 'verify', c.get('caller').userId)), 202),
);

routes.openapi(opsBilling.getBillingProvider, async (c) =>
  c.json(await providersNow(services(c).db, services(c).adapters), 200),
);

routes.openapi(opsBilling.leaveBillingProvider, async (c) => {
  const { provider, reason } = c.req.valid('json');
  await leaveProvider(paymentDeps(services(c)), { provider, reason, by: c.get('caller').userId });
  return c.json(await providersNow(services(c).db, services(c).adapters), 200);
});

routes.openapi(opsBilling.stayAtBillingProvider, async (c) => {
  const { provider } = c.req.valid('json');
  await stayAtProvider(paymentDeps(services(c)), { provider, by: c.get('caller').userId });
  return c.json(await providersNow(services(c).db, services(c).adapters), 200);
});

routes.openapi(opsBilling.listOpsBillingOrders, async (c) => {
  const query = c.req.valid('query');
  const page = await ordersPage(services(c).db, {
    limit: query.limit,
    after: placeOf(query.cursor),
    status: query.status,
    orgId: query.org_id,
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor(page.next) }, 200);
});

routes.openapi(opsBilling.resolveOpsBillingOrder, async (c) => {
  const body = c.req.valid('json');
  const order = await resolveOrder(paymentDeps(services(c)), {
    orderId: c.req.valid('param').id,
    decision: body.decision,
    reason: body.reason,
    by: c.get('caller').userId,
  });
  return c.json(order, 200);
});

routes.openapi(opsBilling.listOpsInvoices, async (c) => {
  const query = c.req.valid('query');
  const page = await opsInvoicesPage(services(c).db, services(c).now(), {
    limit: query.limit,
    after: placeOf(query.cursor),
    orgId: query.org_id,
    dispute: query.dispute,
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor(page.next) }, 200);
});

routes.openapi(opsBilling.refundOpsInvoice, async (c) => {
  const body = c.req.valid('json');
  const refund = await refundInvoice(paymentDeps(services(c)), {
    invoiceId: c.req.valid('param').id,
    amountMinor: body.amount_minor ?? null,
    reason: body.reason,
    by: c.get('caller').userId,
  });
  return c.json(refundView(refund), 201);
});

routes.openapi(opsBilling.endOpsPlan, async (c) => {
  const { org } = c.req.valid('param');
  const body = c.req.valid('json');
  await endPlanOf(paymentDeps(services(c)), org, { ...body, by: c.get('caller').userId });
  const limits = limitsOf(services(c));
  return c.json(await withOrg(services(c).db, org, (tx) => opsAccount(limits, tx)), 200);
});

routes.openapi(opsBilling.listOpsBillingAccounts, async (c) => {
  const query = c.req.valid('query');
  const { db, now } = services(c);
  const after = query.cursor === undefined ? undefined : String(decodeCursor(query.cursor).org);
  const page = await accountsPage(db, limitsOf(services(c)).catalog, now(), {
    limit: query.limit,
    after,
    state: query.state,
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor({ org: page.next }) }, 200);
});

routes.openapi(opsBilling.getOpsBillingAccount, async (c) => {
  const { org } = c.req.valid('param');
  const limits = limitsOf(services(c));
  const view = await withOrg(services(c).db, org, (tx) => opsAccount(limits, tx));
  c.header('etag', opsAccountTag(view));
  return c.json(view, 200);
});

routes.openapi(opsBilling.startOpsTrial, async (c) => {
  const { org } = c.req.valid('param');
  const { reason, days, credits: given } = c.req.valid('json');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const start = { by: c.get('caller').userId, given: { reason, days, credits: given } };
  return c.json(await startTrial({ db, limits }, org, start, (tx) => opsAccount(limits, tx)), 200);
});

routes.openapi(opsBilling.addCredits, async (c) => {
  const { org } = c.req.valid('param');
  const body = c.req.valid('json');
  const limits = limitsOf(services(c));
  const gift = await withOrg(services(c).db, org, (tx) =>
    giveCredits(limits, tx, {
      credits: body.credits,
      reason: body.reason,
      endsAt: body.ends_at === undefined ? null : new Date(body.ends_at),
      by: c.get('caller').userId,
    }),
  );
  return c.json(gift, 201);
});

routes.openapi(opsBilling.listCreditGifts, async (c) => {
  const query = c.req.valid('query');
  const page = await giftsPage(services(c).db, {
    limit: query.limit,
    after: placeOf(query.cursor),
    status: query.status,
    orgId: query.org_id,
  });
  return c.json({ items: page.items, next_cursor: page.next === null ? null : encodeCursor(page.next) }, 200);
});

routes.openapi(opsBilling.approveCreditGift, async (c) => {
  const { org, id } = c.req.valid('param');
  const limits = limitsOf(services(c));
  const decision = { giftId: id, approve: true, by: c.get('caller').userId };
  return c.json(await withOrg(services(c).db, org, (tx) => decideGift(limits, tx, decision)), 200);
});

routes.openapi(opsBilling.declineCreditGift, async (c) => {
  const { org, id } = c.req.valid('param');
  const limits = limitsOf(services(c));
  const decision = { giftId: id, approve: false, by: c.get('caller').userId };
  return c.json(await withOrg(services(c).db, org, (tx) => decideGift(limits, tx, decision)), 200);
});

// Promo codes, the operator's side --------------------------------------------------------------------

const campaignDeps = (c: Parameters<typeof services>[0]) => {
  const { db, now } = services(c);
  return { db, now: now(), catalog: limitsOf(services(c)).catalog };
};
const dateOf = (time: string | undefined): Date | undefined => (time === undefined ? undefined : new Date(time));
const nextOf = (page: { next: PagePosition | null }): string | null =>
  page.next === null ? null : encodeCursor({ ...page.next });

routes.openapi(opsPromos.listPromoCampaigns, async (c) => {
  const query = c.req.valid('query');
  const { db, now } = services(c);
  const page = await campaignsPage(db, now(), { limit: query.limit, after: placeOf(query.cursor) });
  return c.json({ items: page.items, next_cursor: nextOf(page) }, 200);
});

routes.openapi(opsPromos.createPromoCampaign, async (c) => {
  const body = c.req.valid('json');
  const campaign = await createCampaign(campaignDeps(c), {
    name: body.name,
    kind: body.kind,
    percentOff: body.percent_off,
    amountOff:
      body.amount_off === undefined
        ? undefined
        : { amountMinor: body.amount_off.amount_minor, currency: body.amount_off.currency },
    payments: body.payments,
    plans: body.plans,
    periods: body.periods,
    credits: body.credits,
    days: body.days,
    plan: body.plan,
    months: body.months,
    newOnly: body.new_subscribers_only,
    maxUses: body.max_uses,
    usesPerOrg: body.uses_per_org,
    startsAt: dateOf(body.starts_at),
    endsAt: dateOf(body.ends_at),
    by: c.get('caller').userId,
  });
  return c.json(campaign, 201);
});

routes.openapi(opsPromos.patchPromoCampaign, async (c) => {
  const body = c.req.valid('json');
  const campaign = await changeCampaign(campaignDeps(c), c.req.valid('param').id, {
    endsAt: body.ends_at === null ? null : dateOf(body.ends_at),
    maxUses: body.max_uses,
    stopped: body.stopped,
  });
  return c.json(campaign, 200);
});

routes.openapi(opsPromos.listPromoCodes, async (c) => {
  const query = c.req.valid('query');
  const { db, now } = services(c);
  const place = { limit: query.limit, after: placeOf(query.cursor) };
  const page = await codesPage(db, now(), c.req.valid('param').id, place);
  return c.json({ items: page.items, next_cursor: nextOf(page) }, 200);
});

routes.openapi(opsPromos.createPromoCodes, async (c) => {
  const body = c.req.valid('json');
  const items = await addCodes(campaignDeps(c), c.req.valid('param').id, {
    code: body.code,
    count: body.count,
    orgId: body.org_id,
    maxUses: body.max_uses,
    by: c.get('caller').userId,
  });
  return c.json({ items }, 201);
});

routes.openapi(opsPromos.disablePromoCode, async (c) => {
  const { id, code } = c.req.valid('param');
  await disableCode(campaignDeps(c), id, code);
  return c.body(null, 204);
});

routes.openapi(opsPromos.listPromoRedemptions, async (c) => {
  const query = c.req.valid('query');
  const { db, now } = services(c);
  const place = { limit: query.limit, after: placeOf(query.cursor) };
  const page = await redemptionsPage(db, now(), c.req.valid('param').id, place);
  return c.json({ items: page.items, next_cursor: nextOf(page) }, 200);
});

routes.openapi(opsBilling.getMargins, async (c) => {
  const s = services(c);
  const { cycle } = c.req.valid('query');
  return c.json(await margins(s.db, { cycle, costs: unitCostsOf(s), now: s.now() }), 200);
});

routes.openapi(opsBillingChecks.getBillingChecks, async (c) => {
  return c.json(await checksView(services(c).db), 200);
});

routes.openapi(opsBillingChecks.runBillingChecks, async (c) => {
  const { db, jobs } = services(c);
  await jobs.send(nightlyCheckJob, { by: c.get('caller').userId }, { singletonKey: 'by_hand' });
  return c.json(await checksView(db), 202);
});

routes.openapi(opsBillingChecks.acceptBillingFinding, async (c) => {
  const { db, now } = services(c);
  const { id } = c.req.valid('param');
  const { note } = c.req.valid('json');
  return c.json(await acceptFinding(db, { id, note, by: c.get('caller').userId, now: now() }), 200);
});

/** The account as the operator's routes show it. */
async function opsAccount(limits: BillingLimitsService, tx: OrgTransaction) {
  const { snapshot, balance } = await limits.statement(tx);
  return opsAccountView(tx.orgId, snapshot, balance, limits.catalog, await hasSubscription(tx));
}

const hasSubscription = async (tx: OrgTransaction): Promise<boolean> =>
  (await scoped(tx, (db) => liveSubscription(db, tx.orgId))) !== undefined;

/** Reads the account under the organization's lock and checks `If-Match` against its terms. */
async function lockedForChange(
  c: Parameters<typeof assertIfMatch>[0],
  limits: BillingLimitsService,
  tx: OrgTransaction,
): Promise<{ snapshot: LimitsSnapshot; isPaid: boolean }> {
  const { snapshot, balance } = await limits.statement(tx, { lock: true });
  const isPaid = await hasSubscription(tx);
  assertIfMatch(c, opsAccountTag(opsAccountView(tx.orgId, snapshot, balance, limits.catalog, isPaid)));
  return { snapshot, isPaid };
}

routes.openapi(opsBilling.putManagedAccount, async (c) => {
  const { org } = c.req.valid('param');
  const body = c.req.valid('json');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const asked = {
    voiceMinutes: body.allowances.voice_minutes,
    textSegments: body.allowances.text_segments,
    transfers: body.allowances.transfers,
    phoneNumbers: body.allowances.phone_numbers,
    ...(body.allowances.ai_credits === undefined ? {} : { aiCredits: body.allowances.ai_credits }),
  };
  const allowances = storedAllowances(asked);
  checkManagedCredits(limits.catalog, asked);
  if (body.call_limit_seconds !== undefined) checkCallLimit(body.call_limit_seconds);
  const view = await withOrg(db, org, async (tx) => {
    const { snapshot: before, isPaid } = await lockedForChange(c, limits, tx);
    const { account } = before;
    const isFree = ['free', 'managed', 'trial'].includes(account.state) || account.freeUntil !== null;
    if (isPaid || !isFree) {
      throw new DomainError(
        'conflict',
        'This organization has a paid subscription. End it first, then put the organization on a managed plan.',
      );
    }
    const wasManaged = account.state === 'managed';
    // A trial ends here; its credits stay until they would have ended.
    await scoped(tx, (db) =>
      db
        .updateTable('billing.trials')
        .set({ ended_at: before.now })
        .where('org_id', '=', org)
        .where('ended_at', 'is', null)
        .execute(),
    );
    await scoped(tx, (db) =>
      db
        .updateTable('billing.accounts')
        .set({
          state: 'managed',
          plan_key: null,
          plan_version: null,
          extra_numbers: 0,
          trial_ends_at: null,
          paid_through: null,
          free_until: null,
          managed_allowances: JSON.stringify(allowances),
          // Left out, the 30-minute default applies (14.3 "Call limit"; ManagedAccountPutSchema).
          call_limit_seconds: body.call_limit_seconds ?? null,
          ...(wasManaged ? {} : { outbound: 'all' }),
        })
        .where('org_id', '=', org)
        .execute(),
    );
    await limits.fitMonth(tx);
    await limits.announce(tx, before, 'managed_put');
    return opsAccount(limits, tx);
  });
  c.header('etag', opsAccountTag(view));
  return c.json(view, 200);
});

routes.openapi(opsBilling.deleteManagedAccount, async (c) => {
  const { org } = c.req.valid('param');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  await withOrg(db, org, async (tx) => {
    const { snapshot: before } = await lockedForChange(c, limits, tx);
    if (before.account.state !== 'managed') {
      throw new DomainError('conflict', "This organization isn't on a managed plan.");
    }
    await scoped(tx, (db) =>
      db
        .updateTable('billing.accounts')
        .set({
          state: 'free',
          managed_allowances: null,
          call_limit_seconds: null,
          outbound: 'off',
        })
        .where('org_id', '=', org)
        .execute(),
    );
    await limits.fitMonth(tx);
    await limits.announce(tx, before, 'managed_ended');
  });
  return c.body(null, 204);
});
