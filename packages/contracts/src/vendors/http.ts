// Webhooks as adapters see them (10.1).

import type { Credential } from './credentials.ts';

/** A webhook request exactly as received: what signature checks need. */
export interface RawRequest {
  method: string;
  /**
   * The public URL the vendor called, with its query string: Twilio signs it. Behind a proxy the edge
   * rebuilds it from the configured public origin, not from the Host it received.
   */
  url: string;
  /** Header names in lower case. */
  headers: Readonly<Record<string, string>>;
  /** The body's exact bytes: signatures are computed over them. */
  body: Uint8Array;
}

/** A webhook whose signature passed. The route token in its path named the credential (10.1). */
export interface VerifiedHook {
  /** The adapter that verified it, such as `gpt-live` or `twilio`. */
  adapter: string;
  /** The `{kind}` path segment where the route has one (10.1): `sms`, `call-status`, `amd`; else null. */
  kind: string | null;
  /** The credential whose secret checked the signature. */
  credential: Credential;
  /** The provider's event ID. Every handler is idempotent on it (10.1). */
  eventId: string;
  /** The body, parsed from JSON or a form; the adapter reads it further. */
  payload: unknown;
  /**
   * The URL's query parameters, which the vendor's signature covers where it signs the URL. An
   * adapter may carry what a later callback needs in its own callback URLs (9.2, Out-B), because
   * adapters keep no state.
   */
  query: Readonly<Record<string, string>>;
  receivedAt: Date;
  /**
   * The time the vendor signed, where its signature covers one; null where it signs none (Twilio).
   * Verification already refused a signed time more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS from now
   * (12 "5-minute replay window"); where it is null, event-ID de-duplication alone applies, and call
   * setup keeps those IDs for at least the vendor's retry horizon.
   */
  signedAt: Date | null;
}

/** What the edge answers a vendor's webhook with (9.1 step 3b; 9.2 Out-B; 10.1). */
export interface WebhookResponse {
  status: number;
  /** Header names in lower case. */
  headers: Readonly<Record<string, string>>;
  body: string | null;
}
