// The people lookup cache (design 6.4 "People details"; contracts `PeopleDirectory`, Q243): whom to
// email in an organization. It reads the kit's organization lookup for the list of user IDs and the
// user lookup for each person's email and name, through the platform client, and keeps each answer in
// memory for less than KIT_SYNC.PEOPLE_CACHE_TTL_MS. An answer that old is never given: the kit is read
// again, and a failure throws PeopleLookupError, so the caller's job retries rather than email a list
// that may name someone who has left. Nothing it reads is stored or logged (6.4: Voice stores only kit
// user IDs).

import {
  KIT_SYNC,
  type KitOrganization,
  type OrgId,
  type PeopleDirectory,
  type PeopleList,
  PeopleLookupError,
  type Person,
} from '@devresponse/voice-contracts';
import type { KitPlatformClient, KitUser } from './kit-client.ts';

interface Cached<T> {
  value: T;
  readAt: number;
}

export interface KitPeopleDirectoryOptions {
  kit: KitPlatformClient;
  /** The clock the cache reads (`Services.now`). Default: the system's. */
  now?: () => Date;
}

/** W1-API's `PeopleDirectory`. Build one per process (`createPeopleDirectory`), since it holds the cache. */
export class KitPeopleDirectory implements PeopleDirectory {
  readonly #kit: KitPlatformClient;
  readonly #now: () => Date;
  readonly #organizations = new Map<OrgId, Cached<KitOrganization>>();
  /** A person the user lookup answered 404 for is cached as null, for the same lifetime. */
  readonly #people = new Map<string, Cached<KitUser | null>>();

  constructor(options: KitPeopleDirectoryOptions) {
    this.#kit = options.kit;
    this.#now = options.now ?? (() => new Date());
  }

  async list(orgId: OrgId, list: PeopleList): Promise<Person[]> {
    const organization = await this.#organization(orgId);
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const { user_id } of organization[list]) {
      if (seen.has(user_id)) continue;
      seen.add(user_id);
      ids.push(user_id);
    }
    const people = await Promise.all(ids.map((userId) => this.#person(orgId, userId)));
    const answer: Person[] = [];
    for (const person of people) {
      if (person !== null) answer.push({ userId: person.id, email: person.email, name: person.name });
    }
    return answer;
  }

  #fresh<T>(cached: Cached<T> | undefined): cached is Cached<T> {
    return cached !== undefined && this.#now().getTime() - cached.readAt < KIT_SYNC.PEOPLE_CACHE_TTL_MS;
  }

  async #organization(orgId: OrgId): Promise<KitOrganization> {
    const cached = this.#organizations.get(orgId);
    if (this.#fresh(cached)) return cached.value;
    this.#organizations.delete(orgId);
    let answer: Awaited<ReturnType<KitPlatformClient['organization']>>;
    try {
      answer = await this.#kit.organization(orgId);
    } catch (error) {
      throw new PeopleLookupError(orgId, `the kit's organization lookup failed: ${describe(error)}`);
    }
    // 6.4: a 404 is never read as a deletion, nor as nobody to tell.
    if (!answer.found) throw new PeopleLookupError(orgId, 'the kit answered 404 for the organization');
    const value =
      answer.value.status === 'deleted'
        ? { ...answer.value, owners: [], billing_managers: [], call_readers: [] }
        : answer.value;
    this.#organizations.set(orgId, { value, readAt: this.#now().getTime() });
    return value;
  }

  async #person(orgId: OrgId, userId: string): Promise<KitUser | null> {
    const cached = this.#people.get(userId);
    if (this.#fresh(cached)) return cached.value;
    this.#people.delete(userId);
    let answer: Awaited<ReturnType<KitPlatformClient['user']>>;
    try {
      answer = await this.#kit.user(userId);
    } catch (error) {
      throw new PeopleLookupError(orgId, `the kit's user lookup failed: ${describe(error)}`);
    }
    const value = answer.found ? answer.value : null;
    this.#people.set(userId, { value, readAt: this.#now().getTime() });
    return value;
  }
}

/** The `people` service (AGENTS.md "Services"). One per process. */
export function createPeopleDirectory(options: KitPeopleDirectoryOptions): KitPeopleDirectory {
  return new KitPeopleDirectory(options);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
