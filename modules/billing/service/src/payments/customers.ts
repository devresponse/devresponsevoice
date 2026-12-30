// The organization as a customer of a payment provider: its name and the address its receipts go to. The
// provider keeps the card; we keep the provider's ID of the customer (billing.provider_customers).

import { ApiProblem } from '@devresponse/voice-api-kit';
import {
  BILLING_RATE_LIMITS,
  DomainError,
  isVendorError,
  type OrgId,
  PeopleLookupError,
  type ProviderPage,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { type BillingTransaction, scoped } from '../tables.ts';
import { askProvider, type OpenProvider, type PaymentDeps, reachableProvider, sellingProvider } from './deps.ts';
import { askedToMove, type MoveInput, movePage } from './moves.ts';
import { tryNewCard } from './renewals.ts';
import { liveSubscription } from './subscriptions.ts';

const HOUR_MS = 3_600_000;

/** Where receipts go: to the person who buys, when they manage billing, or else to the first who does. */
async function receiptsTo(deps: PaymentDeps, orgId: OrgId, by: string | null): Promise<string> {
  let managers: Awaited<ReturnType<PaymentDeps['people']['list']>>;
  try {
    managers = await deps.people.list(orgId, 'billing_managers');
  } catch (error) {
    if (!(error instanceof PeopleLookupError)) throw error;
    deps.logger.error('no billing manager could be read for a purchase', { message: error.message });
    throw new DomainError('unavailable', "This organization's people can't be read now. Try again in a few minutes.");
  }
  const person = managers.find((one) => one.userId === by) ?? managers[0];
  if (person === undefined) {
    throw new DomainError('conflict', 'Nobody in this organization manages its billing, so no receipt can be sent.');
  }
  return person.email;
}

type Held = Pick<OpenProvider, 'id' | 'mode'>;

function customerRow(db: BillingTransaction, orgId: OrgId, provider: Held) {
  return db
    .selectFrom('billing.provider_customers')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('provider', '=', provider.id)
    .where('mode', '=', provider.mode)
    .executeTakeFirst();
}

/** The provider's ID of the organization's customer; null before its first purchase there. */
export const knownCustomer = (deps: PaymentDeps, provider: Held, orgId: OrgId): Promise<string | null> =>
  withOrg(deps.db, orgId, async (tx) => {
    const row = await scoped(tx, (db) => customerRow(db, orgId, provider));
    return row?.customer_id ?? null;
  });

/** The organization's customer at the provider, made on its first purchase, or when somebody deleted it there. */
export async function savedCustomer(
  deps: PaymentDeps,
  provider: OpenProvider,
  orgId: OrgId,
  by: string | null,
): Promise<string> {
  const { known, name } = await withOrg(deps.db, orgId, async (tx) => ({
    name: (await deps.limits.snapshot(tx)).orgName,
    known: (await scoped(tx, (db) => customerRow(db, orgId, provider)))?.customer_id ?? null,
  }));
  const email = await receiptsTo(deps, orgId, by);
  const save = (customerId: string | null) => provider.saveCustomer({ customerId, orgId, name, email });
  const id = await save(known).catch((error: unknown) => {
    if (known === null || !isVendorError(error) || error.kind !== 'not_found') throw error;
    return save(null);
  });
  if (id === known) return id;
  return withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const held = { org_id: orgId, provider: provider.id, mode: provider.mode };
      // Two first purchases at once each make a customer. The one written first holds the card from now on,
      // and both go on with it; the other stays empty at the provider.
      await db
        .insertInto('billing.provider_customers')
        .values({ ...held, customer_id: id })
        .onConflict((oc) =>
          oc
            .columns(['org_id', 'provider', 'mode'])
            .doUpdateSet({ customer_id: id })
            .where('billing.provider_customers.customer_id', '=', known ?? ''),
        )
        .execute();
      const saved = await customerRow(db, orgId, provider);
      if (saved === undefined) throw new Error('unreachable: it was just written');
      return saved.customer_id;
    }),
  );
}

/**
 * The provider's page for the card and the receipts: at the provider that renews the plan, or else at
 * the one of new purchases. Where we renew the plan and its payment is late, the card is tried soon after:
 * nobody tells us that it was changed. A plan that leaves its provider gets the new one's page (moves.ts).
 */
export async function portal(deps: PaymentDeps, orgId: OrgId, input: MoveInput): Promise<ProviderPage> {
  const { returnUrl } = input;
  const { subscription, moves } = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const subscription = await liveSubscription(db, orgId);
      return {
        subscription,
        moves: subscription !== undefined && (await askedToMove(db, deps.adapters, subscription)) !== null,
      };
    }),
  );
  if (moves) return movePage(deps, orgId, input);
  const provider =
    subscription === undefined ? sellingProvider(deps.adapters) : reachableProvider(deps.adapters, subscription);
  const now = deps.now();
  const customerId = await withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (db) => {
      const hourAgo = new Date(now.getTime() - HOUR_MS);
      const inHour = sql<boolean>`pages_from is not null and pages_from > ${hourAgo}`;
      const row = await db
        .updateTable('billing.provider_customers')
        .set({
          pages: sql<number>`case when ${inHour} then pages + 1 else 1 end`,
          pages_from: sql<Date>`case when ${inHour} then pages_from else ${now}::timestamptz end`,
        })
        .where('org_id', '=', orgId)
        .where('provider', '=', provider.id)
        .where('mode', '=', provider.mode)
        .returning(['customer_id', 'pages'])
        .executeTakeFirst();
      if (row === undefined) {
        throw new DomainError('conflict', 'This organization has bought nothing yet, so there is no card to change.');
      }
      if (row.pages > BILLING_RATE_LIMITS.PORTAL_SESSIONS_PER_HOUR) {
        throw new ApiProblem('rate_limited', {
          detail: "The payment provider's page was opened too often in the last hour. Try again later.",
          headers: { 'retry-after': '600' },
        });
      }
      return row.customer_id;
    }),
  );
  const page = await askProvider(deps.logger, () => provider.customerPage({ customerId, returnUrl }));
  if (subscription !== undefined) await tryNewCard(deps, orgId, subscription.id);
  return page;
}
