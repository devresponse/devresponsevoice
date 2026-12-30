// The email channel with an organization's contacts (db/README.md, "email"; W2-EMAIL). Another module
// that has a contact to write to by mail, such as the inbox answering a thread, asks the email module
// through this interface, in its own transaction: the mail is written as the email module (its
// thread, headers and body), and a job sends it once the transaction commits.
//
// Staff notices (a chat hand-off, a voicemail, a credentials or billing alert) are not this: they go to
// the organization's own people through the Mailer and `withFailover('email')` directly, and nothing of
// them is kept as a conversation.

import type { ContactId, OrgId, OrgTransaction } from '../common.ts';

/** Who writes a mail the organization sends: a person on its team, its AI agent, or Voice itself. */
export type EmailSenderKind = 'staff' | 'agent' | 'system';

/** The longest subject a mail takes, in characters (RFC 5322 allows 998 characters a line). */
export const EMAIL_SUBJECT_MAX_CHARS = 998;
/** The longest text a mail takes, in characters. */
export const EMAIL_BODY_MAX_CHARS = 200_000;

const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[^\s@<>()",;:\\[\]]+\.[^\s@<>()",;:\\[\]]+$/;

/** An address in lower case, or null when `value` isn't one (`name@example.com`, at most 254 characters). */
export function normalizeEmailAddress(value: string): string | null {
  const address = value.trim().toLowerCase();
  return address.length <= 254 && ADDRESS.test(address) ? address : null;
}

export interface EmailSendInput {
  /**
   * The recipient's address, such as `ana@example.com`. One recipient: a thread is with one party. On an
   * answer in a thread the mail goes to the thread's counterpart, and `to` may be empty.
   */
  to: string;
  /**
   * The subject. Empty on an answer in a thread: the thread's own subject with `Re: ` in front. At most
   * EMAIL_SUBJECT_MAX_CHARS.
   */
  subject: string;
  /** The text of the mail, at most EMAIL_BODY_MAX_CHARS. */
  bodyText: string;
  /**
   * The thread it answers: the mail goes from that thread's mailbox, to its counterpart, with
   * In-Reply-To and References naming the thread's last message, so the recipient's mail client
   * threads it. Absent: a new thread from the organization's mailbox that sends.
   */
  threadId?: string | null;
  /**
   * The inbox reply it sends (inbox.reply.requested.v1). A second send with the same reply answers what
   * the first queued, so a reply goes out once.
   */
  replyId?: string | null;
  /** The contact it goes to, when the caller knows; else the thread's, or the one the address belongs to. */
  contactId?: ContactId | null;
  /** Who writes it. Default `{ kind: 'system' }`. */
  sentBy?: { kind: EmailSenderKind; id?: string | null };
  /** The record in another module it comes from, such as `{ module: 'inbox', id: <conversation> }`. */
  source?: { module: string; id: string };
}

/** What `send` queued. */
export interface EmailQueued {
  /** The mail's ID in the email module (`eml_…`). */
  messageId: string;
  threadId: string;
  /** Its Message-ID header, with angle brackets. */
  messageIdHeader: string;
  /** `queued` once written; a repeated reply answers the status the first one has now. */
  status: string;
}

/** A mail that is sent and not kept, such as one with a secret link in it. */
export interface UnrecordedEmail {
  /** One recipient. */
  to: string;
  subject: string;
  text: string;
  /** The same key is sent once, where the mail provider supports it. */
  idempotencyKey: string;
  tag: string;
}

/**
 * What became of it. `no_sender`: the organization has no mailbox that sends. `suppressed`: an earlier
 * mail to this address came back or was reported. `refused`: the mail provider won't take this mail.
 */
export type UnrecordedEmailResult =
  | { status: 'sent' }
  | { status: 'failed'; reason: 'no_sender' | 'suppressed' | 'refused' };

/** Implemented by W2-EMAIL (modules/email/service); reached with `domain(services, 'email')`. */
export interface EmailService {
  /**
   * Writes an outgoing mail and its thread as the email module inside `tx` (a nested
   * `inModule(tx, 'email', …)`), stores its text in object storage, emits `email.message.queued.v1`
   * and queues the job that sends it once `tx` commits. The job checks the organization's
   * suppressions, sends through the active mailer, and emits `email.message.updated.v1` as `sent` or
   * `failed`.
   *
   * Throws a DomainError: `invalid_input` for an address that isn't one, an empty or too long text or
   * subject; `not_found` for a thread the organization doesn't have; `conflict` when the organization
   * has no mailbox that sends (an organization adds one at /v1/email/mailboxes).
   */
  send(tx: OrgTransaction, input: EmailSendInput): Promise<EmailQueued>;
  /**
   * Sends a mail now, from the organization's mailbox and past its suppressions as `send` does, and keeps
   * nothing of it: no thread, no text, no event (QUESTIONS.md Q280). For words nobody on the team may
   * read, such as a one-time link. Not inside a transaction: it waits for the mail provider. Throws the
   * provider's failure when trying again may help.
   */
  sendUnrecorded(orgId: OrgId, input: UnrecordedEmail): Promise<UnrecordedEmailResult>;
}
