// The catalog at the payment providers, and whether they answer (docs/design/billing-design.md, sections 6
// and 10). A provider may keep a copy of what we sell; it learns of an item when it first sells it, so
// these runs only bring that forward, take old prices off its lists and find a copy that differs.

import {
  type AdapterLookup,
  type BillingProviderId,
  type CatalogChange,
  isVendorError,
  type SoldItem,
} from '@devresponse/voice-contracts';
import type { VoiceDatabase } from '@devresponse/voice-db';
import { withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { isOpen } from '../payments/deps.ts';
import { soldPack, subscriptionLines } from '../payments/items.ts';
import { providersHold } from '../payments/moves.ts';
import { scoped } from '../tables.ts';
import { type CatalogRun, runCatalog } from './apply.ts';
import type { Catalog } from './catalog.ts';

/** Everything on sale, as a provider sells it. */
async function soldItems(db: Kysely<VoiceDatabase>, catalog: Catalog): Promise<SoldItem[]> {
  const items = new Map<string, SoldItem>();
  await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      for (const price of catalog.prices) {
        if (!price.onSale || price.plan === null) continue;
        const extraNumbers = catalog.extraNumber(price.currency) === undefined ? 0 : 1;
        for (const { item } of await subscriptionLines(trx, catalog, { priceId: price.id, extraNumbers })) {
          items.set(item.id, item);
        }
      }
    }),
  );
  for (const pack of catalog.packs) if (pack.onSale) items.set(pack.id, soldPack(pack));
  return [...items.values()];
}

type ProviderAnswer = { mode: 'test' | 'live'; changes: CatalogChange[] } | { mode: 'test' | 'live'; error: string };

/**
 * Runs `plan`, `apply` or `verify` on our own tables and then at every provider whose keys are set, and
 * answers what each found. A provider that fails, or a `verify` that finds anything, fails the run.
 */
export async function runCatalogEverywhere(
  { db, adapters, catalog, now }: { db: Kysely<VoiceDatabase>; adapters: AdapterLookup; catalog: Catalog; now: Date },
  input: { kind: CatalogRun['kind']; by: string | null },
): Promise<CatalogRun> {
  const run = await runCatalog(db, catalog, { kind: input.kind, requestedBy: input.by, now });
  // The same file is refused by our own tables: a provider must not follow it.
  if (input.kind === 'apply' && run.status === 'failed') return run;
  const providers: Record<string, ProviderAnswer> = {};
  for (const { id, adapter } of adapters.adapters('payments')) {
    if (!isOpen(adapter)) continue;
    const { mode } = adapter;
    try {
      const items = await soldItems(db, catalog);
      providers[id] = { mode, changes: await adapter.syncCatalog(items, { dryRun: input.kind !== 'apply' }) };
    } catch (error) {
      if (!isVendorError(error)) throw error;
      providers[id] = { mode, error: error.kind };
    }
  }
  const wrong = Object.values(providers).some((answer) => {
    if ('error' in answer) return true;
    if (input.kind === 'verify') return answer.changes.length > 0;
    return answer.changes.some((change) => change.action === 'differs');
  });
  const status = run.status === 'failed' || wrong ? 'failed' : 'done';
  const result = { ...run.result, providers };
  await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .updateTable('billing.catalog_runs')
        .set({ status, result: JSON.stringify(result) })
        .where('id', '=', run.id)
        .execute(),
    ),
  );
  return { ...run, status, result };
}

/** Which provider sells now, and whether each one answers. */
export async function providersNow(db: Kysely<VoiceDatabase>, adapters: AdapterLookup) {
  const held = await providersHold(db);
  const providers = await Promise.all(
    adapters.adapters('payments').map(async ({ id, level, adapter }) => ({
      id: id as BillingProviderId,
      level,
      mode: adapter.mode,
      healthy: isOpen(adapter) && (await answers(() => adapter.check())),
      ...held(id),
    })),
  );
  return { active: adapters.adapterFor('payments').id as BillingProviderId, providers };
}

async function answers(check: () => Promise<void>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (error) {
    if (!isVendorError(error)) throw error;
    return false;
  }
}
