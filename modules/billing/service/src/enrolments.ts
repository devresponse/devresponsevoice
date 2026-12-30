// The `enrolments` service (contracts domains/enrolments.ts; Q285): a business that another product
// verified, and the account it opens on Free. The organization API reads the organization in AUTH and
// writes its row before it calls this.

import {
  DomainError,
  type Enrolment,
  type EnrolmentInput,
  type Enrolments,
  type OrgId,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { BillingLimitsService } from './service.ts';
import { scoped } from './tables.ts';
import { trialState } from './trials.ts';

export interface EnrolmentServiceOptions {
  db: Kysely<VoiceDatabase>;
  limits: BillingLimitsService;
}

export class EnrolmentService implements Enrolments {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #limits: BillingLimitsService;

  constructor(options: EnrolmentServiceOptions) {
    this.#db = options.db;
    this.#limits = options.limits;
  }

  async enrol(orgId: OrgId, input: EnrolmentInput): Promise<Enrolment> {
    const trialUsed = await this.#trialUsedElsewhere(orgId, input);
    return withOrg(this.#db, orgId, async (tx) => {
      // Opens the account, and takes the organization's lock.
      await this.#limits.snapshot(tx, { lock: true });
      await scoped(tx, async (db) => {
        const held = await db
          .selectFrom('billing.enrolments')
          .selectAll()
          .where('org_id', '=', orgId)
          .executeTakeFirst();
        if (held === undefined) {
          await db
            .insertInto('billing.enrolments')
            .values({
              org_id: orgId,
              product_org_id: input.productOrgId,
              business_ref: input.business,
              version: input.version,
              claim_final_at: input.claimFinalAt,
              trial_used: trialUsed,
            })
            .execute();
          return;
        }
        if (held.product_org_id !== input.productOrgId) {
          throw new DomainError('conflict', 'Another product enrolled this organization.');
        }
        if (held.business_ref !== input.business) {
          throw new DomainError('conflict', 'This organization is enrolled for another business.');
        }
        if (held.ended_at !== null) {
          throw new DomainError('conflict', 'The business left this organization for good.');
        }
        const newer = input.version > Number(held.version);
        if (!newer && held.trial_used === (held.trial_used || trialUsed)) return;
        await db
          .updateTable('billing.enrolments')
          .set({
            trial_used: held.trial_used || trialUsed,
            ...(newer ? { version: input.version, claim_final_at: input.claimFinalAt } : {}),
          })
          .where('org_id', '=', orgId)
          .execute();
      });
      const enrolment = await this.#show(tx, input.productOrgId);
      if (enrolment === null) throw new Error('unreachable: the enrolment was just written');
      return enrolment;
    });
  }

  async read(orgId: OrgId, productOrgId: OrgId): Promise<Enrolment | null> {
    const known = await withOrg(this.#db, orgId, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('billing.enrolments')
          .select('org_id')
          .where('org_id', '=', orgId)
          .where('product_org_id', '=', productOrgId)
          .executeTakeFirst(),
      ),
    );
    // Nothing is opened for an organization the product didn't enrol.
    return known === undefined ? null : withOrg(this.#db, orgId, (tx) => this.#show(tx, productOrgId));
  }

  /** `billing.plans_due` ends a paid plan within minutes: a provider is never asked while a product waits. */
  async end(orgId: OrgId, productOrgId: OrgId): Promise<void> {
    const now = this.#limits.now();
    const known = await withOrg(this.#db, orgId, (tx) =>
      scoped(tx, (db) =>
        db
          .updateTable('billing.enrolments')
          .set({ ended_at: sql<Date>`coalesce(ended_at, ${now}::timestamptz)` })
          .where('org_id', '=', orgId)
          .where('product_org_id', '=', productOrgId)
          .returning('org_id')
          .executeTakeFirst(),
      ),
    );
    if (known === undefined) throw new DomainError('not_found', 'You enrolled no organization with that ID.');
  }

  /** Whether the business had its trial in another organization, read across them as the platform. */
  async #trialUsedElsewhere(orgId: OrgId, input: EnrolmentInput): Promise<boolean> {
    const trial = await withPlatform(this.#db, (tx) =>
      scoped(tx, (db) =>
        db
          .selectFrom('billing.trials')
          .select('id')
          .where('product_org_id', '=', input.productOrgId)
          .where('business_ref', '=', input.business)
          .where('given_reason', 'is', null)
          .where('org_id', '<>', orgId)
          .limit(1)
          .executeTakeFirst(),
      ),
    );
    return trial !== undefined;
  }

  async #show(tx: OrgTransaction, productOrgId: OrgId): Promise<Enrolment | null> {
    const { account, terms, now } = await this.#limits.snapshot(tx);
    return scoped(tx, async (db) => {
      const row = await db
        .selectFrom('billing.enrolments')
        .selectAll()
        .where('org_id', '=', tx.orgId)
        .where('product_org_id', '=', productOrgId)
        .executeTakeFirst();
      if (row === undefined) return null;
      const { trial, heldUntil } = await trialState(db, tx.orgId, account, now);
      return {
        orgId: tx.orgId,
        business: row.business_ref,
        version: Number(row.version),
        claimFinalAt: heldUntil,
        state: account.state,
        plan: { key: terms.key, name: terms.name, version: terms.version },
        limits: terms.limits === null ? null : { ...terms.limits },
        trial,
      };
    });
  }
}
