// /v1/ops/billing/accounts/{org}/managed (design 14.6, 14.7; 14.3 Enterprise "Set by the operator";
// contracts Q196, Q253). The catalog's own route objects carry the schemas and the scope: the
// operator's `voice.ops.manage` and `voice.billing.manage` (14.9). W1-OPS's operator screen calls them.
//
// - PUT puts the organization on a managed plan with its allowances and call limit, or changes a
//   managed account's; the cycle and its counters stay, as with changeManagedTerms. Turning a Free
//   account managed gives it outbound `all` (14.3 Enterprise "All"); the operator's outbound switch
//   is W1-API's PATCH /v1/ops/orgs/{id}. A paid subscription is refused (QUESTIONS.md Q11).
// - DELETE ends a managed plan: Free limits apply from the next check on (14.5 `free`).
// Both take `If-Match` with the account's ETag (10.4 "Concurrency").

import { assertIfMatch, createRouter, etagOf, opsBilling, services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { limitsOf } from './context.ts';
import {
  type BillingLimitsService,
  checkCallLimit,
  type LimitsSnapshot,
  limitsChanged,
  pricedOverage,
  storedAllowances,
} from './service.ts';
import { scoped } from './tables.ts';

export const routes = createRouter();

/** The account as /v1/ops/billing/accounts shows it (OpsBillingAccountSchema). */
export function opsAccountView(orgId: string, snapshot: LimitsSnapshot) {
  const { account, effect, used, allowances } = snapshot;
  const currency = account.currency;
  return {
    org_id: orgId,
    // The catalog's plans and prices are W4-CAT's: nothing names them yet (QUESTIONS.md Q12).
    plan_key: null,
    price_key: null,
    price_version: null,
    state: account.state,
    currency,
    cycle_start: account.cycleStart.toISOString(),
    cycle_end: account.cycleEnd.toISOString(),
    usage: {
      included_seconds: allowances.voiceMinutes * 60,
      used_seconds: used.allowanceSeconds + used.overageSeconds,
      outbound_seconds: used.outboundSeconds,
      overage_amount: { amount_minor: pricedOverage(snapshot, used), currency },
    },
    cap: account.capMinor === null ? null : { amount_minor: account.capMinor, currency },
    call_limit_seconds: effect.callLimitSeconds,
    grace_ends_at: effect.graceEndsAt?.toISOString() ?? null,
    paid_until: effect.paidUntil?.toISOString() ?? null,
    allowances:
      account.state === 'managed' && account.managed !== null
        ? {
            voice_minutes: account.managed.voiceMinutes,
            text_segments: account.managed.textSegments,
            transfers: account.managed.transfers,
            phone_numbers: account.managed.phoneNumbers,
          }
        : null,
  };
}

/** Reads the account under the organization's lock and checks `If-Match` against it. */
async function lockedForChange(
  c: Parameters<typeof assertIfMatch>[0],
  limits: BillingLimitsService,
  tx: OrgTransaction,
): Promise<LimitsSnapshot> {
  const before = await limits.snapshot(tx, { lock: true });
  assertIfMatch(c, etagOf(opsAccountView(tx.orgId, before)));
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
  });
  if (body.call_limit_seconds !== undefined) checkCallLimit(body.call_limit_seconds);
  const view = await withOrg(db, org, async (tx) => {
    const before = await lockedForChange(c, limits, tx);
    const { account } = before;
    if (account.state === 'active' || account.state === 'past_due') {
      throw new DomainError(
        'conflict',
        'This organization has a paid subscription. Cancel it first, then put the organization on a managed plan.',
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
          outbound: wasManaged ? account.outbound : 'all',
          overage_allowed: wasManaged ? account.overageAllowed : false,
          plan_allowances: null,
          overage_prices: null,
          past_due_since: null,
          paid_until: null,
        })
        .execute(),
    );
    const after = await limits.snapshot(tx);
    await limitsChanged(tx, after, 'managed_put');
    return opsAccountView(org, after);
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
          overage_allowed: false,
        })
        .execute(),
    );
    await limitsChanged(tx, await limits.snapshot(tx), 'managed_ended');
  });
  return c.body(null, 204);
});
