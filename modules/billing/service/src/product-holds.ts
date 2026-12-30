// The `productHolds` service (contracts domains/product-holds.ts; Q287): credits another product, such as
// AlloPages, sets aside in the account of a business it enrolled, for its own AI work, and what the work
// took. The credits are held and charged as a text's or a reply's are (credits/ledger.ts); a row of
// billing.product_holds says for which product, what for, and how it ended.

import {
  DomainError,
  MILLI_PER_CREDIT,
  type OrgId,
  type OrgTransaction,
  type ProductHold,
  type ProductHoldInput,
  type ProductHolds,
} from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Selectable } from 'kysely';
import { creditBalance, holdCredits, releaseHold } from './credits/ledger.ts';
import type { BillingLimitsService } from './service.ts';
import { type BillingDatabase, scoped } from './tables.ts';

type HoldRow = Selectable<BillingDatabase['billing.product_holds']>;

const creditKey = (id: string): string => `product:${id}`;

function holdOf(row: HoldRow): ProductHold {
  return {
    id: row.id,
    orgId: row.org_id as OrgId,
    status: row.settled_at !== null ? 'settled' : row.released_at !== null ? 'released' : 'held',
    milli: Number(row.milli),
    chargedMilli: row.charged_milli === null ? null : Number(row.charged_milli),
    purpose: row.purpose,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

export interface ProductHoldServiceOptions {
  db: Kysely<VoiceDatabase>;
  limits: BillingLimitsService;
}

export class ProductHoldService implements ProductHolds {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #limits: BillingLimitsService;

  constructor(options: ProductHoldServiceOptions) {
    this.#db = options.db;
    this.#limits = options.limits;
  }

  async hold(orgId: OrgId, input: ProductHoldInput): Promise<ProductHold> {
    return withOrg(this.#db, orgId, async (tx) => {
      const enrolled = await scoped(tx, (db) =>
        db
          .selectFrom('billing.enrolments')
          .select('org_id')
          .where('org_id', '=', orgId)
          .where('product_org_id', '=', input.productOrgId)
          .where('ended_at', 'is', null)
          .executeTakeFirst(),
      );
      if (enrolled === undefined) throw new DomainError('not_found', 'You enrolled no organization with that ID.');
      const { effect, now } = await this.#limits.snapshot(tx, { lock: true });
      if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
      return scoped(tx, async (db) => {
        const { available } = await creditBalance(db, orgId, now);
        if (available < input.milli) {
          throw new DomainError(
            'conflict',
            `The organization has ${available / MILLI_PER_CREDIT} credits left, and this needs ${input.milli / MILLI_PER_CREDIT}.`,
          );
        }
        const id = newPrefixedId('phold', now.getTime());
        const expiresAt = new Date(now.getTime() + input.seconds * 1_000);
        await holdCredits(db, { orgId, key: creditKey(id), milli: input.milli, expiresAt, now });
        const row = await db
          .insertInto('billing.product_holds')
          .values({
            id,
            org_id: orgId,
            product_org_id: input.productOrgId,
            milli: input.milli,
            purpose: input.purpose,
            expires_at: expiresAt,
            created_at: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return holdOf(row);
      });
    });
  }

  async settle(id: string, input: { productOrgId: OrgId; milli: number }): Promise<ProductHold> {
    return this.#end(id, input.productOrgId, async (tx, held, now) => {
      if (input.milli > Number(held.milli)) {
        throw new DomainError('invalid_input', `Only ${Number(held.milli) / MILLI_PER_CREDIT} credits were held.`);
      }
      if (held.released_at !== null) throw new DomainError('conflict', 'The credits were given back already.');
      if (held.settled_at !== null) {
        if (Number(held.settled_milli) === input.milli) return null;
        throw new DomainError('conflict', 'The hold was settled for another amount.');
      }
      await scoped(tx, (db) => releaseHold(db, tx.orgId, creditKey(id)));
      const { chargedMilli } = await this.#limits.chargeProductWork(tx, { id, milli: input.milli });
      return { settled_milli: input.milli, charged_milli: chargedMilli, settled_at: now };
    });
  }

  async release(id: string, input: { productOrgId: OrgId }): Promise<ProductHold> {
    return this.#end(id, input.productOrgId, async (tx, held, now) => {
      if (held.settled_at !== null) throw new DomainError('conflict', 'The credits were charged already.');
      if (held.released_at !== null) return null;
      await scoped(tx, (db) => releaseHold(db, tx.orgId, creditKey(id)));
      return { released_at: now };
    });
  }

  /** Ends a hold under its organization's lock with what `change` answers; null leaves it as it is. */
  async #end(
    id: string,
    productOrgId: OrgId,
    change: (
      tx: OrgTransaction,
      held: HoldRow,
      now: Date,
    ) => Promise<{ settled_milli: number; charged_milli: number; settled_at: Date } | { released_at: Date } | null>,
  ): Promise<ProductHold> {
    // The path names the hold alone, so the platform looks up whose account it is in.
    const known = await withPlatform(this.#db, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('billing.product_holds')
          .select('org_id')
          .where('id', '=', id)
          .where('product_org_id', '=', productOrgId)
          .executeTakeFirst(),
      ),
    );
    if (known === undefined) throw new DomainError('not_found', 'You hold no credits under that ID.');
    return withOrg(this.#db, known.org_id as OrgId, async (tx) => {
      const { now } = await this.#limits.snapshot(tx, { lock: true });
      const held = await scoped(tx, (db) =>
        db.selectFrom('billing.product_holds').selectAll().where('id', '=', id).executeTakeFirstOrThrow(),
      );
      const set = await change(tx, held, now);
      if (set === null) return holdOf(held);
      return scoped(tx, async (db) =>
        holdOf(
          await db
            .updateTable('billing.product_holds')
            .set(set)
            .where('id', '=', id)
            .returningAll()
            .executeTakeFirstOrThrow(),
        ),
      );
    });
  }
}
