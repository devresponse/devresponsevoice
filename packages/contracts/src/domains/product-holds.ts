// Credits another DevResponse product, such as AlloPages, takes from a business's account for its own AI
// work (docs/design/billing-design.md, section 10 "API"; QUESTIONS.md Q287). The product holds what the
// work may cost before it starts, then settles what it did cost, or releases the hold.
//
// Billing implements it. The organization API calls it from `/v1/billing/holds`, after it has checked that
// the token is for a product Voice is set up to trust (`productOrgAllowed`).

import type { OrgId } from '../common.ts';

export const PRODUCT_HOLD_STATUSES = ['held', 'settled', 'released'] as const;
export type ProductHoldStatus = (typeof PRODUCT_HOLD_STATUSES)[number];

/** Amounts in thousandths of a credit, as everywhere in billing. */
export interface ProductHold {
  id: string;
  orgId: OrgId;
  status: ProductHoldStatus;
  /** What was set aside. */
  milli: number;
  /** What the work took; null until it is settled. Less than asked when a late settling found less. */
  chargedMilli: number | null;
  /** What it is for, in words the business reads. */
  purpose: string;
  /** The credits come back by themselves then, unless it ended before. */
  expiresAt: Date;
  createdAt: Date;
}

export interface ProductHoldInput {
  /** The product's own organization in AUTH: the one its token is for. */
  productOrgId: OrgId;
  milli: number;
  purpose: string;
  /** How long the work may take. */
  seconds: number;
}

export interface ProductHolds {
  /**
   * Sets the credits aside, all or none. Throws `not_found` when the product didn't enrol the organization
   * or its business left, `not_allowed` when the organization is suspended, and `conflict` when it has
   * fewer credits left.
   */
  hold(orgId: OrgId, input: ProductHoldInput): Promise<ProductHold>;
  /**
   * The work is done and took `milli`, at most what was held: charges it and gives the rest back. After the
   * hold ran out it takes what is still there. The same again changes nothing. Throws `not_found` for
   * another product's hold, `invalid_input` past what was held, and `conflict` when it was released, or
   * settled for another amount.
   */
  settle(id: string, input: { productOrgId: OrgId; milli: number }): Promise<ProductHold>;
  /** The work didn't happen: gives the credits back. The same again changes nothing; `conflict` once settled. */
  release(id: string, input: { productOrgId: OrgId }): Promise<ProductHold>;
}
