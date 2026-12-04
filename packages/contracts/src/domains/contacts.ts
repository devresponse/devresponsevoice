// Contacts (8 `contacts`; 10.4 `/v1/contacts`), owned by W1-API: the people an organization talks to,
// unique per organization and phone number (8; Appendix B). Other domains reach them only through this
// interface: AppointmentService when it books, TaskService for a task's contact, CallerVerification for
// the number on file, MessageService for a callback, and W2-DIAL for mayCall's contact.

import type { ContactId, E164, LanguageTag, OrgTransaction, TimeZone } from '../common.ts';

/** A `contacts` row, in process (8). */
export interface ContactRecord {
  id: ContactId;
  /** Unique per organization. */
  phone: E164;
  name: string | null;
  email: string | null;
  /**
   * The contact's own time zone (8 `contacts.timezone`); null when unknown. Pass it to mayCall as it is
   * (MayCallContact.timeZone): with null, mayCall checks every zone of the number's area code (11.2
   * step 5). Never substitute the organization's zone.
   */
  timeZone: TimeZone | null;
  /** The language the contact prefers (8 `contacts.locale`); null when unknown. */
  locale: LanguageTag | null;
  /** When the organization blocked the contact (8 `contacts.blocked_at`); null when not blocked. */
  blockedAt: Date | null;
  createdAt: Date;
}

/** Contacts as other domains need them (W1-API). Every method runs in the organization's transaction. */
export interface ContactService {
  /** The contact, or null when the organization has none with that ID. Refuses nothing. */
  get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null>;
  /** The contact with that number, or null. Refuses nothing. */
  findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null>;
  /**
   * The contact with `phone`, created when there is none. Two transactions that create the same number
   * at once get the same contact (the number is unique per organization). `name` fills an empty name
   * only: a name said on a call never overwrites one on file. A blank `name` (empty or spaces only)
   * counts as none: it is never stored and fills nothing. Refuses nothing.
   */
  findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord>;
}
