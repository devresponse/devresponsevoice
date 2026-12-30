// FakePlanRoles: AUTH's side of an organization's tier (domains/plan-roles.ts), in memory: it keeps the
// newest version it was sent for each organization, as the kit does.

import type { OrgId } from '../common.ts';
import { type PlanRole, type PlanRoleAnswer, PlanRoleError, type PlanRoles } from '../domains/plan-roles.ts';

export class FakePlanRoles implements PlanRoles {
  configured = true;
  /** Every role sent, in order, also those AUTH didn't take. */
  readonly sent: Array<{ orgId: OrgId; role: PlanRole }> = [];
  readonly #held = new Map<OrgId, PlanRole>();
  readonly #unknown = new Set<OrgId>();
  #unknownFeatures: readonly string[] = [];
  #failure: string | null = null;

  async set(orgId: OrgId, role: PlanRole): Promise<PlanRoleAnswer> {
    this.sent.push({ orgId, role: structuredClone(role) as PlanRole });
    if (this.#failure !== null) throw new PlanRoleError(this.#failure, 'AUTH did not take the plan');
    if (this.#unknown.has(orgId)) return { known: false };
    const held = this.#held.get(orgId);
    if (held !== undefined && held.version >= role.version) {
      return { known: true, version: held.version, unknownFeatures: [] };
    }
    const taken = structuredClone(role) as PlanRole;
    taken.plan.features = role.plan.features.filter((feature) => !this.#unknownFeatures.includes(feature));
    this.#held.set(orgId, taken);
    const unknownFeatures = role.plan.features.filter((feature) => this.#unknownFeatures.includes(feature));
    return { known: true, version: role.version, unknownFeatures };
  }

  /** What AUTH holds for the organization, or null. */
  held(orgId: OrgId): PlanRole | null {
    return this.#held.get(orgId) ?? null;
  }

  /** Test control: what AUTH holds, as after a restore of either side. Null forgets it. */
  hold(orgId: OrgId, role: PlanRole | null): void {
    if (role === null) this.#held.delete(orgId);
    else this.#held.set(orgId, structuredClone(role) as PlanRole);
  }

  /** Test control: whether AUTH knows the organization. */
  setKnown(orgId: OrgId, known: boolean): void {
    if (known) this.#unknown.delete(orgId);
    else this.#unknown.add(orgId);
  }

  /** Test control: features this AUTH has no permission for, as an older release. */
  setUnknownFeatures(features: readonly string[]): void {
    this.#unknownFeatures = features;
  }

  /** Test control: every call throws with this reason until it is null again. */
  fail(reason: string | null): void {
    this.#failure = reason;
  }
}
