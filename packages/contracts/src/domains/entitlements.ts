// What an organization's tier lets it do (docs/design/billing-design.md, section 3): its features, and
// how many agents, megabytes of knowledge and phone numbers it may have. The API refuses by it when
// something is created or changed (`PLAN_FEATURE` of a route), and the services when work is about to
// run. Reading, stopping and deleting always work, also after a plan ends.

import type { OrgTransaction } from '../common.ts';
import type { PlanFeature } from './billing-catalog.ts';
import { DomainError } from './errors.ts';

/** The limits of a tier that Voice itself keeps (PlanLimits). */
export type PlanLimitName = 'agents' | 'knowledge_mb' | 'phone_numbers';

/** The lowest tier on sale that has what was refused. */
export interface PlanOffer {
  key: string;
  name: string;
}

export interface PlanRequiredDetails {
  /** What the tier lacks: a feature, or room under a limit. Exactly one of the two is set. */
  feature: PlanFeature | null;
  limit: PlanLimitName | null;
  /** Null when no tier on sale has it. */
  plan: PlanOffer | null;
}

/**
 * The tier doesn't have it. The API answers it as `plan_required` (403) with the tier that does; the
 * model on a call reads it as `not_allowed`.
 */
export class PlanRequiredError extends DomainError {
  readonly details: PlanRequiredDetails;

  constructor(message: string, details: PlanRequiredDetails) {
    super('not_allowed', message);
    this.details = details;
  }
}

export function isPlanRequiredError(error: unknown): error is PlanRequiredError {
  return error instanceof PlanRequiredError;
}

/** What each feature is called in a refusal. */
export const PLAN_FEATURE_NAMES: Readonly<Record<PlanFeature, string>> = {
  texts: 'texts',
  email: 'email',
  contacts: 'the contact list',
  webhooks: 'webhooks',
  outbound: 'outbound calls',
  campaigns: 'campaigns',
  own_keys: 'your own vendor keys',
  one_time_codes: 'one-time codes for other systems',
};

const LIMIT_UNITS: Readonly<Record<PlanLimitName, (count: number) => string>> = {
  agents: (count) => `${count} agent${count === 1 ? '' : 's'}`,
  knowledge_mb: (count) => `${count} MB of documents`,
  phone_numbers: (count) => (count === 0 ? 'no phone number' : `${count} phone number${count === 1 ? '' : 's'}`),
};

/** The refusal of a feature the tier `current` lacks. */
export function featureRequired(feature: PlanFeature, current: string, plan: PlanOffer | null): PlanRequiredError {
  const next = plan === null ? 'Ask DevResponse for it.' : `The ${plan.name} plan has it.`;
  return new PlanRequiredError(`The ${current} plan doesn't include ${PLAN_FEATURE_NAMES[feature]}. ${next}`, {
    feature,
    limit: null,
    plan,
  });
}

/**
 * The refusal of one more of something the tier `current` allows `allowed` of. `sold`: the organization
 * can buy more of it beside its tier.
 */
export function roomRequired(
  limit: PlanLimitName,
  allowed: number,
  current: string,
  plan: PlanOffer | null,
  sold = false,
): PlanRequiredError {
  const next = sold
    ? 'Add one under Plan and billing first.'
    : plan === null
      ? 'Delete one first, or ask DevResponse for more.'
      : `The ${plan.name} plan allows more.`;
  return new PlanRequiredError(`The ${current} plan allows ${LIMIT_UNITS[limit](allowed)}. ${next}`, {
    feature: null,
    limit,
    plan,
  });
}

/**
 * Read by the tier as it is now, in the organization's transaction. It writes nothing and takes no
 * lock, so it may be asked anywhere, also inside another module's work. A managed account has every
 * feature and only the limit of numbers its operator set, so DevResponse's own organizations are put on one.
 */
export interface Entitlements {
  hasFeature(tx: OrgTransaction, feature: PlanFeature): Promise<boolean>;

  /** Throws PlanRequiredError when the tier lacks the feature. */
  requireFeature(tx: OrgTransaction, feature: PlanFeature): Promise<void>;

  /** How many the tier allows; null when it sets no limit. */
  limitOf(tx: OrgTransaction, limit: PlanLimitName): Promise<number | null>;

  /** Throws PlanRequiredError when the tier allows fewer than `wanted`, the count after the change. */
  requireRoom(tx: OrgTransaction, limit: PlanLimitName, wanted: number): Promise<void>;

  /**
   * How many days a phone number beyond the limit is kept once it is found, before it is released:
   * PHONE_NUMBER_RELEASE. Null when none is ever released, on terms an operator agreed.
   */
  numberKeepDays(tx: OrgTransaction): Promise<number | null>;
}
