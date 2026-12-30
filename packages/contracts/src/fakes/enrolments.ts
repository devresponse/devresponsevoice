// FakeEnrolments: billing's side of an enrolment (domains/enrolments.ts), in memory. Every organization
// is on Free here, its trial waiting for the claim or available.

import type { OrgId } from '../common.ts';
import type { Enrolment, EnrolmentInput, Enrolments } from '../domains/enrolments.ts';
import { DomainError } from '../domains/errors.ts';

export class FakeEnrolments implements Enrolments {
  /** Every enrolment asked for, in order. */
  readonly asked: Array<{ orgId: OrgId; input: EnrolmentInput }> = [];
  readonly #held = new Map<OrgId, EnrolmentInput>();
  readonly #now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  async enrol(orgId: OrgId, input: EnrolmentInput): Promise<Enrolment> {
    this.asked.push({ orgId, input: { ...input } });
    const held = this.#held.get(orgId);
    if (held !== undefined && (held.productOrgId !== input.productOrgId || held.business !== input.business)) {
      throw new DomainError('conflict', 'This organization is enrolled for something else already.');
    }
    if (held === undefined || input.version > held.version) this.#held.set(orgId, { ...input });
    return this.#show(orgId, this.#held.get(orgId) ?? input);
  }

  async read(orgId: OrgId, productOrgId: OrgId): Promise<Enrolment | null> {
    const held = this.#held.get(orgId);
    return held === undefined || held.productOrgId !== productOrgId ? null : this.#show(orgId, held);
  }

  #show(orgId: OrgId, held: EnrolmentInput): Enrolment {
    const waits = held.claimFinalAt !== null && held.claimFinalAt > this.#now();
    return {
      orgId,
      business: held.business,
      version: held.version,
      claimFinalAt: held.claimFinalAt,
      state: 'free',
      plan: { key: 'free', name: 'Free', version: 1 },
      limits: { agents: 1, knowledge_mb: 10, phone_numbers: 0, directory_posts: 20 },
      trial: { status: waits ? 'waiting' : 'available', availableFrom: waits ? held.claimFinalAt : null, endsAt: null },
    };
  }
}
