// Email (7.1): Resend live, Amazon SES and Postmark behind it, switched automatically from day one.
// Adapters: W1-SUPA. The sender address is the deployment's, set by configuration.

export interface Mail {
  to: string[];
  /** Copies, which the vendor counts with `to` toward its limit of recipients. */
  cc?: string[];
  /**
   * The sender, such as `Maple Dental <hello@maple.example>`: an address the deployment's vendor
   * account may send from. Absent: the deployment's own sender, which staff notices use. The email
   * module sets it only for an organization's mailbox on a domain the deployment sends from.
   */
  from?: string;
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /**
   * The mail's own Message-ID, with its angle brackets, such as `<eml_1@maple.example>`, where the
   * vendor lets the sender choose it (Postmark does; Resend and SES make their own and answer an ID instead).
   */
  messageId?: string;
  /** In-Reply-To: the Message-ID the mail answers, so the recipient's mail client threads it. */
  inReplyTo?: string;
  /** References: the thread's Message-IDs, oldest first. */
  references?: string[];
  /** For analytics and suppression lists, such as `credential.invalid`. */
  tag?: string;
  /** The same key is sent at most once, where the adapter supports it. */
  idempotencyKey?: string;
}

/** What the vendor answered for a mail it accepted. */
export interface MailReceipt {
  /**
   * The vendor's ID of the message, such as SES's `MessageId`, which a bounce report names and which
   * the Message-ID the vendor wrote is made from (`<id@...>`), so a reply can be threaded by it.
   */
  providerMessageId: string;
}

export interface Mailer {
  readonly id: string;
  /**
   * Sends one mail. Resolves to the vendor's receipt, or to nothing when the mail was not sent again
   * because its idempotency key was.
   */
  send(mail: Mail): Promise<MailReceipt | undefined>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
