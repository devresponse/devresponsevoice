// The role an organization's tier is in AUTH, the DevResponse kit (docs/design/billing-design.md,
// section 3; QUESTIONS.md Q284). Billing says which tier an organization is on; AUTH leaves what that
// tier lacks out of the permissions that its own console and other products read (its ADR-0006). A Voice
// token never depends on the tier, and Voice never asks AUTH about one: it checks `Entitlements` on
// every request, so a copy in AUTH that is late lets nobody do more.
//
// The organization API implements it, as it holds the clients that speak to the kit, and billing's job
// calls it: a module can't import another one.

import type { OrgId } from '../common.ts';
import type { PlanFeature } from './billing-catalog.ts';

/** What the organization's tier is, as AUTH keeps it. */
export interface PlanRole {
  /** Grows with every change for the organization. AUTH takes no version older than the one it has. */
  version: number;
  plan: {
    /** Lower case letters, digits and hyphens. Every organization with this key and version shares one role in AUTH. */
    key: string;
    version: number;
    /** What administrators read in AUTH's console. */
    name: string;
    features: readonly PlanFeature[];
  };
  /** When the tier stops by itself; AUTH then holds back what depends on one. Null while it runs on. */
  endsAt: Date | null;
}

export type PlanRoleAnswer =
  | {
      known: true;
      /** The version AUTH holds now: the one sent, or a newer one it had already. */
      version: number;
      /** Features this AUTH has no permission for; it took the rest. */
      unknownFeatures: string[];
    }
  /** AUTH has no such organization. */
  | { known: false };

/** What `set` throws when AUTH didn't answer or refused. The job sends the same version again later. */
export class PlanRoleError extends Error {
  override readonly name = 'PlanRoleError';
  /** What failed, as a code for the logs and the operator. Never a secret. */
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface PlanRoles {
  /** False on a server without the client that may write plans: billing then sends nothing. */
  readonly configured: boolean;
  /** Says which tier the organization is on. Safe to repeat. Throws PlanRoleError. */
  set(orgId: OrgId, role: PlanRole): Promise<PlanRoleAnswer>;
}
