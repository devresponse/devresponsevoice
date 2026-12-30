// A business another DevResponse product verified, such as one claimed on AlloPages, and the account it
// gets here (docs/design/billing-design.md, sections 1 and 7; QUESTIONS.md Q285). The product's own
// server says which organization stands for which business and when the claim is final. Until then the
// organization may set everything up on Free: the trial and buying wait.
//
// Billing implements it. The organization API calls it from `PUT /v1/orgs/{id}/enrolment`, after it has
// read the organization in AUTH and written its row.

import type { OrgId } from '../common.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import type { PlanLimits } from './billing-catalog.ts';

/** Whether the organization may start the free trial. */
export const TRIAL_STATUSES = ['waiting', 'available', 'running', 'used', 'unavailable'] as const;
/**
 * - `waiting`: the business's claim isn't final yet
 * - `available`: it may start now
 * - `running`: it runs until `endsAt`
 * - `used`: the business had its trial, in this organization or in an earlier one
 * - `unavailable`: the organization has a paid tier or an agreed one
 */
export type TrialStatus = (typeof TRIAL_STATUSES)[number];

export interface TrialOffer {
  status: TrialStatus;
  /** When a waiting trial may start; null otherwise. */
  availableFrom: Date | null;
  /** When the running trial ends; null otherwise. */
  endsAt: Date | null;
}

export interface EnrolmentInput {
  /** The product's own organization in AUTH: the one its token is for. */
  productOrgId: OrgId;
  /** The business as the product knows it, for good: one business has one trial, whoever holds its claim. */
  business: string;
  /** Grows with every change. An older version, or the same again, changes nothing. */
  version: number;
  /** When the claim is final; null once it is. */
  claimFinalAt: Date | null;
}

export interface Enrolment {
  orgId: OrgId;
  business: string;
  version: number;
  claimFinalAt: Date | null;
  state: BillingAccountState;
  /** The tier whose terms apply now. */
  plan: { key: string; name: string; version: number };
  /** Null on an agreed tier: no limit. */
  limits: PlanLimits | null;
  trial: TrialOffer;
}

export interface Enrolments {
  /**
   * Records the enrolment and opens the organization's account, on Free, when it has none. The
   * organization's row is there already. Safe to repeat. Throws `conflict` when another product enrolled
   * the organization, or this one did for another business.
   */
  enrol(orgId: OrgId, input: EnrolmentInput): Promise<Enrolment>;
  /** What `productOrgId` enrolled as this organization, or null. */
  read(orgId: OrgId, productOrgId: OrgId): Promise<Enrolment | null>;
  /**
   * The business left this organization for good: its claim was lost, or it is gone. A paid plan ends soon
   * after, and what is unused of its period is paid back. Safe to repeat. Throws `not_found` when
   * `productOrgId` enrolled no such organization. `enrol` answers `conflict` for it from then on.
   */
  end(orgId: OrgId, productOrgId: OrgId): Promise<void>;
}
