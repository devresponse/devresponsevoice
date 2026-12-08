// FakePeopleDirectory: the people lookup (6.4 "People details") over an in-memory kit, with the cache
// the real one keeps (KIT_SYNC.PEOPLE_CACHE_TTL_MS). Other packages' tests give it people with
// `setPeople`; its own run drives the kit with the suite's driver methods, which are its controls.

import type { OrgId } from '../common.ts';
import { KIT_SYNC } from '../constants.ts';
import { type PeopleDirectory, type PeopleList, PeopleLookupError, type Person } from '../domains/people.ts';
import type { KitOrganizationSeed, KitUserSeed, PeopleDirectoryDriver } from '../suites/people.ts';

/** Where the fake's default clock stands still: 2026-01-01T00:00:00Z. */
const FAKE_PEOPLE_EPOCH_MS = Date.UTC(2026, 0, 1);
const stoppedClock = (): Date => new Date(FAKE_PEOPLE_EPOCH_MS);

export interface FakePeopleDirectoryOptions {
  /** The clock the cache reads. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

interface Cached<T> {
  value: T;
  /** When the kit gave it, on the fake's clock, in milliseconds. */
  readAt: number;
}

export class FakePeopleDirectory implements PeopleDirectory, Omit<PeopleDirectoryDriver, 'advanceClock'> {
  readonly #now: () => Date;
  /** What the kit's organization lookup answers; an organization not here answers 404. */
  readonly #organizations = new Map<OrgId, KitOrganizationSeed | 'unknown'>();
  /** What the kit's user lookup answers; a person not here answers 404. */
  readonly #users = new Map<string, KitUserSeed>();
  readonly #organizationCache = new Map<OrgId, Cached<KitOrganizationSeed>>();
  readonly #personCache = new Map<string, Cached<Person | null>>();
  #down = false;
  #requests = 0;

  constructor(options: FakePeopleDirectoryOptions = {}) {
    this.#now = options.now ?? stoppedClock;
  }

  async list(orgId: OrgId, list: PeopleList): Promise<Person[]> {
    const organization = this.#organization(orgId);
    const seen = new Set<string>();
    const people: Person[] = [];
    for (const userId of organization[list]) {
      if (seen.has(userId)) continue;
      seen.add(userId);
      const person = this.#person(orgId, userId);
      if (person !== null) people.push({ ...person });
    }
    return people;
  }

  // Test controls ---------------------------------------------------------------------------------

  /**
   * Test control: puts `people` on the organization's `list`, in that order, and into the kit's user
   * lookup, keeping its other lists; the organization is created `active` when the kit has none. The
   * cache is not cleared: a list read less than KIT_SYNC.PEOPLE_CACHE_TTL_MS ago still answers.
   */
  setPeople(orgId: OrgId, list: PeopleList, people: readonly Person[]): void {
    for (const person of people) this.setUser(person.userId, { email: person.email, name: person.name });
    const current = this.#organizations.get(orgId);
    const organization: KitOrganizationSeed =
      current === undefined || current === 'unknown'
        ? { status: 'active', owners: [], billing_managers: [], call_readers: [] }
        : { ...current };
    organization[list] = people.map((person) => person.userId);
    this.#organizations.set(orgId, organization);
  }

  /** Test control: what the kit's organization lookup answers for `orgId` from now on (PeopleDirectoryDriver). */
  setOrganization(orgId: OrgId, answer: KitOrganizationSeed | 'unknown'): void {
    this.#organizations.set(
      orgId,
      answer === 'unknown'
        ? answer
        : {
            status: answer.status,
            owners: [...answer.owners],
            billing_managers: [...answer.billing_managers],
            call_readers: [...answer.call_readers],
          },
    );
  }

  /** Test control: what the kit's user lookup answers for `userId` from now on (PeopleDirectoryDriver). */
  setUser(userId: string, answer: KitUserSeed): void {
    this.#users.set(userId, answer === null || answer === 'failing' ? answer : { ...answer });
  }

  /** Test control: while `down` is true, every request to the kit fails (PeopleDirectoryDriver). */
  setKitDown(down: boolean): void {
    this.#down = down;
  }

  /** Test control: how many requests the kit has received, from both lookups (PeopleDirectoryDriver). */
  kitRequests(): number {
    return this.#requests;
  }

  // The kit, read through the cache ---------------------------------------------------------------

  #fresh<T>(cached: Cached<T> | undefined): cached is Cached<T> {
    return cached !== undefined && this.#now().getTime() - cached.readAt < KIT_SYNC.PEOPLE_CACHE_TTL_MS;
  }

  #organization(orgId: OrgId): KitOrganizationSeed {
    const cached = this.#organizationCache.get(orgId);
    if (this.#fresh(cached)) return cached.value;
    this.#requests += 1;
    if (this.#down) throw new PeopleLookupError(orgId, "the kit's organization lookup failed");
    const answer = this.#organizations.get(orgId) ?? 'unknown';
    if (answer === 'unknown') throw new PeopleLookupError(orgId, 'the kit answered 404 for the organization');
    const value: KitOrganizationSeed = {
      status: answer.status,
      owners: [...answer.owners],
      billing_managers: [...answer.billing_managers],
      call_readers: [...answer.call_readers],
    };
    this.#organizationCache.set(orgId, { value, readAt: this.#now().getTime() });
    return value;
  }

  #person(orgId: OrgId, userId: string): Person | null {
    const cached = this.#personCache.get(userId);
    if (this.#fresh(cached)) return cached.value;
    this.#requests += 1;
    if (this.#down) throw new PeopleLookupError(orgId, "the kit's user lookup failed");
    const answer = this.#users.get(userId) ?? null;
    if (answer === 'failing') throw new PeopleLookupError(orgId, "the kit's user lookup failed");
    const value: Person | null = answer === null ? null : { userId, email: answer.email, name: answer.name };
    this.#personCache.set(userId, { value, readAt: this.#now().getTime() });
    return value;
  }
}
