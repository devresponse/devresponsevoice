// The people an organization's emails go to (6.4 "People details"): its owners, told about its vendor
// keys (7.5), its billing managers, told about allowances and the spending cap (14.5), and its call
// readers, who get the staff emails (10.4 "Staff emails"). The kit names them on its organization
// lookup, by permission (KitOrganizationSchema in tokens.ts; QUESTIONS.md Q209, Q241), and gives each
// one's email on its user lookup (KitUserResponseSchema), both read with Voice's platform client (Q207).
//
// W1-API builds it, as its card's "people lookup cache", and passes peopleDirectoryContract. W1-CRED
// (owners), W1-LIM (billing managers) and W1-APPT (call readers) are given it and never call the kit
// themselves (QUESTIONS.md Q243). Voice stores only kit user IDs (6.4): what this returns is kept in
// memory for the cache's lifetime, and never stored or logged.

import type { OrgId } from '../common.ts';

/** The organization lookup's three lists of people, by their names there (KitOrganizationSchema). */
export const PEOPLE_LISTS = ['owners', 'billing_managers', 'call_readers'] as const;
export type PeopleList = (typeof PEOPLE_LISTS)[number];

/** One person on a list, as the kit's user lookup gives them (KitUserResponseSchema). */
export interface Person {
  /** The kit user ID, which a token carries in `sub`. */
  userId: string;
  /** `primary_email`: where the email goes. */
  email: string;
  /** `display_name`, or null when unset. */
  name: string | null;
}

/**
 * What `list` throws when it can't answer from the kit: the kit failed, or answered 404 for the
 * organization, which Voice treats as an error and never as an empty list (6.4), or a person's lookup
 * failed with anything but a 404. The caller's job retries later; nobody is emailed from an answer
 * older than the cache allows, and nobody on the list is left out without a trace.
 */
export class PeopleLookupError extends Error {
  override readonly name = 'PeopleLookupError';
  readonly orgId: OrgId;

  constructor(orgId: OrgId, message: string) {
    super(message);
    this.orgId = orgId;
  }
}

/** The people lookup (6.4 "People details"). Implemented by W1-API. */
export interface PeopleDirectory {
  /**
   * The people on one of the organization's lists, in the kit's order, each once, with their emails.
   * It answers from what the kit said less than KIT_SYNC.PEOPLE_CACHE_TTL_MS ago ("cached for 10
   * minutes", 6.4), even while the kit is down, and never from an older read: past that age it reads
   * the kit again, and throws if the kit can't answer. A person the user lookup answers 404 for is
   * left out. Empty when the list is, which includes a deleted organization (Q208): the caller then
   * alerts the operator instead of emailing nobody (Q209). Throws PeopleLookupError.
   */
  list(orgId: OrgId, list: PeopleList): Promise<Person[]>;
}
