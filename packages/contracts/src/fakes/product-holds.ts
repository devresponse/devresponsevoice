// FakeProductHolds: billing's side of a product's holds (domains/product-holds.ts), in memory. Each
// organization has the credits a test gives it; one it doesn't name isn't enrolled.

import type { OrgId } from '../common.ts';
import { DomainError } from '../domains/errors.ts';
import type { ProductHold, ProductHoldInput, ProductHolds } from '../domains/product-holds.ts';

export class FakeProductHolds implements ProductHolds {
  /** Thousandths of a credit left, by organization. */
  readonly left = new Map<OrgId, number>();
  readonly #holds = new Map<string, { hold: ProductHold; productOrgId: OrgId }>();
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  async hold(orgId: OrgId, input: ProductHoldInput): Promise<ProductHold> {
    const left = this.left.get(orgId);
    if (left === undefined) throw new DomainError('not_found', 'You enrolled no organization with that ID.');
    if (input.milli > left) throw new DomainError('conflict', 'The organization has fewer credits left.');
    this.left.set(orgId, left - input.milli);
    const hold: ProductHold = {
      id: `phold_${this.#holds.size + 1}`,
      orgId,
      status: 'held',
      milli: input.milli,
      chargedMilli: null,
      purpose: input.purpose,
      expiresAt: new Date(this.#now().getTime() + input.seconds * 1_000),
      createdAt: this.#now(),
    };
    this.#holds.set(hold.id, { hold, productOrgId: input.productOrgId });
    return { ...hold };
  }

  async settle(id: string, input: { productOrgId: OrgId; milli: number }): Promise<ProductHold> {
    return this.#end(id, input.productOrgId, { status: 'settled', chargedMilli: input.milli });
  }

  async release(id: string, input: { productOrgId: OrgId }): Promise<ProductHold> {
    return this.#end(id, input.productOrgId, { status: 'released', chargedMilli: null });
  }

  #end(id: string, productOrgId: OrgId, end: Pick<ProductHold, 'status' | 'chargedMilli'>): ProductHold {
    const found = this.#holds.get(id);
    if (found === undefined || found.productOrgId !== productOrgId) {
      throw new DomainError('not_found', 'You hold no credits under that ID.');
    }
    const { hold } = found;
    if ((end.chargedMilli ?? 0) > hold.milli) throw new DomainError('invalid_input', 'More than was held.');
    if (hold.status === 'held') {
      Object.assign(hold, end);
      this.left.set(hold.orgId, (this.left.get(hold.orgId) ?? 0) + hold.milli - (end.chargedMilli ?? 0));
    } else if (hold.status !== end.status || hold.chargedMilli !== end.chargedMilli) {
      throw new DomainError('conflict', `The hold is ${hold.status} already.`);
    }
    return { ...hold };
  }
}
