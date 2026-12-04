// Email (7.1): Amazon SES live, Postmark the fallback, switched automatically from day one.
// Adapters: W1-SUPA. The sender address is the deployment's, set by configuration.

export interface Mail {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** For analytics and suppression lists, such as `credential.invalid`. */
  tag?: string;
  /** The same key is sent at most once, where the adapter supports it. */
  idempotencyKey?: string;
}

export interface Mailer {
  readonly id: string;
  send(mail: Mail): Promise<void>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}
