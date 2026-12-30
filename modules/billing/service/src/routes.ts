// /v1/ops/billing/accounts/{org}/managed (design 14.6, 14.7; 14.3 Enterprise "Set by the operator";
// contracts Q196, Q253). The catalog's own route objects carry the schemas and the scope: the
// operator's `voice.ops.manage` and `voice.billing.manage` (14.9). W1-OPS's operator screen calls them.
//
// - PUT puts the organization on a managed plan with its allowances and call limit, or changes a
//   managed account's; the month and what it used stay, and its credits move by the difference, as with
//   changeManagedTerms. Turning a Free account managed gives it outbound `all` (14.3 Enterprise "All");
//   the operator's outbound switch is PATCH /v1/ops/orgs/{id}. An organization on a trial or a paid
//   tier is refused (QUESTIONS.md Q11).
// - DELETE ends a managed plan: Free's terms and credits apply at once.
// Both take `If-Match` with the account's ETag (10.4 "Concurrency").

import { assertIfMatch, createRouter, etagOf, opsBilling, services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction, unitsFor } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { checkCallLimit, storedAllowances } from './account.ts';
import type { Catalog } from './catalog/catalog.ts';
import { limitsOf } from './context.ts';
import { type BillingLimitsService, type LimitsSnapshot, limitsChanged } from './service.ts';
import { scoped } from './tables.ts';

export const routes = createRouter();

/**
 * The account as /v1/ops/billing/accounts shows it (OpsBillingAccountSchema). Its `usage` is in seconds
 * of calls, from before credits: the month's credits as the inbound seconds they pay for.
 */
export function opsAccountView(orgId: string, snapshot: LimitsSnapshot, catalog: Catalog) {
  const { account, effect, month, terms } = snapshot;
  const { currency } = account;
  return {
    org_id: orgId,
    plan_key: terms.key,
    price_key: null,
    price_version: null,
    state: account.state,
    currency,
    cycle_start: account.cycleStart.toISOString(),
    cycle_end: account.cycleEnd.toISOString(),
    usage: {
      included_seconds: unitsFor(catalog.rate('voice_in'), month.includedMilli),
      used_seconds: month.callSeconds,
      outbound_seconds: month.outboundSeconds,
      overage_amount: { amount_minor: 0, currency },
    },
    cap: null,
    call_limit_seconds: effect.callLimitSeconds,
    grace_ends_at: effect.graceEndsAt?.toISOString() ?? null,
    paid_until: effect.paidUntil?.toISOString() ?? null,
    allowances: account.managed === null ? null : storedAllowances(account.managed),
  };
}

/** Reads the account under the organization's lock and checks `If-Match` against it. */
async function lockedForChange(
  c: Parameters<typeof assertIfMatch>[0],
  limits: BillingLimitsService,
  tx: OrgTransaction,
): Promise<LimitsSnapshot> {
  const before = await limits.snapshot(tx, { lock: true });
  assertIfMatch(c, etagOf(opsAccountView(tx.orgId, before, limits.catalog)));
  return before;
}

routes.openapi(opsBilling.putManagedAccount, async (c) => {
  const { org } = c.req.valid('param');
  const body = c.req.valid('json');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  const allowances = storedAllowances({
    voiceMinutes: body.allowances.voice_minutes,
    textSegments: body.allowances.text_segments,
    transfers: body.allowances.transfers,
    phoneNumbers: body.allowances.phone_numbers,
    ...(body.allowances.ai_credits === undefined ? {} : { aiCredits: body.allowances.ai_credits }),
  });
  if (body.call_limit_seconds !== undefined) checkCallLimit(body.call_limit_seconds);
  const view = await withOrg(db, org, async (tx) => {
    const before = await lockedForChange(c, limits, tx);
    const { account } = before;
    if (account.state !== 'free' && account.state !== 'managed') {
      throw new DomainError(
        'conflict',
        'This organization has a trial or a paid subscription. End it first, then put the organization on a managed plan.',
      );
    }
    const wasManaged = account.state === 'managed';
    await scoped(tx, (db) =>
      db
        .updateTable('billing.accounts')
        .set({
          state: 'managed',
          managed_allowances: JSON.stringify(allowances),
          // Left out, the 30-minute default applies (14.3 "Call limit"; ManagedAccountPutSchema).
          call_limit_seconds: body.call_limit_seconds ?? null,
          ...(wasManaged ? {} : { outbound: 'all' }),
        })
        .where('org_id', '=', org)
        .execute(),
    );
    await limits.fitMonth(tx);
    const after = await limits.snapshot(tx);
    await limitsChanged(tx, after, 'managed_put');
    return opsAccountView(org, after, limits.catalog);
  });
  c.header('etag', etagOf(view));
  return c.json(view, 200);
});

routes.openapi(opsBilling.deleteManagedAccount, async (c) => {
  const { org } = c.req.valid('param');
  const { db } = services(c);
  const limits = limitsOf(services(c));
  await withOrg(db, org, async (tx) => {
    const before = await lockedForChange(c, limits, tx);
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
    await limitsChanged(tx, await limits.snapshot(tx), 'managed_ended');
  });
  return c.body(null, 204);
});
